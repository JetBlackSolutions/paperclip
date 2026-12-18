// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UnconfirmedToolOutcome } from "@paperclipai/shared";
import { ToastProvider } from "../context/ToastContext";
import { UnconfirmedToolOutcomeNotice } from "./UnconfirmedToolOutcomeNotice";

const mockToolOutcomesApi = vi.hoisted(() => ({ listUnconfirmed: vi.fn(), confirm: vi.fn() }));
const mockAccessApi = vi.hoisted(() => ({ getCurrentBoardAccess: vi.fn() }));
vi.mock("../api/toolOutcomes", () => ({ toolOutcomesApi: mockToolOutcomesApi }));
vi.mock("../api/access", () => ({ accessApi: mockAccessApi }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const outcome: UnconfirmedToolOutcome = {
  invocationId: "inv-1", issueId: "issue-1", runId: "run-1", connectionId: "conn-1",
  connectionName: "Executor", toolName: "executor:execute", upstreamToolName: "execute",
  status: "timed_out", errorCode: "tool_timeout", errorMessage: "Repo tarball download did not return",
  startedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
};

/** Lets queries and mutations settle; two queries resolve over several ticks. */
async function flush() {
  for (let i = 0; i < 5; i += 1) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
}

function button(container: HTMLElement, label: string) {
  const found = [...container.querySelectorAll("button")].find(item => item.textContent === label);
  if (!found) throw new Error(`No button "${label}" in: ${container.textContent}`);
  return found as HTMLButtonElement;
}

describe("UnconfirmedToolOutcomeNotice", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    mockAccessApi.getCurrentBoardAccess.mockResolvedValue({ source: "local_implicit", isInstanceAdmin: true,
      companyIds: ["company-1"], memberships: [], userId: "board-user" });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.clearAllMocks();
  });

  async function render() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(<QueryClientProvider client={client}><ToastProvider>
        <UnconfirmedToolOutcomeNotice issueId="issue-1" companyId="company-1" refreshToken="t1" />
      </ToastProvider></QueryClientProvider>);
    });
    await flush();
  }

  it("renders nothing when every tool call's outcome is known", async () => {
    mockToolOutcomesApi.listUnconfirmed.mockResolvedValue({ outcomes: [] });
    await render();
    expect(container.textContent).toBe("");
  });

  it("asks for an answer and a note before releasing the fence", async () => {
    mockToolOutcomesApi.listUnconfirmed.mockResolvedValueOnce({ outcomes: [outcome] })
      .mockResolvedValue({ outcomes: [] });
    mockToolOutcomesApi.confirm.mockResolvedValue({ invocationId: "inv-1", outcome: "not_applied",
      confirmedAt: new Date().toISOString(), created: true });
    await render();

    expect(container.textContent).toContain("Confirm what happened with a tool call");
    expect(container.textContent).toContain("Executor");
    expect(container.textContent).toContain("Timed out");
    expect(mockToolOutcomesApi.confirm).not.toHaveBeenCalled();

    await act(async () => button(container, "Nothing changed").click());
    const note = container.querySelector("textarea")!;
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setValue.call(note, "No new commits on the repo.");
      note.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button(container, "Confirm nothing changed").click());
    await flush();

    expect(mockToolOutcomesApi.confirm).toHaveBeenCalledWith("issue-1", "inv-1",
      { outcome: "not_applied", note: "No new commits on the repo." });
    expect(container.textContent).not.toContain("Confirm what happened");
  });

  it("shows the call but no confirm controls to someone without runtime access", async () => {
    mockAccessApi.getCurrentBoardAccess.mockResolvedValue({ source: "session", isInstanceAdmin: false,
      companyIds: ["company-1"], userId: "viewer",
      memberships: [{ companyId: "company-1", membershipRole: "viewer", status: "active" }] });
    mockToolOutcomesApi.listUnconfirmed.mockResolvedValue({ outcomes: [outcome] });
    await render();
    expect(container.textContent).toContain("Executor");
    expect(container.textContent).toContain("runtime access can confirm");
    expect([...container.querySelectorAll("button")].map(item => item.textContent)).not.toContain("Nothing changed");
  });
});
