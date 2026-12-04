import { z } from "zod";

export const teamChatUserIdSchema = z.string().trim().min(1).max(255);
export const createTeamDmSchema = z.union([
  z.object({ recipientUserId: teamChatUserIdSchema }).strict(),
  z.object({ recipientUserIds: z.array(teamChatUserIdSchema).min(1).max(50) }).strict(),
]);
export const sendTeamChatMessageSchema = z.object({
  body: z.string().trim().min(1).max(10_000),
  clientId: z.uuid(),
}).strict();
export const teamChatPageSchema = z.object({ before: z.uuid().optional() }).strict();

export interface TeamChatContact {
  userId: string;
  name: string;
}

export interface TeamChatRoom {
  id: string;
  kind: "dm" | "group" | "channel";
  visibility?: "private" | "company";
  name: string;
  updatedAt: string;
}

export interface TeamChatMessage {
  id: string;
  authorUserId: string;
  authorName: string;
  body: string;
  createdAt: string;
}

export interface TeamChatPage {
  messages: TeamChatMessage[];
  nextBefore: string | null;
}

export const createTeamChatRoomSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("group"),
    name: z.string().trim().min(1).max(80),
    memberUserIds: z.array(teamChatUserIdSchema).min(2).max(50),
  }).strict(),
  z.object({
    kind: z.literal("channel"),
    name: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    visibility: z.enum(["private", "company"]),
    memberUserIds: z.array(teamChatUserIdSchema).max(50).default([]),
  }).strict(),
]);
export const teamChatRoomMemberSchema = z.object({ userId: teamChatUserIdSchema }).strict();
export type CreateTeamChatRoom = z.input<typeof createTeamChatRoomSchema>;
export type NewTeamChatRoom = z.output<typeof createTeamChatRoomSchema>;
export interface TeamChatRoomMembers {
  canManage: boolean;
  canLeave: boolean;
  members: TeamChatContact[];
}
