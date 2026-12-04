import { z } from "zod";
import { PageIdSchema, RunIdSchema, SessionIdSchema } from "../../../shared/ids.js";

export const runArg = RunIdSchema.optional().describe("Test run ID (r_…) this operation belongs to.");
export const sessionArg = SessionIdSchema.describe("Explicit browser session ID, e.g. 'default', 'requester'.");
export const pageArg = PageIdSchema.optional().describe("Page/tab ID; defaults to the primary page p1.");
