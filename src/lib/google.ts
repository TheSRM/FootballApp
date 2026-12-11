import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export type GoogleIdentity = {
  sub: string;
  email: string;
  name: string;
  picture: string | null;
};

export type GoogleConfig = {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
};

export const OAUTH_COOKIE = "porra_oauth";
export const PENDING_COOKIE = "porra_pending";

export function getGoogleConfig(origin: string): GoogleConfig | null {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;

  const base = (process.env.APP_URL ?? origin).replace(/\/$/, "");
  return {
    clientId,
    clientSecret,
    redirectUri: `${base}/api/auth/google/callback`,
  };
}

export function isGoogleEnabled(): boolean {
  return Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
}

/** Devuelve un mensaje de error si una ficha vinculada a Google no coincide con el visitante. */
export function googleMismatchError(
  existingGoogleSub: string | null | undefined,
  identity?: GoogleIdentity | null,
): string | null {
  if (!existingGoogleSub) return null;
  if (!identity) {
    return "Ese nombre está vinculado a una cuenta de Google. Entra con Google.";
  }
  if (existingGoogleSub !== identity.sub) {
    return "Ese nombre está vinculado a otra cuenta de Google.";
  }
  return null;
}

export function newState(): string {
  return randomBytes(16).toString("hex");
}

function sign(value: string, secret: string): string {
  return createHmac("sha256", secret).update(value).digest("base64url");
}

export function sealIdentity(identity: GoogleIdentity): string | null {
  const secret = process.env.GOOGLE_CLIENT_SECRET;
  if (!secret) return null;
  const payload = Buffer.from(JSON.stringify(identity), "utf8").toString("base64url");
  return `${payload}.${sign(payload, secret)}`;
}

export function openIdentity(raw: string | undefined): GoogleIdentity | null {
  const secret = process.env.GOOGLE_CLIENT_SECRET;
  if (!raw || !secret) return null;

  const [payload, signature] = raw.split(".");
  if (!payload || !signature) return null;

  const expected = sign(payload, secret);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  try {
    const identity = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (typeof identity?.sub !== "string" || typeof identity?.email !== "string") {
      return null;
    }
    return {
      sub: identity.sub,
      email: identity.email,
      name: typeof identity.name === "string" ? identity.name : identity.email.split("@")[0],
      picture: typeof identity.picture === "string" ? identity.picture : null,
    };
  } catch {
    return null;
  }
}
