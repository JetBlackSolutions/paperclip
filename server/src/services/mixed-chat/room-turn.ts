import { badRequest, conflict, notFound } from "../../errors.js";

const MAX_CONTEXT_MESSAGES = 20;
const MAX_CONTEXT_CHARACTERS = 16_000;
const MAX_REPLY_CHARACTERS = 10_000;

export type RoomTurnPrincipal = {
  /** From verified run authentication, not a client-supplied body or header. */
  source: string;
  scope: string;
  companyId: string;
  agentId: string;
  runId: string;
};

export type RoomTurnRecord = {
  id: string;
  companyId: string;
  roomId: string;
  requestedByUserId: string;
  targetAgentId: string;
  sourceMessageId: string;
  runId: string | null;
  expiresAt: Date;
  state: "queued" | "running" | "answered" | "closed";
};

export type RoomTurnMessage = {
  id: string;
  authorType: "user" | "agent";
  authorName: string;
  body: string;
};

export type LockedRoomTurn = {
  turn: RoomTurnRecord;
  /** Evidence for this exact turn, read in the same transaction as any write. */
  authority: {
    roomKind: "dm" | "group" | "channel";
    requesterCanWrite: boolean;
    targetAgentIsMember: boolean;
    admittedRunIsActive: boolean;
  };
  priorReply: { id: string; body: string } | null;
  /** Return newest first, from this room only, ending at the human source message. */
  readThroughSource: (limit: number) => Promise<readonly RoomTurnMessage[]>;
  insertReply: (body: string) => Promise<{ id: string }>;
};

/**
 * The production store must lock the turn, grant records and room authority
 * until work completes. insertReply must atomically mark the turn answered,
 * use the stored room and agent IDs, and enforce a unique reply per turn.
 * No production route uses this interface until that store and a restricted
 * runner credential are implemented and verified.
 */
export type RoomTurnStore = {
  withLockedTurn: <T>(companyId: string, turnId: string, work: (value: LockedRoomTurn | null) => Promise<T>) => Promise<T>;
};

function requirePrincipal(principal: RoomTurnPrincipal) {
  if (principal.source !== "agent_jwt" || principal.scope !== "mixed_chat_turn" ||
      !principal.companyId || !principal.agentId || !principal.runId) {
    throw notFound("Chat turn not found");
  }
}

function requireLiveTurn(value: LockedRoomTurn | null, principal: RoomTurnPrincipal, turnId: string, now: Date) {
  if (!value) throw notFound("Chat turn not found");
  const { turn, authority } = value;
  if (turn.id !== turnId || turn.companyId !== principal.companyId ||
      turn.targetAgentId !== principal.agentId || turn.runId !== principal.runId ||
      (turn.state !== "running" && turn.state !== "answered") ||
      !Number.isFinite(now.getTime()) || !Number.isFinite(turn.expiresAt.getTime()) ||
      turn.expiresAt.getTime() <= now.getTime() ||
      authority.roomKind !== "dm" ||
      !authority.requesterCanWrite || !authority.targetAgentIsMember || !authority.admittedRunIsActive) {
    throw notFound("Chat turn not found");
  }
  return value;
}

function boundedContext(messages: readonly RoomTurnMessage[], sourceMessageId: string) {
  const source = messages[0];
  if (source?.id !== sourceMessageId || source.authorType !== "user") {
    throw notFound("Chat turn not found");
  }
  let remaining = MAX_CONTEXT_CHARACTERS;
  const result: RoomTurnMessage[] = [];
  for (const message of messages.slice(0, MAX_CONTEXT_MESSAGES)) {
    const authorName = message.authorName.slice(0, 255);
    remaining -= authorName.length;
    if (remaining <= 0) break;
    const body = message.body.slice(0, remaining);
    remaining -= body.length;
    result.push({ id: message.id, authorType: message.authorType, authorName, body });
    if (remaining <= 0) break;
  }
  return result.reverse();
}

/** Room-specific context and single reply. Identities/routing never come from model output. */
export function createMixedChatRoomTurnRuntime(store: RoomTurnStore, now = () => new Date()) {
  return {
    async context(principal: RoomTurnPrincipal, turnId: string) {
      requirePrincipal(principal);
      return store.withLockedTurn(principal.companyId, turnId, async (row) => {
        const value = requireLiveTurn(row, principal, turnId, now());
        if (value.turn.state !== "running" || value.priorReply) throw notFound("Chat turn not found");
        const messages = await value.readThroughSource(MAX_CONTEXT_MESSAGES);
        requireLiveTurn(value, principal, turnId, now());
        return { sourceMessageId: value.turn.sourceMessageId, messages: boundedContext(messages, value.turn.sourceMessageId) };
      });
    },
    async reply(principal: RoomTurnPrincipal, turnId: string, body: string) {
      requirePrincipal(principal);
      return store.withLockedTurn(principal.companyId, turnId, async (row) => {
        const value = requireLiveTurn(row, principal, turnId, now());
        const cleaned = body.trim();
        if (!cleaned || cleaned.length > MAX_REPLY_CHARACTERS) {
          throw badRequest("Reply must be between 1 and 10,000 characters");
        }
        if (value.priorReply) {
          if (value.priorReply.body !== cleaned) throw conflict("This chat turn already has a different reply");
          return { id: value.priorReply.id, replayed: true };
        }
        if (value.turn.state !== "running") throw notFound("Chat turn not found");
        const reply = await value.insertReply(cleaned);
        return { id: reply.id, replayed: false };
      });
    },
  };
}
