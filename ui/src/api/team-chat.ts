import type { CreateTeamChatRoom, TeamChatAttention, TeamChatContact, TeamChatPage, TeamChatRoom, TeamChatRoomMembers } from "@paperclipai/shared";
import { api } from "./client";

const base = (companyId: string) => `/companies/${encodeURIComponent(companyId)}/team-chat`;
const room = (companyId: string, roomId: string) => `${base(companyId)}/rooms/${encodeURIComponent(roomId)}`;
const messages = (companyId: string, roomId: string) => room(companyId, roomId) + "/messages";

export const teamChatApi = {
  contacts: (companyId: string) => api.get<TeamChatContact[]>(`${base(companyId)}/contacts`),
  rooms: (companyId: string) => api.get<TeamChatRoom[]>(`${base(companyId)}/rooms`),
  openDm: (companyId: string, recipientUserIds: string[]) => api.post<{ id: string }>(`${base(companyId)}/dms`, { recipientUserIds }),
  messages: (companyId: string, roomId: string, before?: string) => api.get<TeamChatPage>(
    messages(companyId, roomId) + (before ? `?before=${encodeURIComponent(before)}` : ""),
  ),
  send: (companyId: string, roomId: string, body: string, clientId: string, mentionUserIds: string[] = []) =>
    api.post<{ id: string }>(messages(companyId, roomId), mentionUserIds.length ? { body, clientId, mentionUserIds } : { body, clientId }),
  markRead: (companyId: string, roomId: string, throughMessageId: string) => api.post<{ id: string }>(room(companyId, roomId) + "/read", { throughMessageId }),
  attention: (companyId: string) => api.get<TeamChatAttention>(`${base(companyId)}/attention`),

  createRoom: (companyId: string, input: CreateTeamChatRoom) => api.post<{ id: string }>(base(companyId) + "/rooms", input),
  discover: (companyId: string) => api.get<TeamChatRoom[]>(base(companyId) + "/channels"),
  join: (companyId: string, roomId: string) => api.post<{ id: string }>(room(companyId, roomId) + "/join", {}),
  members: (companyId: string, roomId: string) => api.get<TeamChatRoomMembers>(room(companyId, roomId) + "/members"),
  addMember: (companyId: string, roomId: string, userId: string) => api.post<{ id: string }>(room(companyId, roomId) + "/members", { userId }),
  removeMember: (companyId: string, roomId: string, userId: string) => api.delete<{ id: string }>(room(companyId, roomId) + "/members/" + encodeURIComponent(userId)),
};
