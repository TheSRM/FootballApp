import { promises as fs } from "node:fs";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type {
  Account,
  Db,
  DataSource,
  Fixture,
  Group,
  Membership,
  Player,
  Prediction,
  Session,
} from "./types";
import { googleMismatchError, type GoogleIdentity } from "./google";
import { fallbackDb } from "./fallback";
import { makeSlug } from "./slugs";
import { classifyLegacy, validateFixtures, type LegacySeason } from "./fixture-safety";

/**
 * Backend por defecto: un JSON local. Suficiente para una porra entre amigos y
 * cero configuración. Si existe DATABASE_URL, `db.ts` usa Postgres en su lugar.
 *
 * Guarda el mismo modelo que las tablas de Postgres: cuentas, fichas, sesiones,
 * grupos, partidos y pronósticos.
 */
const DB_PATH =
  process.env.PORRA_DB_PATH ?? path.join(process.cwd(), "data", "db.json");

// Las escrituras se serializan para no pisarnos entre peticiones.
let queue: Promise<unknown> = Promise.resolve();
let initialization: Promise<void> | undefined;

function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const locked = async () => {
    await fs.mkdir(path.dirname(DB_PATH), { recursive: true });
    const lockPath = `${DB_PATH}.lock`;
    const deadline = Date.now() + 30000;
    for (;;) {
      try {
        await fs.mkdir(lockPath);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (Date.now() >= deadline) {
          throw new Error(`Tiempo de espera agotado para el bloqueo JSON ${lockPath}. Comprueba que ningún escritor siga activo antes de retirar manualmente el directorio de bloqueo.`);
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    try { return await fn(); } finally { await fs.rmdir(lockPath); }
  };
  const run = queue.then(locked, locked);
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function write(db: Db) {
  await fs.mkdir(path.dirname(DB_PATH), { recursive: true });
  const tmp = `${DB_PATH}.${process.pid}.${randomUUID()}.tmp`;
  await fs.writeFile(/* turbopackIgnore: true */ tmp, JSON.stringify(db, null, 2), "utf8");
  await fs.rename(/* turbopackIgnore: true */ tmp, DB_PATH);
}

async function initialize(): Promise<void> {
  await fs.mkdir(path.dirname(DB_PATH), { recursive: true });
  const tmp = `${DB_PATH}.${process.pid}.${randomUUID()}.tmp`;
  await fs.writeFile(/* turbopackIgnore: true */ tmp, JSON.stringify(fallbackDb(), null, 2), { encoding: "utf8", flag: "wx" });
  try {
    await fs.link(/* turbopackIgnore: true */ tmp, DB_PATH);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    await fs.unlink(/* turbopackIgnore: true */ tmp);
  }
}

/** Ficha antigua: el token vivía dentro de la propia ficha. */
type LegacyPlayer = {
  id: string;
  groupId: string;
  name: string;
  token: string;
  joinedAt: string;
  googleSub?: string | null;
  email?: string | null;
  avatar?: string | null;
};

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Traduce un fichero del modelo anterior sin perder fichas ni sesiones. */
function migrateLegacy(db: Db & { players?: LegacyPlayer[] }) {
  if (!Array.isArray(db.players)) return db;

  db.accounts ??= [];
  db.memberships ??= [];
  db.sessions ??= [];

  const players = [...db.players].sort((a, b) => a.joinedAt.localeCompare(b.joinedAt));
  for (const player of players) {
    let account = player.googleSub
      ? db.accounts.find((a) => a.googleSub === player.googleSub)
      : undefined;
    if (!account) {
      account = {
        id: player.id,
        googleSub: player.googleSub ?? null,
        email: player.email ?? null,
        avatar: player.avatar ?? null,
        createdAt: player.joinedAt,
      };
      db.accounts.push(account);
    }

    db.memberships.push({
      id: player.id,
      accountId: account.id,
      groupId: player.groupId,
      name: player.name,
      joinedAt: player.joinedAt,
    });

    db.sessions.push({
      id: player.id,
      membershipId: player.id,
      tokenHash: sha256(player.token),
      createdAt: player.joinedAt,
      lastSeenAt: player.joinedAt,
      expiresAt: new Date(Date.parse(player.joinedAt) + 365 * 864e5).toISOString(),
    });
  }

  delete db.players;
  return db;
}

async function read(): Promise<Db> {
  try {
    // `.replace` quita el BOM si alguien edita el JSON desde Windows.
    const raw = (await fs.readFile(/* turbopackIgnore: true */ DB_PATH, "utf8")).replace(
      /^\uFEFF/,
      "",
    );
    // El JSON antiguo tenía otra forma; `migrateLegacy` lo adapta al vuelo.
    const db = migrateLegacy(JSON.parse(raw) as Db & { players?: LegacyPlayer[] });
    // Compatibilidad con ficheros creados por versiones anteriores.
    db.accounts ??= [];
    db.memberships ??= [];
    db.sessions ??= [];
    db.lastSync ??= null;
    db.source ??= db.fixtures?.some((f) => f.id.startsWith("espn-")) ? "espn" : "fallback";
    // El identificador del grupo se llamaba `code` antes de compartir por enlace.
    db.groups = (db.groups ?? []).map((group) => {
      const legacy = group as Group & { code?: string };
      return { ...group, slug: group.slug ?? legacy.code ?? "" };
    });
    // Los partidos guardados antes del marcador en directo no traen reloj.
    db.fixtures = (db.fixtures ?? []).map((fixture) => ({
      ...fixture,
      competition: fixture.competition ?? "uefa.champions",
      leg: fixture.leg === 1 || fixture.leg === 2 ? fixture.leg : null,
      liveClock: fixture.liveClock ?? null,
      livePhase: fixture.livePhase ?? null,
    }));
    db.groups = (db.groups ?? []).map((group: Group & { competition?: string }) => ({
      ...group,
      competitions: group.competitions ?? (group.competition ? [group.competition] : ["uefa.champions"]),
      ownerId: group.ownerId ?? null,
    }));
    return db;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      initialization ??= initialize().finally(() => {
        initialization = undefined;
      });
      await initialization;
      return read();
    }
    throw error;
  }
}

/* --- Vistas --------------------------------------------------------------- */

function toPlayer(db: Db, membership: Membership): Player {
  const account = db.accounts.find((a) => a.id === membership.accountId);
  return {
    ...membership,
    googleSub: account?.googleSub ?? null,
    email: account?.email ?? null,
    avatar: account?.avatar ?? null,
  };
}

function findMembership(db: Db, id: string): Membership | null {
  return db.memberships.find((m) => m.id === id) ?? null;
}

/* --- Grupos y personas ---------------------------------------------------- */

export async function getGroupBySlug(slug: string): Promise<Group | null> {
  const db = await read();
  return db.groups.find((g) => g.slug === slug) ?? null;
}

export async function getGroupById(id: string): Promise<Group | null> {
  const db = await read();
  return db.groups.find((g) => g.id === id) ?? null;
}

export async function getFixtures(season?: number | null): Promise<Fixture[]> {
  const db = await read();
  return db.fixtures.filter((f) => season === undefined
    ? (f.season ?? null) === (db.activeSeasons?.[f.competition] ?? null)
    : (f.season ?? null) === season).sort(
    (a, b) => Date.parse(a.kickoff) - Date.parse(b.kickoff),
  );
}

export async function getSyncMeta(): Promise<{
  lastSync: string | null;
  source: DataSource;
  fixtures: number;
}> {
  const db = await read();
  return { lastSync: db.lastSync, source: db.source, fixtures: db.fixtures.length };
}

export async function getPlayers(groupId: string): Promise<Player[]> {
  const db = await read();
  return db.memberships
    .filter((m) => m.groupId === groupId)
    .sort((a, b) => a.joinedAt.localeCompare(b.joinedAt))
    .map((m) => toPlayer(db, m));
}

export async function getPredictions(groupId: string, season?: number | null): Promise<Prediction[]> {
  const db = await read();
  const ids = new Set(db.fixtures.filter((f) => season === undefined
    ? (f.season ?? null) === (db.activeSeasons?.[f.competition] ?? null)
    : (f.season ?? null) === season).map((f) => f.id));
  return db.predictions.filter((p) => p.groupId === groupId && ids.has(p.fixtureId));
}

export async function getPlayer(id: string): Promise<Player | null> {
  const db = await read();
  const membership = findMembership(db, id);
  return membership ? toPlayer(db, membership) : null;
}

export async function findPlayersByGoogleSub(sub: string): Promise<Player[]> {
  const db = await read();
  return db.memberships
    .filter((m) => db.accounts.find((a) => a.id === m.accountId)?.googleSub === sub)
    .sort((a, b) => b.joinedAt.localeCompare(a.joinedAt))
    .map((m) => toPlayer(db, m));
}

function identityFields(identity: GoogleIdentity) {
  return { googleSub: identity.sub, email: identity.email, avatar: identity.picture };
}

function accountForIdentity(db: Db, identity: GoogleIdentity): Account {
  const existing = db.accounts.find((a) => a.googleSub === identity.sub);
  if (existing) {
    existing.email = identity.email;
    existing.avatar = identity.picture;
    return existing;
  }
  const account: Account = {
    id: randomUUID(),
    ...identityFields(identity),
    createdAt: new Date().toISOString(),
  };
  db.accounts.push(account);
  return account;
}

/** Une la cuenta `from` en `to` sin perder fichas ni pronósticos. */
function mergeAccounts(db: Db, from: string, to: string) {
  for (const membership of db.memberships.filter((m) => m.accountId === from)) {
    const clash = db.memberships.find(
      (b) => b.accountId === to && b.groupId === membership.groupId,
    );

    if (!clash) {
      membership.accountId = to;
      continue;
    }

    for (const prediction of db.predictions.filter((p) => p.playerId === membership.id)) {
      const taken = db.predictions.some(
        (p) => p.playerId === clash.id && p.fixtureId === prediction.fixtureId,
      );
      if (!taken) {
        prediction.playerId = clash.id;
        prediction.groupId = clash.groupId;
      }
    }

    db.predictions = db.predictions.filter((p) => p.playerId !== membership.id);
    db.sessions = db.sessions.filter((s) => s.membershipId !== membership.id);
    db.memberships = db.memberships.filter((m) => m.id !== membership.id);
  }

  db.accounts = db.accounts.filter((a) => a.id !== from);
}

function attachIdentity(db: Db, accountId: string, identity: GoogleIdentity) {
  const existing = db.accounts.find((a) => a.googleSub === identity.sub);

  if (!existing) {
    const account = db.accounts.find((a) => a.id === accountId);
    if (account) Object.assign(account, identityFields(identity));
    return;
  }

  if (existing.id !== accountId) mergeAccounts(db, accountId, existing.id);
  const target = db.accounts.find((a) => a.id === existing.id);
  if (target) {
    target.email = identity.email;
    target.avatar = identity.picture;
  }
}

export async function createGroup(
  groupName: string,
  playerName: string,
  identity?: GoogleIdentity | null,
  competitions: string[] = ["uefa.champions"],
): Promise<{ group: Group; player: Player }> {
  return withLock(async () => {
    const db = await read();

    let slug = makeSlug();
    while (db.groups.some((g) => g.slug === slug)) slug = makeSlug();

    const group: Group = {
      id: randomUUID(),
      slug,
      name: groupName,
      competitions,
      ownerId: null, // se actualiza después
      createdAt: new Date().toISOString(),
    };

    const account: Account = identity
      ? accountForIdentity(db, identity)
      : {
          id: randomUUID(),
          googleSub: null,
          email: null,
          avatar: null,
          createdAt: new Date().toISOString(),
        };
    if (!identity) db.accounts.push(account);

    const membership: Membership = {
      id: randomUUID(),
      accountId: account.id,
      groupId: group.id,
      name: playerName,
      joinedAt: new Date().toISOString(),
    };

    group.ownerId = membership.id;
    db.groups.push(group);
    db.memberships.push(membership);
    await write(db);
    return { group, player: toPlayer(db, membership) };
  });
}

export async function joinGroup(
  slug: string,
  playerName: string,
  identity?: GoogleIdentity | null,
): Promise<{ group: Group; player: Player } | { error: string }> {
  return withLock(async () => {
    const db = await read();
    const group = db.groups.find((g) => g.slug === slug);
    if (!group) return { error: "No existe ningún grupo con ese enlace." };

    const account = identity ? accountForIdentity(db, identity) : null;

    // Si ya jugaba aquí con esta cuenta, recupera su ficha.
    if (account) {
      const mine = db.memberships.find(
        (m) => m.groupId === group.id && m.accountId === account.id,
      );
      if (mine) {
        await write(db);
        return { group, player: toPlayer(db, mine) };
      }
    }

    // Si el nombre ya existe, devolvemos esa ficha (protegida si ya tiene Google).
    const existing = db.memberships.find(
      (m) =>
        m.groupId === group.id &&
        m.name.toLowerCase() === playerName.toLowerCase(),
    );
    if (existing) {
      const owner = db.accounts.find((a) => a.id === existing.accountId);
      const mismatch = googleMismatchError(owner?.googleSub, identity);
      if (mismatch) return { error: mismatch };
      if (identity && !owner?.googleSub) {
        attachIdentity(db, existing.accountId, identity);
      }
      if (identity) await write(db);
      return { group, player: toPlayer(db, existing) };
    }

    const owner =
      account ??
      ({
        id: randomUUID(),
        googleSub: null,
        email: null,
        avatar: null,
        createdAt: new Date().toISOString(),
      } satisfies Account);
    if (!account) db.accounts.push(owner);

    const membership: Membership = {
      id: randomUUID(),
      accountId: owner.id,
      groupId: group.id,
      name: playerName,
      joinedAt: new Date().toISOString(),
    };
    db.memberships.push(membership);
    await write(db);
    return { group, player: toPlayer(db, membership) };
  });
}

export async function linkGoogle(
  playerId: string,
  identity: GoogleIdentity,
): Promise<Player | null> {
  return withLock(async () => {
    const db = await read();
    const membership = findMembership(db, playerId);
    if (!membership) return null;
    attachIdentity(db, membership.accountId, identity);
    await write(db);
    const updated = findMembership(db, playerId);
    return updated ? toPlayer(db, updated) : null;
  });
}

/* --- Sesiones ------------------------------------------------------------- */

export async function createSession(
  membershipId: string,
): Promise<{ id: string; token: string } | null> {
  return withLock(async () => {
    const db = await read();
    if (!findMembership(db, membershipId)) return null;

    const token = randomBytes(32).toString("base64url");
    const now = new Date();
    const session: Session = {
      id: randomUUID(),
      membershipId,
      tokenHash: sha256(token),
      createdAt: now.toISOString(),
      lastSeenAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 365 * 864e5).toISOString(),
    };
    db.sessions.push(session);
    await write(db);
    return { id: session.id, token };
  });
}

export async function getSessionPlayer(
  sessionId: string,
  token: string,
): Promise<Player | null> {
  if (!token) return null;
  const db = await read();
  const session = db.sessions.find((s) => s.id === sessionId);
  if (!session) return null;
  if (session.tokenHash !== sha256(token)) return null;
  if (Date.parse(session.expiresAt) <= Date.now()) return null;

  const membership = findMembership(db, session.membershipId);
  return membership ? toPlayer(db, membership) : null;
}

export async function deleteSession(sessionId: string): Promise<void> {
  await withLock(async () => {
    const db = await read();
    const before = db.sessions.length;
    db.sessions = db.sessions.filter((s) => s.id !== sessionId);
    if (db.sessions.length !== before) await write(db);
  });
}

/* --- Calendario y pronósticos --------------------------------------------- */

/** Incorpora el calendario sin eliminar partidos ni pronósticos anteriores. */
export async function applyFixtures(
  fixtures: Fixture[],
  source: DataSource,
  season?: number,
  syncStartedAt?: number,
  legacySeasons: LegacySeason[] = [],
): Promise<void> {
  return withLock(async () => {
    const db = await read();
    if (syncStartedAt !== undefined && db.syncStartedAt !== undefined && syncStartedAt <= db.syncStartedAt) {
      throw new Error("Sincronización ESPN obsoleta");
    }
    classifyLegacy(db.fixtures, fixtures, season, legacySeasons);
    validateFixtures(db.fixtures, fixtures, season);
    if (source === "espn" && season !== undefined && fixtures.some((f) => (db.activeSeasons?.[f.competition] ?? season) > season)) {
      throw new Error("No se puede retroceder la temporada activa");
    }
    const incoming = new Map(fixtures.map((f) => [f.id, { ...f, season: season ?? null }]));
    db.fixtures = db.fixtures.map((f) => incoming.get(f.id) ?? f);
    const existing = new Set(db.fixtures.map((f) => f.id));
    db.fixtures.push(...[...incoming.values()].filter((f) => !existing.has(f.id)));
    db.lastSync = new Date().toISOString();
    db.source = source;
    if (syncStartedAt !== undefined) db.syncStartedAt = syncStartedAt;
    if (source === "espn" && season !== undefined) {
      db.activeSeasons ??= {};
      for (const f of fixtures) db.activeSeasons[f.competition] = season;
    }
    await write(db);
  });
}

export async function savePushSubscription(
  endpoint: string,
  p256dh: string,
  auth: string,
  membershipId: string | null,
): Promise<void> {
  await withLock(async () => {
    const db = await read();
    db.pushSubscriptions ??= [];
    const existing = db.pushSubscriptions.find((s) => s.endpoint === endpoint);
    if (existing) {
      existing.p256dh = p256dh;
      existing.auth = auth;
      existing.membershipId = membershipId;
      existing.updatedAt = new Date().toISOString();
    } else {
      db.pushSubscriptions.push({
        endpoint,
        p256dh,
        auth,
        membershipId,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    }
    await write(db);
  });
}

export async function deletePushSubscription(endpoint: string): Promise<void> {
  await withLock(async () => {
    const db = await read();
    db.pushSubscriptions = (db.pushSubscriptions ?? []).filter(
      (s) => s.endpoint !== endpoint,
    );
    await write(db);
  });
}

export async function getPushSubscriptions(): Promise<
  { endpoint: string; p256dh: string; auth: string }[]
> {
  const db = await read();
  return (db.pushSubscriptions ?? []).map((s) => ({
    endpoint: s.endpoint,
    p256dh: s.p256dh,
    auth: s.auth,
  }));
}

export async function upsertPrediction(input: {
  groupId: string;
  playerId: string;
  fixtureId: string;
  home: number;
  away: number;
}): Promise<Prediction> {
  return withLock(async () => {
    const db = await read();
    const existing = db.predictions.find(
      (p) =>
        p.groupId === input.groupId &&
        p.playerId === input.playerId &&
        p.fixtureId === input.fixtureId,
    );

    if (existing) {
      existing.home = input.home;
      existing.away = input.away;
      existing.updatedAt = new Date().toISOString();
      await write(db);
      return existing;
    }

    const prediction: Prediction = {
      groupId: input.groupId,
      playerId: input.playerId,
      fixtureId: input.fixtureId,
      home: input.home,
      away: input.away,
      updatedAt: new Date().toISOString(),
    };
    db.predictions.push(prediction);
    await write(db);
    return prediction;
  });
}
