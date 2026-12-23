import { useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { TeamChatContact } from "@paperclipai/shared";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

const MAX_OPTIONS = 8;
// "@" at the start or after whitespace, then what has been typed of a name.
const MENTION_QUERY = /(?:^|\s)@([^\s@][^@\n]{0,40}|)$/u;

export function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const WORD_CHARACTER = /[\p{L}\p{N}_]/u;

/**
 * People tagged in a body. Each "@" takes the longest member name that
 * follows it, so "@Ann Marie" tags Ann Marie and not Ann. A name picked from
 * the suggestions tags exactly the person picked, even when two members share
 * it. A typed name tags someone only when one member has that name, or that
 * first name, so "@Matthew" typed by hand tags Matthew.
 */
export function resolveMentions(body: string, people: readonly TeamChatContact[], viewerId: string, picked: readonly TeamChatContact[] = []) {
  const others = people.filter((person) => person.userId !== viewerId && person.name.trim());
  const memberIds = new Set(others.map((person) => person.userId));
  const fullNames = new Map<string, string[]>();
  const firstNames = new Map<string, string[]>();
  for (const person of others) {
    const name = person.name.trim().toLowerCase();
    fullNames.set(name, [...(fullNames.get(name) ?? []), person.userId]);
    const first = name.split(/\s+/)[0]!;
    if (first !== name) firstNames.set(first, [...(firstNames.get(first) ?? []), person.userId]);
  }
  const pickedByName = new Map<string, Set<string>>();
  for (const person of picked) {
    if (!memberIds.has(person.userId)) continue;
    const name = person.name.trim().toLowerCase();
    pickedByName.set(name, (pickedByName.get(name) ?? new Set()).add(person.userId));
  }
  const keys = [...new Set([...fullNames.keys(), ...firstNames.keys()])].sort((a, b) => b.length - a.length);
  const lower = body.toLowerCase();
  const ids = new Set<string>();
  for (let at = lower.indexOf("@"); at >= 0; at = lower.indexOf("@", at + 1)) {
    if (at > 0 && WORD_CHARACTER.test(body[at - 1]!)) continue;
    const rest = lower.slice(at + 1);
    const key = keys.find((name) => rest.startsWith(name) && !WORD_CHARACTER.test(rest[name.length] ?? ""));
    if (!key) continue;
    const chosen = pickedByName.get(key);
    const matches = chosen ? [...chosen] : fullNames.get(key) ?? firstNames.get(key) ?? [];
    if (chosen || matches.length === 1) for (const id of matches) ids.add(id);
  }
  return [...ids];
}

/** Message box with Slack-style @ suggestions for the people in this conversation. */
export function TeamChatComposer({ id, value, onChange, onSubmit, onPick, people, viewerId, placeholder, disabled }: {
  id: string;
  /** Called with each person picked from the suggestions. */
  onPick?: (person: TeamChatContact) => void;
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  people: readonly TeamChatContact[];
  viewerId: string;
  placeholder: string;
  disabled?: boolean;
}) {
  const listId = useId();
  const area = useRef<HTMLTextAreaElement>(null);
  const [caret, setCaret] = useState(0);
  const [index, setIndex] = useState(0);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const match = MENTION_QUERY.exec(value.slice(0, caret));
  const query = match ? match[1]!.toLowerCase() : null;
  const options = useMemo(() => {
    if (query === null) return [];
    return people
      .filter((person) => person.userId !== viewerId)
      .filter((person) => {
        const name = person.name.toLowerCase();
        return name.startsWith(query) || name.split(/\s+/).some((part) => part.startsWith(query));
      })
      .slice(0, MAX_OPTIONS);
  }, [people, query, viewerId]);
  const open = options.length > 0 && dismissedAt !== caret && !disabled;
  const active = Math.min(index, Math.max(options.length - 1, 0));

  function pick(person: TeamChatContact) {
    const before = value.slice(0, caret);
    const start = before.lastIndexOf("@");
    if (start < 0) return;
    const next = `${value.slice(0, start)}@${person.name} ${value.slice(caret)}`;
    const position = start + person.name.length + 2;
    onChange(next);
    onPick?.(person);
    setIndex(0);
    requestAnimationFrame(() => {
      area.current?.focus();
      area.current?.setSelectionRange(position, position);
      setCaret(position);
    });
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // Keys that confirm or move through IME composition belong to the IME.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (open) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setIndex((active + step + options.length) % options.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        pick(options[active]!);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setDismissedAt(caret);
        return;
      }
    }
    // Enter sends and Shift+Enter starts a new line, as in Slack. Leave
    // composition (IME) input alone.
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      onSubmit();
    }
  }

  function syncCaret() {
    setCaret(area.current?.selectionStart ?? value.length);
  }

  return <div className="relative">
    {open && <div
      id={listId}
      role="listbox"
      aria-label="People to mention"
      className="absolute bottom-full left-0 z-50 mb-1 max-h-(--sz-208px) min-w-(--sz-180px) overflow-y-auto overscroll-contain rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-md"
    >
      {options.map((person, i) => <div
        key={person.userId}
        id={`${listId}-${person.userId}`}
        role="option"
        aria-selected={i === active}
        className={cn("flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm", i === active ? "bg-accent text-accent-foreground" : "hover:bg-accent/50")}
        onMouseEnter={() => setIndex(i)}
        onMouseDown={(event) => {
          event.preventDefault();
          pick(person);
        }}
      >
        <span aria-hidden="true" className="text-muted-foreground">@</span>
        <span className="truncate">{person.name}</span>
      </div>)}
    </div>}
    <Textarea
      ref={area}
      id={id}
      aria-label="Message"
      role="combobox"
      aria-expanded={open}
      aria-controls={open ? listId : undefined}
      aria-autocomplete="list"
      aria-activedescendant={open && options[active] ? `${listId}-${options[active].userId}` : undefined}
      value={value}
      maxLength={10000}
      placeholder={placeholder}
      rows={2}
      disabled={disabled}
      className="max-h-(--sz-208px) resize-none"
      onChange={(event) => {
        onChange(event.target.value);
        setCaret(event.target.selectionStart ?? event.target.value.length);
        setDismissedAt(null);
      }}
      onKeyDown={onKeyDown}
      onKeyUp={syncCaret}
      onClick={syncCaret}
      onSelect={syncCaret}
    />
  </div>;
}
