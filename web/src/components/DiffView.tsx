import { diffLines } from "diff";
import { Fragment, useMemo, useState } from "react";

const CONTEXT = 3;

interface Line {
  kind: "add" | "del" | "same";
  oldNo: number | null;
  newNo: number | null;
  text: string;
}

type Block = { kind: "lines"; lines: Line[] } | { kind: "gap"; id: number; lines: Line[] };

function splitLines(value: string): string[] {
  const lines = value.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Line-level diff with runs of unchanged lines folded away, as in a code review. */
export function computeDiff(before: string, after: string) {
  const lines: Line[] = [];
  let oldNo = 1;
  let newNo = 1;
  let added = 0;
  let removed = 0;
  for (const change of diffLines(before, after)) {
    for (const text of splitLines(change.value)) {
      if (change.added) {
        lines.push({ kind: "add", oldNo: null, newNo: newNo++, text });
        added++;
      } else if (change.removed) {
        lines.push({ kind: "del", oldNo: oldNo++, newNo: null, text });
        removed++;
      } else {
        lines.push({ kind: "same", oldNo: oldNo++, newNo: newNo++, text });
      }
    }
  }

  // Fold unchanged runs, keeping CONTEXT lines next to each change.
  const blocks: Block[] = [];
  let i = 0;
  let gapId = 0;
  while (i < lines.length) {
    if (lines[i]!.kind !== "same") {
      const start = i;
      while (i < lines.length && lines[i]!.kind !== "same") i++;
      blocks.push({ kind: "lines", lines: lines.slice(start, i) });
      continue;
    }
    const start = i;
    while (i < lines.length && lines[i]!.kind === "same") i++;
    const run = lines.slice(start, i);
    const keepBefore = start === 0 ? 0 : CONTEXT;
    const keepAfter = i === lines.length ? 0 : CONTEXT;
    if (run.length > keepBefore + keepAfter + 1) {
      if (keepBefore) blocks.push({ kind: "lines", lines: run.slice(0, keepBefore) });
      blocks.push({ kind: "gap", id: gapId++, lines: run.slice(keepBefore, run.length - keepAfter) });
      if (keepAfter) blocks.push({ kind: "lines", lines: run.slice(run.length - keepAfter) });
    } else {
      blocks.push({ kind: "lines", lines: run });
    }
  }
  return { blocks, added, removed };
}

function Row({ line }: { line: Line }) {
  const sign = line.kind === "add" ? "+" : line.kind === "del" ? "−" : " ";
  return (
    <tr className={`diff-${line.kind}`}>
      <td className="diff-no">{line.oldNo ?? ""}</td>
      <td className="diff-no">{line.newNo ?? ""}</td>
      <td className="diff-sign" aria-hidden>
        {sign}
      </td>
      <td className="diff-text">
        {line.kind !== "same" && <span className="sr-only">{line.kind === "add" ? "Added: " : "Removed: "}</span>}
        {line.text || "\u200b"}
      </td>
    </tr>
  );
}

export function DiffView({ before, after }: { before: string; after: string }) {
  const { blocks, added, removed } = useMemo(() => computeDiff(before, after), [before, after]);
  const [open, setOpen] = useState<Set<number>>(new Set());

  if (added === 0 && removed === 0) return <p className="notice">These versions have identical text.</p>;

  return (
    <div>
      <p className="diff-stats">
        <span className="diff-stat-add">+{added}</span> <span className="diff-stat-del">−{removed}</span> lines
      </p>
      <div className="table-wrap">
        <table className="diff">
          <tbody>
            {blocks.map((b, bi) =>
              b.kind === "lines" || open.has(b.id) ? (
                <Fragment key={bi}>
                  {b.lines.map((l, li) => (
                    <Row key={li} line={l} />
                  ))}
                </Fragment>
              ) : (
                <tr key={bi} className="diff-gap">
                  <td colSpan={4}>
                    <button type="button" className="link-btn" onClick={() => setOpen(new Set(open).add(b.id))}>
                      Show {b.lines.length} unchanged lines
                    </button>
                  </td>
                </tr>
              ),
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
