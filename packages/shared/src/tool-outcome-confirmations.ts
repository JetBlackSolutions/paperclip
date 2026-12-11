import { z } from "zod";

/**
 * A person's answer about a tool call whose outcome Paperclip could not
 * confirm (it timed out, failed mid-call, or its run ended while it was still
 * executing). Until a person answers, a Retry of the same task refuses to
 * repeat that tool on that connection, so an uncertain write is never doubled.
 *
 * - `applied`: the person checked and the call did take effect.
 * - `not_applied`: the person checked and nothing changed.
 *
 * Either answer releases the fence and is recorded in the task's activity.
 * It does not tell the agent what to do next: after "applied", the person
 * should say in the task chat if the agent must not redo the change.
 */
export const TOOL_OUTCOME_CONFIRMATIONS = ["applied", "not_applied"] as const;
export type ToolOutcomeConfirmation = (typeof TOOL_OUTCOME_CONFIRMATIONS)[number];

/** The tool-call audit event that records a person's confirmation. */
export const TOOL_OUTCOME_CONFIRMED_EVENT = "outcome_confirmed" as const;

export const confirmToolOutcomeSchema = z.object({
  outcome: z.enum(TOOL_OUTCOME_CONFIRMATIONS),
  note: z.string().trim().max(2000).optional(),
}).strict();
export type ConfirmToolOutcome = z.infer<typeof confirmToolOutcomeSchema>;

/** One uncertain tool call on a task that will block a Retry of that tool. */
export interface UnconfirmedToolOutcome {
  invocationId: string;
  issueId: string;
  runId: string | null;
  connectionId: string | null;
  /** The connection's name as shown on the Apps page, when it still exists. */
  connectionName: string | null;
  toolName: string;
  upstreamToolName: string | null;
  status: "executing" | "failed" | "timed_out";
  errorCode: string | null;
  errorMessage: string | null;
  startedAt: string;
}

export interface UnconfirmedToolOutcomesResponse {
  outcomes: UnconfirmedToolOutcome[];
}

export interface ToolOutcomeConfirmationReceipt {
  invocationId: string;
  outcome: ToolOutcomeConfirmation;
  confirmedAt: string;
  /** False when someone had already confirmed this call; the earlier answer stands. */
  created: boolean;
}
