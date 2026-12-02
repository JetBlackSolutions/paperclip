# Team Chat

Team Chat is a board UI for communication between real signed-in people in the
same company. It is separate from Agent Chat and Conference Room: there are no
tasks, agent wake-ups, model calls, external messages, or Slack imports.

All endpoints are under `/api/companies/:companyId/team-chat`. They need a human
session and a current active membership. API keys and agent actors cannot call
them. Viewers can read conversations they are in, but cannot start or post to
one. Instance-admin status does not bypass conversation membership.

- `GET /contacts` returns active people in the company other than the requester
  (name and account ID, not email).
- `GET /rooms` lists conversations in which the caller participates.
- `POST /dms` with `recipientUserId` opens or reuses a private one-to-one DM.
- `GET /rooms/:roomId/messages?before=:messageId` returns up to 50 messages,
  oldest to newest within that page, and the cursor for the preceding page.
- `POST /rooms/:roomId/messages` takes plain text `body` (1 to 10,000 characters
  after trimming) and a UUID `clientId`. Retry with the same client ID and same
  body if the receipt was lost.

A removed or suspended company member cannot fetch chat history. The other
participant retains existing messages. The company activity log records the
author, mutation and record ID, not the contact list, title or conversation
text. The UI checks for updates while open; this version has no push
notifications, attachments, search, export, or Slack cutover behavior.
