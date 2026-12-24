import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, paths, type ShareLink } from "../api";
import { dateTime, pluralize } from "../format";
import { useShares } from "../queries";
import { Badge, Button, CopyButton, Dialog, ErrorBox, Spinner, Time } from "./ui";

const EXPIRY_OPTIONS = [
  { days: null, label: "Never expires" },
  { days: 1, label: "Expires in 1 day" },
  { days: 7, label: "Expires in 7 days" },
  { days: 30, label: "Expires in 30 days" },
] as const;

/** Create, copy and turn off public links to one artifact. Editors only. */
export function ShareDialog({
  open,
  onClose,
  project,
  slug,
  selected,
  latest,
}: {
  open: boolean;
  onClose: () => void;
  project: string;
  slug: string;
  selected: number;
  latest: number;
}) {
  const qc = useQueryClient();
  const shares = useShares(project, slug, open);
  const [pin, setPin] = useState(false);
  const [expiry, setExpiry] = useState<number | null>(null);
  const [fresh, setFresh] = useState<string | null>(null);
  const refresh = () => void qc.invalidateQueries({ queryKey: ["shares", project, slug] });

  const create = useMutation({
    mutationFn: () =>
      api.post<{ share: ShareLink }>(`${paths.artifact(project, slug)}/shares`, { version: pin ? selected : null, expiresInDays: expiry }),
    onSuccess: ({ share }) => {
      setFresh(share.id);
      refresh();
    },
  });
  const revoke = useMutation({
    mutationFn: (id: string) => api.delete(`${paths.artifact(project, slug)}/shares/${id}`),
    onSuccess: refresh,
  });

  return (
    <Dialog open={open} onClose={onClose} title="Share" wide>
      <div className="stack">
        <p className="muted">
          Anyone with a link can view this artifact without signing in, but can't see anything else in the workspace. Links open on the preview site, where
          the artifact runs isolated.
        </p>
        <div className="inline-form">
          <select className="input" aria-label="Version the link shows" value={pin ? "pin" : "latest"} onChange={(e) => setPin(e.target.value === "pin")}>
            <option value="latest">Always the latest version</option>
            <option value="pin">Only v{selected}{selected === latest ? " (current latest)" : ""}</option>
          </select>
          <select className="input" aria-label="Link expiry" value={expiry ?? ""} onChange={(e) => setExpiry(e.target.value ? Number(e.target.value) : null)}>
            {EXPIRY_OPTIONS.map((o) => (
              <option key={o.label} value={o.days ?? ""}>
                {o.label}
              </option>
            ))}
          </select>
          <Button variant="primary" busy={create.isPending} onClick={() => create.mutate()}>
            Create link
          </Button>
        </div>
        <ErrorBox error={create.error ?? revoke.error} />

        {shares.isPending ? (
          <Spinner />
        ) : shares.isError ? (
          <ErrorBox error={shares.error} />
        ) : shares.data.length === 0 ? (
          <p className="muted small">No links yet.</p>
        ) : (
          <ul className="share-list">
            {shares.data.map((s) => (
              <li key={s.id} className={s.id === fresh ? "share-item share-fresh" : "share-item"}>
                <div className="secret">
                  <code>{s.url}</code>
                  <CopyButton text={s.url} />
                </div>
                <div className="share-meta">
                  {s.version === null ? <Badge tone="info">Latest</Badge> : <Badge>v{s.version}</Badge>}
                  {s.expired ? (
                    <Badge tone="warn">Expired</Badge>
                  ) : s.expiresAt ? (
                    <span className="muted small">Expires {dateTime(s.expiresAt)}</span>
                  ) : (
                    <span className="muted small">No expiry</span>
                  )}
                  <span className="muted small">
                    {pluralize(s.viewCount, "view")}
                    {s.lastViewedAt && (
                      <>
                        , last <Time iso={s.lastViewedAt} />
                      </>
                    )}
                  </span>
                  <span className="muted small">
                    by {s.createdBy.name} <Time iso={s.createdAt} />
                  </span>
                  <Button size="sm" variant="ghost" className="danger-text" busy={revoke.isPending && revoke.variables === s.id} onClick={() => revoke.mutate(s.id)}>
                    Turn off
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Dialog>
  );
}
