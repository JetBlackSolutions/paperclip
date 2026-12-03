import { useEffect, useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { TeamChatRoomControls, TeamChatRoomPeople } from "./TeamChatRooms";
import type { TeamChatContact, TeamChatRoom, TeamChatMessage } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { accessApi } from "../api/access";
import { ApiError } from "../api/api-error";
import { teamChatApi } from "../api/team-chat";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useCompany } from "../context/CompanyContext";
import { formatDateTime } from "../lib/utils";
import { useResolvedViewerId } from "../hooks/useResolvedViewerId";
import { useAccountBoundMutation } from "../hooks/useAccountBoundMutation";
import { createUuid } from "../lib/uuid";
import { queryKeys } from "../lib/queryKeys";

const roomsKey = (viewerId: string, companyId: string) => ["team-chat", viewerId, companyId, "rooms"] as const;
const messagesKey = (viewerId: string, companyId: string, roomId: string) => ["team-chat", viewerId, companyId, roomId, "messages"] as const;

function ErrorText({ error }: { error: Error | null }) {
  return error ? <p role="alert" className="text-sm text-destructive">{error.message}</p> : null;
}

function Conversation({ viewerId, companyId, room, contacts, canSend, onLeft }: { viewerId: string; companyId: string; room: TeamChatRoom; contacts: TeamChatContact[]; canSend: boolean; onLeft: () => Promise<void> }) {
  const queryClient = useQueryClient();
  const key = messagesKey(viewerId, companyId, room.id);
  const latest = useQuery({ queryKey: key, queryFn: () => teamChatApi.messages(companyId, room.id), refetchInterval: 5000, retry: false });
  const [older, setOlder] = useState<TeamChatMessage[]>([]);
  const [cursor, setCursor] = useState<string | null>();
  const [body, setBody] = useState("");
  const retry = useRef<{ body: string; id: string } | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const scrollArea = useRef<HTMLDivElement>(null);
  const shouldFollow = useRef(true);
  const send = useAccountBoundMutation({
    mutationFn: ({ body, id }: { body: string; id: string }) => teamChatApi.send(companyId, room.id, body, id),
    onSuccess: async () => {
      setBody("");
      retry.current = null;
      shouldFollow.current = true;
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: key }),
        queryClient.invalidateQueries({ queryKey: roomsKey(viewerId, companyId) }),
      ]);
    },
  });
  // Bumped when a history gap restarts pagination, so an earlier-history
  // response already in flight cannot restore the old pages.
  const generation = useRef(0);
  const fetchOlder = useAccountBoundMutation({
    mutationFn: ({ before }: { before: string; generation: number }) => teamChatApi.messages(companyId, room.id, before),
    onSuccess: (page, requested) => {
      if (requested.generation !== generation.current) return;
      setOlder((previous) => [...page.messages, ...previous]);
      setCursor(page.nextBefore);
    },
  });
  // Keep every page the poll has returned. The poll returns only the newest
  // page, so replacing it would drop messages that left that page after
  // earlier history was loaded.
  const [polled, setPolled] = useState<TeamChatMessage[]>([]);
  useEffect(() => {
    const page = latest.data;
    if (!page?.messages.length) return;
    // More than a page arrived since the last poll, so the retained history no
    // longer joins the newest page. Restart from that page; earlier pages then
    // load without a gap.
    const retained = new Set([...older, ...polled].map((message) => message.id));
    if (retained.size && page.nextBefore && !page.messages.some((message) => retained.has(message.id))) {
      generation.current += 1;
      setOlder([]);
      setCursor(undefined);
      setPolled(page.messages);
      return;
    }
    setPolled((previous) => [...new Map([...previous, ...page.messages].map((message) => [message.id, message])).values()]);
  }, [latest.data]);
  const messages = [...new Map([...older, ...polled, ...(latest.data?.messages ?? [])].map((message) => [message.id, message])).values()]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const latestId = latest.data?.messages.at(-1)?.id;
  useEffect(() => {
    if (shouldFollow.current && latestId) end.current?.scrollIntoView({ block: "nearest" });
  }, [latestId]);
  const before = cursor === undefined ? latest.data?.nextBefore : cursor;

  // A failed poll keeps cached history and the composer mounted. A 401, 403
  // or 404 means access to the conversation ended, so hide them.
  const accessEnded = latest.error instanceof ApiError && [401, 403, 404].includes(latest.error.status);
  const loaded = Boolean(latest.data) && !accessEnded;

  function submit(event: FormEvent) {
    event.preventDefault();
    const text = body.trim();
    if (!text || send.isPending || !loaded) return;
    if (retry.current?.body !== text) retry.current = { body: text, id: createUuid() };
    send.mutate(retry.current);
  }

  return <section aria-label={room.name} className="flex min-h-0 min-w-0 flex-col gap-3 p-4">
    <h2 className="truncate text-lg font-semibold">{room.name}</h2>
    <ErrorText error={latest.error} />
    {(loaded || !latest.isError) && room.kind !== "dm" && <TeamChatRoomPeople scope={{ viewerId, companyId }} room={room} contacts={contacts} onLeft={onLeft} />}
    {(loaded || !latest.isError) && <div ref={scrollArea} onScroll={() => {
      const area = scrollArea.current;
      if (area) shouldFollow.current = area.scrollHeight - area.scrollTop - area.clientHeight < 64;
    }} className="min-h-32 max-h-(--sz-team-chat-history-max) flex-1 space-y-4 overflow-y-auto rounded-md border border-border p-3">
      {before && <Button type="button" size="sm" variant="outline" onClick={() => fetchOlder.mutate({ before, generation: generation.current })} disabled={fetchOlder.isPending}>Load earlier messages</Button>}
      <ErrorText error={fetchOlder.error} />
      {latest.isPending ? <p className="text-sm text-muted-foreground">Loading messages…</p> : null}
      {!latest.isPending && !messages.length ? <p className="text-sm text-muted-foreground">No messages yet. Start the conversation.</p> : null}
      <ol className="space-y-4" aria-label="Messages">
        {messages.map((message) => <li key={message.id}>
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-sm font-medium">{message.authorName}</span>
            <time dateTime={message.createdAt} className="text-xs text-muted-foreground">{formatDateTime(message.createdAt)}</time>
          </div>
          <p className="whitespace-pre-wrap break-words text-sm">{message.body}</p>
        </li>)}
      </ol>
      <div ref={end} />
    </div>}
    {canSend && loaded && <form className="space-y-2" onSubmit={submit}>
      <label htmlFor="team-chat-message" className="text-sm font-medium">Message</label>
      <Textarea id="team-chat-message" value={body} maxLength={10000} onChange={(event) => setBody(event.target.value)} disabled={send.isPending} />
      <ErrorText error={send.error} />
      <Button type="submit" disabled={send.isPending || body.trim().length === 0}>{send.isPending ? "Sending…" : "Send"}</Button>
    </form>}
  </section>;
}

