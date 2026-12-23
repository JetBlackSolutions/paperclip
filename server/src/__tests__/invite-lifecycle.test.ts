import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { authUsers, companies, companyMemberships, createDb, invites, joinRequests } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { accessRoutes } from "../routes/access.js";
import { accessService } from "../services/access.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
const HOUR = 3_600_000;

/** Who a company invite lets in, when, and how often, against a real database. */
describeDb("a person's company invite", { concurrent: false }, () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db!: ReturnType<typeof createDb>;
  const company = randomUUID();
  const users = ["owner", "admin", "operator", "viewer", "ana", "ben"];

  const membership = (userId: string) => db.select().from(companyMemberships)
    .where(and(eq(companyMemberships.companyId, company), eq(companyMemberships.principalId, userId))).then((rows) => rows[0] ?? null);

  /** A request as this person, with the memberships the database holds for them now. */
  async function as(userId: string) {
    const memberships = await db.select().from(companyMemberships).where(eq(companyMemberships.principalId, userId));
    const active = memberships.filter((row) => row.status === "active");
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as { actor: unknown }).actor = {
        type: "board", source: "session", userId, isInstanceAdmin: false, companyIds: active.map((row) => row.companyId),
        memberships: active.map(({ companyId, status, membershipRole }) => ({ companyId, status, membershipRole })),
      };
      next();
    });
    app.use("/api", accessRoutes(db, { deploymentMode: "authenticated", deploymentExposure: "private", bindHost: "127.0.0.1", allowedHostnames: [] }));
    app.use(errorHandler);
    return request(app);
  }
  const accept = async (userId: string, token: string) => (await as(userId)).post(`/api/invites/${token}/accept`).send({ requestType: "human" });

  async function link(change: Partial<typeof invites.$inferInsert> = {}) {
    const token = `pcp_invite_${randomUUID()}`;
    await db.insert(invites).values({
      companyId: company, inviteType: "company_join", allowedJoinTypes: "human", invitedByUserId: "owner",
      tokenHash: createHash("sha256").update(token).digest("hex"), defaultsPayload: { human: { role: "operator" } },
      expiresAt: new Date(Date.now() + HOUR), ...change,
    });
    return token;
  }

  /** Sends the accepts so that all of them have read the unused invite before any can mark it used. */
  async function acceptTogether(token: string, userIds: string[], beforeRelease?: (tx: Pick<typeof db, "update">) => Promise<unknown>) {
    const tokenHash = createHash("sha256").update(token).digest("hex");
    let sent!: Promise<Awaited<ReturnType<typeof accept>>[]>;
    await db.transaction(async (tx) => {
      await tx.select().from(invites).where(eq(invites.tokenHash, tokenHash)).for("update");
      sent = Promise.all(userIds.map((userId) => accept(userId, token)));
      await expect.poll(async () => {
        const [row] = await db.execute<{ waiting: number }>(
          sql`select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`);
        return row?.waiting;
      }, { timeout: 15_000 }).toBe(userIds.length);
      await beforeRelease?.(tx);
    });
    return sent;
  }

  /** A request to join that this person made with an earlier invite and that is still open. */
  async function openRequest(userId: string) {
    const token = await link({ acceptedAt: new Date() });
    const [earlier] = await db.select().from(invites).where(eq(invites.tokenHash, createHash("sha256").update(token).digest("hex")));
    await db.insert(joinRequests).values({
      inviteId: earlier!.id, companyId: company, requestType: "human", status: "pending_approval",
      requestIp: "127.0.0.1", requestingUserId: userId, requestEmailSnapshot: `${userId}@example.test`,
    });
  }

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-invite-lifecycle-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values({ id: company, name: "One", issuePrefix: "INV" });
    const now = new Date();
    await db.insert(authUsers).values(users.map((id) => ({ id, name: id, email: `${id}@example.test`, emailVerified: true, createdAt: now, updatedAt: now })));
    const access = accessService(db);
    const { grantsForHumanRole } = await import("../services/company-member-roles.js");
    for (const role of ["owner", "admin", "operator", "viewer"] as const) {
      await access.ensureMembership(company, "user", role, role, "active");
      await access.setPrincipalGrants(company, "user", role, grantsForHumanRole(role), null);
    }
  }, 120_000);

  beforeEach(async () => {
    await db.delete(joinRequests);
    await db.delete(invites);
    for (const userId of ["ana", "ben"]) await db.delete(companyMemberships).where(eq(companyMemberships.principalId, userId));
  });

  afterAll(async () => { await tempDb?.cleanup(); });

  it("lets one person in, in the invited role", async () => {
    const token = await link();
    expect((await accept("ana", token)).status).toBe(202);
    expect(await membership("ana")).toMatchObject({ status: "active", membershipRole: "operator" });
    expect((await accept("ben", token)).status).toBe(404);
    expect(await membership("ben")).toBeNull();
  });

  it("lets in exactly one of two people who accept at the same moment", async () => {
    const token = await link();
    const results = await Promise.all([accept("ana", token), accept("ben", token)]);
    expect(results.filter((res) => res.status === 202)).toHaveLength(1);
    expect([await membership("ana"), await membership("ben")].filter(Boolean)).toHaveLength(1);
  });

  it.each([
    ["neither has asked before", []],
    ["one has an open request", ["ana"]],
    ["both have open requests", ["ana", "ben"]],
  ])("answers the second of two simultaneous accepts with a conflict when %s", async (_case, earlier) => {
    for (const userId of earlier) await openRequest(userId);
    const results = await acceptTogether(await link(), ["ana", "ben"]);
    expect(results.map((res) => res.status).sort()).toEqual([202, 409]);
    expect(results.find((res) => res.status === 409)!.body).toEqual({ error: "Invite is no longer available" });
    const joined = [await membership("ana"), await membership("ben")];
    expect(joined.map(Boolean)).toEqual(results.map((res) => res.status === 202));
  });

  it.each([["has not asked before", false], ["has an open request", true]])(
    "refuses an accept that is overtaken by the invite being withdrawn when the person %s", async (_case, earlier) => {
      if (earlier) await openRequest("ana");
      const [res] = await acceptTogether(await link(), ["ana"], (tx) =>
        tx.update(invites).set({ revokedAt: new Date() }).where(sql`${invites.acceptedAt} is null`));
      expect(res!.status).toBe(409);
      expect(await membership("ana")).toBeNull();
    });

  it("refuses an expired or withdrawn invite", async () => {
    expect((await accept("ana", await link({ expiresAt: new Date(Date.now() - 1000) }))).status).toBe(404);
    expect((await accept("ana", await link({ revokedAt: new Date() }))).status).toBe(404);
    expect(await membership("ana")).toBeNull();
  });

  it("finishes a join that stopped after the invite was consumed", async () => {
    const token = await link();
    expect((await accept("ana", token)).status).toBe(202);
    await db.delete(companyMemberships).where(eq(companyMemberships.principalId, "ana"));
    await db.update(joinRequests).set({ status: "pending_approval", approvedAt: null });
    expect((await accept("ana", token)).status).toBe(202);
    expect(await membership("ana")).toMatchObject({ status: "active" });
  });

  it.each(["archived", "suspended"])("does not let a person whose membership is %s back in through the invite they used", async (status) => {
    const token = await link();
    expect((await accept("ana", token)).status).toBe(202);
    await db.update(companyMemberships).set({ status }).where(eq(companyMemberships.principalId, "ana"));
    expect((await accept("ana", token)).status).toBe(404);
    expect(await membership("ana")).toMatchObject({ status });
    // A new invite is the owner's decision to have them back.
    expect((await accept("ana", await link())).status).toBe(202);
    expect(await membership("ana")).toMatchObject({ status: "active" });
  });

  it("is offered only by the roles that may, and never above their own reach", async () => {
    const invite = async (by: string, humanRole: string) =>
      (await (await as(by)).post(`/api/companies/${company}/invites`).send({ allowedJoinTypes: "human", humanRole })).status;
    const table: Record<string, number[]> = {};
    for (const by of ["owner", "admin", "operator", "viewer"]) {
      table[by] = [];
      for (const role of ["owner", "admin", "operator", "viewer"]) table[by]!.push(await invite(by, role));
    }
    expect(table).toEqual({
      owner: [201, 201, 201, 201], admin: [403, 201, 201, 201], operator: [403, 403, 201, 201], viewer: [403, 403, 403, 403],
    });
    const members = async (by: string) => (await (await as(by)).get(`/api/companies/${company}/members`)).status;
    expect([await members("owner"), await members("admin"), await members("operator"), await members("viewer")]).toEqual([200, 403, 403, 403]);
  });
});
