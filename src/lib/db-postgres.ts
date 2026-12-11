import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { Pool, type PoolClient, type QueryResultRow } from "pg";
import type {
  DataSource,
  Fixture,
  FixtureEvent,
  FixtureStatistics,
  Group,
  LivePhase,
  MatchStatus,
  Player,
  Prediction,
  Stage,
} from "./types";
import { googleMismatchError, type GoogleIdentity } from "./google";
import { fallbackDb } from "./fallback";
import { makeSlug } from "./slugs";
import { MIGRATIONS } from "./migrations";
import { classifyLegacy, validateFixtures, type LegacySeason } from "./fixture-safety";

/**
 * Backend de producción: Postgres. Se activa en cuanto existe DATABASE_URL
 * (Neon, Supabase, RDS...). Las migraciones se aplican solas al arrancar.
 */
let pool: Pool | null = null;

function getPool(): Pool {
  if (!pool) {
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 5,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });
    pool.on("error", (error) => {
      console.error("[db] error de conexión con Postgres:", error.message);
    });
  }
  return pool;
}

let schema: Promise<void> | null = null;

function ensureSchema(): Promise<void> {
  if (!schema) {
    schema = initSchema().catch((error) => {
      schema = null;
      throw error;
    });
  }
  return schema;
}

async function initSchema() {
  const client = await getPool().connect();
  try {
    // Un solo proceso migra a la vez, aunque varias instancias arranquen juntas.
    await client.query("select pg_advisory_lock($1)", [730201]);
    try {
      await client.query(`
        create table if not exists schema_migrations (
          version text primary key,
          applied_at timestamptz not null default now()
        )
      `);

      const { rows } = await client.query<{ version: string }>(
        "select version from schema_migrations",
      );
      const applied = new Set(rows.map((row) => row.version));

      for (const migration of MIGRATIONS) {
        if (applied.has(migration.version)) continue;
        await client.query("begin");
        try {
          await client.query(migration.sql);
          await client.query(
            "insert into schema_migrations (version) values ($1)",
            [migration.version],
          );
          await client.query("commit");
        } catch (error) {
          await client.query("rollback");
          throw error;
        }
      }

      // En el primer arranque (o si ESPN no responde) hay un calendario mínimo
      // para que la app nunca se quede en blanco.
      const count = await client.query<{ n: number }>(
        "select count(*)::int as n from fixtures",
      );
      if (count.rows[0].n === 0) {
        await insertFixtures(client, fallbackDb().fixtures);
      }
    } finally {
      await client.query("select pg_advisory_unlock($1)", [730201]);
    }
  } finally {
    client.release();
  }
}

async function query<T extends QueryResultRow>(
  text: string,
  values: unknown[] = [],
): Promise<T[]> {
  await ensureSchema();
  const result = await getPool().query<T>(text, values);
  return result.rows;
}

/* --- Utilidades ---------------------------------------------------------- */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: string): boolean {
  return UUID.test(value);
}

function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: string }).code === "23505"
  );
}

/* --- Mapeo de filas ------------------------------------------------------ */

type GroupRow = {
  id: string;
  slug: string;
  name: string;
  competition: string;
  competitions: string[];
  owner_id: string | null;
  created_at: Date;
};

type PlayerRow = {
  id: string;
  account_id: string;
  group_id: string;
  name: string;
  joined_at: Date;
  google_sub: string | null;
  email: string | null;
  avatar: string | null;
};

type FixtureRow = {
  id: string;
  season: number | null;
  competition: string;
  matchday: number;
  stage: Stage;
  leg: 1 | 2 | null;
  home: string;
  away: string;
  home_abbr: string | null;
  away_abbr: string | null;
  home_logo: string | null;
  away_logo: string | null;
  kickoff: Date;
  status: MatchStatus;
  home_score: number | null;
  away_score: number | null;
  live_clock: string | null;
  live_phase: LivePhase | null;
  events: FixtureEvent[] | null;
  statistics: FixtureStatistics | null;
};

