import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import {
  heartbeatRuns,
  toolCallEvents,
  toolConnections,
  toolInvocations,
  type Db,
} from "@paperclipai/db";
import {
  TOOL_OUTCOME_CONFIRMED_EVENT,
  type ToolOutcomeConfirmation,
  type ToolOutcomeConfirmationReceipt,
  type UnconfirmedToolOutcome,
} from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import { HttpError } from "../errors.js";
import { toolOutcomeNotConfirmed, UNCERTAIN_TOOL_INVOCATION_STATUSES } from "./tool-outcome-fence.js";

/** Activity action recorded when a person confirms an uncertain call. */
export const TOOL_OUTCOME_CONFIRMED_ACTION = "tool_gateway.outcome_confirmed";

/** Most uncertain calls a task lists at once; older ones remain confirmable by id. */
const LIST_LIMIT = 25;

/** Uncertain non-read calls on a task: the ones a Retry would refuse to repeat. */
function uncertainOnIssue(companyId: string, issueId: string) {
  return and(
    eq(toolInvocations.companyId, companyId),
    eq(toolInvocations.issueId, issueId),
    sql`${toolInvocations.riskLevel} is distinct from 'read'`,
    inArray(toolInvocations.status, [...UNCERTAIN_TOOL_INVOCATION_STATUSES]),
    isNotNull(toolInvocations.startedAt),
    // A call in a live run is still in flight, not uncertain. Only a finished
    // run leaves an outcome nobody will report.
    isNotNull(heartbeatRuns.finishedAt),
    toolOutcomeNotConfirmed(),
  );
}

export class ToolOutcomeConfirmationError extends HttpError {
  constructor(status: number, message: string, readonly reasonCode: string) {
    super(status, message, { reasonCode });
  }
}

export async function listUnconfirmedToolOutcomes(db: Db, input: {
  companyId: string; issueId: string;
}): Promise<UnconfirmedToolOutcome[]> {
  const rows = await db.select({
    invocationId: toolInvocations.id,
    issueId: toolInvocations.issueId,
    runId: toolInvocations.runId,
    connectionId: toolInvocations.connectionId,
    connectionName: toolConnections.name,
    toolName: toolInvocations.toolName,
    upstreamToolName: toolInvocations.upstreamToolName,
    status: toolInvocations.status,
    errorCode: toolInvocations.errorCode,
    errorMessage: toolInvocations.errorMessage,
    startedAt: toolInvocations.startedAt,
  }).from(toolInvocations)
    .innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, toolInvocations.runId),
      eq(heartbeatRuns.companyId, toolInvocations.companyId)))
    .leftJoin(toolConnections, and(eq(toolConnections.id, toolInvocations.connectionId),
      eq(toolConnections.companyId, toolInvocations.companyId)))
    .where(uncertainOnIssue(input.companyId, input.issueId))
    .orderBy(desc(toolInvocations.startedAt))
    .limit(LIST_LIMIT);
  return rows.map(row => ({
    ...row,
    issueId: row.issueId ?? input.issueId,
    status: row.status as UnconfirmedToolOutcome["status"],
    startedAt: row.startedAt!.toISOString(),
  }));
}

/**
 * Record a person's answer for one uncertain call and release its fence.
 * Append-only: the invocation row keeps its original status for audit, and a
 * second confirmation returns the first answer instead of replacing it.
 */
export async function confirmToolOutcome(db: Db, input: {
  companyId: string; issueId: string; invocationId: string;
  outcome: ToolOutcomeConfirmation; note?: string | null; actorUserId: string;
}): Promise<ToolOutcomeConfirmationReceipt> {
  const publications: ActivityPublication[] = [];
  const receipt = await db.transaction(async (tx) => {
    // Lock the invocation so two people confirming at once record one answer.
    const [invocation] = await tx.select().from(toolInvocations).where(and(
      eq(toolInvocations.id, input.invocationId),
      eq(toolInvocations.companyId, input.companyId),
      eq(toolInvocations.issueId, input.issueId),
    )).for("update").limit(1);
    if (!invocation) {
      throw new ToolOutcomeConfirmationError(404, "Tool call not found on this task", "tool_invocation_not_found");
    }

    const [existing] = await tx.select({ reasonCode: toolCallEvents.reasonCode, createdAt: toolCallEvents.createdAt })
      .from(toolCallEvents).where(and(
        eq(toolCallEvents.companyId, input.companyId),
        eq(toolCallEvents.invocationId, invocation.id),
        eq(toolCallEvents.eventType, TOOL_OUTCOME_CONFIRMED_EVENT),
      )).orderBy(toolCallEvents.createdAt).limit(1);
    if (existing) {
      return { invocationId: invocation.id, outcome: existing.reasonCode as ToolOutcomeConfirmation,
        confirmedAt: existing.createdAt.toISOString(), created: false };
    }

    const [run] = invocation.runId
      ? await tx.select({ finishedAt: heartbeatRuns.finishedAt }).from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.id, invocation.runId), eq(heartbeatRuns.companyId, input.companyId))).limit(1)
      : [];
    const uncertain = invocation.riskLevel !== "read" && invocation.startedAt !== null &&
      (UNCERTAIN_TOOL_INVOCATION_STATUSES as readonly string[]).includes(invocation.status);
    if (!uncertain) {
      throw new ToolOutcomeConfirmationError(409, "This tool call's outcome is already known; nothing needs confirming",
        "tool_outcome_not_uncertain");
    }
    if (!run?.finishedAt) {
      throw new ToolOutcomeConfirmationError(409, "This tool call's run is still active. Wait for the run to finish, then confirm.",
        "tool_outcome_run_active");
    }

    const note = input.note?.trim() || null;
    const [event] = await tx.insert(toolCallEvents).values({
      companyId: input.companyId,
      eventType: TOOL_OUTCOME_CONFIRMED_EVENT,
      actorType: "user",
      actorId: input.actorUserId,
      agentId: invocation.agentId,
      runId: invocation.runId,
      issueId: invocation.issueId,
      connectionId: invocation.connectionId,
      catalogEntryId: invocation.catalogEntryId,
      applicationId: invocation.applicationId,
      invocationId: invocation.id,
      toolName: invocation.toolName,
      outcome: "success",
      reasonCode: input.outcome,
      metadata: { outcome: input.outcome, note, previousStatus: invocation.status },
    }).returning({ createdAt: toolCallEvents.createdAt });

    await logActivity(tx as unknown as Db, {
      companyId: input.companyId,
      actorType: "user",
      actorId: input.actorUserId,
      action: TOOL_OUTCOME_CONFIRMED_ACTION,
      entityType: "issue",
      entityId: input.issueId,
      agentId: invocation.agentId,
      runId: invocation.runId,
      issueId: input.issueId,
      details: {
        invocationId: invocation.id,
        connectionId: invocation.connectionId,
        toolName: invocation.toolName,
        previousStatus: invocation.status,
        outcome: input.outcome,
        note,
      },
    }, publications);

    return { invocationId: invocation.id, outcome: input.outcome,
      confirmedAt: event.createdAt.toISOString(), created: true };
  });
  for (const publication of publications) {
    try { publishActivity(publication); }
    catch (err) { logger.warn({ err, invocationId: input.invocationId }, "Failed to publish tool outcome confirmation activity"); }
  }
  return receipt;
}
