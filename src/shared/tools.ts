import { z } from "zod";
import { BlockReasonSchema, ToolStatusSchema } from "./status.js";

/** Compact MCP tool result envelope (§6): status, essential result, state changes, actionable error. */
export const ToolResultSchema = z
  .object({
    status: ToolStatusSchema,
    reason: BlockReasonSchema.optional(),
    op: z.string().optional(),
    error: z.string().max(1000).optional(),
    hint: z.string().max(300).optional(),
  })
  .catchall(z.unknown());
export type ToolResult = z.infer<typeof ToolResultSchema> & Record<string, unknown>;

/** Compact pending-dialog payload. */
export const PendingDialogSchema = z
  .object({
    dialog: z.string(),
    session: z.string(),
    page: z.string(),
    type: z.enum(["alert", "confirm", "prompt", "beforeunload"]),
    message: z.string().max(500),
    defaultValue: z.string().max(200).optional(),
    triggerOp: z.string(),
    triggerStatus: z.enum(["suspended", "completed", "failed", "uncertain"]),
  })
  .strict();
export type PendingDialog = z.infer<typeof PendingDialogSchema>;