type PredictionRow = {
  group_id: string;
  membership_id: string;
  fixture_id: string;
  home_goals: number;
  away_goals: number;
  updated_at: Date;
};

const PLAYER_COLUMNS = `
  m.id, m.account_id, m.group_id, m.name, m.joined_at,
  a.google_sub, a.email, a.avatar
`;

const PLAYER_FROM = `
  from memberships m
  join accounts a on a.id = m.account_id
`;

function toGroup(row: GroupRow): Group {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    competitions: row.competitions ?? [row.competition],
    ownerId: row.owner_id ?? null,
    createdAt: row.created_at.toISOString(),
  };
}

function toPlayer(row: PlayerRow): Player {
  return {
    id: row.id,
    accountId: row.account_id,
    groupId: row.group_id,
    name: row.name,
    joinedAt: row.joined_at.toISOString(),
    googleSub: row.google_sub,
    email: row.email,
    avatar: row.avatar,
  };
}

function toFixture(row: FixtureRow): Fixture {
  return {
    id: row.id,
    season: row.season ?? null,
    competition: row.competition,
    matchday: row.matchday,
    stage: row.stage,
    leg: row.leg === 1 || row.leg === 2 ? row.leg : null,
    home: row.home,
    away: row.away,
    homeAbbr: row.home_abbr,
    awayAbbr: row.away_abbr,
    homeLogo: row.home_logo,
    awayLogo: row.away_logo,
    kickoff: row.kickoff.toISOString(),
    status: row.status,
    homeScore: row.home_score,
    awayScore: row.away_score,
    liveClock: row.live_clock,
    livePhase: row.live_phase,
    events: row.events ?? [],
    statistics: row.statistics ?? null,
  };
}

function toPrediction(row: PredictionRow): Prediction {
  return {
    groupId: row.group_id,
    playerId: row.membership_id,
    fixtureId: row.fixture_id,
    home: row.home_goals,
    away: row.away_goals,
    updatedAt: row.updated_at.toISOString(),
  };
}

/* --- Grupos y personas --------------------------------------------------- */

const GROUP_COLUMNS = "id, slug, name, competition, competitions, owner_id, created_at";

export async function getGroupBySlug(slug: string): Promise<Group | null> {
  const rows = await query<GroupRow>(
    `select ${GROUP_COLUMNS} from groups where slug = $1`,
    [slug],
  );
  return rows[0] ? toGroup(rows[0]) : null;
}

export async function getGroupById(id: string): Promise<Group | null> {
  if (!isUuid(id)) return null;
  const rows = await query<GroupRow>(
    `select ${GROUP_COLUMNS} from groups where id = $1`,
    [id],
  );
  return rows[0] ? toGroup(rows[0]) : null;
}

export async function getPlayers(groupId: string): Promise<Player[]> {
  if (!isUuid(groupId)) return [];
  const rows = await query<PlayerRow>(
    `select ${PLAYER_COLUMNS} ${PLAYER_FROM}
      where m.group_id = $1
      order by m.joined_at asc`,
    [groupId],
  );
  return rows.map(toPlayer);
}

export async function getPlayer(id: string): Promise<Player | null> {
  if (!isUuid(id)) return null;
  const rows = await query<PlayerRow>(
    `select ${PLAYER_COLUMNS} ${PLAYER_FROM} where m.id = $1`,
    [id],
  );
  return rows[0] ? toPlayer(rows[0]) : null;
}

export async function findPlayersByGoogleSub(sub: string): Promise<Player[]> {
  const rows = await query<PlayerRow>(
    `select ${PLAYER_COLUMNS} ${PLAYER_FROM}
      where a.google_sub = $1
      order by m.joined_at desc`,
    [sub],
  );
  return rows.map(toPlayer);
}

