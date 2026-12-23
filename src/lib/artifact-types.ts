/** Kinds of artifact Claude produces, with the MIME type each is stored as by default. */
export const ARTIFACT_TYPES = {
  html: "text/html",
  react: "text/jsx",
  markdown: "text/markdown",
  svg: "image/svg+xml",
  mermaid: "text/vnd.mermaid",
  code: "text/plain",
  json: "application/json",
  csv: "text/csv",
  text: "text/plain",
  image: "application/octet-stream",
  other: "application/octet-stream",
} as const;

export type ArtifactType = keyof typeof ARTIFACT_TYPES;
export const ARTIFACT_TYPE_NAMES = Object.keys(ARTIFACT_TYPES) as [ArtifactType, ...ArtifactType[]];

export function defaultMimeType(type: ArtifactType): string {
  return ARTIFACT_TYPES[type];
}

/** Whether content of this MIME type should be indexed for full-text search. */
export function isTextual(mimeType: string): boolean {
  return (
    mimeType.startsWith("text/") ||
    mimeType === "application/json" ||
    mimeType === "image/svg+xml" ||
    mimeType.endsWith("+xml") ||
    mimeType.endsWith("+json")
  );
}
