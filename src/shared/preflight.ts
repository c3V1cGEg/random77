import { z } from "zod";
import type { ScenarioGap } from "./scenario.js";

/** Checks of a replay preflight, in the order they are reported. */
export const PREFLIGHT_CHECKS = ["scenario", "approval", "gaps", "params", "environment", "production", "roles", "secrets", "data", "cleanup", "suite", "busy"] as const;
export type PreflightCheckId = (typeof PREFLIGHT_CHECKS)[number];

export interface PreflightCheck {
  id: PreflightCheckId;
  /** `fail` refuses the replay; `warn` is shown for the human's confirmation. */
  status: "pass" | "warn" | "fail";
  message: string;
}

/**
 * What a replay would do and whether it may start: one result for MCP, the HTTP API and the UI. The
 * replay starts only when no check fails; values of secrets are never part of it.
 */
export interface PreflightResult {
  ok: boolean;
  scenarioId: string;
  revision?: number;
  title?: string;
  suiteId?: string;
  sourceRun?: string;
  environment: { origins: string[]; production: string[] };
  roles: { id: string; profileId: string; available: boolean; note?: string }[];
  params: { name: string; required: boolean; source: "given" | "default" | "missing"; value?: string }[];
  data: { generated: { stepId: string; kind: string }[]; secrets: string[]; seed?: string; clock?: string };
  checkpoints: { stepId: string; instruction: string; expectedState: string }[];
  cleanup: { policy: "none" | "best_effort" | "required"; steps: number };
  /** Steps that change data in the application: clicks, fills, selections, key presses, dialog answers. */
  mutatingSteps: number;
  gaps: ScenarioGap[];
  checks: PreflightCheck[];
}

/** Request of a preflight (and of a replay start): revision, run parameters and reproducible-data settings. */
export const PreflightRequestSchema = z
  .object({
    revision: z.number().int().min(1).optional(),
    params: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/), z.string().max(500)).optional(),
    data: z
      .object({ seed: z.string().max(64).optional(), clock: z.string().max(40).optional() })
      .strict()
      .optional(),
  })
  .strict();
export type PreflightRequest = z.infer<typeof PreflightRequestSchema>;
