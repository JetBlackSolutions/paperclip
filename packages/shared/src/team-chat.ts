import { z } from "zod";

export const teamChatUserIdSchema = z.string().trim().min(1).max(255);
export const createTeamDmSchema = z.object({ recipientUserId: teamChatUserIdSchema }).strict();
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
  kind: "dm";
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
