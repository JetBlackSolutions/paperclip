import { describe, expect, it } from "vitest";
import { computeRange } from "./useDateRange";

describe("computeRange", () => {
  // November crosses the UTC calendar-month and North American DST boundaries.
  const now = new Date("2026-11-07T17:14:00.000Z");

  it.each([
    ["7d", "2026-10-31T17:14:00.000Z"],
    ["30d", "2026-10-08T17:14:00.000Z"],
  ] as const)("uses an exact elapsed window for %s", (preset, from) => {
    expect(computeRange(preset, now)).toEqual({ from, to: now.toISOString() });
  });

  it("keeps calendar presets anchored to UTC boundaries", () => {
    expect(computeRange("mtd", now).from).toBe("2026-11-01T00:00:00.000Z");
    expect(computeRange("ytd", now).from).toBe("2026-01-01T00:00:00.000Z");
    expect(computeRange("all", now)).toEqual({ from: "", to: "" });
  });
});
