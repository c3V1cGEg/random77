import type { RunStore } from "../runs/store.js";
import { recordScenario, type OmittedEvent } from "./recorder.js";
import { ScenarioRepoError, type ScenarioRepository, type ScenarioRevision } from "./repository.js";

export interface RecordedScenario extends ScenarioRevision {
  omitted: OmittedEvent[];
  legacy: boolean;
}

/**
 * Records a draft scenario (revision 1) from a finished run. The run and its timeline are only
 * read. Used by the MCP tool and the HTTP API alike.
 */
export function draftFromRun(store: RunStore, repo: ScenarioRepository, runId: string, createdBy: string): RecordedScenario {
  const run = store.get(runId);
  if (run.lifecycle !== "completed" && run.lifecycle !== "stopped")
    throw new ScenarioRepoError(`run ${runId} is ${run.lifecycle}; record a scenario from a finished run`, "RUN_NOT_FINISHED");
  const draft = recordScenario(run, store.events(runId));
  const saved = repo.create(run.suiteId, { doc: draft.doc, gaps: draft.gaps, createdBy, note: `Recorded from run ${runId}` });
  return { ...saved, omitted: draft.omitted, legacy: draft.legacy };
}
