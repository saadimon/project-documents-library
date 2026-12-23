import { badRequest } from "./errors.js";

export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

/** "Pricing Table (v2)!" -> "pricing-table-v2" */
export function slugify(input: string): string {
  const slug = input
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
  return slug || "untitled";
}

export function assertSlug(slug: string, what = "slug"): string {
  if (!SLUG_RE.test(slug)) {
    throw badRequest(
      `Invalid ${what} "${slug}": use 1-64 lowercase letters, digits and hyphens, starting and ending with a letter or digit`,
    );
  }
  return slug;
}

/** Picks the first of base, base-2, base-3, ... that `taken` rejects. */
export function uniqueSlug(base: string, taken: (slug: string) => boolean): string {
  if (!taken(base)) return base;
  for (let i = 2; ; i++) {
    const suffix = `-${i}`;
    const candidate = base.slice(0, 64 - suffix.length).replace(/-+$/, "") + suffix;
    if (!taken(candidate)) return candidate;
  }
}

const TAG_PART = "[a-z0-9](?:[a-z0-9._/-]*[a-z0-9])?";
export const TAG_RE = new RegExp(`^${TAG_PART}(?::${TAG_PART})?$`);

/**
 * Normalizes a tag: trims, lowercases, turns whitespace into hyphens.
 * Tags are either plain ("dashboard") or key:value ("status:final").
 */
export function normalizeTag(raw: string): string {
  const tag = raw
    .trim()
    .toLowerCase()
    .replace(/\s*:\s*/g, ":")
    .replace(/\s+/g, "-");
  if (tag.length === 0 || tag.length > 64 || !TAG_RE.test(tag)) {
    throw badRequest(
      `Invalid tag "${raw}": use up to 64 lowercase letters, digits and . _ / -, optionally as key:value`,
    );
  }
  return tag;
}

export function normalizeTags(raw: string[]): string[] {
  return [...new Set(raw.map(normalizeTag))].sort();
}

export interface ArtifactRef {
  project: string;
  artifact: string;
  version?: number;
}

/** Parses "project/artifact" or "project/artifact@v3" (the "v" is optional). */
export function parseRef(ref: string): ArtifactRef {
  const m = /^([a-z0-9-]+)\/([a-z0-9-]+)(?:@v?(\d+))?$/.exec(ref.trim());
  if (!m) {
    throw badRequest(`Invalid reference "${ref}": expected project/artifact or project/artifact@v3`);
  }
  const [, project, artifact, version] = m as unknown as [string, string, string, string | undefined];
  return { project, artifact, ...(version ? { version: Number(version) } : {}) };
}

export function formatRef(project: string, artifact: string, version?: number): string {
  return version ? `${project}/${artifact}@v${version}` : `${project}/${artifact}`;
}
