import { useEffect, useRef, useState } from "react";
import type { ClaudeModel } from "../api";
import { useClaudeModels, useMe } from "../queries";
import { Button } from "./ui";

const WIDTH = 240;

/**
 * The caret beside a "with Claude" button: runs it once with another model, leaving the
 * default as it is. It offers the models the person ticked in their settings, and isn't
 * shown when they ticked none. Names are asked from Anthropic only when the menu opens.
 */
export function ModelMenu({
  onPick,
  disabled,
  size,
  variant,
}: {
  onPick: (model: string) => void;
  disabled?: boolean;
  size?: "sm";
  variant?: "primary";
}) {
  const claude = useMe().data?.claude;
  const [at, setAt] = useState<{ top: number; left: number } | null>(null);
  const wrap = useRef<HTMLSpanElement>(null);
  const models = useClaudeModels(at && claude?.configured && claude.usable ? claude.hint : null);

  useEffect(() => {
    if (!at) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !wrap.current?.contains(e.target as Node)) setAt(null);
    };
    const gone = () => setAt(null); // it is placed once, so it can't follow the button
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    window.addEventListener("resize", gone);
    window.addEventListener("scroll", gone, true);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", close);
      window.removeEventListener("resize", gone);
      window.removeEventListener("scroll", gone, true);
    };
  }, [at]);

  const offered = claude?.configured ? claude.menuModels.filter((id) => id !== claude.model) : [];
  if (!claude?.configured || offered.length === 0) return null;
  const toggle = () => {
    if (at) return setAt(null);
    // Fixed to the viewport, so a dialog's scrolling body doesn't clip it.
    const r = wrap.current!.getBoundingClientRect();
    setAt({ top: r.bottom + 4, left: Math.max(8, Math.min(r.right - WIDTH, window.innerWidth - WIDTH - 8)) });
  };
  const groups = new Map<string, ClaudeModel[]>();
  for (const m of (models.data ?? []).filter((x) => x.id === claude.model || offered.includes(x.id))) {
    const family = m.line ? m.line[0]!.toUpperCase() + m.line.slice(1) : "Other";
    groups.set(family, [...(groups.get(family) ?? []), m]);
  }
  return (
    <span className="menu-wrap" ref={wrap}>
      <Button size={size} variant={variant} className="menu-caret" aria-label="Run with another model" aria-haspopup="menu" aria-expanded={at !== null} disabled={disabled} onClick={toggle}>
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden>
          <path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </Button>
      {at && (
        <div className="menu" role="menu" aria-label="Run with" style={{ top: at.top, left: at.left, width: WIDTH, maxHeight: Math.max(120, window.innerHeight - at.top - 8) }}>
          {models.isPending && <p className="menu-note">Loading models…</p>}
          {models.isError && <p className="menu-note">{(models.error as Error).message}</p>}
          {[...groups].map(([family, list]) => (
            <div key={family} role="group" aria-label={family}>
              <p className="menu-heading">{family}</p>
              {list.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  onClick={() => {
                    setAt(null);
                    onPick(m.id);
                  }}
                >
                  {m.name}
                  {m.id === claude.model && <span className="muted small">default</span>}
                </button>
              ))}
            </div>
          ))}
        </div>
      )}
    </span>
  );
}
