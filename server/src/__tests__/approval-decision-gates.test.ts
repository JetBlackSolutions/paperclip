import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  agents,
  approvals,
  authUsers,
  budgetIncidents,
  budgetPolicies,
  companies,
  companyMemberships,
  createDb,
  issues,
  principalPermissionGrants,
  projects,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { agentRoutes } from "../routes/agents.js";
import { approvalRoutes } from "../routes/approvals.js";
import { companyRoutes } from "../routes/companies.js";
import { costRoutes } from "../routes/costs.js";
import { readableIssueIds, readableProjectIds } from "../services/authorization.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

/**
 * Every way of deciding an approval needs the right to decide one: an owner, or an admin or operator given
 * "approvals:decide". That includes the side doors: raising a budget past a hard stop or resolving the stop
 * (both settle the approval the stop opened), terminating an agent whose hire is waiting, and cancelling someone
 * else's request.
 */
describeDb("approval decisions through every door", { concurrent: false }, () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db!: ReturnType<typeof createDb>;
  let app!: express.Express;
  let actor: Record<string, unknown>;
  const id = {
    company: randomUUID(), other: randomUUID(), worker: randomUUID(), hire: randomUUID(),
    policy: randomUUID(), incident: randomUUID(), stopApproval: randomUUID(), hireApproval: randomUUID(), request: randomUUID(),
    issue: randomUUID(), otherIssue: randomUUID(), project: randomUUID(), otherProject: randomUUID(),
  };
  const person = (userId: string, membershipRole: string, companyId = id.company) => ({
    type: "board", source: "session", userId, isInstanceAdmin: false, companyIds: [companyId],
    memberships: [{ companyId, status: "active", membershipRole }],
  });
  const owner = person("owner", "owner");
  const admin = person("admin", "admin");
  const allowed = person("allowed", "operator");
  const operator = person("operator", "operator");
  const as = (who: Record<string, unknown>) => { actor = who; return request(app); };
  const status = async (approvalId: string) => (await db.select().from(approvals).where(eq(approvals.id, approvalId)))[0]!.status;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-decision-gates-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values([
      { id: id.company, name: "One", issuePrefix: "DGA", budgetMonthlyCents: 1000 },
      { id: id.other, name: "Two", issuePrefix: "DGB" },
    ]);
    const now = new Date();
    await db.insert(authUsers).values(["owner", "admin", "allowed", "operator"].map((user) => ({
      id: user, name: user, email: `${user}@example.test`, emailVerified: true, createdAt: now, updatedAt: now,
    })));
    await db.insert(companyMemberships).values([["owner", "owner"], ["admin", "admin"], ["allowed", "operator"], ["operator", "operator"]]
      .map(([principalId, membershipRole]) => ({
        companyId: id.company, principalType: "user", principalId: principalId!, status: "active", membershipRole: membershipRole!,
      })));
    await db.insert(principalPermissionGrants).values([
      { companyId: id.company, principalType: "user", principalId: "allowed", permissionKey: "approvals:decide" },
      // An admin's usual grants, so the only thing between them and a decision is the decision right itself.
      ...["agents:create", "agents:configure"].map((permissionKey) => ({ companyId: id.company, principalType: "user", principalId: "admin", permissionKey })),
    ]);
    await db.insert(agents).values([
      { id: id.worker, companyId: id.company, name: "Worker", role: "engineer", adapterType: "process", adapterConfig: {} },
      { id: id.hire, companyId: id.company, name: "Hire", role: "engineer", adapterType: "process", adapterConfig: {}, status: "pending_approval" },
    ]);
    await db.insert(issues).values([
      { id: id.issue, companyId: id.company, title: "Ours", status: "todo", priority: "medium", issueNumber: 1, identifier: "DGA-1" },
      { id: id.otherIssue, companyId: id.other, title: "Theirs", status: "todo", priority: "medium", issueNumber: 1, identifier: "DGB-1" },
    ]);
    await db.insert(projects).values([
      { id: id.project, companyId: id.company, name: "Ours" }, { id: id.otherProject, companyId: id.other, name: "Theirs" },
    ]);

    app = express();
    app.use(express.json());
    app.use((req, _res, next) => { (req as unknown as { actor: unknown }).actor = actor; next(); });
    for (const router of [agentRoutes(db), approvalRoutes(db), costRoutes(db)]) app.use("/api", router);
    app.use("/api/companies", companyRoutes(db));
    app.use(errorHandler);
  }, 120_000);

  beforeEach(async () => {
    // A hard stop on the company budget, with the approval it opened; a pending hire; a request from the operator.
    await db.delete(budgetIncidents);
    await db.delete(budgetPolicies);
    await db.delete(approvals);
    await db.insert(approvals).values([
      { id: id.stopApproval, companyId: id.company, type: "budget_override_required", status: "pending", payload: {} },
      { id: id.hireApproval, companyId: id.company, type: "hire_agent", status: "pending", payload: { agentId: id.hire } },
      { id: id.request, companyId: id.company, type: "request_board_approval", status: "pending", payload: { title: "Please" }, requestedByUserId: "operator" },
    ]);
    const start = new Date(); start.setUTCDate(1); start.setUTCHours(0, 0, 0, 0);
    const end = new Date(start); end.setUTCMonth(end.getUTCMonth() + 1);
    await db.insert(budgetPolicies).values({
      id: id.policy, companyId: id.company, scopeType: "company", scopeId: id.company, windowKind: "calendar_month_utc", amount: 1000,
    });
    await db.insert(budgetIncidents).values({
      id: id.incident, companyId: id.company, policyId: id.policy, scopeType: "company", scopeId: id.company, metric: "billed_cents",
      windowKind: "calendar_month_utc", windowStart: start, windowEnd: end, thresholdType: "hard", amountLimit: 1000, amountObserved: 1200,
      status: "open", approvalId: id.stopApproval,
    });
  });

  afterAll(async () => { await tempDb?.cleanup(); });

  it("refuses every budget door that would settle a hard stop's approval to someone who may not decide", async () => {
    const company = `/api/companies/${id.company}`;
    const doors: Array<[string, string, Record<string, unknown>]> = [
      ["post", `${company}/budget-incidents/${id.incident}/resolve`, { action: "raise_budget_and_resume", amount: 5000 }],
      ["post", `${company}/budget-incidents/${id.incident}/resolve`, { action: "keep_paused" }],
      ["patch", `${company}/budgets`, { budgetMonthlyCents: 5000 }],
      ["post", `${company}/budgets/policies`, { scopeType: "company", scopeId: id.company, amount: 5000, windowKind: "calendar_month_utc" }],
      ["patch", company, { budgetMonthlyCents: 5000 }],
    ];
    for (const who of [admin, operator]) {
      for (const [method, path, body] of doors) {
        const answer = await (as(who) as any)[method](path).send(body);
        expect([path, answer.status, answer.body.error]).toEqual([path, 403, "approval_decision_not_allowed"]);
      }
    }
    expect(await status(id.stopApproval)).toBe("pending");
    expect((await db.select().from(budgetIncidents).where(eq(budgetIncidents.id, id.incident)))[0]!.status).toBe("open");
  });

  // A new hard stop and the approval it opened, with fresh ids, so one person's success cannot pass for another's.
  const freshStop = async () => {
    const stop = { policy: randomUUID(), incident: randomUUID(), approval: randomUUID() };
    await db.delete(budgetIncidents);
    await db.delete(budgetPolicies);
    await db.insert(approvals).values({ id: stop.approval, companyId: id.company, type: "budget_override_required", status: "pending", payload: {} });
    const start = new Date(); start.setUTCDate(1); start.setUTCHours(0, 0, 0, 0);
    const end = new Date(start); end.setUTCMonth(end.getUTCMonth() + 1);
    await db.insert(budgetPolicies).values({
      id: stop.policy, companyId: id.company, scopeType: "company", scopeId: id.company, windowKind: "calendar_month_utc", amount: 1000,
    });
    await db.insert(budgetIncidents).values({
      id: stop.incident, companyId: id.company, policyId: stop.policy, scopeType: "company", scopeId: id.company, metric: "billed_cents",
      windowKind: "calendar_month_utc", windowStart: start, windowEnd: end, thresholdType: "hard", amountLimit: 1000, amountObserved: 1200,
      status: "open", approvalId: stop.approval,
    });
    return stop;
  };
  const settled = async (stop: { incident: string; approval: string }) => {
    const [approval] = await db.select().from(approvals).where(eq(approvals.id, stop.approval));
    const [incident] = await db.select().from(budgetIncidents).where(eq(budgetIncidents.id, stop.incident));
    return { approval: approval!.status, decidedBy: approval!.decidedByUserId, incident: incident!.status };
  };

  for (const [name, who] of [["an owner", owner], ["an operator an owner allowed", allowed]] as const) {
    it(`lets ${name} settle a hard stop by raising the budget and resuming`, async () => {
      const stop = await freshStop();
      expect(await settled(stop)).toEqual({ approval: "pending", decidedBy: null, incident: "open" });
      const answer = await as(who).post(`/api/companies/${id.company}/budget-incidents/${stop.incident}/resolve`)
        .send({ action: "raise_budget_and_resume", amount: 5000 });
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      expect(answer.body.status).toBe("resolved");
      expect(await settled(stop)).toEqual({ approval: "approved", decidedBy: who.userId, incident: "resolved" });
      expect((await db.select().from(budgetPolicies).where(eq(budgetPolicies.id, stop.policy)))[0]!.amount).toBe(5000);
    });

    it(`lets ${name} settle a hard stop by keeping the work paused`, async () => {
      const stop = await freshStop();
      const answer = await as(who).post(`/api/companies/${id.company}/budget-incidents/${stop.incident}/resolve`).send({ action: "keep_paused" });
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      expect(answer.body.status).toBe("dismissed");
      expect(await settled(stop)).toEqual({ approval: "rejected", decidedBy: who.userId, incident: "dismissed" });
    });

    it(`lets ${name} raise the company budget past a hard stop, which settles its approval`, async () => {
      const stop = await freshStop();
      const answer = await as(who).patch(`/api/companies/${id.company}/budgets`).send({ budgetMonthlyCents: 5000 });
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      expect(await settled(stop)).toEqual({ approval: "approved", decidedBy: who.userId, incident: "resolved" });
    });
  }

  it("leaves budget changes that decide nothing to whoever could make them before", async () => {
    await db.update(budgetIncidents).set({ status: "resolved" });
    const answer = await as(admin).patch(`/api/companies/${id.company}/budgets`).send({ budgetMonthlyCents: 2000 });
    expect(answer.body.error).not.toBe("approval_decision_not_allowed");
  });

  it("does not let terminating a waiting hire reject it for someone who may not decide", async () => {
    const refused = await as(admin).post(`/api/agents/${id.hire}/terminate`).send({});
    expect([refused.status, refused.body.error]).toEqual([403, "approval_decision_not_allowed"]);
    expect((await db.select().from(agents).where(eq(agents.id, id.hire)))[0]!.status).toBe("pending_approval");
    expect(await status(id.hireApproval)).toBe("pending");
  });

  it("lets a requester withdraw their own request, and nobody else close it without the right to decide", async () => {
    const other = person("admin", "admin");
    const refused = await as(other).post(`/api/approvals/${id.request}/cancel`).send({});
    expect([refused.status, refused.body.error]).toEqual([403, "approval_decision_not_allowed"]);
    expect(await status(id.request)).toBe("pending");
    const own = await as(operator).post(`/api/approvals/${id.request}/cancel`).send({});
    expect(own.status, JSON.stringify(own.body)).toBe(200);
  });

  it("keeps someone who reads all work inside the company they asked about", async () => {
    const everything = { type: "board", source: "local_implicit", userId: "local-board", isInstanceAdmin: true, companyIds: [id.company] };
    expect([...await readableIssueIds(db, everything as never, id.company, [id.issue, id.otherIssue])]).toEqual([id.issue]);
    expect([...await readableProjectIds(db, everything as never, id.company, [id.project, id.otherProject])]).toEqual([id.project]);
  });
});
