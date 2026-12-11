import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Fixture } from "./types";

test("las suscripciones y pronósticos concurrentes no se pisan en el mismo proceso", async () => {
  const dbPath = path.join(process.env.LOCALAPPDATA ?? os.tmpdir(), `porra-test-${randomUUID()}.json`);
  const previousPath = process.env.PORRA_DB_PATH;
  process.env.PORRA_DB_PATH = dbPath;
  try {
    const db = await import("./db-json");
    await Promise.all([
      db.getPushSubscriptions(),
      db.savePushSubscription("https://example.org/push", "key", "auth", null),
      db.upsertPrediction({ groupId: "group", playerId: "player", fixtureId: "fixture", home: 2, away: 1 }),
    ]);
    assert.equal((await db.getPushSubscriptions())[0]?.endpoint, "https://example.org/push");
    const stored = JSON.parse(await fs.readFile(dbPath, "utf8"));
    assert.equal(stored.predictions.find((p: { fixtureId: string }) => p.fixtureId === "fixture")?.home, 2);

    const old = { id: "espn-old", competition: "uefa.champions", kickoff: "2030-01-01T00:00:00Z" } as Fixture;
    const next = { ...old, id: "espn-next" };
    stored.fixtures = [old];
    stored.predictions = [{ groupId: "g", playerId: "p", fixtureId: old.id, home: 1, away: 0, updatedAt: "2026-01-01T00:00:00Z" }];
    delete stored.championsSeason;
    await fs.writeFile(dbPath, JSON.stringify(stored));
    const before = await fs.readFile(dbPath, "utf8");
    await assert.rejects(db.applyFixtures([next], "espn", 2027), /falta espn-old/);
    await assert.rejects(db.applyFixtures([next], "espn"), /falta espn-old/);
    assert.equal(await fs.readFile(dbPath, "utf8"), before);
    // Reconciliación mediante ESPN: todos los IDs antiguos siguen presentes.
    await db.applyFixtures([old], "espn", 2026);
    let reconciled = JSON.parse(await fs.readFile(dbPath, "utf8"));
    assert.equal(reconciled.activeSeasons["uefa.champions"], 2026);
    assert.equal(reconciled.predictions.length, 1);
    await assert.rejects(db.applyFixtures([old], "espn"), /incompatible/);
    await db.applyFixtures([next], "espn", 2027);
    reconciled = JSON.parse(await fs.readFile(dbPath, "utf8"));
    assert.equal(reconciled.activeSeasons["uefa.champions"], 2027);
    assert.equal(reconciled.predictions.length, 1);
    assert.deepEqual((await db.getFixtures()).map(f => f.id), [next.id]);
    assert.deepEqual((await db.getFixtures(2026)).map(f => f.id), [old.id]);
    assert.equal((await db.getPredictions("g")).length, 0);
    assert.equal((await db.getPredictions("g", 2026)).length, 1);
    await db.applyFixtures([{ ...next, homeScore: 2 }], "espn", 2027, 200);
    const newer = await fs.readFile(dbPath, "utf8");
    await assert.rejects(db.applyFixtures([{ ...next, homeScore: 1 }], "espn", 2027, 100), /obsoleta/);
    await assert.rejects(db.applyFixtures([next], "espn", 2027, 200), /obsoleta/);
    assert.equal(await fs.readFile(dbPath, "utf8"), newer);
    await db.applyFixtures([next], "espn", 2027, 201);
  } finally {
    await fs.unlink(dbPath);
    if (previousPath === undefined) delete process.env.PORRA_DB_PATH;
    else process.env.PORRA_DB_PATH = previousPath;
  }
});

test("joinGroup protege las fichas vinculadas a Google frente a accesos anónimos o de otra cuenta", async () => {
  const dbPath = path.join(process.env.LOCALAPPDATA ?? os.tmpdir(), `porra-join-${randomUUID()}.json`);
  const previousPath = process.env.PORRA_DB_PATH;
  process.env.PORRA_DB_PATH = dbPath;
  try {
    const db = await import("./db-json");
    const owner = { sub: "sub-owner", email: "owner@example.com", name: "Sergio", picture: null };
    const other = { sub: "sub-other", email: "other@example.com", name: "Otro", picture: null };
    const { group, player } = await db.createGroup("Mi Porra", "Sergio", owner);

    const anonAttempt = await db.joinGroup(group.slug, "sergio", null);
    assert.deepEqual(anonAttempt, { error: "Ese nombre está vinculado a una cuenta de Google. Entra con Google." });

    const otherAttempt = await db.joinGroup(group.slug, "Sergio", other);
    assert.deepEqual(otherAttempt, { error: "Ese nombre está vinculado a otra cuenta de Google." });

    const ownerReturn = await db.joinGroup(group.slug, "Sergio", owner);
    assert.ok("player" in ownerReturn);
    assert.equal(ownerReturn.player.id, player.id);

    const anonCreated = await db.joinGroup(group.slug, "Invitado", null);
    assert.ok("player" in anonCreated);
    const linked = await db.joinGroup(group.slug, "invitado", other);
    assert.ok("player" in linked);
    assert.equal(linked.player.id, anonCreated.player.id);
    assert.equal(linked.player.googleSub, other.sub);

    const postLinkAnon = await db.joinGroup(group.slug, "Invitado", null);
    assert.deepEqual(postLinkAnon, { error: "Ese nombre está vinculado a una cuenta de Google. Entra con Google." });
  } finally {
    await fs.unlink(dbPath).catch(() => {});
    if (previousPath === undefined) delete process.env.PORRA_DB_PATH;
    else process.env.PORRA_DB_PATH = previousPath;
  }
});
