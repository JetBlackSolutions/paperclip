import { useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import type { TeamChatAttention } from "@paperclipai/shared";
import { teamChatApi } from "../api/team-chat";
import { useCompany } from "../context/CompanyContext";
import { useOptionalToastActions } from "../context/ToastContext";
import { PEOPLE_CHAT_PATH } from "../lib/company-routes";
import { useLocation, useSearchParams } from "../lib/router";
import { useResolvedViewerId } from "./useResolvedViewerId";

export const teamChatAttentionKey = (viewerId: string, companyId: string) =>
  ["team-chat", viewerId, companyId, "attention"] as const;

const EMPTY: TeamChatAttention = { unreadRoomCount: 0, items: [] };

/**
 * Unread direct messages and @mentions for the signed-in person. Team Chat
 * activity events refresh it at once (see LiveUpdatesProvider); the slow poll
 * only covers a dropped live connection.
 */
export function useTeamChatAttention() {
  const { selectedCompanyId } = useCompany();
  const viewer = useResolvedViewerId();
  const viewerId = viewer.userId && viewer.userId !== "local-board" ? viewer.userId : null;
  const query = useQuery({
    queryKey: teamChatAttentionKey(viewerId ?? "none", selectedCompanyId ?? "none"),
    queryFn: () => teamChatApi.attention(selectedCompanyId!),
    enabled: Boolean(viewerId && selectedCompanyId),
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
    retry: false,
  });
  const data = query.data ?? EMPTY;
  return {
    data,
    loaded: query.isSuccess,
    /** Whose alerts these are: a new person or company starts a new baseline. */
    scope: `${viewerId ?? "none"}:${selectedCompanyId ?? "none"}`,
    /** Conversations that need the person, for the Inbox badge. */
    attentionCount: data.items.length,
    /** Conversations with anything unread, for the Chat badge. */
    unreadRoomCount: data.unreadRoomCount,
  };
}

/**
 * Shows one toast when someone new messages or tags the person, unless that
 * conversation is already on screen. Mount once, in the app shell.
 */
export function TeamChatAlerts() {
  const { data, loaded, scope } = useTeamChatAttention();
  const toast = useOptionalToastActions();
  const { pathname } = useLocation();
  const [params] = useSearchParams();
  const openRoomId = pathname.replace(/\/$/, "").endsWith(PEOPLE_CHAT_PATH) ? params.get("room") : null;
  // Latest message already announced (or present on first load) per room, for
  // one person in one company.
  const seen = useRef<{ scope: string; latest: Map<string, string> } | null>(null);
  useEffect(() => {
    if (!loaded) return;
    const previous = seen.current?.scope === scope ? seen.current.latest : null;
    seen.current = { scope, latest: new Map(data.items.map((item) => [item.roomId, item.latestMessageId])) };
    // The first answer for a person and company is what was already waiting;
    // the Inbox and badges show it.
    if (!previous || !toast) return;
    for (const item of data.items) {
      if (previous.get(item.roomId) === item.latestMessageId || item.roomId === openRoomId) continue;
      const place = item.kind === "channel" ? `#${item.name}` : null;
      toast.pushToast({
        dedupeKey: `team-chat:${item.latestMessageId}`,
        title: item.latestMentionsViewer
          ? `${item.latestAuthorName} mentioned you${place ? ` in ${place}` : ""}`
          : `New message from ${item.latestAuthorName}`,
        body: item.latestPreview,
        action: { label: "Open chat", href: `${PEOPLE_CHAT_PATH}?room=${encodeURIComponent(item.roomId)}` },
      });
    }
  }, [data, loaded, scope, openRoomId, toast]);
  return null;
}
