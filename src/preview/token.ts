import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * A preview link grants read access to exactly one document version for a short time.
 * The preview server has no sessions of its own; it trusts only this signature.
 */
export interface PreviewClaims {
  /** document_versions.id */
  vid: string;
  /** Unix seconds after which the link stops working. */
  exp: number;
}

export const PREVIEW_TTL_SECONDS = 60 * 60;

function sign(secret: string, body: string): string {
  return createHmac("sha256", secret).update(`preview.${body}`).digest("base64url");
}

export function signPreview(secret: string, claims: PreviewClaims): string {
  const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${body}.${sign(secret, body)}`;
}

/** Returns the claims, or null if the token is malformed, tampered with or expired. */
export function verifyPreview(secret: string, token: string, nowSeconds = Date.now() / 1000): PreviewClaims | null {
  const [body, sig, extra] = token.split(".");
  if (!body || !sig || extra !== undefined) return null;
  const expected = Buffer.from(sign(secret, body));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as PreviewClaims;
    if (typeof claims.vid !== "string" || typeof claims.exp !== "number") return null;
    if (claims.exp < nowSeconds) return null;
    return claims;
  } catch {
    return null;
  }
}
