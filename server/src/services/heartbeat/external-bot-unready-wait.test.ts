import { describe, expect, it } from "vitest";
import { EXTERNAL_AGENT_WAIT_KEY, readExternalAgentWaitStartedAtMs } from "./external-bot-unready-wait.js";

describe("readExternalAgentWaitStartedAtMs", () => {
  it("reads a JSON number stored as an epoch millisecond", () => {
    expect(readExternalAgentWaitStartedAtMs({ [EXTERNAL_AGENT_WAIT_KEY]: 1_735_000_000_000 })).toBe(1_735_000_000_000);
  });

  it("reads a numeric string stored as an epoch millisecond", () => {
    expect(readExternalAgentWaitStartedAtMs({ [EXTERNAL_AGENT_WAIT_KEY]: "1735000000000" })).toBe(1_735_000_000_000);
  });

  it("reads a legacy ISO timestamp text value", () => {
    const iso = "2026-12-18T15:00:00.123Z";
    expect(readExternalAgentWaitStartedAtMs({ [EXTERNAL_AGENT_WAIT_KEY]: iso })).toBe(Date.parse(iso));
  });
});