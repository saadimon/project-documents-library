import type { Context } from "hono";
import { unauthorized } from "../lib/errors.js";
import type { Actor } from "../services/context.js";

export interface Env {
  Variables: {
    actor: Actor | null;
    /** The raw session cookie value, when the request authenticated with one. */
    sessionToken: string | null;
  };
}

export type C = Context<Env>;

export function actorOf(c: C): Actor {
  const actor = c.get("actor");
  if (!actor) throw unauthorized();
  return actor;
}

export const SESSION_COOKIE = "pdl_session";