function CompanyTeamChat({ viewerId, companyId }: { viewerId: string; companyId: string }) {
  const client = useQueryClient();
  const [recipient, setRecipient] = useState("");
  const [roomId, setRoomId] = useState<string>();
  const contacts = useQuery({ queryKey: ["team-chat", viewerId, companyId, "contacts"], queryFn: () => teamChatApi.contacts(companyId), retry: false });
  const rooms = useQuery({ queryKey: roomsKey(viewerId, companyId), queryFn: () => teamChatApi.rooms(companyId), refetchInterval: 8000, retry: false });
  const openDm = useAccountBoundMutation({
    mutationFn: () => teamChatApi.openDm(companyId, recipient),
    onSuccess: async ({ id }) => {
      await client.invalidateQueries({ queryKey: roomsKey(viewerId, companyId) });
      setRoomId(id);
      setRecipient("");
    },
  });
  const access = useQuery({ queryKey: queryKeys.access.currentBoardAccess, queryFn: () => accessApi.getCurrentBoardAccess() });
  // The server refuses every Team Chat write from a viewer, so offer them none.
  const viewOnly = access.data?.memberships?.find((membership) => membership.companyId === companyId && membership.status === "active")?.membershipRole === "viewer";
  const selected = rooms.data?.find((room) => room.id === roomId);
  return <div className="grid min-w-0 grid-cols-1 divide-y divide-border md:grid-cols-(--gtc-team-chat) md:divide-x md:divide-y-0">
    <aside aria-label="Team Chat conversations" className="min-w-0 space-y-4 p-4">
      <header>
        <h1 className="text-xl font-semibold">Team Chat</h1>
        <p className="text-sm text-muted-foreground">Talk with people, without starting an agent run.</p>
      </header>
      <ErrorText error={rooms.error ?? contacts.error} />
      {viewOnly && <p className="text-sm text-muted-foreground">You have view-only access. You can read conversations you are in, but not send messages or start conversations.</p>}
      {!viewOnly && !rooms.isError && !contacts.isError && <form className="space-y-2" onSubmit={(event) => { event.preventDefault(); if (recipient && !openDm.isPending) openDm.mutate(undefined); }}>
        <label htmlFor="team-chat-recipient" className="block text-sm font-medium">New direct message</label>
        <select id="team-chat-recipient" value={recipient} onChange={(event) => setRecipient(event.target.value)} className="w-full rounded-md border border-input bg-background p-2 text-sm" disabled={openDm.isPending}>
          <option value="">Choose a person</option>
          {contacts.data?.map(({ userId, name }) => <option key={userId} value={userId}>{name}</option>)}
        </select>
        <Button type="submit" variant="outline" size="sm" disabled={!recipient || openDm.isPending}>Open DM</Button>
        <ErrorText error={openDm.error} />
      </form>}
      {!viewOnly && !rooms.isError && !contacts.isError && <TeamChatRoomControls scope={{ viewerId, companyId }} contacts={contacts.data ?? []} onOpened={async (id) => {
        await client.invalidateQueries({ queryKey: roomsKey(viewerId, companyId) });
        setRoomId(id);
      }} />}
      {(rooms.data || !rooms.isError) && <nav aria-label="Direct messages" className="space-y-1">
        <h2 className="text-sm font-medium text-muted-foreground">Direct messages</h2>
        {rooms.isPending && <p className="text-sm text-muted-foreground">Loading conversations…</p>}
        {rooms.data?.filter((room) => room.kind === "dm").map((room) => <Button key={room.id} type="button" variant={room.id === roomId ? "secondary" : "ghost"} className="w-full justify-start" aria-pressed={room.id === roomId} onClick={() => setRoomId(room.id)}>
          <span className="truncate">{room.name}</span>
        </Button>)}
      </nav>}
      {(rooms.data || !rooms.isError) && (["channel", "group"] as const).map((kind) => <nav key={kind} aria-label={kind === "channel" ? "Channels" : "Groups"} className="space-y-1">
        <h2 className="text-sm font-medium text-muted-foreground">{kind === "channel" ? "Channels" : "Groups"}</h2>
        {rooms.data?.filter((room) => room.kind === kind).map((room) => <Button key={room.id} type="button" variant={room.id === roomId ? "secondary" : "ghost"} className="w-full justify-start" aria-pressed={room.id === roomId} onClick={() => setRoomId(room.id)}>
          <span className="truncate">{kind === "channel" ? "#" : ""}{room.name}</span>
        </Button>)}
      </nav>)}
    </aside>
    {/* A failed background refresh keeps the cached rooms, so the open
        conversation, its draft and loaded history stay mounted. */}
    {selected ? <Conversation key={selected.id} viewerId={viewerId} companyId={companyId} room={selected} contacts={contacts.data ?? []} canSend={!viewOnly} onLeft={async () => {
      setRoomId(undefined);
      client.removeQueries({ queryKey: messagesKey(viewerId, companyId, selected.id) });
      await client.invalidateQueries({ queryKey: roomsKey(viewerId, companyId) });
    }} />
      : <p className="p-4 text-sm text-muted-foreground">Choose a conversation or start a direct message.</p>}
  </div>;
}

export function TeamChat() {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  useEffect(() => { setBreadcrumbs([{ label: "Team Chat" }]); }, [setBreadcrumbs]);
  const viewer = useResolvedViewerId();
  if (!selectedCompanyId || !viewer.loaded) return null;
  if (!viewer.userId || viewer.userId === "local-board") {
    return <p className="p-4 text-sm text-muted-foreground">Sign in with a company account to use Team Chat.</p>;
  }
  return <CompanyTeamChat key={JSON.stringify([viewer.userId, selectedCompanyId])} viewerId={viewer.userId} companyId={selectedCompanyId} />;
}
