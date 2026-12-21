import { sql } from "drizzle-orm";
import { foreignKey, index, pgTable, primaryKey, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

export const teamChatRooms = pgTable("team_chat_rooms", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  kind: text("kind").$type<"dm" | "group" | "channel">().notNull(),
  dmKey: text("dm_key"),
  // DMs do not have a channel key, room name, visibility setting, or manager.
  channelKey: text("channel_key"),
  name: text("name"),
  visibility: text("visibility").$type<"company" | "private">(),
  createdBy: text("created_by"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique("team_chat_rooms_company_id_unique").on(table.companyId, table.id),
  unique("team_chat_rooms_dm_unique").on(table.companyId, table.dmKey),
  unique("team_chat_rooms_channel_unique").on(table.companyId, table.channelKey),
]);

export const teamChatMembers = pgTable("team_chat_members", {
  companyId: uuid("company_id").notNull(),
  roomId: uuid("room_id").notNull(),
  userId: text("user_id").notNull(),
  // Messages by others after (lastReadAt, lastReadMessageId), in history order, are unread for this member.
  // A null id means every message at lastReadAt itself has been read.
  lastReadAt: timestamp("last_read_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
  lastReadMessageId: uuid("last_read_message_id"),
}, (table) => [
  primaryKey({ columns: [table.companyId, table.roomId, table.userId] }),
  foreignKey({
    name: "team_chat_members_room_fk",
    columns: [table.companyId, table.roomId],
    foreignColumns: [teamChatRooms.companyId, teamChatRooms.id],
  }).onDelete("cascade"),
  index("team_chat_members_lookup_idx").on(table.companyId, table.userId, table.roomId),
]);

export const teamChatMessages = pgTable("team_chat_messages", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull(),
  roomId: uuid("room_id").notNull(),
  authorUserId: text("author_user_id").notNull(),
  body: text("body").notNull(),
  // Room members the author tagged with @. Validated against membership on send.
  mentionedUserIds: text("mentioned_user_ids").array().notNull().default(sql`'{}'::text[]`),
  clientId: uuid("client_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
}, (table) => [
  foreignKey({
    name: "team_chat_messages_room_fk",
    columns: [table.companyId, table.roomId],
    foreignColumns: [teamChatRooms.companyId, teamChatRooms.id],
  }).onDelete("cascade"),
  unique("team_chat_messages_retry_unique").on(table.companyId, table.roomId, table.authorUserId, table.clientId),
  index("team_chat_messages_history_idx").on(table.companyId, table.roomId, table.createdAt, table.id),
]);
