import { and, asc, desc, eq, inArray, lt, ne, or } from "drizzle-orm";
import { authUsers, companyMemberships, teamChatMembers, teamChatMessages, teamChatRooms, type Db } from "@paperclipai/db";
import type { TeamChatContact, TeamChatMessage, TeamChatPage, TeamChatRoom } from "@paperclipai/shared";
import { badRequest, conflict, forbidden, notFound } from "../errors.js";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
const PAGE_SIZE = 50;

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

  async function requireRoom(tx: Transaction, companyId: string, roomId: string, userId: string) {
    const [room] = await tx.select({ id: teamChatRooms.id }).from(teamChatRooms)
      .innerJoin(teamChatMembers, and(memberScope(companyId, roomId), eq(teamChatMembers.roomId, teamChatRooms.id)))
      .where(and(roomScope(companyId, roomId), eq(teamChatMembers.userId, userId))).limit(1);
    if (!room) throw notFound("Conversation not found");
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
        const rows = await tx.select({ id: teamChatRooms.id, updatedAt: teamChatRooms.updatedAt })
          .from(teamChatRooms)
          .innerJoin(teamChatMembers, and(eq(teamChatMembers.companyId, teamChatRooms.companyId), eq(teamChatMembers.roomId, teamChatRooms.id)))
          .where(and(eq(teamChatRooms.companyId, companyId), eq(teamChatMembers.userId, userId)))
          .orderBy(desc(teamChatRooms.updatedAt), desc(teamChatRooms.id));
        if (!rows.length) return [];
        const peers = await tx.select({ roomId: teamChatMembers.roomId, name: authUsers.name })
          .from(teamChatMembers).leftJoin(authUsers, eq(authUsers.id, teamChatMembers.userId))
          .innerJoin(teamChatRooms, and(eq(teamChatRooms.companyId, teamChatMembers.companyId), eq(teamChatRooms.id, teamChatMembers.roomId)))
          .where(and(eq(teamChatMembers.companyId, companyId), ne(teamChatMembers.userId, userId),
            inArray(teamChatMembers.roomId, rows.map((row) => row.id))));
        const names = new Map(peers.map((peer) => [peer.roomId, peer.name]));
        return rows.map((row) => ({ id: row.id, kind: "dm", name: names.get(row.id) ?? "Former member", updatedAt: row.updatedAt.toISOString() }));
      });
    },

    openDm(companyId: string, userId: string, recipientUserId: string) {
      if (userId === recipientUserId) throw badRequest("Choose another company member");
      return withAudit(async (tx, publications) => {
        await activeUser(tx, companyId, userId, true);
        // The directory and the server use the same membership rule.
        const [recipient] = await tx.select({ id: authUsers.id }).from(authUsers)
          .innerJoin(companyMemberships, eq(companyMemberships.principalId, authUsers.id))
          .where(and(activeMembership(companyId), eq(authUsers.id, recipientUserId))).for("share");
        if (!recipient) throw notFound("Company member not found");
        const dmKey = JSON.stringify([userId, recipientUserId].sort());
        const [created] = await tx.insert(teamChatRooms).values({ companyId, kind: "dm", dmKey })
          .onConflictDoNothing({ target: [teamChatRooms.companyId, teamChatRooms.dmKey] })
          .returning({ id: teamChatRooms.id });
        if (!created) {
          const [existing] = await tx.select({ id: teamChatRooms.id }).from(teamChatRooms)
            .where(and(eq(teamChatRooms.companyId, companyId), eq(teamChatRooms.dmKey, dmKey)));
          if (!existing) throw conflict("Conversation changed; try again");
          return existing;
        }
        await tx.insert(teamChatMembers).values([userId, recipientUserId].map((memberId) => ({
          companyId, roomId: created.id, userId: memberId,
        })));
        await audit(tx, publications, companyId, userId, "team_chat.created", created.id);
        return created;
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
          body: teamChatMessages.body, createdAt: teamChatMessages.createdAt,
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

    send(companyId: string, roomId: string, userId: string, body: string, clientId: string): Promise<{ id: TeamChatMessage["id"] }> {
      return withAudit(async (tx, publications) => {
        await activeUser(tx, companyId, userId, true);
        await requireRoom(tx, companyId, roomId, userId);
        const [created] = await tx.insert(teamChatMessages).values({ companyId, roomId, authorUserId: userId, body, clientId })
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
  };
}