/** Busca la cuenta de Google, o la crea si es la primera vez. */
async function accountForIdentity(
  client: PoolClient,
  identity: GoogleIdentity,
): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `insert into accounts (google_sub, email, avatar)
     values ($1, $2, $3)
     on conflict (google_sub) where google_sub is not null
     do update set email = excluded.email, avatar = excluded.avatar
     returning id`,
    [identity.sub, identity.email, identity.picture],
  );
  return rows[0].id;
}

async function anonymousAccount(client: PoolClient): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    "insert into accounts default values returning id",
  );
  return rows[0].id;
}

async function selectPlayer(client: PoolClient, id: string): Promise<Player | null> {
  const { rows } = await client.query<PlayerRow>(
    `select ${PLAYER_COLUMNS} ${PLAYER_FROM} where m.id = $1`,
    [id],
  );
  return rows[0] ? toPlayer(rows[0]) : null;
}

/**
 * Une la cuenta `from` en la cuenta `to` (por ejemplo, al vincular Google a una
 * ficha que se creó solo con el nombre). No se pierde nada: las fichas se
 * mueven y, si dos fichas chocan en la misma porra, sus pronósticos pasan a la
 * que se queda antes de descartar la duplicada.
 */
async function mergeAccounts(client: PoolClient, from: string, to: string) {
  await client.query(
    `update memberships m
        set account_id = $2
      where m.account_id = $1
        and not exists (
          select 1 from memberships b
           where b.account_id = $2 and b.group_id = m.group_id
        )`,
    [from, to],
  );

  await client.query(
    `insert into predictions (
       membership_id, fixture_id, home_goals, away_goals, created_at, updated_at
     )
     select b.id, p.fixture_id, p.home_goals, p.away_goals, p.created_at, p.updated_at
       from predictions p
       join memberships m on m.id = p.membership_id and m.account_id = $1
       join memberships b on b.account_id = $2 and b.group_id = m.group_id
     on conflict (membership_id, fixture_id) do nothing`,
    [from, to],
  );

  await client.query(
    `delete from memberships m
      where m.account_id = $1
        and exists (
          select 1 from memberships b
           where b.account_id = $2 and b.group_id = m.group_id
        )`,
    [from, to],
  );

  await client.query("delete from accounts where id = $1", [from]);
}

/** Asigna una identidad de Google a una cuenta que aún era anónima. */
async function attachIdentity(
  client: PoolClient,
  accountId: string,
  identity: GoogleIdentity,
) {
  const { rows } = await client.query<{ id: string }>(
    "select id from accounts where google_sub = $1",
    [identity.sub],
  );

  if (!rows[0]) {
    await client.query(
      "update accounts set google_sub = $2, email = $3, avatar = $4 where id = $1",
      [accountId, identity.sub, identity.email, identity.picture],
    );
    return;
  }

  const target = rows[0].id;
  if (target !== accountId) await mergeAccounts(client, accountId, target);
  await client.query(
    "update accounts set email = $2, avatar = $3 where id = $1",
    [target, identity.email, identity.picture],
  );
}

export async function createGroup(
  groupName: string,
  playerName: string,
  identity?: GoogleIdentity | null,
  competitions: string[] = ["uefa.champions"],
): Promise<{ group: Group; player: Player }> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const slug = makeSlug();
    const taken = await query("select 1 from groups where slug = $1", [slug]);
    if (taken.length > 0) continue;

    const client = await getPool().connect();
    try {
      await client.query("begin");
      const groupRows = await client.query<GroupRow>(
         `insert into groups (id, slug, name, competition, competitions) values ($1, $2, $3, $4, $5)
          returning id, slug, name, competition, competitions, created_at`,
         [randomUUID(), slug, groupName, competitions[0] ?? "uefa.champions", competitions],
      );
      const group = toGroup(groupRows.rows[0]);

      const accountId = identity
        ? await accountForIdentity(client, identity)
        : await anonymousAccount(client);

      const membership = await client.query<{ id: string }>(
        `insert into memberships (account_id, group_id, name)
         values ($1, $2, $3) returning id`,
        [accountId, group.id, playerName],
      );

      await client.query(
        "update groups set owner_id = $1 where id = $2",
        [membership.rows[0].id, group.id],
      );
      group.ownerId = membership.rows[0].id;

      const player = await selectPlayer(client, membership.rows[0].id);
      await client.query("commit");
      if (!player) throw new Error("No se pudo crear la ficha.");
      return { group, player };
    } catch (error) {
      await client.query("rollback");
      if (isUniqueViolation(error)) continue;
      throw error;
    } finally {
      client.release();
    }
  }
  throw new Error("No se pudo crear el grupo. Inténtalo otra vez.");
}

