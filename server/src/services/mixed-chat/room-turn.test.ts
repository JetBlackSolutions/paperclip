import { describe, expect, it, vi } from "vitest";
import { createMixedChatRoomTurnRuntime, type LockedRoomTurn, type RoomTurnMessage, type RoomTurnPrincipal } from "./room-turn.js";

const principal: RoomTurnPrincipal = { source: "agent_jwt", scope: "mixed_chat_turn", companyId: "company", agentId: "agent", runId: "run" };
const now = new Date("2026-12-04T21:20:00Z");

function fixture() {
  const source: RoomTurnMessage = { id: "source", authorType: "user", authorName: "Requester", body: "Write a short answer." };
  const readThroughSource = vi.fn(async (_limit: number): Promise<readonly RoomTurnMessage[]> => [source]);
  const insertReply = vi.fn(async (body: string) => {
    row.priorReply = { id: "reply", body };
    row.turn.state = "answered";
    return { id: "reply" };
  });
  const row: LockedRoomTurn = {
    turn: { id: "turn", companyId: "company", roomId: "room", requestedByUserId: "member",
      targetAgentId: "agent", sourceMessageId: "source", runId: "run", expiresAt: new Date("2026-12-04T21:25:00Z"), state: "running" },
    authority: { roomKind: "dm", requesterCanWrite: true, targetAgentIsMember: true, admittedRunIsActive: true },
    priorReply: null,
    readThroughSource,
    insertReply,
  };
  const observeLock = vi.fn();
  async function withLockedTurn<T>(companyId: string, turnId: string, work: (value: LockedRoomTurn | null) => Promise<T>) {
    observeLock(companyId, turnId);
    return work(companyId === row.turn.companyId && turnId === row.turn.id ? row : null);
  }
  return { row, source, readThroughSource, insertReply, observeLock,
    runtime: createMixedChatRoomTurnRuntime({ withLockedTurn }, () => now) };
}

describe("mixed chat room turn boundary", () => {
  it("returns a bounded chronological window ending at the original human message", async () => {
    const f = fixture();
    f.readThroughSource.mockResolvedValueOnce([f.source, ...Array.from({ length: 30 }, (_, i) => ({
      id: `earlier-${i}`, authorType: "agent" as const, authorName: "Invited agent", body: "y".repeat(900),
    }))]);
    const result = await f.runtime.context(principal, "turn");
    expect(f.observeLock).toHaveBeenCalledWith("company", "turn");
    expect(f.readThroughSource).toHaveBeenCalledWith(20);
    expect(result.messages.at(-1)).toEqual(f.source);
    expect(result.messages.length).toBeLessThanOrEqual(20);
    expect(result.messages.reduce((size, m) => size + m.body.length + m.authorName.length, 0)).toBeLessThanOrEqual(16_000);
  });

  it("accepts one room-bound reply and replays an equivalent retry only", async () => {
    const f = fixture();
    expect(await f.runtime.reply(principal, "turn", " Hello ")).toEqual({ id: "reply", replayed: false });
    expect(await f.runtime.reply(principal, "turn", "Hello")).toEqual({ id: "reply", replayed: true });
    await expect(f.runtime.reply(principal, "turn", "Different")).rejects.toThrow("already has a different reply");
    await expect(f.runtime.context(principal, "turn")).rejects.toThrow("Chat turn not found");
    expect(f.insertReply).toHaveBeenCalledExactlyOnceWith("Hello");
  });

  it.each([
    { source: "agent_api_key" }, { scope: "standard" }, { companyId: "other-company" },
    { agentId: "uninvited-agent" }, { runId: "previous-run" },
  ])("returns no context or reply authority for mismatched credentials: %j", async (overrides) => {
    const f = fixture();
    const wrong = { ...principal, ...overrides };
    await expect(f.runtime.context(wrong, "turn")).rejects.toThrow("Chat turn not found");
    await expect(f.runtime.reply(wrong, "turn", "Hello")).rejects.toThrow("Chat turn not found");
    expect(f.readThroughSource).not.toHaveBeenCalled();
    expect(f.insertReply).not.toHaveBeenCalled();
  });

  it.each([
    ["expired", (r: LockedRoomTurn) => { r.turn.expiresAt = now; }],
    ["closed", (r: LockedRoomTurn) => { r.turn.state = "closed"; }],
    ["queued", (r: LockedRoomTurn) => { r.turn.state = "queued"; }],
    ["company channel", (r: LockedRoomTurn) => { r.authority.roomKind = "channel"; }],
    ["requester lost access", (r: LockedRoomTurn) => { r.authority.requesterCanWrite = false; }],
    ["agent removed", (r: LockedRoomTurn) => { r.authority.targetAgentIsMember = false; }],
    ["run revoked", (r: LockedRoomTurn) => { r.authority.admittedRunIsActive = false; }],
  ] as const)("denies reads and replies for %s", async (_name, breakAuthority) => {
    const f = fixture();
    breakAuthority(f.row);
    await expect(f.runtime.context(principal, "turn")).rejects.toThrow("Chat turn not found");
    await expect(f.runtime.reply(principal, "turn", "Hello")).rejects.toThrow("Chat turn not found");
    expect(f.readThroughSource).not.toHaveBeenCalled();
    expect(f.insertReply).not.toHaveBeenCalled();
  });

  it("fails closed on a mismatched source message or agent-authored initiating message", async () => {
    const f = fixture();
    f.readThroughSource.mockResolvedValueOnce([{ ...f.source, id: "other" }]);
    await expect(f.runtime.context(principal, "turn")).rejects.toThrow("Chat turn not found");
    f.readThroughSource.mockResolvedValueOnce([{ ...f.source, authorType: "agent" }]);
    await expect(f.runtime.context(principal, "turn")).rejects.toThrow("Chat turn not found");
  });
});
