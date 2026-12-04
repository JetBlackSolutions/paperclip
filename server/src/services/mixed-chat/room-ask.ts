import { notFound } from "../../errors.js";

export type HumanRoomPrincipal = {
  /** Derived by the board authentication layer, not accepted from request JSON. */
  source: string;
  companyId: string;
  userId: string;
};

export type RoomAsk = {
  roomId: string;
  sourceMessageId: string;
  targetAgentId: string;
};

export type LockedRoomAsk = {
  companyId: string;
  roomId: string;
  kind: "dm" | "group" | "channel";
  source: { id: string; authorType: "user" | "agent"; authorId: string; explicitlyAskedAgentId: string | null } | null;
  requesterCanWrite: boolean;
  target: { id: string; inRoom: boolean; active: boolean; supportsRoomTurns: boolean } | null;
  /**
   * Persist a pending receipt, unique to company/room/message/agent, and an
   * opaque dispatch ID in one transaction. A retry returns the same receipt.
   * A dispatcher must still recheck membership and use normal run admission
   * (budgets and runtime support) before starting a run.
   */
  reserve: () => Promise<{ turnId: string; replayed: boolean }>;
};

export type RoomAskStore = {
  withLockedAsk: <T>(
    companyId: string,
    requesterUserId: string,
    ask: RoomAsk,
    work: (value: LockedRoomAsk | null) => Promise<T>,
  ) => Promise<T>;
};

/** Authorize exactly one explicitly addressed agent from a human-authored DM. */
export function reserveMixedChatAsk(store: RoomAskStore, principal: HumanRoomPrincipal, ask: RoomAsk) {
  if ((principal.source !== "session" && principal.source !== "cloud_tenant") ||
      !principal.companyId || !principal.userId || !ask.roomId || !ask.sourceMessageId || !ask.targetAgentId) {
    throw notFound("Chat message not found");
  }
  return store.withLockedAsk(principal.companyId, principal.userId, ask, async (row) => {
    if (!row || row.companyId !== principal.companyId || row.roomId !== ask.roomId || row.kind !== "dm" ||
        !row.requesterCanWrite || row.source?.id !== ask.sourceMessageId ||
        row.source.authorType !== "user" || row.source.authorId !== principal.userId ||
        row.source.explicitlyAskedAgentId !== ask.targetAgentId ||
        row.target?.id !== ask.targetAgentId || !row.target.inRoom || !row.target.active ||
        !row.target.supportsRoomTurns) {
      throw notFound("Chat message not found");
    }
    return row.reserve();
  });
}
