import { AtSign, MessageCircle } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { useTeamChatAttention } from "@/hooks/useTeamChatAttention";
import { PEOPLE_CHAT_PATH } from "@/lib/company-routes";
import { Link } from "@/lib/router";
import { formatDateTime } from "@/lib/utils";

/**
 * Unread direct messages and @mentions from people, shown at the top of the
 * Inbox the way agent chat replies are. Opening one marks it read.
 */
export function TeamChatInboxSection() {
  const { data } = useTeamChatAttention();
  if (!data.items.length) return null;
  return <section aria-labelledby="team-chat-inbox-heading" className="flex flex-col gap-2">
    <h2 id="team-chat-inbox-heading" className="text-sm font-medium text-muted-foreground">Messages for you</h2>
    <ul className="flex flex-col divide-y divide-border rounded-md border border-border">
      {data.items.map((item) => {
        const place = item.kind === "channel" ? `#${item.name}` : item.name;
        const Icon = item.latestMentionsViewer ? AtSign : MessageCircle;
        return <li key={item.roomId}>
          <Link to={`${PEOPLE_CHAT_PATH}?room=${encodeURIComponent(item.roomId)}`}
            className="flex min-w-0 items-start gap-3 px-3 py-2.5 hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
            <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex min-w-0 items-baseline gap-2">
                <span className="truncate text-sm font-semibold">
                  {item.latestMentionsViewer ? `${item.latestAuthorName} mentioned you${item.kind === "channel" ? ` in ${place}` : ""}` : place}
                </span>
                <time dateTime={item.latestAt} className="shrink-0 text-xs text-muted-foreground">{formatDateTime(item.latestAt)}</time>
              </span>
              <span className="truncate text-sm text-muted-foreground">
                {item.latestMentionsViewer || item.kind === "dm" ? "" : `${item.latestAuthorName}: `}{item.latestPreview}
              </span>
            </span>
            {item.unreadCount > 0 && <Badge variant="ghost"
              aria-label={`${item.unreadCount} unread ${item.unreadCount === 1 ? "message" : "messages"}`}
              className="shrink-0 bg-primary font-mono tabular-nums text-primary-foreground">{item.unreadCount}</Badge>}
          </Link>
        </li>;
      })}
    </ul>
  </section>;
}
