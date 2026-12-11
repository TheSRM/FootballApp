import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { Pool } from "pg";
import { MIGRATIONS } from "./migrations";
import type { Fixture } from "./types";

test("Postgres valida bajo bloqueo y revierte sin escribir si falta Champions", async () => {
  const calls: string[] = [];
  const settingsWrites: unknown[][] = [];
  let storedSeason: number | null = 2026;
  let startedAt: number | undefined;
  const client = {
    query: async (sql: string, values?: unknown[]) => {
      calls.push(sql);
      if (sql.includes("insert into settings")) settingsWrites.push(values ?? []);
      if (sql.includes("insert into settings") && values?.[2]) startedAt = JSON.parse(values[2] as string).syncStartedAt ?? startedAt;
      if (sql === "select value from settings where key = 'sync'") return { rows: [{ value: { syncStartedAt: startedAt } }] };
      if (sql === "select version from schema_migrations") return { rows: MIGRATIONS.map(({ version }) => ({ version })) };
      if (sql.includes("count(*)::int")) return { rows: [{ n: 1 }] };
      if (sql.startsWith("select id, competition, season from fixtures")) return { rows: [{ id: "espn-guardado", competition: "uefa.champions", season: storedSeason }] };
      return { rows: [] };
    },
    release: () => {},
  };
  const connection = mock.method(Pool.prototype, "connect", (async () => client) as never);
  try {
    const { applyFixtures } = await import("./db-postgres");
    const fixture = { id: "espn-nuevo", competition: "uefa.champions" } as Fixture;
    await assert.rejects(applyFixtures([fixture], "espn", 2026), /falta espn-guardado/);
    const begin = calls.lastIndexOf("begin");
    const lock = calls.findIndex((sql, i) => i > begin && sql.startsWith("lock table fixtures"));
    const read = calls.findIndex((sql, i) => i > begin && sql.startsWith("select id, competition, season from fixtures"));
    assert.ok(begin >= 0 && lock > begin && read > lock);
    assert.ok(calls.includes("rollback"));
    assert.equal(calls.some((sql) => sql.startsWith("insert into fixtures")), false);
    assert.equal(calls.some((sql) => sql.startsWith("delete from fixtures")), false);
    storedSeason = null;
    await assert.rejects(applyFixtures([fixture], "espn", 2027), /falta espn-guardado/);
    await assert.rejects(applyFixtures([fixture], "espn"), /falta espn-guardado/);
    const existing = { ...fixture, id: "espn-guardado" };
    await applyFixtures([existing], "espn", 2026);
    assert.deepEqual(settingsWrites.at(-1), ["espn", '{"uefa.champions":2026}', '{}']);
    await assert.rejects(applyFixtures([{ ...existing, competition: "esp.1" }], "espn"), /incompatible/);
    storedSeason = 2026;
    await applyFixtures([fixture], "espn", 2027);
    await applyFixtures([fixture], "espn", 2027, 200);
    const beforeStale = calls.length;
    await assert.rejects(applyFixtures([fixture], "espn", 2027, 100), /obsoleta/);
    assert.ok(calls.slice(beforeStale).includes("rollback"));
    assert.equal(calls.slice(beforeStale).some(sql => sql.startsWith("insert into fixtures")), false);
    await assert.rejects(applyFixtures([fixture], "espn", 2027, 200), /obsoleta/);
    await applyFixtures([fixture], "espn", 2027, 201);
    assert.ok(calls.some((sql) => sql.startsWith("insert into fixtures")));
    assert.equal(calls.some((sql) => sql.startsWith("delete from fixtures")), false);
    assert.equal(calls.at(-1), "commit");
  } finally {
    connection.mock.restore();
  }
});

test("Postgres consulta pronósticos y fixtures con el mismo filtro de temporada", async () => {
  const calls: { sql: string; values: unknown[] }[] = [];
  const query = mock.method(Pool.prototype, "query", (async (sql: string, values: unknown[]) => {
    calls.push({ sql, values });
    return { rows: [] };
  }) as never);
  try {
    const db = await import("./db-postgres");
    const group = "c73a469b-46f5-4ec1-a3f0-222222222222";
    await db.getFixtures();
    await db.getFixtures(2026);
    await db.getPredictions(group);
    await db.getPredictions(group, null);
    assert.deepEqual(calls.map(c => c.values), [[false, null], [true, 2026], [group, false, null], [group, true, null]]);
    for (const call of calls) {
      assert.match(call.sql, /activeSeasons/);
      assert.match(call.sql, /season is not distinct from/);
    }
    await db.getPredictions("no-uuid");
    assert.equal(calls.length, 4);
  } finally {
    query.mock.restore();
  }
});

test("Postgres joinGroup bloquea fichas con Google ante acceso anónimo o colisión 23505", async () => {
  const existingRow = {
    id: "m-1",
    account_id: "a-1",
    group_id: "c73a469b-46f5-4ec1-a3f0-111111111111",
    name: "Sergio",
    joined_at: new Date("2026-01-01T00:00:00Z"),
    google_sub: "sub-owner",
    email: "owner@example.com",
    avatar: null,
  };
  let simulateRace = false;
  let lookupCount = 0;

  const query = mock.method(Pool.prototype, "query", (async (sql: string) => {
    if (sql.includes("from groups where slug = $1")) {
      return {
        rows: [{
          id: existingRow.group_id,
          slug: "mi-porra",
          name: "Mi Porra",
          competition: "uefa.champions",
          competitions: ["uefa.champions"],
          owner_id: null,
          created_at: new Date("2026-01-01T00:00:00Z"),
        }],
      };
    }
    return { rows: [] };
  }) as never);

  const client = {
    query: async (sql: string) => {
      if (sql === "select version from schema_migrations") return { rows: MIGRATIONS.map(({ version }) => ({ version })) };
      if (sql.includes("count(*)::int")) return { rows: [{ n: 1 }] };
      if (sql.includes("insert into accounts default values")) return { rows: [{ id: "a-anon" }] };
      if (sql.includes("insert into accounts (google_sub")) return { rows: [{ id: "a-other" }] };
      if (sql.includes("m.group_id = $1 and m.account_id = $2")) return { rows: [] };
      if (sql.includes("m.group_id = $1 and a.google_sub = $2")) return { rows: [] };
      if (sql.includes("lower(m.name) = lower($2)")) {
        lookupCount++;
        if (simulateRace && lookupCount === 1) return { rows: [] };
        return { rows: [existingRow] };
      }
      if (sql.includes("insert into memberships")) {
        throw Object.assign(new Error("duplicate key"), { code: "23505" });
      }
      return { rows: [] };
    },
    release: () => {},
  };
  const connection = mock.method(Pool.prototype, "connect", (async () => client) as never);

  try {
    const db = await import("./db-postgres");

    const anonBlocked = await db.joinGroup("mi-porra", "Sergio", null);
    assert.deepEqual(anonBlocked, { error: "Ese nombre está vinculado a una cuenta de Google. Entra con Google." });

    simulateRace = true;
    lookupCount = 0;
    const raceAnon = await db.joinGroup("mi-porra", "Sergio", null);
    assert.deepEqual(raceAnon, { error: "Ese nombre está vinculado a una cuenta de Google. Entra con Google." });

    lookupCount = 0;
    const raceOtherGoogle = await db.joinGroup("mi-porra", "Sergio", {
      sub: "sub-other",
      email: "other@example.com",
      name: "Otro",
      picture: null,
    });
    assert.deepEqual(raceOtherGoogle, { error: "Ese nombre está vinculado a otra cuenta de Google." });
  } finally {
    connection.mock.restore();
    query.mock.restore();
  }
});
