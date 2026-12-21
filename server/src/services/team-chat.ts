import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { authUsers, companyMemberships, teamChatMembers, teamChatMessages, teamChatRooms, type Db } from "@paperclipai/db";
import type { NewTeamChatRoom, TeamChatAttention, TeamChatAttentionItem, TeamChatContact, TeamChatMessage, TeamChatPage, TeamChatRoom, TeamChatRoomMembers } from "@paperclipai/shared";
import { badRequest, conflict, forbidden, notFound } from "../errors.js";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
const PAGE_SIZE = 50;
const MAX_DM_RECIPIENTS = 50;
const PREVIEW_CHARACTERS = 140;
const MAX_ATTENTION_ITEMS = 50;

function preview(body: string) {
  const line = body.replace(/\s+/g, " ").trim();
  return line.length > PREVIEW_CHARACTERS ? `${line.slice(0, PREVIEW_CHARACTERS - 1)}…` : line;
}

function exactDmKey(participants: string[]) {
  const canonical = JSON.stringify([...participants].sort());
  // Preserve previously stored one-to-one keys. A bounded digest for larger
  // sets stays below PostgreSQL's unique-index key size limit.
  return participants.length === 2 ? canonical : `multi:v1:${createHash("sha256").update(canonical).digest("hex")}`;
}


/** Call in the transaction that ends a person's active company membership.
 * They leave the company's groups and channels, so reactivation does not return
 * a room's history or keep them in it unseen. A DM keeps its fixed participant set.
 * A room nobody is left in is deleted, as when its last member leaves.
 */
export async function leaveTeamChatRoomsOnDeparture(tx: Transaction, companyId: string, userId: string) {
  // Lock rooms before member rows, in the same order as removeMember.
  const rooms = await tx.select({ id: teamChatRooms.id }).from(teamChatRooms)
    .innerJoin(teamChatMembers, and(eq(teamChatMembers.companyId, companyId), eq(teamChatMembers.roomId, teamChatRooms.id)))
    .where(and(eq(teamChatRooms.companyId, companyId), ne(teamChatRooms.kind, "dm"), eq(teamChatMembers.userId, userId)))
    .orderBy(asc(teamChatRooms.id)).for("update", { of: teamChatRooms });
  if (!rooms.length) return;
  const roomIds = rooms.map((room) => room.id);
  await tx.delete(teamChatMembers).where(and(eq(teamChatMembers.companyId, companyId),
    eq(teamChatMembers.userId, userId), inArray(teamChatMembers.roomId, roomIds)));
  const occupied = new Set((await tx.selectDistinct({ roomId: teamChatMembers.roomId }).from(teamChatMembers)
    .where(and(eq(teamChatMembers.companyId, companyId), inArray(teamChatMembers.roomId, roomIds)))).map((row) => row.roomId));
  const empty = roomIds.filter((id) => !occupied.has(id));
  if (empty.length) await tx.delete(teamChatRooms).where(and(eq(teamChatRooms.companyId, companyId), inArray(teamChatRooms.id, empty)));
}

