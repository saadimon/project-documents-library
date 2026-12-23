import type { z } from "zod";
import { badRequest } from "../lib/errors.js";
import type { C } from "./env.js";

function issues(error: z.ZodError) {
  return error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
}

function fail(error: z.ZodError, where: string): never {
  const list = issues(error);
  const first = list[0];
  throw badRequest(
    first ? `Invalid ${where}: ${first.path ? `${first.path}: ` : ""}${first.message}` : `Invalid ${where}`,
    list,
  );
}

export async function body<S extends z.ZodType>(c: C, schema: S): Promise<z.infer<S>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw badRequest("Request body must be valid JSON");
  }
  const result = schema.safeParse(raw);
  if (!result.success) fail(result.error, "request body");
  return result.data;
}

export function query<S extends z.ZodType>(c: C, schema: S): z.infer<S> {
  const url = new URL(c.req.url);
  const raw: Record<string, string | string[]> = {};
  for (const key of new Set(url.searchParams.keys())) {
    const values = url.searchParams.getAll(key);
    raw[key] = values.length > 1 ? values : values[0]!;
  }
  const result = schema.safeParse(raw);
  if (!result.success) fail(result.error, "query");
  return result.data;
}
