# Team Chat

People can use direct messages and channels under Work → Chat. These endpoints
are for signed-in people in the same company. They do not create tasks, wake
agents, call models, send external messages, or import Slack data.

All endpoints are under `/api/companies/:companyId/team-chat`. They need a human
session and a current active membership. API keys and agent actors cannot call
them. Viewers can read conversations they are in, but cannot start or post to
one. Instance-admin status does not bypass conversation membership.

- `GET /contacts` returns active people in the company other than the requester
  (name and account ID, not email).
- `GET /rooms` lists conversations in which the caller participates.
- `POST /dms` with `recipientUserIds` opens or reuses a private DM with one to 50
  distinct other active company members. The same exact participants reopen the
  same DM regardless of order or which participant opens it. Use a different
  recipient list to start a separate DM without sharing the old history. The
  legacy `recipientUserId` field still opens the same one-to-one room.
- `GET /rooms/:roomId/messages?before=:messageId` returns up to 50 messages,
  oldest to newest within that page, and the cursor for the preceding page.
- `POST /rooms/:roomId/messages` takes plain text `body` (1 to 10,000 characters
  after trimming) and a UUID `clientId`. Retry with the same client ID and same
  body if the receipt was lost. Optional `mentionUserIds` lists people tagged
  with `@`. The server keeps only other people who are in the room now, so a tag
  never reaches or grants access to anyone else. Each message returns its
  `mentionedUserIds`.
- `POST /rooms/:roomId/read` with `throughMessageId` marks the caller's own read
  position through that message. It never moves back. Viewers can use it.
- `GET /attention` returns `unreadRoomCount` (rooms with any unread message from
  someone else) and `items`: unread DMs and groups, and channels where the caller
  is tagged, newest first, each with counts and a short preview of the newest
  such message. Rooms also return `unreadCount` and `mentionCount`.

### Unread state, mentions and alerts

Each member's read position is stored on their room membership. A new member
starts with existing history read. Messages by the caller never count as unread.
The UI shows unread counts beside conversations, adds unread rooms to the Chat
badge and unread DMs and mentions to the Inbox badge, lists them under
"Messages for you" in the Inbox, and shows a toast when a new one arrives while
that conversation is not open. Team Chat activity events carry no conversation
details; each browser re-reads only the rooms it can see.

A removed or suspended company member cannot fetch chat history. The other
participant retains existing messages. The company activity log records the
author, mutation and record ID, not the contact list, title or conversation
text. Activity events refresh open conversations, unread counts and alerts at
once; this version has no browser or mobile push notifications, attachments,
search, export, or Slack cutover behavior.

## Channels and existing named groups

- `POST /rooms`: create an invite-only group (legacy callers) with `kind: "group"`, a name,
  and at least two other active `memberUserIds`; or a named channel with
  `kind: "channel"`, a unique slug, `visibility: "private" | "company"`,
  and optional `memberUserIds`.
- `GET /channels`: browse discoverable company channels that the caller has
  not joined. Private channels and group chats are not listed.
- `POST /rooms/:roomId/join`: join a discoverable channel. Joining or being
  invited grants access to that room's prior messages.
- `GET /rooms/:roomId/members` also works for a DM, so participants can tag one
  another; a DM's participants cannot be managed or left.
- `GET /rooms/:roomId/members`, `POST /rooms/:roomId/members` with `userId`,
  and `DELETE /rooms/:roomId/members/:userId`: inspect active participants,
  add or remove one as the room creator or as a company owner or admin in the
  room, or leave. Anyone can leave, including a viewer and the creator.
  Removals do not erase historical messages. A company channel can be rejoined.
  When the last person leaves, the room and its messages are deleted and its
  channel name can be used again. A person who is removed from or suspended in
  the company leaves all its groups and channels at that moment, and
  reactivation does not restore them. Their DMs keep their fixed participant set. Creating a channel with a name that a
  private channel uses returns 409, so a name collision reveals that the name
  is taken. Ownership transfer, archiving and permanent channel membership
  bans are not included. Do not use company-wide visibility for restricted material.

This is a first step, not a Slack-retirement plan. Pilot regular company use
first. Review unread indicators and notifications, search, retention/export,
attachments and migration separately before retiring any existing workspace.
