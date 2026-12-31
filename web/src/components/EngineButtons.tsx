import type { EngineChoice, Engines } from "../api";
import { ModelMenu } from "./ModelMenu";
import { Button } from "./ui";

/** One button per engine the person can run a job on, Claude with its model menu. */
export function EngineButtons({
  engines,
  onPick,
  busy,
}: {
  engines: Engines;
  onPick: (run: { engine: EngineChoice; model?: string }) => void;
  /** The engine a run is being started on, or null. */
  busy: EngineChoice | null;
}) {
  return (
    <>
      <div className="task-engines">
        {engines.claude && (
          <span className="split">
            <Button variant="primary" onClick={() => onPick({ engine: "claude" })} busy={busy === "claude"}>
              Use Claude ({engines.claude.model})
            </Button>
            <ModelMenu variant="primary" disabled={busy !== null} onPick={(model) => onPick({ engine: "claude", model })} />
          </span>
        )}
        {engines.others.map((o) => (
          <Button key={o.id} variant={engines.claude ? "secondary" : "primary"} onClick={() => onPick({ engine: o.id })} busy={busy === o.id}>
            Use {o.name} ({o.model})
          </Button>
        ))}
        {engines.local && (
          <Button onClick={() => onPick({ engine: "local" })} busy={busy === "local"}>
            Use the local model ({engines.local.model})
          </Button>
        )}
      </div>
      {(engines.claude || engines.others.length > 0) && engines.local && (
        <p className="hint">Claude and other providers use your own API keys. The local model is free but can take several minutes.</p>
      )}
    </>
  );
}
