import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, applyPendingMigrations, authUsers, companies, companyMemberships, createDb, heartbeatRuns } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { teamChatRoutes } from "../routes/team-chat.js";
import { HttpError } from "../errors.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_TEAM_CHAT_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("Team Chat with PostgreSQL and signed-in actor fixtures", () => {
  let db: ReturnType<typeof createDb>;
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  const people = Object.fromEntries(["alice", "bob", "chris", "former", "guest", "viewer"].map((name) => [name, `${name}-${randomUUID()}`]));
  let companyId: string;
  let otherId: string;
  let app: ReturnType<typeof express>;
  const url = (path: string) => `/companies/${companyId}/team-chat${path}`;
  const as = (actor: string) => ({ "x-test-actor": actor });

  beforeAll(async () => {
    if (external) await applyPendingMigrations(external);
    else temp = await startEmbeddedPostgresTestDatabase("paperclip-team-chat-");
    db = createDb(external ?? temp!.connectionString);
    const created = await db.insert(companies).values([
      { name: "Team Chat fixture", issuePrefix: `TC${randomUUID().slice(0, 6)}` },
      { name: "Other Team Chat fixture", issuePrefix: `TO${randomUUID().slice(0, 6)}` },
    ]).returning({ id: companies.id });
    [companyId, otherId] = created.map((row) => row.id) as [string, string];
    await db.insert(authUsers).values(Object.entries(people).map(([name, id]) => ({
      id, name, email: `${id}@example.test`, createdAt: new Date(), updatedAt: new Date(),
    })));
    await db.insert(companyMemberships).values(Object.entries(people).map(([name, id]) => ({
      companyId: name === "guest" ? otherId : companyId,
      principalId: id,
      principalType: "user",
      membershipRole: name === "viewer" ? "viewer" : "member",
      status: name === "former" ? "suspended" : "active",
    })));
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const actor = req.get("x-test-actor") ?? "alice";
      req.actor = actor === "anonymous" ? { type: "none", source: "none" }
        : actor === "agent" ? { type: "agent", companyId, source: "agent_key", agentId: randomUUID() }
        : { type: "board", userId: people[actor === "key" ? "alice" : actor],
            companyIds: actor === "guest" ? [otherId] : [companyId],
            source: actor === "key" ? "board_key" : "session",
            isInstanceAdmin: actor === "chris" };
      next();
    });
    app.use(teamChatRoutes(db));
    const error: express.ErrorRequestHandler = (err, _req, res, _next) => {
      res.status(err instanceof HttpError ? err.status : 500).json({ error: err.message });
    };
    app.use(error);
  }, 90_000);

  afterAll(async () => { await temp?.cleanup(); });

  it("only lists active, signed-in people in the current company and denies automation identities", async () => {
    const result = await request(app).get(url("/contacts")).set(as("alice")).expect(200);
    expect(result.body.map((contact: { name: string }) => contact.name)).toEqual(["bob", "chris", "viewer"]);
    expect(result.headers["cache-control"]).toBe("private, no-store");
    await request(app).get(url("/contacts")).set(as("former")).expect(403);
    await request(app).get(url("/contacts")).set(as("guest")).expect(403);
    await request(app).get(url("/contacts")).set(as("agent")).expect(403);
    await request(app).get(url("/contacts")).set(as("key")).expect(403);
    // A signed-out caller gets the same 401 as other company routes.
    await request(app).get(url("/contacts")).set(as("anonymous")).expect(401);
    await request(app).post(url("/dms")).set(as("viewer")).send({ recipientUserId: people.alice }).expect(403);
    await request(app).post(url("/dms")).send({ recipientUserId: people.former }).expect(404);
  });

  it("reuses one DM across both people, keeps messages private, and records no paid agent work", async () => {
    const [first, second] = await Promise.all([
      request(app).post(url("/dms")).set(as("alice")).send({ recipientUserId: people.bob }).expect(200),
      request(app).post(url("/dms")).set(as("bob")).send({ recipientUserId: people.alice }).expect(200),
    ]);
    expect(second.body.id).toBe(first.body.id);
    const id = first.body.id as string;
    const messagePath = url(`/rooms/${id}/messages`);
    const note = { body: "One ordinary team message", clientId: randomUUID() };
    const [written, retried] = await Promise.all([
      request(app).post(messagePath).send(note).expect(200),
      request(app).post(messagePath).send(note).expect(200),
    ]);
    expect(written.body).toEqual(retried.body);
    await request(app).post(messagePath).set(as("bob")).send({ body: "Human reply", clientId: randomUUID() }).expect(200);
    const read = await request(app).get(messagePath).set(as("bob")).expect(200);
    expect(read.body.messages.map((row: { body: string }) => row.body)).toEqual([note.body, "Human reply"]);
    await request(app).get(messagePath).set(as("chris")).expect(404);
    await request(app).post(messagePath).set(as("chris")).send(note).expect(404);
    await request(app).get(`/companies/${otherId}/team-chat/rooms/${id}/messages`).set(as("guest")).expect(404);
    const lists = await request(app).get(url("/rooms")).set(as("chris")).expect(200);
    expect(lists.body).toEqual([]);
    const audit = await db.select().from(activityLog)
      .where(and(eq(activityLog.companyId, companyId), eq(activityLog.entityType, "team_chat")));
    expect(audit).toHaveLength(3);
    expect(JSON.stringify(audit)).not.toContain(note.body);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId))).toEqual([]);
    await db.update(companyMemberships).set({ status: "suspended" }).where(and(
      eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalId, people.bob!),
    ));
    await request(app).get(messagePath).set(as("bob")).expect(403);
  });

  it("rejects a self DM, a person from another company, a changed retry, and a cursor from another room", async () => {
    await request(app).post(url("/dms")).set(as("alice")).send({ recipientUserId: people.alice }).expect(400);
    await request(app).post(url("/dms")).set(as("alice")).send({ recipientUserId: people.guest }).expect(404);
    const withChris = (await request(app).post(url("/dms")).set(as("alice")).send({ recipientUserId: people.chris }).expect(200)).body.id as string;
    const withViewer = (await request(app).post(url("/dms")).set(as("alice")).send({ recipientUserId: people.viewer }).expect(200)).body.id as string;
    const clientId = randomUUID();
    await request(app).post(url(`/rooms/${withChris}/messages`)).send({ body: "First wording", clientId }).expect(200);
    await request(app).post(url(`/rooms/${withChris}/messages`)).send({ body: "Second wording", clientId }).expect(409);
    const other = await request(app).post(url(`/rooms/${withViewer}/messages`)).send({ body: "Elsewhere", clientId: randomUUID() }).expect(200);
    await request(app).get(url(`/rooms/${withChris}/messages`)).query({ before: other.body.id }).expect(404);
    // A viewer can read a DM that someone opened with them, but cannot post in it.
    await request(app).get(url(`/rooms/${withViewer}/messages`)).set(as("viewer")).expect(200);
    await request(app).post(url(`/rooms/${withViewer}/messages`)).set(as("viewer")).send({ body: "No", clientId: randomUUID() }).expect(403);
  });
});
