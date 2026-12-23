import { useMemo, useState } from "react";
import { Users } from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { CreateTeamChatRoom, TeamChatContact, TeamChatRoom } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { describeError } from "@/api/errors";
import { teamChatApi } from "../api/team-chat";
import { useAccountBoundMutation } from "../hooks/useAccountBoundMutation";

type Scope = { viewerId: string; companyId: string };
const discoveryKey = ({ viewerId, companyId }: Scope) => ["team-chat", viewerId, companyId, "discover"] as const;
const control = "w-full rounded-md border border-input bg-background p-2 text-base md:text-sm";

function ErrorText({ error }: { error: unknown }) {
  if (!error) return null;
  return <p role="alert" className="text-sm text-destructive">{describeError(error).body}</p>;
}

export function TeamChatRoomControls({ scope, contacts, mode, onOpened, onBack }: {
  scope: Scope;
  contacts: TeamChatContact[];
  mode: "channel" | "browse";
  onOpened: (id: string) => Promise<void>;
  onBack: () => void;
}) {
  const cache = useQueryClient();
  const [name, setName] = useState("");
  const [visibility, setVisibility] = useState<"company" | "private">("private");
  const [people, setPeople] = useState<string[]>([]);
  const discover = useQuery({
    queryKey: discoveryKey(scope), queryFn: () => teamChatApi.discover(scope.companyId), enabled: mode === "browse",
  });
  async function opened(id: string) {
    await Promise.all([onOpened(id), cache.invalidateQueries({ queryKey: discoveryKey(scope) })]);
  }
  const create = useAccountBoundMutation({
    mutationFn: (input: CreateTeamChatRoom) => teamChatApi.createRoom(scope.companyId, input),
    onSuccess: ({ id }) => opened(id),
  });
  const join = useAccountBoundMutation({
    mutationFn: (id: string) => teamChatApi.join(scope.companyId, id),
    onSuccess: ({ id }) => opened(id),
  });
  if (mode === "browse") return <>
    <div className="space-y-2">
      <ErrorText error={discover.error ?? join.error} />
      {discover.isPending && <p className="text-sm text-muted-foreground">Loading channels…</p>}
      {discover.isSuccess && discover.data.length === 0 && <p className="text-sm text-muted-foreground">No other company channels to join.</p>}
      {discover.data?.map((channel) => <div key={channel.id} className="flex items-center justify-between gap-2">
        <span className="truncate text-sm">#{channel.name}</span>
        <Button type="button" size="sm" variant="outline" aria-label={`Join #${channel.name}`} disabled={join.isPending} onClick={() => join.mutate(channel.id)}>Join</Button>
      </div>)}
    </div>
    <DialogFooter><Button type="button" variant="ghost" onClick={onBack} disabled={join.isPending}>Back</Button></DialogFooter>
  </>;

  const canCreate = name.trim().length > 0 && people.length <= 50;
  return (
    <form className="space-y-3" onSubmit={(event) => {
      event.preventDefault();
      if (!canCreate || create.isPending) return;
      create.mutate({ kind: "channel", visibility, name: name.trim(), memberUserIds: people });
    }}>
      <label className="block space-y-1 text-sm">
        <span>Channel name</span>
        <input className={control} value={name} onChange={(event) => setName(event.target.value)}
          placeholder="project-delivery" maxLength={63} required />
      </label>
      <label className="block space-y-1 text-sm">
        <span>Visibility</span>
        <select className={control} value={visibility} onChange={(event) => setVisibility(event.target.value === "company" ? "company" : "private")}>
          <option value="private">Private: invited people only</option>
          <option value="company">Company: people can find and join</option>
        </select>
      </label>
      <fieldset className="max-h-40 space-y-1 overflow-y-auto">
        <legend className="text-sm font-medium">Invite people (optional)</legend>
        {contacts.map(({ userId, name: contactName }) => <label className="flex items-center gap-2 text-sm" key={userId}>
          <input type="checkbox" checked={people.includes(userId)} onChange={(event) => {
            const checked = event.target.checked;
            setPeople((previous) => checked ? [...previous, userId] : previous.filter((id) => id !== userId));
          }} />
          {contactName}
        </label>)}
      </fieldset>
      <ErrorText error={create.error} />
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onBack} disabled={create.isPending}>Back</Button>
        <Button type="submit" disabled={!canCreate || create.isPending}>Create channel</Button>
      </DialogFooter>
    </form>
  );
}

