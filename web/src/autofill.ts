import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api, ApiError, type EngineChoice, type Engines, type Suggestion, type SuggestionJob } from "./api";

/** Files read quickly enough to fill the form as soon as they're picked: PDFs and text documents. */
export function readsQuickly(file: File): boolean {
  return (
    file.type === "application/pdf" ||
    file.type.startsWith("text/") ||
    /\.(pdf|docx|odt|rtf|txt|md|markdown|html?|csv|tsv|json|xml|ya?ml)$/i.test(file.name)
  );
}

export interface AutofillInput {
  upload?: string;
  content?: string;
  filename?: string;
  mimeType?: string;
  project: string;
}

/**
 * Asks the server to fill in the new-document form, then polls the job: a local model can
 * take minutes. `apply` receives the suggestion once, when it arrives. `model` is a Claude
 * model picked for this form in place of the person's default; null means the default.
 */
export function useAutofill(engines: Engines | undefined, apply: (s: Suggestion) => void) {
  const available: EngineChoice[] = [...(engines?.claude ? ["claude"] : []), ...(engines?.others ?? []).map((o) => o.id), ...(engines?.local ? ["local"] : [])];
  const [engine, setEngine] = useState<EngineChoice | null>(null);
  const chosen = engine && available.includes(engine) ? engine : (available[0] ?? null);
  const [picked, setModel] = useState<string | null>(null);
  const model = chosen === "claude" ? picked : null;
  const [jobId, setJobId] = useState<string | null>(null);
  const [startError, setStartError] = useState<Error | null>(null);
  const applied = useRef<string | null>(null);

  const job = useQuery({
    queryKey: ["suggestion", jobId],
    queryFn: () => api.get<SuggestionJob>(`/suggestions/${jobId}`),
    enabled: jobId !== null,
    refetchInterval: (q) => (q.state.data?.state === "running" || !q.state.data ? 2000 : false),
  });

  const data = job.data;
  useEffect(() => {
    if (jobId && data?.state === "done" && applied.current !== jobId) {
      applied.current = jobId;
      apply(data.suggestion);
    }
  }, [jobId, data, apply]);

  const start = async (input: AutofillInput) => {
    if (!chosen) return;
    setStartError(null);
    try {
      const { id } = await api.post<{ id: string }>("/suggestions", { ...input, engine: chosen, ...(model ? { model } : {}) });
      setJobId(id);
    } catch (err) {
      setStartError(err instanceof Error ? err : new ApiError(0, "error", String(err)));
    }
  };

  return {
    available,
    engine: chosen,
    setEngine,
    model,
    setModel,
    start,
    running: jobId !== null && (!data || data.state === "running"),
    step: data?.state === "running" ? data.step : null,
    done: data?.state === "done" ? data : null,
    error: startError ?? (data?.state === "failed" ? new Error(data.error) : job.error),
    reset: () => {
      setJobId(null);
      setStartError(null);
    },
  };
}
