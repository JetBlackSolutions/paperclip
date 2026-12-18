import { sql } from "drizzle-orm";
import { toolCallEvents, toolInvocations } from "@paperclipai/db";
import { TOOL_OUTCOME_CONFIRMED_EVENT } from "@paperclipai/shared";

// Kept free of service imports: the recovery fence depends on this file, and
// it must not pull the fence into the server's large import cycle.

/**
 * Statuses whose upstream effect Paperclip cannot prove either way. A call that
 * was refused before dispatch never gets `startedAt`, so it is not uncertain.
 */
export const UNCERTAIN_TOOL_INVOCATION_STATUSES = ["executing", "failed", "timed_out"] as const;

/**
 * True while no person has confirmed this invocation's outcome. The recovery
 * fence and the task notice share this condition so they always agree.
 * Backed by `tool_call_events_invocation_idx`.
 */
export function toolOutcomeNotConfirmed() {
  return sql`not exists (select 1 from ${toolCallEvents}
    where ${toolCallEvents.invocationId} = ${toolInvocations.id}
      and ${toolCallEvents.companyId} = ${toolInvocations.companyId}
      and ${toolCallEvents.eventType} = ${TOOL_OUTCOME_CONFIRMED_EVENT})`;
}
