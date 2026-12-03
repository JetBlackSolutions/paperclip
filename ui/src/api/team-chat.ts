import type { TeamChatContact, TeamChatPage, TeamChatRoom } from "@paperclipai/shared";
import { api } from "./client";

const base = (companyId: string) => `/companies/${encodeURIComponent(companyId)}/team-chat`;
const messages = (companyId: string, roomId: string) => `${base(companyId)}/rooms/${encodeURIComponent(roomId)}/messages`;

export const teamChatApi = {
  contacts: (companyId: string) => api.get<TeamChatContact[]>(`${base(companyId)}/contacts`),
  rooms: (companyId: string) => api.get<TeamChatRoom[]>(`${base(companyId)}/rooms`),
  openDm: (companyId: string, recipientUserId: string) => api.post<{ id: string }>(`${base(companyId)}/dms`, { recipientUserId }),
  messages: (companyId: string, roomId: string, before?: string) => api.get<TeamChatPage>(
    messages(companyId, roomId) + (before ? `?before=${encodeURIComponent(before)}` : ""),
  ),
  send: (companyId: string, roomId: string, body: string, clientId: string) => api.post<{ id: string }>(messages(companyId, roomId), { body, clientId }),
};
