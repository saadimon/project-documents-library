import { useState, type TextareaHTMLAttributes } from "react";

interface Person {
  id: string;
  name: string;
}

/** "@" and what follows it up to the caret, when that could still be the start of a name. */
const STARTED = /(?:^|\s)@([^\s@][^@\n]{0,40})?$/;

/**
 * A comment's text box. Typing "@" offers the people who can open the document; picking one
 * writes "@Their Name", which is what tells them about the comment.
 */
export function MentionBox({
  value,
  onChange,
  people,
  onKeyDown,
  ...rest
}: Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "onChange"> & { value: string; onChange: (value: string) => void; people: Person[] }) {
  const [caret, setCaret] = useState(0);
  const [picked, setPicked] = useState(0);
  /** Set by Escape, until the text changes. */
  const [closed, setClosed] = useState(false);
  const before = value.slice(0, caret);
  const started = closed ? null : STARTED.exec(before);
  const typed = (started?.[1] ?? "").toLowerCase();
  // A name is offered when it, or one of its words, starts with what was typed.
  const offered = started ? people.filter((p) => ` ${p.name.toLowerCase()}`.includes(` ${typed}`)).slice(0, 6) : [];
  const choose = (p: Person) => {
    const at = before.lastIndexOf("@");
    const next = `${value.slice(0, at)}@${p.name} `;
    onChange(next + value.slice(caret));
    setCaret(next.length);
  };
  return (
    <div className="mention-box">
      <textarea
        {...rest}
        className="input"
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
          setCaret(e.target.selectionStart);
          setPicked(0);
          setClosed(false);
        }}
        onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
        onKeyDown={(e) => {
          if (offered.length) {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              return setPicked((i) => (i + (e.key === "ArrowDown" ? 1 : offered.length - 1)) % offered.length);
            }
            if ((e.key === "Enter" && !e.metaKey && !e.ctrlKey) || e.key === "Tab") {
              e.preventDefault();
              return choose(offered[picked] ?? offered[0]!);
            }
            if (e.key === "Escape") return setClosed(true);
          }
          onKeyDown?.(e);
        }}
      />
      {offered.length > 0 && (
        <ul className="mention-list" role="listbox" aria-label="People to mention">
          {offered.map((p, i) => (
            <li key={p.id}>
              {/* mousedown, so the text box keeps its focus */}
              <button type="button" role="option" aria-selected={i === picked} onMouseDown={(e) => (e.preventDefault(), choose(p))}>
                {p.name}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
