import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents, applyPendingMigrations, authUsers, companies, companyMemberships, createDb, dotAgentBindings, dotMailboxItems,
  dotRunnerAssignments, heartbeatRuns, issues,
} from "@paperclipai/db";
import { assertNoExternalOverlap } from "../modules/external-agents/admission.js";
import { executionProjectionForRun } from "../services/execution-projection.js";
import { heartbeatService } from "../services/heartbeat.js";
import { reconcileDotNativeTerminalRun } from "../services/native-runtime/dot-terminal-reconciliation.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_DOT_TERMINAL_FENCE_TEST_DATABASE_URL");

// A Dot run can fail before its Dot settles, for example when the Dot runner
// process exits. Its assignment then stays accepted, and the external admission
// guard holds every later run for the agent, so a chat question never gets a reply.
describe("Dot assignment left accepted by a terminal run", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    if (externalUrl) await applyPendingMigrations(externalUrl);
    else temporary = await startEmbeddedPostgresTestDatabase("paperclip-dot-terminal-fence-");
    db = createDb(externalUrl ?? temporary!.connectionString);
  }, 120_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });

  async function leakedAssignment(runStatus: "failed" | "interrupted" | "succeeded" = "failed") {
    const userId = randomUUID();
    await db.insert(authUsers).values({
      id: userId, name: "Ryan", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date(),
    });
    const [company] = await db.insert(companies).values({
      name: "Dot fence", issuePrefix: `DF${randomUUID().replaceAll("-", "").slice(0, 8)}`, defaultResponsibleUserId: userId,
    }).returning();
    await db.insert(companyMemberships).values({
      companyId: company!.id, principalType: "user", principalId: userId, membershipRole: "owner", status: "active",
    });
    const [agent] = await db.insert(agents).values({
      companyId: company!.id, name: "Jet", adapterType: "paperclip_runner", status: "idle",
      adapterConfig: { provider: "openai_dot", allowUnmeteredProvider: true },
    }).returning();
    const [binding] = await db.insert(dotAgentBindings).values({
      companyId: company!.id, agentId: agent!.id, operatorId: userId, providerKind: "openai_dot",
      generation: 1, status: "ready", readyAt: new Date(),
    }).returning();
    await db.update(agents).set({ adapterConfig: { ...agent!.adapterConfig, dotBindingId: binding!.id } })
      .where(eq(agents.id, agent!.id));
    const [issue] = await db.insert(issues).values({
      companyId: company!.id, title: "Chat with Jet", status: "todo", assigneeAgentId: agent!.id, responsibleUserId: userId,
    }).returning();
    const [failedRun] = await db.insert(heartbeatRuns).values({
      companyId: company!.id, agentId: agent!.id, issueId: issue!.id, nativeIssueId: issue!.id,
      status: runStatus, runtimeMode: "native", driverKind: "openai_dot_mcp",
      errorCode: "native_session_interrupted", startedAt: new Date(Date.now() - 60_000), finishedAt: new Date(),
      // Runs started before an upgrade keep their older input schema.
      runnerProfileJson: { nativeExecutionInput: { schema: "paperclip.native-execution-input.v6", provider: {
        kind: "openai_dot", binding: { companyId: company!.id, agentId: agent!.id, bindingId: binding!.id, bindingGeneration: 1 },
      } } },
    }).returning();
    const [assignment] = await db.insert(dotRunnerAssignments).values({
      companyId: company!.id, bindingId: binding!.id, bindingGeneration: 1, runId: failedRun!.id, agentId: agent!.id,
      normalizedSessionId: randomUUID(), turnId: randomUUID(), controllerGeneration: 1, catalogDigest: "digest",
      status: "accepted", projection: {}, acceptBy: new Date(Date.now() - 50 * 60_000),
      expiresAt: new Date(Date.now() - 60_000), acceptedAt: new Date(Date.now() - 55 * 60_000),
    }).returning();
    return { company: company!, agent: agent!, binding: binding!, issue: issue!, failedRun: failedRun!, assignment: assignment! };
  }

  const overlap = (companyId: string, agentId: string) =>
    db.transaction(tx => assertNoExternalOverlap(tx, companyId, agentId));

  it.each(["failed", "interrupted"] as const)("fences the assignment when its run ends %s", async runStatus => {
    const f = await leakedAssignment(runStatus);
    await expect(overlap(f.company.id, f.agent.id)).rejects.toThrow("External work is live or unresolved");

    await reconcileDotNativeTerminalRun(db, f.failedRun);

    const [assignment] = await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, f.assignment.id));
    expect(assignment?.status).toBe("fenced");
    const revoked = await db.select().from(dotMailboxItems).where(and(
      eq(dotMailboxItems.assignmentId, f.assignment.id), eq(dotMailboxItems.kind, "authority_revoked")));
    expect(revoked).toHaveLength(1);
    await expect(overlap(f.company.id, f.agent.id)).resolves.toBeUndefined();
  });

  // The Runner records a succeeded run as terminal before its finish receipt
  // settles the assignment. Fencing it first would revoke a normal completion.
  it("leaves a succeeded run's assignment for its finish receipt to settle", async () => {
    const f = await leakedAssignment("succeeded");
    // A queued follow-up makes the queue consider this agent.
    await db.insert(heartbeatRuns).values({
      companyId: f.company.id, agentId: f.agent.id, issueId: f.issue.id, status: "queued",
      invocationSource: "on_demand", triggerDetail: "manual", contextSnapshot: { issueId: f.issue.id },
    });
    const heartbeat = heartbeatService(db);

    await reconcileDotNativeTerminalRun(db, f.failedRun);
    await heartbeat.resumeQueuedRuns();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);

    const [assignment] = await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, f.assignment.id));
    expect(assignment?.status).toBe("accepted");
    const revoked = await db.select().from(dotMailboxItems).where(and(
      eq(dotMailboxItems.assignmentId, f.assignment.id), eq(dotMailboxItems.kind, "authority_revoked")));
    expect(revoked).toHaveLength(0);
  }, 60_000);

  it("releases a later queued chat run that the leaked assignment was holding", async () => {
    const f = await leakedAssignment();
    const [queued] = await db.insert(heartbeatRuns).values({
      companyId: f.company.id, agentId: f.agent.id, issueId: f.issue.id, status: "queued",
      invocationSource: "on_demand", triggerDetail: "manual", contextSnapshot: { issueId: f.issue.id },
      createdAt: new Date(Date.now() - 2 * 24 * 60 * 60_000),
    }).returning();
    // While held, the chat names the wait instead of an unexplained one.
    expect(await executionProjectionForRun(db, f.company.id, queued!.id))
      .toMatchObject({ phase: "queued", cause: "external_agent_overlap", label: "Waiting for the agent's earlier work" });
    const heartbeat = heartbeatService(db);

    await heartbeat.resumeQueuedRuns();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);

    const [assignment] = await db.select().from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, f.assignment.id));
    expect(assignment?.status).toBe("fenced");
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, queued!.id));
    expect(run?.status).not.toBe("queued");
    expect(run?.errorCode).not.toBe("issue_assignee_changed");
  }, 60_000);
});
