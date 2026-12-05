import { z } from "zod";
import { PageIdSchema, RunIdSchema, SessionIdSchema } from "../../../shared/ids.js";

/** Browser operations belong to a validated, active test run (§6). */
export const runArg = RunIdSchema;
export const optionalRunArg = RunIdSchema.optional();
export const sessionArg = SessionIdSchema;
export const pageArg = PageIdSchema.optional();
