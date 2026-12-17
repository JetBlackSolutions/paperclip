# Mixed direct messages: runtime plan

**Status: proposed.** The current Chat UI and Team Chat API support people-only
direct messages and channels. The existing single-agent chat remains available.
Do not expose agent selection or advertise mixed messaging until a room-bound
agent can receive an authorized request and reply in that same room.

## What users should be able to do

- Start one private DM from Chat, using one or more people, agents, or both as
  recipients. The initiating person remains a participant. A DM with multiple
  agent recipients is not a public or unattended bot room.
- See human and agent identities next to their messages. Send normal messages
  without running any agent. Explicitly ask one invited agent to respond.
- Reopen the same exact participant set in the same conversation. A changed
  recipient set starts a new DM without sharing the previous transcript.
  Existing named groups, channels, and personal agent chat history stay intact.

## Current implementation boundary

The fork-owned `server/src/services/mixed-chat` policy modules validate an
explicit human ask, a run-bound context read, and a single retry-safe reply.
They are not connected to an HTTP route, a database store, or an agent runner.
They do not expose an agent picker, start a run, or grant access to any room.

Before connecting them, implement a persistent store that locks each turn and
its membership and run grants together, plus a restricted runner credential
that cannot use ordinary agent tools. The dispatcher must use the standard
budget admission path. Start with one supported runtime in staging; a fallback
into personal agent chat is not a safe substitute.

## Dispatch and access boundary

1. Use typed company/room/participant identities. Keep human and agent IDs
   distinct, and validate each against the company before creating a room.
   Enforce room membership at every read and write. Channels do not inherit a
   DM's membership or automatically expose themselves to agents.
2. When an authorized human explicitly asks an invited agent, persist one
   dispatch receipt keyed by company, room, source message, and target agent.
   Route admission through existing run identity, policy, and budget gates.
   Queue only an opaque turn reference. Do not send transcripts through task
   descriptions, personal agent chats, external chat providers, or logs.
3. Give a supported runner a turn-specific tool to read a bounded window of
   room history and publish one answer. Bind it to the signed, running agent
   JWT and the exact persisted company, room, turn, and agent. Use server-owned
   bindings, not agent-supplied identity or a long-lived agent key. Keep this
   context separate from standing agent sessions and do not grant new tools or
   external delivery authority. Reject unsupported runners before dispatch.
4. Recheck the target agent and initiating person's authority before dispatch
   and at read and reply time. End cancelled, expired, removed, or stale turns
   without publishing. Attribute an answer to the actual agent, not the
   requesting person. A retry must not post a second answer. An agent answer
   cannot trigger an agent turn. Keep receipts and failure status visible to
   participants without exporting private text to company activity logs.

The existing agent chat owns a task with one `conversationUserId` and one
`conversationAgentId`. Widening that task's audience or reusing its session would
change access to existing private history. External chat delivery also depends
on its own endpoint/conversation binding. Reuse the authenticated run and budget
machinery, but keep the room as the only source and destination for its messages.

## Release checks

- **People-only:** one person and several people work with no agent invocation.
  Reordered recipients reopen the same room. A former recipient cannot read it
  while their access is suspended.
- **Multiple agents:** one person selects two or more agents. Only the agent
  explicitly asked receives that turn; it replies in the same room. Ask each
  agent in a separate turn and verify identities and message order in the original
  room. A normal message and agent-authored message trigger no agent run.
- **Mixed:** an initiating person, another person, and an invited agent can read
  the same conversation. The invited agent responds in that room only when asked.
  A different person's standing chat with the same agent stays private.
- **Fail closed:** deny nonparticipants, other-company identities, arbitrary
  agent credentials, wrong or stale run tokens, removed memberships, cancelled
  runs, and unsupported runtimes. Reject wrong-room reads and replies without
  revealing existence or body. Verify budgets and duplicate dispatch/reply
  handling. Confirm participants see a failed or unsupported turn, not a fake
  successful reply.
