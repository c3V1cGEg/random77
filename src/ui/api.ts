import type { ControlAction, RunDetail, RunSummary, SuiteSummary } from "../shared/api.js";
import type { RunEvent } from "../shared/events.js";
import type { Instruction } from "../shared/run.js";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** CSRF token injected by the server into the UI shell; sent as a header on every mutation. */
function uiToken(): { header: string; value: string } {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="bt-ui-token"]');
  return { header: meta?.dataset.header ?? "x-ui-token", value: meta?.content ?? "" };
}

async function request<T>(path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) {
    const t = uiToken();
    headers["Content-Type"] = "application/json";
    headers[t.header] = t.value;
  }
  const res = await fetch(`/api/${path}`, { method: body === undefined ? "GET" : "POST", headers, credentials: "same-origin", ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new ApiError(res.status, data.error ?? `request failed (${res.status})`);
  return data as T;
}

const enc = encodeURIComponent;

export const api = {
  suites: () => request<{ suites: SuiteSummary[] }>("suites"),
  suite: (id: string) => request<{ suite: { id: string; name: string }; runs: RunSummary[] }>(`suites/${enc(id)}`),
  run: (id: string) => request<RunDetail>(`runs/${enc(id)}`),
  control: (id: string, action: ControlAction) => request<{ run: RunSummary }>(`runs/${enc(id)}/control`, { action }),
  plan: (id: string, decision: "approve" | "request_changes", revision: number, comment?: string) =>
    request<{ run: RunSummary }>(`runs/${enc(id)}/plan`, { decision, revision, ...(comment ? { comment } : {}) }),
  note: (id: string, text: string, refSeq?: number) => request<{ event: RunEvent }>(`runs/${enc(id)}/notes`, { text, ...(refSeq ? { refSeq } : {}) }),
  instruct: (id: string, text: string) => request<{ instruction: Instruction }>(`runs/${enc(id)}/instructions`, { text }),
  intervene: (id: string, description: string, sessionId?: string) =>
    request<{ event: RunEvent }>(`runs/${enc(id)}/intervention`, { description, ...(sessionId ? { sessionId } : {}) }),
  /** Run-scoped evidence URL; `rel` is a path relative to the run folder. */
  fileUrl: (id: string, rel: string) => `/api/runs/${enc(id)}/files/${rel.split("/").map(enc).join("/")}`,
};
