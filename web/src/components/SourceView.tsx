import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import { Button, Tabs } from "./ui";

const MAX_LINES = 5000;

/** Minimal RFC 4180 CSV parser: quoted fields, escaped quotes, CRLF. */
export function parseCsv(text: string, maxRows: number): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"' && field === "") quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      if (rows.length >= maxRows) return rows;
    } else field += ch;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/**
 * A document's text, with a box to find words in it. The words are kept in the page's link
 * (`find=`), so a search result can open the text at its match. They match the way search
 * does: any of the words, each as the start of a word. `prose` shows read text, such as a
 * PDF's, wrapped and without line numbers.
 */
export function CodeBlock({ text, prose }: { text: string; prose?: boolean }) {
  const [params, setParams] = useSearchParams();
  const find = params.get("find") ?? "";
  const setFind = (value: string) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value) next.set("find", value);
        else next.delete("find");
        return next;
      },
      { replace: true },
    );
  const { lines, truncated } = useMemo(() => {
    const all = text.split(/\r?\n/);
    if (all.length > 1 && all[all.length - 1] === "") all.pop();
    return { lines: all.slice(0, MAX_LINES), truncated: Math.max(0, all.length - MAX_LINES) };
  }, [text]);
  // Each line split around its matches: the odd parts are the matched words.
  const { parts, total } = useMemo(() => {
    const words = find.match(/[\p{L}\p{N}_]+/gu);
    const pattern = words && new RegExp(`(?<![\\p{L}\\p{N}_])((?:${words.join("|")})[\\p{L}\\p{N}_]*)`, "giu");
    const parts = lines.map((line) => (pattern ? line.split(pattern) : [line]));
    return { parts, total: parts.reduce((n, p) => n + (p.length >> 1), 0) };
  }, [lines, find]);
  const [at, setAt] = useState(0);
  const view = useRef<HTMLPreElement>(null);
  useEffect(() => setAt(0), [find, text]);
  useEffect(() => {
    view.current?.querySelector(".find-current")?.scrollIntoView({ block: "center" });
  }, [at, find, text]);
  const step = (by: number) => total && setAt((at + by + total) % total);

  let seen = 0;
  return (
    <>
      <div className="find-bar">
        <input
          className="input input-sm"
          type="search"
          placeholder="Find in this text"
          aria-label="Find in this text"
          value={find}
          onChange={(e) => setFind(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && step(e.shiftKey ? -1 : 1)}
        />
        {find && (
          <span className="muted small" role="status">
            {total ? `${at + 1} of ${total}` : "No matches"}
          </span>
        )}
        {total > 1 && (
          <>
            <Button size="sm" onClick={() => step(-1)}>
              Previous
            </Button>
            <Button size="sm" onClick={() => step(1)}>
              Next
            </Button>
          </>
        )}
      </div>
      <pre className={prose ? "code-view extracted-text" : "code-view"} ref={view}>
        <code>
          {parts.map((line, i) => (
            <span key={i} className={prose ? undefined : "code-line"}>
              {line.length === 1
                ? line[0] || "\u200b"
                : line.map((part, j) => (j % 2 ? <mark key={j} className={seen++ === at ? "find-current" : undefined}>{part}</mark> : part))}
              {"\n"}
            </span>
          ))}
        </code>
      </pre>
      {truncated > 0 && <p className="hint">{truncated.toLocaleString()} more lines not shown. Download the file to see everything.</p>}
    </>
  );
}

function CsvTable({ text }: { text: string }) {
  const rows = useMemo(() => parseCsv(text, 501), [text]);
  const [head, ...body] = rows;
  if (!head) return <p className="hint">Empty file.</p>;
  return (
    <div className="table-wrap">
      <table className="table table-dense">
        <thead>
          <tr>
            {head.map((h, i) => (
              <th key={i}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {body.slice(0, 500).map((r, i) => (
            <tr key={i}>
              {head.map((_, j) => (
                <td key={j}>{r[j] ?? ""}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {body.length > 500 && <p className="hint">Showing the first 500 rows.</p>}
    </div>
  );
}

/** Shows a document's source. JSON can be pretty-printed and CSV shown as a table. */
export function SourceView({ text, type }: { text: string; type: string }) {
  const [params] = useSearchParams();
  // A table can't show a match in place, so arriving with words to find opens the raw text.
  const [mode, setMode] = useState<"pretty" | "raw">(type === "csv" && params.get("find") ? "raw" : "pretty");
  const pretty = useMemo(() => {
    if (type !== "json") return null;
    try {
      return JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      return null;
    }
  }, [text, type]);

  const alternative = type === "csv" ? "Table" : pretty !== null ? "Formatted" : null;
  return (
    <div>
      {alternative && (
        <Tabs
          label="Source view"
          value={mode}
          onChange={setMode}
          tabs={[
            { id: "pretty", label: alternative },
            { id: "raw", label: "Raw" },
          ]}
        />
      )}
      {alternative && mode === "pretty" ? (
        type === "csv" ? <CsvTable text={text} /> : <CodeBlock text={pretty!} />
      ) : (
        <CodeBlock text={text} />
      )}
    </div>
  );
}
