import type { RepairView } from "../shared/repair.js";
import type { ControlAction, KnowledgeSearchResult, KnowledgeView, SelectedRuns, RunDetail, RunReport, RunSummary, SuiteSummary } from "../shared/api.js";
import type { RunEvent } from "../shared/events.js";
import type { Instruction } from "../shared/run.js";
import type { RunComparison } from "../shared/comparison.js";
import type { PreflightRequest, PreflightResult } from "../shared/preflight.js";
import type { Scenario, ScenarioMeta, ScenarioRevisionMeta } from "../shared/scenario.js";

export interface ScenarioRevisionOut {
  scenario: ScenarioMeta;
  revision: ScenarioRevisionMeta;
  document: Scenario;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** Stable error code of the API, when it gives one. */
    readonly code?: string,
    /** The failed preflight of a refused replay start. */
    readonly preflight?: PreflightResult,
  ) {
    super(message);
  }
}

async function request<T>(path: string, body?: unknown, method: "POST" | "DELETE" = "POST"): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`/api/${path}`, { method: body === undefined ? "GET" : method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string; preflight?: PreflightResult };
  if (!res.ok) throw new ApiError(res.status, data.error ?? `request failed (${res.status})`, data.code, data.preflight);
  return data as T;
}

const enc = encodeURIComponent;

export const api = {
  suites: () => request<{ suites: SuiteSummary[] }>("suites"),
  suite: (id: string, limit = 50) => request<{ suite: { id: string; name: string }; runs: RunSummary[]; total: number }>(`suites/${enc(id)}?limit=${limit}`),
  run: (id: string) => request<RunDetail>(`runs/${enc(id)}`),
  deleteRun: (id: string) => request<{ deleted: string[] }>(`runs/${enc(id)}`, {}, "DELETE"),
  deleteSuite: (id: string) => request<{ deleted: string[] }>(`suites/${enc(id)}`, {}, "DELETE"),
  control: (id: string, action: ControlAction) => request<{ run: RunSummary }>(`runs/${enc(id)}/control`, { action }),
  plan: (id: string, decision: "approve" | "request_changes", revision: number, comment?: string) =>
    request<{ run: RunSummary }>(`runs/${enc(id)}/plan`, { decision, revision, ...(comment ? { comment } : {}) }),
  note: (id: string, text: string, refSeq?: number) => request<{ event: RunEvent }>(`runs/${enc(id)}/notes`, { text, ...(refSeq ? { refSeq } : {}) }),
  instruct: (id: string, text: string) => request<{ instruction: Instruction }>(`runs/${enc(id)}/instructions`, { text }),
  intervene: (id: string, description: string, sessionId?: string) =>
    request<{ event: RunEvent }>(`runs/${enc(id)}/intervention`, { description, ...(sessionId ? { sessionId } : {}) }),
  extraction: (id: string, include: boolean) => request<{ extraction: { selectedAt: string; by: string } | null }>(`runs/${enc(id)}/knowledge-extraction`, { include }),
  knowledge: () => request<KnowledgeView>("knowledge"),
  knowledgeSelected: (cursor: number) => request<SelectedRuns>(`knowledge/selected?cursor=${cursor}`),
  knowledgeSearch: (q: string) => request<KnowledgeSearchResult>(`knowledge/search?q=${enc(q)}`),
  reconcile: (id: string, summary: string) => request<{ run: RunSummary }>(`runs/${enc(id)}/reconcile`, { summary }),
  scenarios: (suiteId?: string) => request<{ scenarios: ScenarioMeta[] }>(`scenarios${suiteId ? `?suiteId=${enc(suiteId)}` : ""}`),
  scenario: (id: string) => request<{ scenario: ScenarioMeta }>(`scenarios/${enc(id)}`),
  revision: (id: string, rev: number) => request<ScenarioRevisionOut>(`scenarios/${enc(id)}/revisions/${rev}`),
  approve: (id: string, rev: number) => request<{ scenario: ScenarioMeta }>(`scenarios/${enc(id)}/revisions/${rev}/approve`, {}),
  report: (runId: string) => request<RunReport>(`runs/${enc(runId)}/report`),
  writeReport: (runId: string) => request<{ path: string; jsonPath?: string; throughSeq: number }>(`runs/${enc(runId)}/report`, {}),
  draftFromRun: (runId: string) => request<ScenarioRevisionOut>(`runs/${enc(runId)}/scenario`, {}),
  preflight: (id: string, req: PreflightRequest) => request<{ preflight: PreflightResult }>(`scenarios/${enc(id)}/preflight`, req),
  startReplay: (id: string, req: PreflightRequest) => request<{ run: RunSummary }>(`scenarios/${enc(id)}/replays`, req),
  confirmCheckpoint: (runId: string, stepId: string, note: string, variables?: Record<string, string>) =>
    request<{ confirmed: string }>(`runs/${enc(runId)}/checkpoint`, { stepId, note, ...(variables && Object.keys(variables).length ? { variables } : {}) }),
  resumeReplay: (runId: string) => request<{ run: RunSummary }>(`runs/${enc(runId)}/replay/resume`, {}),
  /** Compares a replay with its source run, or with `withRun` (an earlier replay of the same scenario). */
  compare: (runId: string, withRun?: string) => request<{ comparison: RunComparison }>(`runs/${enc(runId)}/compare${withRun ? `?with=${enc(withRun)}` : ""}`),
  repairs: (runId: string) => request<{ repairs: RepairView[] }>(`runs/${enc(runId)}/repairs`),
  approveRepair: (runId: string, id: number, note?: string) => request<{ repair: RepairView; revision: number }>(`runs/${enc(runId)}/repairs/${id}/approve`, note ? { note } : {}),
  rejectRepair: (runId: string, id: number, note: string) => request<{ repair: RepairView }>(`runs/${enc(runId)}/repairs/${id}/reject`, { note }),
  /** Run-scoped evidence URL; `rel` is a path relative to the run folder. */
  fileUrl: (id: string, rel: string) => `/api/runs/${enc(id)}/files/${rel.split("/").map(enc).join("/")}`,
};
