import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { ZodError } from "zod";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, applyPendingMigrations, authUsers, companies, companyMemberships, createDb, heartbeatRuns, teamChatMessages } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { teamChatRoutes } from "../routes/team-chat.js";
import { HttpError } from "../errors.js";
import { accessService } from "../services/access.js";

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
      res.status(err instanceof HttpError ? err.status : err instanceof ZodError ? 400 : 500).json({ error: err.message });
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

  it("creates private groups and private channels without putting them in the company directory", async () => {
    const group = await request(app).post(url("/rooms")).send({
      kind: "group", name: "Delivery huddle", memberUserIds: [people.chris, people.viewer],
    }).expect(201);
    const id = group.body.id as string;
    const members = await request(app).get(url("/rooms/" + id + "/members")).set(as("chris")).expect(200);
    expect(members.body.members.map((member: { name: string }) => member.name)).toEqual(["alice", "chris", "viewer"]);
    expect(members.body.canManage).toBe(false);
    await request(app).post(url("/rooms/" + id + "/messages")).set(as("chris"))
      .send({ body: "Group reply", clientId: randomUUID() }).expect(200);
    await request(app).post(url("/rooms/" + id + "/join")).set(as("chris")).expect(404);

    const privateChannel = await request(app).post(url("/rooms")).send({
      kind: "channel", name: "Private-Room", visibility: "private",
    }).expect(201);
    const privateId = privateChannel.body.id as string;
    const directory = await request(app).get(url("/channels")).set(as("chris")).expect(200);
    expect(directory.body).toEqual([]);
    await request(app).get(url("/rooms/" + privateId + "/messages")).set(as("chris")).expect(404);
    await request(app).post(url("/rooms/" + privateId + "/members")).send({ userId: people.guest }).expect(404);
    await request(app).post(url("/rooms/" + privateId + "/members")).send({ userId: people.chris }).expect(200);
    await request(app).get(url("/rooms/" + privateId + "/messages")).set(as("chris")).expect(200);
    await request(app).delete(url("/rooms/" + privateId + "/members/" + people.chris)).expect(200);
    await request(app).get(url("/rooms/" + privateId + "/messages")).set(as("chris")).expect(404);
  });

  it("lists company channels, requires joining to view history, and removes access on leave", async () => {
    const channel = await request(app).post(url("/rooms")).send({
      kind: "channel", name: "General", visibility: "company",
    }).expect(201);
    const id = channel.body.id as string;
    await request(app).post(url("/rooms")).send({ kind: "channel", name: "general", visibility: "private" }).expect(409);
    const directory = await request(app).get(url("/channels")).set(as("chris")).expect(200);
    expect(directory.body).toEqual([expect.objectContaining({ id, name: "general", visibility: "company" })]);
    await request(app).get(url("/rooms/" + id + "/messages")).set(as("chris")).expect(404);
    await request(app).post(url("/rooms/" + id + "/join")).set(as("viewer")).expect(403);
    await request(app).post(url("/rooms/" + id + "/join")).set(as("chris")).expect(200);
    await request(app).get(url("/rooms/" + id + "/messages")).set(as("chris")).expect(200);
    await request(app).delete(url("/rooms/" + id + "/members/" + people.chris)).set(as("chris")).expect(200);
    await request(app).get(url("/rooms/" + id + "/messages")).set(as("chris")).expect(404);
  });

  it("lets anyone leave, lets a company admin manage, and frees a channel name when the room empties", async () => {
    const group = await request(app).post(url("/rooms")).send({
      kind: "group", name: "Leaving test", memberUserIds: [people.chris, people.viewer],
    }).expect(201);
    const id = group.body.id as string;
    const members = (actor: string) => request(app).get(url(`/rooms/${id}/members`)).set(as(actor)).expect(200);
    expect((await members("viewer")).body).toMatchObject({ canManage: false, canLeave: true });
    await request(app).post(url(`/rooms/${id}/members`)).set(as("chris")).send({ userId: people.bob }).expect(403);
    await request(app).delete(url(`/rooms/${id}/members/${people.alice}`)).set(as("chris")).expect(403);
    await request(app).delete(url(`/rooms/${id}/members/${people.viewer}`)).set(as("viewer")).expect(200);
    await request(app).get(url(`/rooms/${id}/messages`)).set(as("viewer")).expect(404);
    // The creator leaves. A company admin who is still in the room takes over.
    await request(app).delete(url(`/rooms/${id}/members/${people.alice}`)).set(as("alice")).expect(200);
    const chrisRole = and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalId, people.chris!));
    await db.update(companyMemberships).set({ membershipRole: "admin" }).where(chrisRole);
    try {
      expect((await members("chris")).body.canManage).toBe(true);
      await request(app).post(url(`/rooms/${id}/members`)).set(as("chris")).send({ userId: people.viewer }).expect(200);
      await request(app).delete(url(`/rooms/${id}/members/${people.viewer}`)).set(as("chris")).expect(200);
    } finally {
      await db.update(companyMemberships).set({ membershipRole: "member" }).where(chrisRole);
    }

    const channel = await request(app).post(url("/rooms")).send({ kind: "channel", name: "short-lived", visibility: "private" }).expect(201);
    await request(app).post(url("/rooms")).send({ kind: "channel", name: "short-lived", visibility: "company" }).expect(409);
    await request(app).delete(url(`/rooms/${channel.body.id}/members/${people.alice}`)).set(as("alice")).expect(200);
    await request(app).get(url(`/rooms/${channel.body.id}/messages`)).set(as("alice")).expect(404);
    await request(app).post(url("/rooms")).send({ kind: "channel", name: "short-lived", visibility: "company" }).expect(201);
  });

  // A send locks the participant row, then the room. A removal locked the room
  // first, so the two could deadlock and fail with a 500.
  it("lets a participant send while being removed without a server error", async () => {
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 12; attempt++) {
      const group = (await request(app).post(url("/rooms")).send({
        kind: "group", name: `Race ${attempt}`, memberUserIds: [people.chris, people.viewer],
      }).expect(201)).body.id as string;
      const sends = Array.from({ length: 4 }, () => request(app).post(url(`/rooms/${group}/messages`)).set(as("chris"))
        .send({ body: "Racing", clientId: randomUUID() }));
      const [removed, ...sent] = await Promise.all([
        request(app).delete(url(`/rooms/${group}/members/${people.chris}`)).set(as("chris")), ...sends,
      ]);
      statuses.push(removed.status, ...sent.map((response) => response.status));
    }
    expect(statuses.filter((status) => status >= 500)).toEqual([]);
  }, 60_000);

  it("takes a member set back to pending out of its groups", async () => {
    people.fran = `fran-${randomUUID()}`;
    await db.insert(authUsers).values({
      id: people.fran, name: "fran", email: `${people.fran}@example.test`, createdAt: new Date(), updatedAt: new Date(),
    });
    const [membership] = await db.insert(companyMemberships).values({
      companyId, principalId: people.fran, principalType: "user", membershipRole: "member", status: "active",
    }).returning();
    const group = (await request(app).post(url("/rooms")).send({
      kind: "group", name: "Pending check", memberUserIds: [people.fran, people.chris],
    }).expect(201)).body.id as string;

    await accessService(db).updateMember(companyId, membership!.id, { status: "pending" });
    await accessService(db).updateMember(companyId, membership!.id, { status: "active" });

    await request(app).get(url(`/rooms/${group}/messages`)).set(as("fran")).expect(404);
  });

  // An invite retry locked the room, then the target's membership. Departure
  // locks the membership, then the room, so the two could deadlock.
  it("lets an invite retry race the invitee's departure without a deadlock", async () => {
    people.erin = `erin-${randomUUID()}`;
    await db.insert(authUsers).values({
      id: people.erin, name: "erin", email: `${people.erin}@example.test`, createdAt: new Date(), updatedAt: new Date(),
    });
    const [membership] = await db.insert(companyMemberships).values({
      companyId, principalId: people.erin, principalType: "user", membershipRole: "member", status: "active",
    }).returning();
    const failures: string[] = [];
    for (let attempt = 0; attempt < 12; attempt++) {
      await db.update(companyMemberships).set({ status: "active" }).where(eq(companyMemberships.id, membership!.id));
      const group = (await request(app).post(url("/rooms")).send({
        kind: "group", name: `Invite race ${attempt}`, memberUserIds: [people.erin, people.chris],
      }).expect(201)).body.id as string;
      const [invited, departed] = await Promise.allSettled([
        request(app).post(url(`/rooms/${group}/members`)).send({ userId: people.erin }),
        accessService(db).archiveMember(companyId, membership!.id),
      ]);
      if (invited.status === "rejected" || invited.value.status >= 500) failures.push(`invite: ${invited.status === "fulfilled" ? invited.value.text : invited.reason}`);
      if (departed.status === "rejected") failures.push(`departure: ${departed.reason}`);
    }
    expect(failures).toEqual([]);
  }, 60_000);

  // Otherwise a removed person stays in a room unseen, and reactivation
  // returns everything posted while they were gone.
  it("takes a person who leaves the company out of its groups and channels, but keeps their DMs", async () => {
    people.dana = `dana-${randomUUID()}`;
    await db.insert(authUsers).values({
      id: people.dana, name: "dana", email: `${people.dana}@example.test`, createdAt: new Date(), updatedAt: new Date(),
    });
    const [membership] = await db.insert(companyMemberships).values({
      companyId, principalId: people.dana, principalType: "user", membershipRole: "member", status: "active",
    }).returning();
    const group = (await request(app).post(url("/rooms")).send({
      kind: "group", name: "Payroll", memberUserIds: [people.dana, people.chris],
    }).expect(201)).body.id as string;
    const solo = await request(app).post(url("/rooms")).set(as("dana"))
      .send({ kind: "channel", name: "dana-only", visibility: "private" }).expect(201);
    const dm = (await request(app).post(url("/dms")).set(as("dana")).send({ recipientUserId: people.alice }).expect(200)).body.id as string;

    await accessService(db).archiveMember(companyId, membership!.id);
    await db.update(companyMemberships).set({ status: "active" }).where(eq(companyMemberships.id, membership!.id));

    await request(app).get(url(`/rooms/${group}/messages`)).set(as("dana")).expect(404);
    const members = await request(app).get(url(`/rooms/${group}/members`)).expect(200);
    expect(members.body.members.map((member: { name: string }) => member.name)).toEqual(["alice", "chris"]);
    await request(app).get(url(`/rooms/${dm}/messages`)).set(as("dana")).expect(200);
    // The channel only she was in is deleted, so its name is free again.
    await request(app).get(url(`/rooms/${solo.body.id}/messages`)).set(as("dana")).expect(404);
    await request(app).post(url("/rooms")).send({ kind: "channel", name: "dana-only", visibility: "private" }).expect(201);
  });

  it("opens one fixed multi-recipient DM without exposing it to other company members", async () => {
    people.outsider = `outsider-${randomUUID()}`;
    await db.insert(authUsers).values({
      id: people.outsider, name: "outsider", email: `${people.outsider}@example.test`, createdAt: new Date(), updatedAt: new Date(),
    });
    await db.insert(companyMemberships).values({
      companyId, principalId: people.outsider, principalType: "user", membershipRole: "member", status: "active",
    });
    const previous = await request(app).post(url("/dms")).send({ recipientUserId: people.chris }).expect(200);
    const compatible = await request(app).post(url("/dms")).send({ recipientUserIds: [people.chris] }).expect(200);
    expect(compatible.body.id).toBe(previous.body.id);

    const [opened, reopened] = await Promise.all([
      request(app).post(url("/dms")).set(as("alice")).send({ recipientUserIds: [people.viewer, people.chris] }).expect(200),
      request(app).post(url("/dms")).set(as("chris")).send({ recipientUserIds: [people.viewer, people.alice] }).expect(200),
    ]);
    const id = opened.body.id as string;
    expect(reopened.body.id).toBe(id);
    expect(id).not.toBe(previous.body.id);
    const viewerRooms = await request(app).get(url("/rooms")).set(as("viewer")).expect(200);
    expect(viewerRooms.body.find((room: { id: string }) => room.id === id))
      .toMatchObject({ kind: "dm", name: "alice, chris" });
    const path = url(`/rooms/${id}/messages`);
    const message = { body: "Only these three people", clientId: randomUUID() };
    await request(app).post(path).set(as("chris")).send(message).expect(200);
    const viewerRead = await request(app).get(path).set(as("viewer")).expect(200);
    expect(viewerRead.body.messages).toHaveLength(1);
    expect(viewerRead.body.messages[0]).toMatchObject({ authorName: "chris", body: message.body });
    await request(app).get(path).set(as("outsider")).expect(404);
    await request(app).get(path).set(as("agent")).expect(403);
    await request(app).post(url(`/rooms/${id}/members`)).send({ userId: people.outsider }).expect(403);
    const oldRoom = await request(app).get(url(`/rooms/${previous.body.id}/messages`)).expect(200);
    expect(oldRoom.body.messages.map((row: { body: string }) => row.body)).not.toContain(message.body);
  });

  it("rejects a multi-recipient DM unless all recipient identities are distinct, active, and in the company", async () => {
    for (const recipientUserIds of [[], [people.chris, people.chris], [people.chris, people.alice], Array.from({ length: 51 }, () => randomUUID())]) {
      await request(app).post(url("/dms")).send({ recipientUserIds }).expect(400);
    }
    for (const other of [people.guest, people.former]) {
      await request(app).post(url("/dms")).send({ recipientUserIds: [people.chris, other] }).expect(404);
    }
    await request(app).post(url("/dms")).send({ recipientUserId: people.chris, recipientUserIds: [people.viewer] }).expect(400);
    await request(app).post(url("/dms")).set(as("viewer")).send({ recipientUserIds: [people.chris, people.alice] }).expect(403);
  });

  it("keeps only room members as @mentions, counts unread and mentions per person, and clears them when read", async () => {
    const name = `tagging-${randomUUID().slice(0, 8)}`;
    const id = (await request(app).post(url("/rooms")).send({
      kind: "channel", name, visibility: "private", memberUserIds: [people.chris, people.viewer],
    }).expect(201)).body.id as string;
    const sent = await request(app).post(url(`/rooms/${id}/messages`)).send({
      body: "@chris can you look?", clientId: randomUUID(), mentionUserIds: [people.chris, people.guest, people.alice, people.chris],
    }).expect(200);
    const history = await request(app).get(url(`/rooms/${id}/messages`)).set(as("chris")).expect(200);
    expect(history.body.messages).toEqual([expect.objectContaining({ id: sent.body.id, mentionedUserIds: [people.chris] })]);

    const roomFor = async (actor: string) => (await request(app).get(url("/rooms")).set(as(actor)).expect(200)).body
      .find((room: { id: string }) => room.id === id);
    expect(await roomFor("alice")).toMatchObject({ unreadCount: 0, mentionCount: 0 });
    expect(await roomFor("chris")).toMatchObject({ unreadCount: 1, mentionCount: 1 });
    expect(await roomFor("viewer")).toMatchObject({ unreadCount: 1, mentionCount: 0 });

    const attention = async (actor: string) => (await request(app).get(url("/attention")).set(as(actor)).expect(200)).body;
    expect((await attention("chris")).items).toContainEqual(expect.objectContaining({
      roomId: id, kind: "channel", name, mentionCount: 1, latestMessageId: sent.body.id, latestMentionsViewer: true, latestAuthorName: "alice",
      latestPreview: "@chris can you look?",
    }));
    // A channel message that does not tag someone is unread for them, but not an alert.
    const viewerAttention = await attention("viewer");
    expect(viewerAttention.items.find((item: { roomId: string }) => item.roomId === id)).toBeUndefined();
    expect(viewerAttention.unreadRoomCount).toBeGreaterThanOrEqual(1);

    // A viewer can mark a room read, but only through a message in that room.
    await request(app).post(url(`/rooms/${id}/read`)).set(as("viewer")).send({ throughMessageId: sent.body.id }).expect(200);
    await request(app).post(url(`/rooms/${id}/read`)).set(as("chris")).send({ throughMessageId: randomUUID() }).expect(404);
    await request(app).post(url(`/rooms/${id}/read`)).set(as("guest")).send({ throughMessageId: sent.body.id }).expect(403);
    // Two tabs reading the same message at once both succeed.
    const extra = await request(app).post(url(`/rooms/${id}/messages`)).send({ body: "Second note", clientId: randomUUID() }).expect(200);
    const tabs = await Promise.all(Array.from({ length: 6 }, () =>
      request(app).post(url(`/rooms/${id}/read`)).set(as("viewer")).send({ throughMessageId: extra.body.id })));
    expect(tabs.map((response) => response.status)).toEqual([200, 200, 200, 200, 200, 200]);
    await request(app).post(url(`/rooms/${id}/read`)).set(as("chris")).send({ throughMessageId: extra.body.id }).expect(200);
    // A repeat read changes nothing, so only the first is logged.
    await request(app).post(url(`/rooms/${id}/read`)).set(as("chris")).send({ throughMessageId: extra.body.id }).expect(200);
    const reads = await db.select().from(activityLog).where(and(eq(activityLog.companyId, companyId),
      eq(activityLog.action, "team_chat.read_marked"), eq(activityLog.entityId, id)));
    expect(reads.map((row) => row.actorId).sort()).toEqual([people.chris, people.viewer, people.viewer].sort());
    expect(await roomFor("chris")).toMatchObject({ unreadCount: 0, mentionCount: 0 });
    expect(await roomFor("viewer")).toMatchObject({ unreadCount: 0, mentionCount: 0 });
    expect((await attention("chris")).items.find((item: { roomId: string }) => item.roomId === id)).toBeUndefined();

    // Every unread direct message is an alert, tagged or not.
    const dm = (await request(app).post(url("/dms")).send({ recipientUserIds: [people.chris] }).expect(200)).body.id as string;
    const note = await request(app).post(url(`/rooms/${dm}/messages`)).send({ body: "Quick question", clientId: randomUUID() }).expect(200);
    expect((await attention("chris")).items).toContainEqual(expect.objectContaining({
      roomId: dm, kind: "dm", name: "alice", unreadCount: expect.any(Number), latestMessageId: note.body.id, mentionCount: 0, latestMentionsViewer: false,
    }));
    // A plain message after a tag is not announced as another mention.
    await request(app).post(url(`/rooms/${dm}/messages`)).send({ body: "@chris see above", clientId: randomUUID(), mentionUserIds: [people.chris] }).expect(200);
    const plain = await request(app).post(url(`/rooms/${dm}/messages`)).send({ body: "No rush", clientId: randomUUID() }).expect(200);
    expect((await attention("chris")).items).toContainEqual(expect.objectContaining({
      roomId: dm, latestMessageId: plain.body.id, mentionCount: 1, latestMentionsViewer: false,
    }));
    // Two messages in the same millisecond stay apart: reading the first leaves the second unread.
    await request(app).post(url(`/rooms/${dm}/read`)).set(as("chris")).send({ throughMessageId: plain.body.id }).expect(200);
    const tieA = await request(app).post(url(`/rooms/${dm}/messages`)).send({ body: "One", clientId: randomUUID() }).expect(200);
    const tieB = await request(app).post(url(`/rooms/${dm}/messages`)).send({ body: "Two", clientId: randomUUID() }).expect(200);
    const sameTime = new Date(Date.now() + 60_000);
    await db.update(teamChatMessages).set({ createdAt: sameTime })
      .where(and(eq(teamChatMessages.roomId, dm), eq(teamChatMessages.body, "One")));
    await db.update(teamChatMessages).set({ createdAt: sameTime })
      .where(and(eq(teamChatMessages.roomId, dm), eq(teamChatMessages.body, "Two")));
    const [first, second] = [tieA.body.id as string, tieB.body.id as string].sort();
    const dmFor = async (actor: string) => (await request(app).get(url("/rooms")).set(as(actor)).expect(200)).body
      .find((room: { id: string }) => room.id === dm);
    await request(app).post(url(`/rooms/${dm}/read`)).set(as("chris")).send({ throughMessageId: first }).expect(200);
    expect(await dmFor("chris")).toMatchObject({ unreadCount: 1 });
    expect((await attention("chris")).items).toContainEqual(expect.objectContaining({ roomId: dm, latestMessageId: second }));
    await request(app).post(url(`/rooms/${dm}/read`)).set(as("chris")).send({ throughMessageId: second }).expect(200);
    // Reading the earlier one again never moves the marker back.
    await request(app).post(url(`/rooms/${dm}/read`)).set(as("chris")).send({ throughMessageId: first }).expect(200);
    expect(await dmFor("chris")).toMatchObject({ unreadCount: 0 });
    expect((await attention("chris")).items.find((item: { roomId: string }) => item.roomId === dm)).toBeUndefined();
    // Sends to one room take turns, so each message is stamped strictly after the last
    // and nothing can commit behind a message someone has already read.
    const burst = await Promise.all(Array.from({ length: 8 }, (_, index) =>
      request(app).post(url(`/rooms/${id}/messages`)).send({ body: `Burst ${index}`, clientId: randomUUID() })));
    expect(burst.map((response) => response.status)).toEqual(Array(8).fill(200));
    const stamps = (await db.select({ createdAt: teamChatMessages.createdAt }).from(teamChatMessages)
      .where(eq(teamChatMessages.roomId, id))).map((row) => row.createdAt.getTime()).sort((a, b) => a - b);
    expect(new Set(stamps).size).toBe(stamps.length);
    // Members of a DM can list one another for @ suggestions, but nobody manages or leaves it.
    const members = await request(app).get(url(`/rooms/${dm}/members`)).set(as("chris")).expect(200);
    expect(members.body).toMatchObject({ canManage: false, canLeave: false });
    expect(members.body.members.map((member: { name: string }) => member.name)).toEqual(["alice", "chris"]);
  });
});
