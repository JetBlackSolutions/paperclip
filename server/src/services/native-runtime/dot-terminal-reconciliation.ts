import { heartbeatRuns, type Db } from "@paperclipai/db";
import { dotRunnerBroker } from "../dot-runner-broker.js";
import { logger } from "../../middleware/logger.js";

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

/** Call only after run projection commits and outside issue/run transactions.
 * A run can fail before its Dot settles, for example when the Dot runner process
 * exits. Its assignment then stays accepted and the external admission guard
 * holds every later run for the agent. Fence it as soon as the run ends
 * unsuccessfully. A succeeded run's finish receipt settles its assignment after
 * the run is terminal, so fencing it here would revoke a normal completion.
 * Any input schema version is accepted: runs started before an upgrade still
 * hold their assignment.
 */
export async function reconcileDotNativeTerminalRun(db: Db, run: Pick<typeof heartbeatRuns.$inferSelect,
  "id" | "companyId" | "agentId" | "runtimeMode" | "status" | "runnerProfileJson">): Promise<void> {
  if (run.runtimeMode !== "native" || !["failed", "cancelled", "timed_out", "interrupted"].includes(run.status)) return;
  const provider = record(record(record(run.runnerProfileJson).nativeExecutionInput).provider);
  const binding = record(provider.binding);
  if ((provider.kind !== "openai_dot" && provider.kind !== "grok_bot")
      || binding.companyId !== run.companyId || binding.agentId !== run.agentId
      || typeof binding.bindingId !== "string" || !binding.bindingId) return;
  await dotRunnerBroker(db).reconcileTerminalAssignments(run.companyId, run.agentId, binding.bindingId, { excludeSucceeded: true }).catch(err => {
    logger.warn({ err, runId: run.id, bindingId: binding.bindingId }, "Dot terminal assignment reconciliation deferred to the queue");
  });
}
