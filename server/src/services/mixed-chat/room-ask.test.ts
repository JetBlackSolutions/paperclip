import { describe, expect, it, vi } from "vitest";
import { reserveMixedChatAsk, type LockedRoomAsk } from "./room-ask.js";

const principal = { source: "session", companyId: "company", userId: "requester" };
const ask = { roomId: "room", sourceMessageId: "message", targetAgentId: "agent" };

function fixture() {
  const reserve = vi.fn()
    .mockResolvedValueOnce({ turnId: "turn", replayed: false })
    .mockResolvedValueOnce({ turnId: "turn", replayed: true });
  const row: LockedRoomAsk = {
    companyId: "company", roomId: "room", kind: "dm", requesterCanWrite: true,
    source: { id: "message", authorType: "user", authorId: "requester", explicitlyAskedAgentId: "agent" },
    target: { id: "agent", inRoom: true, active: true, supportsRoomTurns: true },
    reserve,
  };
  const observeLock = vi.fn();
  async function withLockedAsk<T>(companyId: string, requesterId: string, requestedAsk: typeof ask, callback: (value: LockedRoomAsk | null) => Promise<T>) {
    observeLock(companyId, requesterId, requestedAsk);
    return callback(row);
  }
  return { reserve, row, observeLock, store: { withLockedAsk } };
}

describe("explicit mixed chat ask boundary", () => {
  it("reserves only the explicitly invited target and returns the durable receipt", async () => {
    const f = fixture();
    expect(await reserveMixedChatAsk(f.store, principal, ask)).toEqual({ turnId: "turn", replayed: false });
    expect(await reserveMixedChatAsk(f.store, principal, ask)).toEqual({ turnId: "turn", replayed: true });
    expect(f.observeLock).toHaveBeenCalledWith("company", "requester", ask);
  });

  it("rejects an agent or API credential before looking up the conversation", () => {
    const f = fixture();
    expect(() => reserveMixedChatAsk(f.store, { ...principal, source: "agent_jwt" }, ask)).toThrow("Chat message not found");
    expect(f.observeLock).not.toHaveBeenCalled();
  });

  it.each([
    ["other company", (r: LockedRoomAsk) => { r.companyId = "other"; }],
    ["other room", (r: LockedRoomAsk) => { r.roomId = "other"; }],
    ["channel", (r: LockedRoomAsk) => { r.kind = "channel"; }],
    ["view-only board user", (r: LockedRoomAsk) => { r.requesterCanWrite = false; }],
    ["agent message", (r: LockedRoomAsk) => { r.source!.authorType = "agent"; }],
    ["someone else's message", (r: LockedRoomAsk) => { r.source!.authorId = "other"; }],
    ["undirected message", (r: LockedRoomAsk) => { r.source!.explicitlyAskedAgentId = null; }],
    ["different addressed agent", (r: LockedRoomAsk) => { r.source!.explicitlyAskedAgentId = "other"; }],
    ["wrong message", (r: LockedRoomAsk) => { r.source!.id = "other"; }],
    ["absent agent", (r: LockedRoomAsk) => { r.target!.inRoom = false; }],
    ["inactive agent", (r: LockedRoomAsk) => { r.target!.active = false; }],
    ["unsupported runner", (r: LockedRoomAsk) => { r.target!.supportsRoomTurns = false; }],
  ] as const)("does not reserve a turn for %s", async (_name, invalidate) => {
    const f = fixture();
    invalidate(f.row);
    await expect(reserveMixedChatAsk(f.store, principal, ask)).rejects.toThrow("Chat message not found");
    expect(f.reserve).not.toHaveBeenCalled();
  });
});
