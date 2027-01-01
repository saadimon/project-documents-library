const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
const dtf = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 365 * 24 * 3600],
  ["month", 30 * 24 * 3600],
  ["week", 7 * 24 * 3600],
  ["day", 24 * 3600],
  ["hour", 3600],
  ["minute", 60],
];

export function timeAgo(iso: string): string {
  const seconds = (Date.parse(iso) - Date.now()) / 1000;
  for (const [unit, size] of UNITS) {
    if (Math.abs(seconds) >= size) return rtf.format(Math.round(seconds / size), unit);
  }
  return "just now";
}

export function dateTime(iso: string): string {
  return dtf.format(new Date(iso));
}

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

export const TYPE_LABELS: Record<string, string> = {
  pdf: "PDF",
  word: "Word",
  spreadsheet: "Spreadsheet",
  presentation: "Slides",
  audio: "Audio",
  video: "Video",
  html: "HTML",
  react: "React",
  markdown: "Markdown",
  svg: "SVG",
  mermaid: "Mermaid",
  code: "Code",
  json: "JSON",
  csv: "CSV",
  text: "Text",
  image: "Image",
  other: "Other",
};

export function pluralize(n: number, word: string, plural = `${word}s`): string {
  return `${n} ${n === 1 ? word : plural}`;
}

export const TASK_STATUS_LABELS = { todo: "To do", doing: "In progress", done: "Done", deferred: "Deferred" } as const;

/** Today as YYYY-MM-DD in local time, to compare with a due date. */
export const today = () => new Date().toLocaleDateString("en-CA");
/** A YYYY-MM-DD date as people read it. */
export const shortDate = (d: string) => new Date(`${d}T00:00:00`).toLocaleDateString(undefined, { dateStyle: "medium" });