export function TeamChatRoomPeople({ scope, room, contacts, onLeft }: {
  scope: Scope;
  room: TeamChatRoom;
  contacts: TeamChatContact[];
  onLeft: () => Promise<void>;
}) {
  const cache = useQueryClient();
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const key = ["team-chat", scope.viewerId, scope.companyId, room.id, "members"] as const;
  const members = useQuery({ queryKey: key, queryFn: () => teamChatApi.members(scope.companyId, room.id), retry: false });
  const memberIds = useMemo(() => new Set(members.data?.members.map((member) => member.userId)), [members.data]);
  const addable = contacts.filter((person) => !memberIds.has(person.userId));
  const add = useAccountBoundMutation({
    // One request per person keeps each addition checked and audited on its own.
    // Recheck the signed-in account before each one, so a switch mid-way stops the rest.
    mutationFn: async (targets: string[], { assertCurrentAccount }) => {
      for (const target of targets) {
        assertCurrentAccount();
        await teamChatApi.addMember(scope.companyId, room.id, target);
      }
    },
    onSuccess: async () => {
      setPicked([]);
      await cache.invalidateQueries({ queryKey: key });
    },
    onError: () => cache.invalidateQueries({ queryKey: key }),
  });
  const remove = useAccountBoundMutation({
    mutationFn: (target: string) => teamChatApi.removeMember(scope.companyId, room.id, target),
    onSuccess: async (_result, target) => {
      if (target === scope.viewerId) {
        setOpen(false);
        await Promise.all([onLeft(), cache.invalidateQueries({ queryKey: discoveryKey(scope) })]);
      } else await cache.invalidateQueries({ queryKey: key });
    },
  });
  const count = members.data?.members.length;
  const label = room.kind === "channel" ? `#${room.name}` : room.name;
  return <Dialog open={open} onOpenChange={(next) => { setOpen(next); if (!next) { setPicked([]); add.reset(); remove.reset(); } }}>
    <DialogTrigger asChild>
      <Button type="button" variant="outline" size="sm" className="shrink-0">
        <Users aria-hidden="true" /><span className="hidden sm:inline">People and access</span><span className="sm:hidden">People</span>{count !== undefined ? ` (${count})` : ""}
      </Button>
    </DialogTrigger>
    <DialogContent className="max-h-(--sz-team-chat-history-max) overflow-y-auto">
      <DialogHeader>
        <DialogTitle>People in {label}</DialogTitle>
        <DialogDescription>{room.visibility === "company" ? "Anyone in the company can find and join this channel." : "Only people added here can open this conversation."}</DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-4">
        <ErrorText error={members.error ?? add.error ?? remove.error} />
        {members.isPending && <p role="status" className="text-sm text-muted-foreground">Loading people…</p>}
        {members.data && <ul aria-label="Members" className="flex flex-col gap-1">
          {members.data.members.map((member) => <li key={member.userId} className="flex min-h-8 items-center justify-between gap-2">
            <span className="truncate text-sm">{member.name}{member.userId === scope.viewerId ? " (you)" : ""}</span>
            {members.data?.canManage && member.userId !== scope.viewerId && <Button type="button" size="sm" variant="ghost"
              aria-label={`Remove ${member.name}`} disabled={remove.isPending} onClick={() => remove.mutate(member.userId)}>Remove</Button>}
          </li>)}
        </ul>}
        {members.data?.canManage && <form className="flex flex-col gap-2" onSubmit={(event) => {
          event.preventDefault();
          if (picked.length && !add.isPending) add.mutate(picked);
        }}>
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-medium">Add people</h3>
            {addable.length > 1 && <Button type="button" size="sm" variant="ghost" disabled={add.isPending}
              onClick={() => add.mutate(addable.map((person) => person.userId))}>Add everyone ({addable.length})</Button>}
          </div>
          {addable.length === 0 ? <p className="text-sm text-muted-foreground">Everyone in the company is already here.</p>
            : <fieldset className="flex max-h-40 flex-col gap-1 overflow-y-auto" disabled={add.isPending}>
              <legend className="sr-only">Choose people to add</legend>
              {addable.map((person) => <label key={person.userId} className="flex min-h-8 items-center gap-2 text-sm">
                <input type="checkbox" checked={picked.includes(person.userId)} onChange={(event) => {
                  const checked = event.target.checked;
                  setPicked((previous) => checked ? [...previous, person.userId] : previous.filter((id) => id !== person.userId));
                }} />
                {person.name}
              </label>)}
            </fieldset>}
          {addable.length > 0 && <div className="flex justify-end">
            <Button type="submit" size="sm" disabled={!picked.length || add.isPending}>{add.isPending ? "Adding…" : picked.length > 1 ? `Add ${picked.length} people` : "Add"}</Button>
          </div>}
        </form>}
        {members.data && !members.data.canManage && <p className="text-sm text-muted-foreground">The person who made this conversation, or a company owner or admin, can add people.</p>}
      </div>
      {members.data?.canLeave && <DialogFooter>
        <Button type="button" variant="outline" disabled={remove.isPending} onClick={() => remove.mutate(scope.viewerId)}>Leave {room.kind === "channel" ? "channel" : "conversation"}</Button>
      </DialogFooter>}
    </DialogContent>
  </Dialog>;
}
