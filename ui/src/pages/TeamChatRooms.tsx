import { useId, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { CreateTeamChatRoom, TeamChatContact, TeamChatRoom } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { DialogFooter } from "@/components/ui/dialog";
import { teamChatApi } from "../api/team-chat";
import { useAccountBoundMutation } from "../hooks/useAccountBoundMutation";

type Scope = { viewerId: string; companyId: string };
const discoveryKey = ({ viewerId, companyId }: Scope) => ["team-chat", viewerId, companyId, "discover"] as const;
const control = "w-full rounded-md border border-input bg-background p-2 text-base md:text-sm";

function ErrorText({ error }: { error: Error | null }) {
  return error ? <p role="alert" className="text-sm text-destructive">{error.message}</p> : null;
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
    queryKey: discoveryKey(scope), queryFn: () => teamChatApi.discover(scope.companyId), enabled: mode === "browse", retry: false,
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
      {!discover.isError && discover.data?.map((channel) => <div key={channel.id} className="flex items-center justify-between gap-2">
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
  const id = useId();
  const cache = useQueryClient();
  const [open, setOpen] = useState(false);
  const [invite, setInvite] = useState("");
  const key = ["team-chat", scope.viewerId, scope.companyId, room.id, "members"] as const;
  const members = useQuery({
    queryKey: key, queryFn: () => teamChatApi.members(scope.companyId, room.id),
    enabled: open, retry: false, refetchInterval: open ? 8000 : false,
  });
  const memberIds = useMemo(() => new Set(members.data?.members.map((member) => member.userId)), [members.data]);
  const add = useAccountBoundMutation({
    mutationFn: (target: string) => teamChatApi.addMember(scope.companyId, room.id, target),
    onSuccess: async () => {
      setInvite("");
      await cache.invalidateQueries({ queryKey: key });
    },
  });
  const remove = useAccountBoundMutation({
    mutationFn: (target: string) => teamChatApi.removeMember(scope.companyId, room.id, target),
    onSuccess: async (_result, target) => {
      if (target === scope.viewerId) {
        await Promise.all([onLeft(), cache.invalidateQueries({ queryKey: discoveryKey(scope) })]);
      } else await cache.invalidateQueries({ queryKey: key });
    },
  });
  return <details className="rounded-md border border-border p-3" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer text-sm font-medium">People and access</summary>
    <div className="mt-3 space-y-3">
      <p className="text-sm text-muted-foreground">{room.visibility === "company" ? "Company members can find and join." : "Only invited people can open this conversation."}</p>
      <ErrorText error={members.error ?? add.error ?? remove.error} />
      {!members.isError && members.data?.members.map((member) => <div key={member.userId} className="flex items-center justify-between gap-2">
        <span className="truncate text-sm">{member.name}</span>
        {members.data?.canManage && member.userId !== scope.viewerId && <Button type="button" size="sm" variant="outline"
          aria-label={`Remove ${member.name}`} disabled={remove.isPending} onClick={() => remove.mutate(member.userId)}>Remove</Button>}
      </div>)}
      {!members.isError && members.data?.canManage && <form className="flex flex-wrap items-center gap-2" onSubmit={(event) => {
        event.preventDefault();
        if (invite && !add.isPending) add.mutate(invite);
      }}>
        <label className="text-sm" htmlFor={id}>Invite a person</label>
        <select id={id} value={invite} onChange={(event) => setInvite(event.target.value)} className={control}>
          <option value="">Choose a person</option>
          {contacts.filter((person) => !memberIds.has(person.userId)).map((person) =>
            <option key={person.userId} value={person.userId}>{person.name}</option>)}
        </select>
        <Button type="submit" size="sm" disabled={!invite || add.isPending}>Add</Button>
      </form>}
      {!members.isError && members.data?.canLeave && <Button type="button" variant="outline" size="sm" disabled={remove.isPending} onClick={() => remove.mutate(scope.viewerId)}>Leave conversation</Button>}
    </div>
  </details>;
}
