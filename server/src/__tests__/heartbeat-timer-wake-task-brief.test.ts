import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import { prepareHeartbeatTaskContext } from "../services/heartbeat/task-context.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping timer wake task brief tests: ${support.reason}`);

describePostgres("heartbeat task brief on a timer wake", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("heartbeat-timer-wake-brief-");
    db = createDb(temporary.connectionString);
  }, 30_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  it("delivers no task brief, not the string \"null\", on a timer wake without a task", async () => {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Timer wake fixture", issuePrefix: `T${companyId.slice(0, 6)}` });
    const [agent] = await db.insert(agents).values({ id: agentId, companyId, name: "Timer reader",
      adapterType: "process", status: "idle" }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId,
      status: "running", invocationSource: "timer" }).returning();
    const context: Record<string, unknown> = { wakeReason: "heartbeat_timer", paperclipTaskMarkdown: "stale brief" };
    await prepareHeartbeatTaskContext(db, {
      run: run!, agent: agent!, task: { issueRef: null, issueContext: null, context, taskSession: null },
      policy: { trustPreset: { kind: "standard" }, experimentalInstanceSettings: {} },
      services: { issuesSvc: { getAncestors: async () => [] }, getPinnedSkillTestContext: async () => null },
    });
    for (const key of ["paperclipTaskMarkdown", "paperclipTaskMarkdownAssignment", "paperclipTaskMarkdownCompact",
      "paperclipTaskMarkdownAssignmentCompact"]) {
      expect(context, key).not.toHaveProperty(key);
    }
  });
});
