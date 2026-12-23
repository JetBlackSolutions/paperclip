import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  approvals,
  authUsers,
  companies,
  companyMemberships,
  costEvents,
  createDb,
  documents,
  heartbeatRuns,
  issueApprovals,
  issueComments,
  issueDocuments,
  issueThreadInteractions,
  issues,
  projects,
  routines,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { activityRoutes } from "../routes/activity.js";
import { agentRoutes } from "../routes/agents.js";
import { approvalRoutes } from "../routes/approvals.js";
import { costRoutes } from "../routes/costs.js";
import { dashboardRoutes } from "../routes/dashboard.js";
import { issueRoutes } from "../routes/issues.js";
import { routineRoutes } from "../routes/routines.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
const SECRET = "Undisclosed acquisition";

/** One company with an owner's private project and private task, a second member who is in neither, and a second company. */
describeDb("private work stays private on every company surface", { concurrent: false }, () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db!: ReturnType<typeof createDb>;
  let app!: express.Express;
  let actor: Record<string, unknown>;
  const previousMode = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
  const id = {
    company: randomUUID(), other: randomUUID(), agent: randomUUID(), project: randomUUID(), openProject: randomUUID(),
    issue: randomUUID(), openIssue: randomUUID(), inProject: randomUUID(), comment: randomUUID(), document: randomUUID(),
    approval: randomUUID(), openApproval: randomUUID(), byProject: randomUUID(), byIssue: randomUUID(), openRoutine: randomUUID(),
    stranger: randomUUID(), run: randomUUID(), request: randomUUID(), ownRequest: randomUUID(), openRequest: randomUUID(),
  };

  const person = (userId: string, companyId: string, membershipRole: string) => ({
    type: "board", source: "session", userId, isInstanceAdmin: false, companyIds: [companyId],
    memberships: [{ companyId, status: "active", membershipRole }],
  });
  const owner = person("owner", id.company, "owner");
  const people = {
    admin: person("admin", id.company, "admin"),
    member: person("member", id.company, "operator"),
    viewer: person("viewer", id.company, "viewer"),
  };
  const outsider = person("outsider", id.other, "owner");
  // An agent on a live run of its own, with no part in the private work.
  const stranger = { type: "agent", source: "agent_key", agentId: id.stranger, companyId: id.company, runId: id.run };
  const as = (who: Record<string, unknown>) => { actor = who; return request(app); };
  const company = (path: string) => `/api/companies/${id.company}/${path}`;

  beforeAll(async () => {
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-private-work-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values([
      { id: id.company, name: "One", issuePrefix: "PWA" }, { id: id.other, name: "Two", issuePrefix: "PWB" },
    ]);
    const now = new Date();
    await db.insert(authUsers).values(["owner", "admin", "member", "viewer", "outsider"].map((user) => ({
      id: user, name: user, email: `${user}@example.test`, emailVerified: true, createdAt: now, updatedAt: now,
    })));
    await db.insert(companyMemberships).values([
      ["owner", id.company, "owner"], ["admin", id.company, "admin"], ["member", id.company, "operator"],
      ["viewer", id.company, "viewer"], ["outsider", id.other, "owner"],
    ].map(([principalId, companyId, membershipRole]) => ({
      companyId: companyId!, principalType: "user", principalId: principalId!, status: "active", membershipRole: membershipRole!,
    })));
    await db.insert(agents).values({ id: id.agent, companyId: id.company, name: "Runner", role: "engineer", adapterType: "process", adapterConfig: {} });
    await db.insert(projects).values([
      { id: id.project, companyId: id.company, name: `${SECRET} project`, visibility: "private" },
      { id: id.openProject, companyId: id.company, name: "Open project" },
    ]);
    const task = { companyId: id.company, status: "todo", priority: "medium", createdByUserId: "owner", responsibleUserId: "owner" };
    await db.insert(issues).values([
      { ...task, id: id.issue, title: `${SECRET} task`, visibility: "private", issueNumber: 1, identifier: "PWA-1" },
      { ...task, id: id.inProject, title: `${SECRET} in project`, projectId: id.project, issueNumber: 2, identifier: "PWA-2" },
      { ...task, id: id.openIssue, title: "Open task", issueNumber: 3, identifier: "PWA-3" },
    ]);
    await db.insert(issueComments).values({ id: id.comment, companyId: id.company, issueId: id.issue, authorUserId: "owner", body: SECRET });
    const routine = { companyId: id.company, createdByUserId: "owner", responsibleUserId: "owner", assigneeAgentId: id.agent, status: "paused" };
    await db.insert(routines).values([
      { ...routine, id: id.byProject, title: `${SECRET} by project`, projectId: id.project },
      { ...routine, id: id.byIssue, title: `${SECRET} by task`, parentIssueId: id.issue },
      { ...routine, id: id.openRoutine, title: "Open routine", projectId: id.openProject },
    ]);
    await db.insert(approvals).values([
      { id: id.approval, companyId: id.company, type: "request_board_approval", status: "pending", payload: { title: SECRET } },
      { id: id.openApproval, companyId: id.company, type: "request_board_approval", status: "pending", payload: { title: "Open" } },
    ]);
    await db.insert(issueApprovals).values({ companyId: id.company, issueId: id.issue, approvalId: id.approval });
    await db.insert(costEvents).values([id.project, id.openProject].map((projectId, index) => ({
      companyId: id.company, agentId: id.agent, projectId, provider: "test", model: "test", costCents: 100 * (index + 1), occurredAt: now,
    })));
    const row = { companyId: id.company, actorType: "user", actorId: "owner", action: "test.changed", details: { title: SECRET } };
    await db.insert(activityLog).values([
      { ...row, entityType: "issue", entityId: id.issue },
      { ...row, entityType: "issue_comment", entityId: id.comment },
      { ...row, entityType: "project", entityId: id.project },
      { ...row, entityType: "routine", entityId: id.byProject },
      { ...row, entityType: "routine", entityId: id.byIssue },
      { ...row, entityType: "approval", entityId: id.approval },
      // Named only in the details, and a record that no longer exists.
      { ...row, entityType: "agent", entityId: id.agent, details: { issueId: id.issue, title: SECRET } },
      { ...row, entityType: "routine", entityId: randomUUID() },
      { ...row, entityType: "project", entityId: id.openProject, details: { title: "Open change" } },
      { ...row, entityType: "agent", entityId: id.agent, details: { title: "Open change" } },
    ]);

    app = express();
    app.use(express.json());
    app.use((req, _res, next) => { (req as unknown as { actor: unknown }).actor = actor; next(); });
    for (const router of [activityRoutes(db), agentRoutes(db), approvalRoutes(db), costRoutes(db), dashboardRoutes(db),
      issueRoutes(db, {} as never), routineRoutes(db)]) app.use("/api", router);
    app.use(errorHandler);
  }, 120_000);

  beforeEach(async () => {
    await db.delete(issueDocuments);
    await db.delete(documents);
    await db.insert(documents).values({ id: id.document, companyId: id.company, title: SECRET, format: "markdown", latestBody: SECRET });
    await db.insert(issueDocuments).values({ companyId: id.company, issueId: id.issue, documentId: id.document, key: "plan" });
  });

  afterAll(async () => {
    if (previousMode === undefined) delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    else process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = previousMode;
    await tempDb?.cleanup();
  });

  it.each(Object.entries(people))("shows a company %s only open work in lists and feeds", async (_role, who) => {
    const routineList = await as(who).get(company("routines")).expect(200);
    expect(routineList.body.map((row: { id: string }) => row.id)).toEqual([id.openRoutine]);

    const feeds = [company("activity"), company("audit/agent-actions?actorScope=all&limit=200"), company("costs/by-project"), company("budgets/overview")];
    for (const path of feeds) {
      const response = await as(who).get(path).expect(200);
      expect(response.text, path).not.toContain(SECRET);
      expect(response.text, path).not.toContain(id.project);
    }
    expect((await as(who).get(company("activity"))).body).toHaveLength(2);

    const dashboard = (await as(who).get(company("dashboard")).expect(200)).body;
    expect(dashboard.tasks.open).toBe(1);
    expect(dashboard.pendingApprovals).toBe(1);
  });

  it("keeps spend on private projects in the total without naming them", async () => {
    const rows = (await as(people.member).get(company("costs/by-project")).expect(200)).body as Array<{ projectId: string | null; costCents: number }>;
    expect(rows.map(({ projectId, costCents }) => [projectId, costCents])).toEqual([[id.openProject, 200], [null, 100]]);
  });

  it("shows the owner their own private task and its routine, and not a private project they never joined", async () => {
    const list = (await as(owner).get(company("routines")).expect(200)).body as Array<{ id: string }>;
    expect(new Set(list.map((row) => row.id))).toEqual(new Set([id.byIssue, id.byProject, id.openRoutine]));
    const detail = (await as(owner).get(`/api/routines/${id.byProject}`).expect(200)).body;
    expect(detail.project).toBeNull();
    expect((await as(owner).get(company("activity")).expect(200)).text).toContain(SECRET);
  });

  it("answers for a private routine as for a missing one", async () => {
    for (const routineId of [id.byProject, id.byIssue]) {
      for (const who of [people.member, outsider]) {
        const missing = await as(who).get(`/api/routines/${randomUUID()}`).expect(404);
        for (const path of ["", "/runs", "/revisions", "/description/annotations"]) {
          expect((await as(who).get(`/api/routines/${routineId}${path}`).expect(404)).body).toEqual(missing.body);
        }
        await as(who).patch(`/api/routines/${routineId}`).send({ title: "Taken" }).expect(404);
        await as(who).post(`/api/routines/${routineId}/run`).send({}).expect(404);
        await as(who).post(`/api/routines/${routineId}/triggers`)
          .send({ kind: "schedule", cronExpression: "0 9 * * *", timezone: "UTC" }).expect(404);
      }
    }
    expect((await db.select().from(routines).where(eq(routines.id, id.byProject)))[0]!.title).toContain(SECRET);
  });

  it("does not let a person file a routine or an approval under work they cannot open", async () => {
    const base = { title: "Mine", assigneeAgentId: id.agent };
    await as(people.admin).post(company("routines")).send({ ...base, projectId: id.project }).expect(404);
    await as(people.admin).post(company("routines")).send({ ...base, parentIssueId: id.issue }).expect(404);
    await as(people.admin).patch(`/api/routines/${id.openRoutine}`).send({ projectId: id.project }).expect(404);
    const before = await db.$count(approvals);
    await as(people.admin).post(company("approvals"))
      .send({ type: "request_board_approval", payload: { title: "x" }, issueIds: [id.issue] }).expect(404);
    expect(await db.$count(approvals)).toBe(before);
  });

  it("answers for run state on a private task as for a missing task", async () => {
    for (const path of ["live-runs", "active-run", "execution"]) {
      await as(people.member).get(`/api/issues/${id.issue}/${path}`).expect(404);
      await as(owner).get(`/api/issues/${id.issue}/${path}`).expect(200);
    }
    for (const path of ["accepted-plan-decompositions", "feedback-votes", "feedback-traces"]) {
      await as(people.member).get(`/api/issues/${id.issue}/${path}`).expect(404);
    }
  });

  // Reads the route table from source so that a new task write is covered the day it is added.
  it("refuses every task write on a private task, before validating it", async () => {
    const source = readFileSync(fileURLToPath(new URL("../routes/issues.ts", import.meta.url)), "utf8");
    const writes = [...source.matchAll(/router\.(post|put|patch|delete)\(\s*"(\/issues\/:id[^"]*)"/g)]
      .map((match) => [match[1] as "post" | "put" | "patch" | "delete", match[2]!] as const);
    expect(writes.length).toBeGreaterThan(50);
    for (const who of [people.member, people.admin, outsider]) {
      for (const [method, route] of writes) {
        const path = (issueRef: string) => `/api${route.replace(":id", issueRef).replace(":key", "plan")
          .replace(":commentId", id.comment).replace(/:\w+/g, randomUUID())}`;
        const answer = await as(who)[method](path(id.issue)).send({});
        expect([route, answer.status, answer.body]).toEqual([route, 404, { error: "Issue not found" }]);
      }
      // A guessed identifier must not tell a private task from an unused number.
      const guessed = await as(who).post("/api/issues/PWA-1/checkout").send({});
      const unused = await as(who).post("/api/issues/PWA-999/checkout").send({});
      expect([guessed.status, guessed.body]).toEqual([unused.status, unused.body]);
    }
    expect(await db.$count(issueDocuments)).toBe(1);
    await as(owner).delete(`/api/issues/${id.issue}/documents/plan`).expect(200);
  });

  it("refuses a running agent every kind of write on a private task it has no part in", async () => {
    await db.insert(agents).values({ id: id.stranger, companyId: id.company, name: "Stranger", role: "engineer", adapterType: "process", adapterConfig: {} });
    await db.insert(heartbeatRuns).values({ id: id.run, companyId: id.company, agentId: id.stranger, status: "running" });
    const card = { companyId: id.company, kind: "request_confirmation", payload: { version: 1 as const, prompt: "Go?" } };
    await db.insert(issueThreadInteractions).values([
      { ...card, id: id.request, issueId: id.issue, createdByUserId: "owner" },
      { ...card, id: id.ownRequest, issueId: id.issue, createdByAgentId: id.stranger },
      { ...card, id: id.openRequest, issueId: id.openIssue, createdByUserId: "owner" },
    ]);
    const before = (await db.select().from(issues).where(eq(issues.id, id.issue)))[0];
    const tasks = await db.$count(issues);
    const at = (path: string) => `/api/issues/${id.issue}${path}`;
    const attempts: Array<["post" | "put" | "patch" | "delete", string, object]> = [
      ["put", at("/title"), { title: "Taken" }],
      ["patch", at(""), { title: "Taken" }],
      ["patch", at(""), { status: "done" }],
      ["patch", at(""), { assigneeAgentId: id.stranger }],
      ["delete", at(""), {}],
      ["post", at("/checkout"), { agentId: id.stranger, expectedStatuses: ["todo"] }],
      ["post", at("/release"), {}],
      ["post", at("/comments"), { body: "hello" }],
      ["post", at("/children"), { title: "Child" }],
      ["post", company("issues"), { title: "Child", parentId: id.issue }],
      ["put", at("/documents/plan"), { title: "Plan", format: "markdown", body: "Taken" }],
      ["post", at("/work-products"), { type: "document", provider: "test", title: "Output" }],
      ["put", at("/watchdog"), { agentId: id.stranger }],
      ["post", at("/interactions"), { kind: "request_confirmation", payload: { version: 1, prompt: "Ok?" } }],
      ["post", at(`/interactions/${id.request}/accept`), {}],
      ["post", at(`/interactions/${id.request}/reject`), { reason: "no" }],
      ["post", at(`/interactions/${id.ownRequest}/withdraw`), {}],
      ["post", at("/inbox-archive"), {}],
      ["post", at("/access-grants"), { subjectType: "agent", subjectId: id.stranger }],
    ];
    const answers = [];
    for (const [method, path, body] of attempts) {
      const answer = await as(stranger)[method](path).send(body);
      if (![403, 404].includes(answer.status) || answer.text.includes(SECRET)) answers.push([method, path, answer.status, answer.text.slice(0, 160)]);
    }
    expect(answers).toEqual([]);
    expect((await db.select().from(issues).where(eq(issues.id, id.issue)))[0]).toEqual(before);
    expect(await db.$count(issues)).toBe(tasks);
    expect((await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, id.issue)))
      .map((row) => row.status)).toEqual(["pending", "pending"]);
    // The same agent still works on open tasks.
    await as(stranger).post(`/api/issues/${id.openIssue}/interactions/${id.openRequest}/accept`).send({}).expect(200);
    await as(stranger).post(`/api/issues/${id.openIssue}/checkout`).send({ agentId: id.stranger, expectedStatuses: ["todo"] }).expect(200);
  });
});