export async function joinGroup(
  slug: string,
  playerName: string,
  identity?: GoogleIdentity | null,
): Promise<{ group: Group; player: Player } | { error: string }> {
  const group = await getGroupBySlug(slug);
  if (!group) return { error: "No existe ningún grupo con ese enlace." };

  const client = await getPool().connect();
  try {
    await client.query("begin");

    const accountId = identity
      ? await accountForIdentity(client, identity)
      : null;

    // Si ya jugaba aquí con esta cuenta, recupera su ficha.
    if (accountId) {
      const mine = await client.query<PlayerRow>(
        `select ${PLAYER_COLUMNS} ${PLAYER_FROM}
          where m.group_id = $1 and m.account_id = $2
          limit 1`,
        [group.id, accountId],
      );
      if (mine.rows[0]) {
        await client.query("commit");
        return { group, player: toPlayer(mine.rows[0]) };
      }
    }

    // Si el nombre ya existe, devolvemos esa ficha: así se recupera el
    // historial cuando se pierde la cookie (otro móvil, navegador limpio...).
    const byName = await client.query<PlayerRow>(
      `select ${PLAYER_COLUMNS} ${PLAYER_FROM}
        where m.group_id = $1 and lower(m.name) = lower($2)
        limit 1`,
      [group.id, playerName],
    );

    if (byName.rows[0]) {
      const row = byName.rows[0];
      const mismatch = googleMismatchError(row.google_sub, identity);
      if (mismatch) {
        await client.query("rollback");
        return { error: mismatch };
      }
      if (identity && !row.google_sub) {
        await attachIdentity(client, row.account_id, identity);
        const player = await selectPlayer(client, row.id);
        await client.query("commit");
        return { group, player: player ?? toPlayer(row) };
      }
      await client.query("commit");
      return { group, player: toPlayer(row) };
    }

    const owner = accountId ?? (await anonymousAccount(client));
    const membership = await client.query<{ id: string }>(
      `insert into memberships (account_id, group_id, name)
       values ($1, $2, $3) returning id`,
      [owner, group.id, playerName],
    );

    const player = await selectPlayer(client, membership.rows[0].id);
    await client.query("commit");
    if (!player) throw new Error("No se pudo crear la ficha.");
    return { group, player };
  } catch (error) {
    await client.query("rollback");
    // Dos personas entrando a la vez con la misma cuenta o el mismo nombre.
    if (isUniqueViolation(error)) {
      if (identity) {
        const mine = await client.query<PlayerRow>(
          `select ${PLAYER_COLUMNS} ${PLAYER_FROM}
            where m.group_id = $1 and a.google_sub = $2
            limit 1`,
          [group.id, identity.sub],
        );
        if (mine.rows[0]) return { group, player: toPlayer(mine.rows[0]) };
      }
      const rows = await client.query<PlayerRow>(
        `select ${PLAYER_COLUMNS} ${PLAYER_FROM}
          where m.group_id = $1 and lower(m.name) = lower($2)
          limit 1`,
        [group.id, playerName],
      );
      if (rows.rows[0]) {
        const row = rows.rows[0];
        const mismatch = googleMismatchError(row.google_sub, identity);
        if (mismatch) return { error: mismatch };
        if (identity && !row.google_sub) {
          await client.query("begin");
          try {
            const locked = await client.query<{ google_sub: string | null }>(
              "select google_sub from accounts where id = $1 for update",
              [row.account_id],
            );
            const freshMismatch = googleMismatchError(locked.rows[0]?.google_sub, identity);
            if (freshMismatch) {
              await client.query("rollback");
              return { error: freshMismatch };
            }
            await attachIdentity(client, row.account_id, identity);
            const player = await selectPlayer(client, row.id);
            await client.query("commit");
            return { group, player: player ?? toPlayer(row) };
          } catch (attachError) {
            await client.query("rollback");
            throw attachError;
          }
        }
        return { group, player: toPlayer(row) };
      }
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function linkGoogle(
  playerId: string,
  identity: GoogleIdentity,
): Promise<Player | null> {
  if (!isUuid(playerId)) return null;

  const client = await getPool().connect();
  try {
    await client.query("begin");
    const { rows } = await client.query<{ account_id: string }>(
      "select account_id from memberships where id = $1",
      [playerId],
    );
    if (!rows[0]) {
      await client.query("rollback");
      return null;
    }

    await attachIdentity(client, rows[0].account_id, identity);
    const player = await selectPlayer(client, playerId);
    await client.query("commit");
    return player;
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

/* --- Sesiones ------------------------------------------------------------ */

export async function createSession(
  membershipId: string,
): Promise<{ id: string; token: string } | null> {
  if (!isUuid(membershipId)) return null;
  const token = randomBytes(32).toString("base64url");
  const rows = await query<{ id: string }>(
    `insert into sessions (membership_id, token_hash, expires_at)
     values ($1, $2, now() + interval '365 days')
     returning id`,
    [membershipId, hashToken(token)],
  );
  return rows[0] ? { id: rows[0].id, token } : null;
}

/** Devuelve la ficha dueña de la sesión, solo si el token coincide. */
export async function getSessionPlayer(
  sessionId: string,
  token: string,
): Promise<Player | null> {
  if (!isUuid(sessionId) || !token) return null;

  const rows = await query<
    PlayerRow & { token_hash: string; expires_at: Date; last_seen_at: Date }
  >(
    `select ${PLAYER_COLUMNS}, s.token_hash, s.expires_at, s.last_seen_at
       from sessions s
       join memberships m on m.id = s.membership_id
       join accounts a on a.id = m.account_id
      where s.id = $1`,
    [sessionId],
  );

  const row = rows[0];
  if (!row) return null;

  const expected = Buffer.from(row.token_hash, "hex");
  const actual = Buffer.from(hashToken(token), "hex");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return null;
  }

  if (row.expires_at.getTime() <= Date.now()) {
    await query("delete from sessions where id = $1", [sessionId]);
    return null;
  }

  // No hace falta escribir en cada visita: basta con una marca por hora.
  if (Date.now() - row.last_seen_at.getTime() > 60 * 60 * 1000) {
    void query("update sessions set last_seen_at = now() where id = $1", [
      sessionId,
    ]).catch(() => undefined);
  }

  return toPlayer(row);
}

export async function deleteSession(sessionId: string): Promise<void> {
  if (!isUuid(sessionId)) return;
  await query("delete from sessions where id = $1", [sessionId]);
}

/* --- Calendario y pronósticos -------------------------------------------- */

export async function getFixtures(season?: number | null): Promise<Fixture[]> {
  const rows = await query<FixtureRow>(
    `select f.* from fixtures f left join settings s on s.key = 'sync'
      where f.season is not distinct from case when $1::boolean then $2::int
        else (s.value->'activeSeasons'->>f.competition)::int end order by f.kickoff asc`,
    [season !== undefined, season ?? null],
  );
  return rows.map(toFixture);
}

export async function savePushSubscription(
  endpoint: string,
  p256dh: string,
  auth: string,
  membershipId: string | null,
): Promise<void> {
  await ensureSchema();
  await query(
    `insert into push_subscriptions (endpoint, p256dh, auth, membership_id, updated_at)
     values ($1, $2, $3, $4, now())
     on conflict (endpoint) do update set
       p256dh = excluded.p256dh,
       auth = excluded.auth,
       membership_id = excluded.membership_id,
       updated_at = now()`,
    [endpoint, p256dh, auth, membershipId],
  );
}

export async function deletePushSubscription(endpoint: string): Promise<void> {
  await ensureSchema();
  await query("delete from push_subscriptions where endpoint = $1", [endpoint]);
}

export async function getPushSubscriptions(): Promise<
  { endpoint: string; p256dh: string; auth: string }[]
> {
  await ensureSchema();
  const rows = await query<{
    endpoint: string;
    p256dh: string;
    auth: string;
  }>("select endpoint, p256dh, auth from push_subscriptions");
  return rows;
}

export async function getSyncMeta(): Promise<{
  lastSync: string | null;
  source: DataSource;
  fixtures: number;
}> {
  const [setting] = await query<{
    value: { lastSync?: string | null; source?: DataSource };
  }>("select value from settings where key = 'sync'");
  const [count] = await query<{ n: number }>(
    "select count(*)::int as n from fixtures",
  );
  return {
    lastSync: setting?.value?.lastSync ?? null,
    source: setting?.value?.source ?? "fallback",
    fixtures: count?.n ?? 0,
  };
}

export async function getPredictions(groupId: string, season?: number | null): Promise<Prediction[]> {
  if (!isUuid(groupId)) return [];
  const rows = await query<PredictionRow>(
    `select m.group_id, p.membership_id, p.fixture_id,
            p.home_goals, p.away_goals, p.updated_at
       from predictions p
       join memberships m on m.id = p.membership_id
       join fixtures f on f.id = p.fixture_id
       left join settings s on s.key = 'sync'
      where m.group_id = $1 and f.season is not distinct from
        case when $2::boolean then $3::int else (s.value->'activeSeasons'->>f.competition)::int end`,
    [groupId, season !== undefined, season ?? null],
  );
  return rows.map(toPrediction);
}

export async function applyFixtures(
  fixtures: Fixture[],
  source: DataSource,
  season?: number,
  syncStartedAt?: number,
  legacySeasons: LegacySeason[] = [],
): Promise<void> {
  await ensureSchema();
  const client = await getPool().connect();
  try {
    await client.query("begin");
    // Serializa también instancias distintas y escritores de fixtures durante la comprobación.
    await client.query("lock table fixtures in share row exclusive mode");
    const settings = await client.query<{ value: { activeSeasons?: Record<string, number>; syncStartedAt?: number } }>(
      "select value from settings where key = 'sync'",
    );
    const previousStart = settings.rows[0]?.value?.syncStartedAt;
    if (syncStartedAt !== undefined && previousStart !== undefined && syncStartedAt <= previousStart) {
      throw new Error("Sincronización ESPN obsoleta");
    }
    const existing = await client.query<{ id: string; competition: string; season: number | null }>(
      "select id, competition, season from fixtures",
    );
    classifyLegacy(existing.rows, fixtures, season, legacySeasons);
    validateFixtures(existing.rows, fixtures, season);
    if (source === "espn" && season !== undefined && fixtures.some((f) => (settings.rows[0]?.value?.activeSeasons?.[f.competition] ?? season) > season)) {
      throw new Error("No se puede retroceder la temporada activa");
    }
    for (const item of legacySeasons) {
      await client.query("update fixtures set season = $1 where id = $2 and season is null", [item.season, item.id]);
    }
    await insertFixtures(client, fixtures.map((f) => ({ ...f, season: season ?? null })));
    const active = source === "espn" && season !== undefined
      ? Object.fromEntries(fixtures.map((f) => [f.competition, season])) : {};
    await client.query(
      `insert into settings (key, value, updated_at)
       values ('sync', jsonb_build_object('lastSync', now(), 'source', $1::text, 'activeSeasons', $2::jsonb) || $3::jsonb, now())
       on conflict (key) do update
         set value = coalesce(settings.value, '{}'::jsonb) || excluded.value ||
           jsonb_build_object('activeSeasons', coalesce(settings.value->'activeSeasons', '{}'::jsonb) || $2::jsonb), updated_at = excluded.updated_at`,
      [source, JSON.stringify(active), JSON.stringify(syncStartedAt === undefined ? {} : { syncStartedAt })],
    );
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

async function insertFixtures(client: PoolClient, fixtures: Fixture[]) {
  if (fixtures.length === 0) return;

  const values: unknown[] = [];
  const tuples = fixtures.map((fixture, index) => {
     const base = index * 20;
    const param = (offset: number) => `$${base + offset}`;
    values.push(
      fixture.id,
      fixture.competition,
      fixture.matchday,
      fixture.stage,
      fixture.leg,
      fixture.home,
      fixture.away,
      fixture.homeAbbr,
      fixture.awayAbbr,
      fixture.homeLogo,
      fixture.awayLogo,
      fixture.kickoff,
      fixture.status,
      fixture.homeScore,
      fixture.awayScore,
      fixture.liveClock,
      fixture.livePhase,
      JSON.stringify(fixture.events ?? []),
      JSON.stringify(fixture.statistics ?? null),
      fixture.season ?? null,
    );
     return `(${Array.from({ length: 17 }, (_, i) => param(i + 1)).join(", ")}, ${param(18)}::jsonb, ${param(19)}::jsonb, ${param(20)})`;
  });

  await client.query(
    `insert into fixtures (
        id, competition, matchday, stage, leg, home, away,
       home_abbr, away_abbr, home_logo, away_logo,
       kickoff, status, home_score, away_score,
         live_clock, live_phase, events, statistics, season
     ) values ${tuples.join(", ")}
     on conflict (id) do update set
       competition = excluded.competition,
       matchday = excluded.matchday,
        stage = excluded.stage,
        leg = excluded.leg,
       home = excluded.home,
       away = excluded.away,
       home_abbr = excluded.home_abbr,
       away_abbr = excluded.away_abbr,
       home_logo = excluded.home_logo,
       away_logo = excluded.away_logo,
       kickoff = excluded.kickoff,
       status = excluded.status,
       home_score = excluded.home_score,
       away_score = excluded.away_score,
        live_clock = excluded.live_clock,
        live_phase = excluded.live_phase,
        events = excluded.events,
         statistics = excluded.statistics,
         season = excluded.season,
       updated_at = now()`,
    values,
  );
}

export async function upsertPrediction(input: {
  groupId: string;
  playerId: string;
  fixtureId: string;
  home: number;
  away: number;
}): Promise<Prediction> {
  const rows = await query<{
    membership_id: string;
    fixture_id: string;
    home_goals: number;
    away_goals: number;
    updated_at: Date;
  }>(
    `insert into predictions (membership_id, fixture_id, home_goals, away_goals)
     values ($1, $2, $3, $4)
     on conflict (membership_id, fixture_id) do update set
       home_goals = excluded.home_goals,
       away_goals = excluded.away_goals,
       updated_at = now()
     returning membership_id, fixture_id, home_goals, away_goals, updated_at`,
    [input.playerId, input.fixtureId, input.home, input.away],
  );

  const row = rows[0];
  return {
    groupId: input.groupId,
    playerId: row.membership_id,
    fixtureId: row.fixture_id,
    home: row.home_goals,
    away: row.away_goals,
    updatedAt: row.updated_at.toISOString(),
  };
}