export function teamChatService(db: Db) {
  function activeMembership(companyId: string) {
    return and(
      eq(companyMemberships.companyId, companyId),
      eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.status, "active"),
    );
  }

  async function activeUser(tx: Transaction, companyId: string, userId: string, write = false) {
    const [membership] = await tx.select({ role: companyMemberships.membershipRole })
      .from(companyMemberships)
      .where(and(activeMembership(companyId), eq(companyMemberships.principalId, userId)))
      .for("share");
    if (!membership || (write && membership.role === "viewer")) {
      throw forbidden("Active company membership with the required access is required");
    }
    return membership;
  }

  function roomScope(companyId: string, roomId: string) {
    return and(eq(teamChatRooms.companyId, companyId), eq(teamChatRooms.id, roomId));
  }

  function memberScope(companyId: string, roomId: string) {
    return and(eq(teamChatMembers.companyId, companyId), eq(teamChatMembers.roomId, roomId));
  }

  function messageScope(companyId: string, roomId: string) {
    return and(eq(teamChatMessages.companyId, companyId), eq(teamChatMessages.roomId, roomId));
  }

  async function requireRoom(tx: Transaction, companyId: string, roomId: string, userId: string, lock: "share" | "update" = "share") {
    // Lock the room before the participant row, as removal and departure do, so
    // a send and a removal cannot deadlock. Key share still lets other senders
    // update the room's timestamp.
    await tx.select({ id: teamChatRooms.id }).from(teamChatRooms).where(roomScope(companyId, roomId)).for("key share");
    const [room] = await tx.select({ id: teamChatRooms.id, kind: teamChatRooms.kind, createdBy: teamChatRooms.createdBy }).from(teamChatRooms)
      .innerJoin(teamChatMembers, and(memberScope(companyId, roomId), eq(teamChatMembers.roomId, teamChatRooms.id)))
      .where(and(roomScope(companyId, roomId), eq(teamChatMembers.userId, userId))).limit(1).for(lock, { of: teamChatMembers });
    if (!room) throw notFound("Conversation not found");
    return room;
  }

  // The creator manages a group or channel. A company owner or admin in the
  // room can too, so a room does not lose its manager when the creator leaves.
  function canManageRoom(room: { kind: string; createdBy: string | null }, userId: string, role: string | null) {
    return room.kind !== "dm" && role !== "viewer" && (room.createdBy === userId || role === "owner" || role === "admin");
  }

  async function withAudit<T>(work: (tx: Transaction, publications: ActivityPublication[]) => Promise<T>) {
    const publications: ActivityPublication[] = [];
    const result = await db.transaction((tx) => work(tx, publications));
    for (const publication of publications) publishActivity(publication);
    return result;
  }

  function audit(tx: Transaction, publications: ActivityPublication[], companyId: string, userId: string, action: string, id: string) {
    // Do not put participant lists, room labels, or message bodies in the company activity feed.
    return logActivity(tx as unknown as Db, {
      companyId, actorType: "user", actorId: userId, action, entityType: "team_chat", entityId: id,
    }, publications);
  }

  // The read marker is a (time, message id) cursor in history order, so two
  // messages in the same millisecond stay apart. A null id reads as the
  // highest id: every message at the marker's time has been read.
  const MAX_UUID = "ffffffff-ffff-ffff-ffff-ffffffffffff";
  function readMarker() {
    return sql`(${teamChatMembers.lastReadAt}, coalesce(${teamChatMembers.lastReadMessageId}, ${MAX_UUID}::uuid))`;
  }
  function unreadAfterMarker() {
    return sql`(${teamChatMessages.createdAt}, ${teamChatMessages.id}) > ${readMarker()}`;
  }

  /** Unread and @mention counts for the viewer in each room they belong to. */
  async function unreadCounts(tx: Transaction, companyId: string, userId: string, roomIds: string[]) {
    const counts = new Map<string, { unreadCount: number; mentionCount: number }>();
    if (!roomIds.length) return counts;
    const rows = await tx.select({
      roomId: teamChatMessages.roomId,
      unreadCount: sql<number>`count(*)`.mapWith(Number),
      mentionCount: sql<number>`count(*) filter (where ${userId} = any(${teamChatMessages.mentionedUserIds}))`.mapWith(Number),
    }).from(teamChatMessages)
      .innerJoin(teamChatMembers, and(eq(teamChatMembers.companyId, teamChatMessages.companyId),
        eq(teamChatMembers.roomId, teamChatMessages.roomId), eq(teamChatMembers.userId, userId)))
      .where(and(eq(teamChatMessages.companyId, companyId), inArray(teamChatMessages.roomId, roomIds),
        ne(teamChatMessages.authorUserId, userId), unreadAfterMarker()))
      .groupBy(teamChatMessages.roomId);
    for (const row of rows) counts.set(row.roomId, { unreadCount: row.unreadCount, mentionCount: row.mentionCount });
    return counts;
  }

  return {
    contacts(companyId: string, userId: string): Promise<TeamChatContact[]> {
      return db.transaction(async (tx) => {
        await activeUser(tx, companyId, userId);
        return tx.select({ userId: authUsers.id, name: authUsers.name }).from(authUsers)
          .innerJoin(companyMemberships, eq(companyMemberships.principalId, authUsers.id))
          .where(and(activeMembership(companyId), ne(authUsers.id, userId)))
          .orderBy(asc(authUsers.name), asc(authUsers.id));
      });
    },

    rooms(companyId: string, userId: string): Promise<TeamChatRoom[]> {
      return db.transaction(async (tx) => {
        await activeUser(tx, companyId, userId);
        const rows = await tx.select({ id: teamChatRooms.id, kind: teamChatRooms.kind, name: teamChatRooms.name, visibility: teamChatRooms.visibility, updatedAt: teamChatRooms.updatedAt })
          .from(teamChatRooms)
          .innerJoin(teamChatMembers, and(eq(teamChatMembers.companyId, teamChatRooms.companyId), eq(teamChatMembers.roomId, teamChatRooms.id)))
          .where(and(eq(teamChatRooms.companyId, companyId), eq(teamChatMembers.userId, userId)))
          .orderBy(desc(teamChatRooms.updatedAt), desc(teamChatRooms.id));
        const dmIds = rows.filter((room) => room.kind === "dm").map((room) => room.id);
        const peers = dmIds.length ? await tx.select({ roomId: teamChatMembers.roomId, name: authUsers.name })
          .from(teamChatMembers).leftJoin(authUsers, eq(authUsers.id, teamChatMembers.userId))
          .where(and(eq(teamChatMembers.companyId, companyId), ne(teamChatMembers.userId, userId),
            inArray(teamChatMembers.roomId, dmIds)))
          .orderBy(asc(authUsers.name), asc(teamChatMembers.userId)) : [];
        const namesByRoom = new Map<string, string[]>();
        for (const peer of peers) {
          const names = namesByRoom.get(peer.roomId) ?? [];
          names.push(peer.name ?? "Former member");
          namesByRoom.set(peer.roomId, names);
        }
        const counts = await unreadCounts(tx, companyId, userId, rows.map((row) => row.id));
        return rows.map((row) => ({
          id: row.id, kind: row.kind, visibility: row.visibility ?? undefined, updatedAt: row.updatedAt.toISOString(),
          name: row.kind === "dm" ? (namesByRoom.get(row.id)?.join(", ") || "Former member") : (row.name ?? "Conversation"),
          unreadCount: counts.get(row.id)?.unreadCount ?? 0,
          mentionCount: counts.get(row.id)?.mentionCount ?? 0,
        }));
      });
    },

    openDm(companyId: string, userId: string, recipientUserIds: readonly string[]) {
      const others = [...new Set(recipientUserIds)].sort();
      if (others.length < 1 || others.length > MAX_DM_RECIPIENTS ||
        others.length !== recipientUserIds.length || others.includes(userId)) {
        throw badRequest("Choose 1 to 50 distinct other company members");
      }
      return withAudit(async (tx, publications) => {
        await activeUser(tx, companyId, userId, true);
        // Validate every recipient under the same membership lock as other
        // conversations. No partial room is created when a recipient is unavailable.
        const recipients = await tx.select({ id: authUsers.id }).from(authUsers)
          .innerJoin(companyMemberships, eq(companyMemberships.principalId, authUsers.id))
          .where(and(activeMembership(companyId), inArray(authUsers.id, others)))
          .orderBy(asc(authUsers.id)).for("share");
        if (recipients.length !== others.length) throw notFound("A selected company member is unavailable");
        const participants = [userId, ...others];
        const dmKey = exactDmKey(participants);
        const [created] = await tx.insert(teamChatRooms).values({ companyId, kind: "dm", dmKey })
          .onConflictDoNothing({ target: [teamChatRooms.companyId, teamChatRooms.dmKey] })
          .returning({ id: teamChatRooms.id });
        if (!created) {
          const [existing] = await tx.select({ id: teamChatRooms.id }).from(teamChatRooms)
            .where(and(eq(teamChatRooms.companyId, companyId), eq(teamChatRooms.dmKey, dmKey)));
          if (!existing) throw conflict("Conversation changed; try again");
          return existing;
        }
        await tx.insert(teamChatMembers).values(participants.map((memberId) => ({
          companyId, roomId: created.id, userId: memberId,
        })));
        await audit(tx, publications, companyId, userId, "team_chat.created", created.id);
        return created;
      });
    },

    createRoom(companyId: string, userId: string, input: NewTeamChatRoom) {
      return withAudit(async (tx, publications) => {
        await activeUser(tx, companyId, userId, true);
        const others = [...new Set(input.memberUserIds)].filter((id) => id !== userId).sort();
        if (input.kind === "group" && others.length < 2) throw badRequest("Choose at least two other people");
        if (others.length) {
          const active = await tx.select({ id: authUsers.id }).from(authUsers)
            .innerJoin(companyMemberships, eq(companyMemberships.principalId, authUsers.id))
            .where(and(activeMembership(companyId), inArray(authUsers.id, others))).orderBy(asc(authUsers.id)).for("share");
          if (active.length !== others.length) throw notFound("A selected company member is unavailable");
        }
        const [room] = await tx.insert(teamChatRooms).values({
          companyId, kind: input.kind, name: input.name, createdBy: userId,
          channelKey: input.kind === "channel" ? input.name : null,
          visibility: input.kind === "channel" ? input.visibility : "private",
        }).onConflictDoNothing({ target: [teamChatRooms.companyId, teamChatRooms.channelKey] })
          .returning({ id: teamChatRooms.id });
        if (!room) throw conflict("That channel name is not available");
        await tx.insert(teamChatMembers).values([userId, ...others].map((id) => ({
          companyId, roomId: room.id, userId: id,
        })));
        await audit(tx, publications, companyId, userId, "team_chat.created", room.id);
        return room;
      });
    },

    discover(companyId: string, userId: string): Promise<TeamChatRoom[]> {
      return db.transaction(async (tx) => {
        await activeUser(tx, companyId, userId);
        const rows = await tx.select({ id: teamChatRooms.id, name: teamChatRooms.name, updatedAt: teamChatRooms.updatedAt })
          .from(teamChatRooms)
          .leftJoin(teamChatMembers, and(
            eq(teamChatMembers.companyId, teamChatRooms.companyId),
            eq(teamChatMembers.roomId, teamChatRooms.id), eq(teamChatMembers.userId, userId),
          ))
          .where(and(eq(teamChatRooms.companyId, companyId), eq(teamChatRooms.kind, "channel"),
            eq(teamChatRooms.visibility, "company"), isNull(teamChatMembers.userId)))
          .orderBy(asc(teamChatRooms.name), asc(teamChatRooms.id));
        return rows.map((row) => ({ id: row.id, kind: "channel", name: row.name ?? "Channel", visibility: "company", updatedAt: row.updatedAt.toISOString(), unreadCount: 0, mentionCount: 0 }));
      });
    },

    members(companyId: string, roomId: string, userId: string): Promise<TeamChatRoomMembers> {
      return db.transaction(async (tx) => {
        const membership = await activeUser(tx, companyId, userId);
        const room = await requireRoom(tx, companyId, roomId, userId);
        // DM participants can see who is in it (for @mentions), but a DM's
        // participant set is fixed: nobody manages or leaves it.
        const members = await tx.select({ userId: authUsers.id, name: authUsers.name }).from(teamChatMembers)
          .innerJoin(authUsers, eq(authUsers.id, teamChatMembers.userId))
          .innerJoin(companyMemberships, eq(companyMemberships.principalId, authUsers.id))
          .where(and(memberScope(companyId, roomId), activeMembership(companyId)))
          .orderBy(asc(authUsers.name), asc(authUsers.id));
        return { canManage: canManageRoom(room, userId, membership.role), canLeave: room.kind !== "dm", members };
      });
    },

    join(companyId: string, roomId: string, userId: string) {
      return withAudit(async (tx, publications) => {
        await activeUser(tx, companyId, userId, true);
        const [room] = await tx.select({ id: teamChatRooms.id }).from(teamChatRooms)
          .where(and(roomScope(companyId, roomId), eq(teamChatRooms.kind, "channel"), eq(teamChatRooms.visibility, "company")))
          .for("key share");
        if (!room) throw notFound("Channel not found");
        const added = await tx.insert(teamChatMembers).values({ companyId, roomId, userId })
          .onConflictDoNothing().returning({ userId: teamChatMembers.userId });
        if (added.length) await audit(tx, publications, companyId, userId, "team_chat.joined", roomId);
        return { id: roomId };
      });
    },

    addMember(companyId: string, roomId: string, userId: string, targetUserId: string) {
      return withAudit(async (tx, publications) => {
        const membership = await activeUser(tx, companyId, userId, true);
        // Lock the target's membership before the room. Company departure locks
        // the membership and then the room, so the reverse order deadlocks.
        const [target] = await tx.select({ id: authUsers.id }).from(authUsers)
          .innerJoin(companyMemberships, eq(companyMemberships.principalId, authUsers.id))
          .where(and(activeMembership(companyId), eq(authUsers.id, targetUserId))).for("share");
        const room = await requireRoom(tx, companyId, roomId, userId);
        if (!canManageRoom(room, userId, membership.role)) throw forbidden("Only the room creator or a company admin can add members");
        if (!target) throw notFound("Company member not found");
        const added = await tx.insert(teamChatMembers).values({ companyId, roomId, userId: targetUserId })
          .onConflictDoNothing().returning({ userId: teamChatMembers.userId });
        if (added.length) await audit(tx, publications, companyId, userId, "team_chat.member_added", roomId);
        return { id: roomId };
      });
    },

    removeMember(companyId: string, roomId: string, userId: string, targetUserId: string) {
      return withAudit(async (tx, publications) => {
        // Anyone may leave, including a viewer and the creator.
        const leaving = targetUserId === userId;
        const membership = await activeUser(tx, companyId, userId, !leaving);
        // Serialize removals per room, so the last leaver always sees an empty room.
        await tx.select({ id: teamChatRooms.id }).from(teamChatRooms).where(roomScope(companyId, roomId)).for("update");
        const room = await requireRoom(tx, companyId, roomId, userId, leaving ? "update" : "share");
        if (room.kind === "dm" || (!leaving && !canManageRoom(room, userId, membership.role))) {
          throw forbidden("You cannot remove this participant");
        }
        const removed = await tx.delete(teamChatMembers)
          .where(and(memberScope(companyId, roomId), eq(teamChatMembers.userId, targetUserId)))
          .returning({ userId: teamChatMembers.userId });
        if (removed.length) await audit(tx, publications, companyId, userId, "team_chat.member_removed", roomId);
        // A room nobody is in is deleted with its messages, and its channel name is free again.
        const [remaining] = await tx.select({ userId: teamChatMembers.userId }).from(teamChatMembers)
          .where(memberScope(companyId, roomId)).limit(1);
        if (!remaining) {
          await tx.delete(teamChatRooms).where(roomScope(companyId, roomId));
          await audit(tx, publications, companyId, userId, "team_chat.deleted", roomId);
        }
        return { id: roomId };
      });
    },

    messages(companyId: string, roomId: string, userId: string, before?: string): Promise<TeamChatPage> {
      return db.transaction(async (tx) => {
        await activeUser(tx, companyId, userId);
        await requireRoom(tx, companyId, roomId, userId);
        const cursor = before ? (await tx.select({ id: teamChatMessages.id, createdAt: teamChatMessages.createdAt })
          .from(teamChatMessages).where(and(messageScope(companyId, roomId), eq(teamChatMessages.id, before))).limit(1))[0] : null;
        if (before && !cursor) throw notFound("Message not found");
        const rows = await tx.select({
          id: teamChatMessages.id, authorUserId: teamChatMessages.authorUserId, authorName: authUsers.name,
          body: teamChatMessages.body, mentionedUserIds: teamChatMessages.mentionedUserIds, createdAt: teamChatMessages.createdAt,
        }).from(teamChatMessages)
          .leftJoin(authUsers, eq(authUsers.id, teamChatMessages.authorUserId))
          .where(and(messageScope(companyId, roomId), cursor ? or(
            lt(teamChatMessages.createdAt, cursor.createdAt),
            and(eq(teamChatMessages.createdAt, cursor.createdAt), lt(teamChatMessages.id, cursor.id)),
          ) : undefined))
          .orderBy(desc(teamChatMessages.createdAt), desc(teamChatMessages.id)).limit(PAGE_SIZE + 1);
        const page = rows.slice(0, PAGE_SIZE);
        const nextBefore = rows.length > PAGE_SIZE ? page[PAGE_SIZE - 1]!.id : null;
        return {
          messages: page.reverse().map((row) => ({ ...row, authorName: row.authorName ?? "Former member", createdAt: row.createdAt.toISOString() })),
          nextBefore,
        };
      });
    },

    send(companyId: string, roomId: string, userId: string, body: string, clientId: string, mentionUserIds: readonly string[] = []): Promise<{ id: TeamChatMessage["id"] }> {
      return withAudit(async (tx, publications) => {
        await activeUser(tx, companyId, userId, true);
        await requireRoom(tx, companyId, roomId, userId);
        // Keep only tags of other people who are in this room now. A tag never
        // grants access, so a non-member cannot be reached through a mention.
        const requested = [...new Set(mentionUserIds)].filter((id) => id !== userId);
        const mentionedUserIds = requested.length ? (await tx.select({ userId: teamChatMembers.userId }).from(teamChatMembers)
          .innerJoin(companyMemberships, eq(companyMemberships.principalId, teamChatMembers.userId))
          .where(and(memberScope(companyId, roomId), activeMembership(companyId), inArray(teamChatMembers.userId, requested))))
          .map((row) => row.userId).sort() : [];
        // Sends in a room take turns from here to commit, and each message is
        // stamped after the one before it. So history order is commit order:
        // a message can never land behind one a reader has already marked read.
        await tx.select({ id: teamChatRooms.id }).from(teamChatRooms).where(roomScope(companyId, roomId)).for("no key update");
        const createdAt = sql`greatest(date_trunc('milliseconds', clock_timestamp()),
          (select max(${teamChatMessages.createdAt}) + interval '1 millisecond' from ${teamChatMessages}
            where ${teamChatMessages.companyId} = ${companyId} and ${teamChatMessages.roomId} = ${roomId}))`;
        const [created] = await tx.insert(teamChatMessages).values({ companyId, roomId, authorUserId: userId, body, mentionedUserIds, clientId, createdAt })
          .onConflictDoNothing({ target: [teamChatMessages.companyId, teamChatMessages.roomId, teamChatMessages.authorUserId, teamChatMessages.clientId] })
          .returning({ id: teamChatMessages.id, createdAt: teamChatMessages.createdAt });
        if (!created) {
          const [existing] = await tx.select({ id: teamChatMessages.id, body: teamChatMessages.body }).from(teamChatMessages)
            .where(and(messageScope(companyId, roomId), eq(teamChatMessages.authorUserId, userId), eq(teamChatMessages.clientId, clientId)));
          if (!existing || existing.body !== body) throw conflict("Message retry conflicts with the original");
          return { id: existing.id };
        }
        await tx.update(teamChatRooms).set({ updatedAt: created.createdAt })
          .where(and(roomScope(companyId, roomId), lt(teamChatRooms.updatedAt, created.createdAt)));
        await audit(tx, publications, companyId, userId, "team_chat.message_sent", created.id);
        return { id: created.id };
      });
    },

    /** Mark the room read through one message the viewer has seen. Never moves the marker back. */
    markRead(companyId: string, roomId: string, userId: string, throughMessageId: string) {
      return withAudit(async (tx, publications) => {
        // Viewers can mark rooms read: it changes only their own state. Take the
        // member row for update at once, so two tabs reading together queue
        // instead of both holding share locks and deadlocking on the update.
        await activeUser(tx, companyId, userId);
        await requireRoom(tx, companyId, roomId, userId, "update");
        const [message] = await tx.select({ id: teamChatMessages.id, createdAt: teamChatMessages.createdAt }).from(teamChatMessages)
          .where(and(messageScope(companyId, roomId), eq(teamChatMessages.id, throughMessageId))).limit(1);
        if (!message) throw notFound("Message not found");
        const moved = await tx.update(teamChatMembers).set({ lastReadAt: message.createdAt, lastReadMessageId: message.id })
          .where(and(memberScope(companyId, roomId), eq(teamChatMembers.userId, userId),
            sql`${readMarker()} < (${message.createdAt.toISOString()}::timestamptz, ${message.id}::uuid)`))
          .returning({ userId: teamChatMembers.userId });
        // Like task read receipts, a read is a logged mutation. The event lets
        // the reader's other open sessions clear their alerts at once.
        if (moved.length) await audit(tx, publications, companyId, userId, "team_chat.read_marked", roomId);
        return { id: roomId };
      });
    },

    /** Unread DMs and unread @mentions for the Chat and Inbox alerts. */
    attention(companyId: string, userId: string): Promise<TeamChatAttention> {
      return db.transaction(async (tx) => {
        await activeUser(tx, companyId, userId);
        const rooms = await tx.select({ id: teamChatRooms.id, kind: teamChatRooms.kind, name: teamChatRooms.name })
          .from(teamChatRooms)
          .innerJoin(teamChatMembers, and(eq(teamChatMembers.companyId, teamChatRooms.companyId), eq(teamChatMembers.roomId, teamChatRooms.id)))
          .where(and(eq(teamChatRooms.companyId, companyId), eq(teamChatMembers.userId, userId)));
        const counts = await unreadCounts(tx, companyId, userId, rooms.map((room) => room.id));
        const needsViewer = rooms.filter((room) => {
          const count = counts.get(room.id);
          return count && (count.mentionCount > 0 || (room.kind !== "channel" && count.unreadCount > 0));
        });
        if (!needsViewer.length) return { unreadRoomCount: counts.size, items: [] };
        // The newest unread message that needs the viewer in each room: any
        // message in a DM or group, a message that tags them in a channel.
        const latest = await tx.selectDistinctOn([teamChatMessages.roomId], {
          roomId: teamChatMessages.roomId, id: teamChatMessages.id, body: teamChatMessages.body,
          createdAt: teamChatMessages.createdAt, authorName: authUsers.name,
          mentionsViewer: sql<boolean>`${userId} = any(${teamChatMessages.mentionedUserIds})`,
        }).from(teamChatMessages)
          .innerJoin(teamChatRooms, and(eq(teamChatRooms.companyId, teamChatMessages.companyId), eq(teamChatRooms.id, teamChatMessages.roomId)))
          .innerJoin(teamChatMembers, and(eq(teamChatMembers.companyId, teamChatMessages.companyId),
            eq(teamChatMembers.roomId, teamChatMessages.roomId), eq(teamChatMembers.userId, userId)))
          .leftJoin(authUsers, eq(authUsers.id, teamChatMessages.authorUserId))
          .where(and(eq(teamChatMessages.companyId, companyId), inArray(teamChatMessages.roomId, needsViewer.map((room) => room.id)),
            ne(teamChatMessages.authorUserId, userId), unreadAfterMarker(),
            or(ne(teamChatRooms.kind, "channel"), sql`${userId} = any(${teamChatMessages.mentionedUserIds})`)))
          .orderBy(teamChatMessages.roomId, desc(teamChatMessages.createdAt), desc(teamChatMessages.id));
        const latestByRoom = new Map(latest.map((row) => [row.roomId, row]));
        const dmIds = needsViewer.filter((room) => room.kind === "dm").map((room) => room.id);
        const dmNames = dmIds.length ? await tx.select({ roomId: teamChatMembers.roomId, name: authUsers.name }).from(teamChatMembers)
          .leftJoin(authUsers, eq(authUsers.id, teamChatMembers.userId))
          .where(and(eq(teamChatMembers.companyId, companyId), ne(teamChatMembers.userId, userId), inArray(teamChatMembers.roomId, dmIds)))
          .orderBy(asc(authUsers.name), asc(teamChatMembers.userId)) : [];
        const namesByRoom = new Map<string, string[]>();
        for (const row of dmNames) namesByRoom.set(row.roomId, [...(namesByRoom.get(row.roomId) ?? []), row.name ?? "Former member"]);
        const items: TeamChatAttentionItem[] = [];
        for (const room of needsViewer) {
          const message = latestByRoom.get(room.id);
          const count = counts.get(room.id)!;
          if (!message) continue;
          items.push({
            roomId: room.id, kind: room.kind,
            name: room.kind === "dm" ? (namesByRoom.get(room.id)?.join(", ") || "Former member") : (room.name ?? "Conversation"),
            unreadCount: room.kind === "channel" ? count.mentionCount : count.unreadCount,
            mentionCount: count.mentionCount,
            latestMessageId: message.id, latestMentionsViewer: Boolean(message.mentionsViewer),
            latestAuthorName: message.authorName ?? "Former member",
            latestPreview: preview(message.body), latestAt: message.createdAt.toISOString(),
          });
        }
        items.sort((a, b) => b.latestAt.localeCompare(a.latestAt) || b.roomId.localeCompare(a.roomId));
        return { unreadRoomCount: counts.size, items: items.slice(0, MAX_ATTENTION_ITEMS) };
      });
    },
  };
}
