import { useId, useState, type KeyboardEvent } from "react";
import { useTags } from "../queries";
import { TagChip } from "./ui";

/** Mirrors the server's normalization so chips show what will be stored. */
export function normalizeTag(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s*:\s*/g, ":").replace(/\s+/g, "-");
}

/**
 * Chip-style tag editor. Type and press Enter or comma to add; suggestions come from
 * tags already used in the workspace, so people reuse "client:acme" instead of inventing "acme".
 */
export function TagInput({
  value,
  onChange,
  disabled,
  id,
  placeholder = "Add a tag, e.g. status:draft",
}: {
  value: string[];
  onChange: (tags: string[]) => void;
  disabled?: boolean;
  id?: string;
  placeholder?: string;
}) {
  const [draft, setDraft] = useState("");
  const listId = useId();
  const prefix = normalizeTag(draft);
  const { data: suggestions = [] } = useTags(prefix.length >= 1 ? prefix : undefined);

  const add = (raw: string) => {
    const parts = raw.split(",").map(normalizeTag).filter(Boolean);
    const next = [...new Set([...value, ...parts])];
    if (next.length !== value.length) onChange(next);
    setDraft("");
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if ((e.key === "Enter" || e.key === ",") && draft.trim()) {
      e.preventDefault();
      add(draft);
    } else if (e.key === "Backspace" && !draft && value.length) {
      onChange(value.slice(0, -1));
    }
  };

  return (
    <div className={disabled ? "tag-input tag-input-disabled" : "tag-input"}>
      {value.map((t) => (
        <TagChip key={t} tag={t} onRemove={disabled ? undefined : () => onChange(value.filter((x) => x !== t))} />
      ))}
      <input
        id={id}
        value={draft}
        disabled={disabled}
        list={listId}
        placeholder={value.length ? "" : placeholder}
        onChange={(e) => {
          const v = e.target.value;
          // Picking a datalist option replaces the whole value: add it straight away.
          if (suggestions.some((s) => s.name === v)) add(v);
          else setDraft(v);
        }}
        onKeyDown={onKeyDown}
        onBlur={() => draft.trim() && add(draft)}
        aria-label="Add tag"
      />
      <datalist id={listId}>
        {suggestions
          .filter((s) => !value.includes(s.name))
          .slice(0, 12)
          .map((s) => (
            <option key={s.name} value={s.name}>
              {`${s.count} document${s.count === 1 ? "" : "s"}`}
            </option>
          ))}
      </datalist>
    </div>
  );
}
