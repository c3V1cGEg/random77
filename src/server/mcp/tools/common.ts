import { z } from "zod";
import { PageIdSchema, RunIdSchema, SessionIdSchema } from "../../../shared/ids.js";

/** Browser operations belong to a validated, active test run (§6). */
export const runArg = RunIdSchema.describe("Test run ID (r_…) from test_run_start/test_run_attach that this operation belongs to.");
export const optionalRunArg = RunIdSchema.optional().describe("Test run ID (r_…), optional for this tool.");
export const sessionArg = SessionIdSchema.describe("Explicit browser session ID, e.g. 'default', 'requester'.");
export const pageArg = PageIdSchema.optional().describe("Page/tab ID; defaults to the primary page p1.");
