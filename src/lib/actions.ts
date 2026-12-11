"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import {
  clearPendingIdentity,
  clearSession,
  forgetIdentity,
  getCurrentPlayer,
  readIdentity,
  readPendingIdentity,
  setSession,
  toggleNoSpoilers,
} from "./auth";
import {
  createGroup,
  getFixtures,
  getGroupById,
  getPlayers,
  getPlayer,
  joinGroup,
  upsertPrediction,
} from "./db";
import { syncFixtures } from "./sync";

export type FormState = { error: string } | null;

function cleanName(value: FormDataEntryValue | null, max: number): string {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

export async function createGroupAction(
  _prev: FormState,
  formData: FormData,
): Promise<FormState> {
  const groupName = cleanName(formData.get("groupName"), 40);
  const playerName = cleanName(formData.get("playerName"), 20);
  // Competitions: from checkboxes or single select
  const competitions = formData.getAll("competition").map(String).filter(Boolean);
  if (competitions.length === 0) competitions.push("uefa.champions");

  if (groupName.length < 2) return { error: "Ponle un nombre al grupo (2 letras mínimo)." };
  if (playerName.length < 2) return { error: "¿Cómo te llamas? (2 letras mínimo)." };

  const identity = (await readPendingIdentity()) ?? (await readIdentity());
  const { group, player } = await createGroup(groupName, playerName, identity, competitions);
  await setSession(player);
  await clearPendingIdentity();
  redirect(`/g/${group.slug}`);
}

export async function joinGroupAction(
  _prev: FormState,
  formData: FormData,
): Promise<FormState> {
  const slug = String(formData.get("slug") ?? "");
  const playerName = cleanName(formData.get("playerName"), 20);

  if (playerName.length < 2) return { error: "¿Cómo te llamas? (2 letras mínimo)." };

  const identity = (await readPendingIdentity()) ?? (await readIdentity());
  const result = await joinGroup(slug, playerName, identity);
  if ("error" in result) return { error: result.error };

  await setSession(result.player);
  await clearPendingIdentity();
  redirect(`/g/${result.group.slug}`);
}

/** "No soy yo": descarta la cuenta de Google de este navegador. */
export async function forgetGoogleAction() {
  await clearPendingIdentity();
  await forgetIdentity();
  redirect("/");
}

/** Entra en una porra en la que ya juega esta cuenta (desde «Tus porras»). */
export async function openGroupAction(formData: FormData) {
  const playerId = String(formData.get("playerId") ?? "");
  const identity = await readIdentity();
  const player = playerId ? await getPlayer(playerId) : null;

  // Solo puedes abrir fichas que pertenezcan a tu cuenta de Google.
  if (!identity || !player || player.googleSub !== identity.sub) redirect("/porras");

  await setSession(player);
  const group = await getGroupById(player.groupId);
  redirect(group ? `/g/${group.slug}` : "/porras");
}

export async function saveRetroactivePrediction(
  playerId: string,
  fixtureId: string,
  home: number,
  away: number,
): Promise<SaveResult> {
  const player = await getCurrentPlayer();
  if (!player) return { ok: false, error: "Tu sesión ha caducado. Vuelve a entrar." };

  const group = await getGroupById(player.groupId);
  if (!group) return { ok: false, error: "Grupo no encontrado." };

  const players = await getPlayers(group.id);
  const target = players.find((p) => p.id === playerId);
  if (!target) return { ok: false, error: "Jugador no encontrado en este grupo." };

  const fixtures = await getFixtures();
  const fixture = fixtures.find((f) => f.id === fixtureId);
  if (!fixture) return { ok: false, error: "Partido no encontrado." };
  if (!group.competitions.includes(fixture.competition)) {
    return { ok: false, error: "Este partido no pertenece a la porra." };
  }
  if (fixture.status !== "finished") {
    return { ok: false, error: "El partido aún no ha terminado." };
  }

  const score = normalizeScore(home, away);
  if (!score) {
    return { ok: false, error: "Marcador no válido." };
  }

  await upsertPrediction({
    groupId: group.id,
    playerId,
    fixtureId,
    home: score.home,
    away: score.away,
  });

  revalidatePath(`/g/${group.slug}`);
  return { ok: true };
}

export async function leaveGroupAction() {
  await clearSession();
  redirect("/");
}

/** Activa o desactiva el modo sin spoilers de este navegador. */
export async function toggleNoSpoilersAction() {
  await toggleNoSpoilers();
}

export type SaveResult = { ok: true } | { ok: false; error: string };

function normalizeScore(home: number, away: number): { home: number; away: number } | null {
  const h = Math.trunc(home);
  const a = Math.trunc(away);
  if (!Number.isFinite(h) || !Number.isFinite(a) || h < 0 || a < 0 || h > 20 || a > 20) return null;
  return { home: h, away: a };
}

export async function savePrediction(
  fixtureId: string,
  home: number,
  away: number,
  expectedPlayerId: string,
): Promise<SaveResult> {
  const player = await getCurrentPlayer();
  if (!player) return { ok: false, error: "Tu sesión ha caducado. Vuelve a entrar." };
  if (player.id !== expectedPlayerId) return { ok: false, error: "La sesión ha cambiado. Vuelve a cargar la página." };

  const group = await getGroupById(player.groupId);
  if (!group) return { ok: false, error: "Grupo no encontrado." };

  const fixtures = await getFixtures();
  const fixture = fixtures.find((f) => f.id === fixtureId);
  if (!fixture) return { ok: false, error: "Partido no encontrado." };
  if (!group.competitions.includes(fixture.competition)) {
    return { ok: false, error: "Este partido no pertenece a la porra." };
  }

  if (fixture.status !== "scheduled" || Date.parse(fixture.kickoff) <= Date.now()) {
    return { ok: false, error: "Este partido ya ha empezado, no se puede cambiar." };
  }

  const score = normalizeScore(home, away);
  if (!score) {
    return { ok: false, error: "Marcador no válido." };
  }

  await upsertPrediction({
    groupId: group.id,
    playerId: player.id,
    fixtureId,
    home: score.home,
    away: score.away,
  });

  revalidatePath(`/g/${group.slug}`);
  return { ok: true };
}

export type RefreshResult =
  | { ok: true; updatedAt: string }
  | { ok: false; error: string };

/** Botón "actualizar resultados": fuerza una sincronización con la API. */
export async function refreshFixturesAction(): Promise<RefreshResult> {
  const player = await getCurrentPlayer();
  if (!player) return { ok: false, error: "Tu sesión ha caducado." };

  const result = await syncFixtures();
  if (!result.ok) return { ok: false, error: result.error };

  const group = await getGroupById(player.groupId);
  if (group) revalidatePath(`/g/${group.slug}`);

  return { ok: true, updatedAt: result.updatedAt };
}
