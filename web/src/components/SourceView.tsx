import { useMemo, useState } from "react";
import { Tabs } from "./ui";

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

export function CodeBlock({ text }: { text: string }) {
  const { lines, truncated } = useMemo(() => {
    const all = text.split(/\r?\n/);
    if (all.length > 1 && all[all.length - 1] === "") all.pop();
    return { lines: all.slice(0, MAX_LINES), truncated: Math.max(0, all.length - MAX_LINES) };
  }, [text]);
  return (
    <>
      <pre className="code-view">
        <code>
          {lines.map((line, i) => (
            <span key={i} className="code-line">
              {line || "\u200b"}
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

/** Shows an artifact's source. JSON can be pretty-printed and CSV shown as a table. */
export function SourceView({ text, type }: { text: string; type: string }) {
  const [mode, setMode] = useState<"pretty" | "raw">("pretty");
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
