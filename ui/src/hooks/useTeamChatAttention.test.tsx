// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import type { TeamChatAttentionItem } from "@paperclipai/shared";
import { TeamChatAlerts, teamChatAttentionKey } from "./useTeamChatAttention";

const fixture = vi.hoisted(() => ({ companyId: "one", attention: vi.fn(), pushToast: vi.fn() }));
vi.mock("../context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: fixture.companyId }) }));
vi.mock("./useResolvedViewerId", () => ({ useResolvedViewerId: () => ({ loaded: true, userId: "alice" }) }));
vi.mock("../api/team-chat", () => ({ teamChatApi: { attention: fixture.attention } }));
vi.mock("../context/ToastContext", () => ({ useOptionalToastActions: () => ({ pushToast: fixture.pushToast }) }));

const item = (roomId: string, latestMessageId: string): TeamChatAttentionItem => ({
  roomId, kind: "dm", name: "Bob", unreadCount: 1, mentionCount: 0, latestMessageId, latestMentionsViewer: false,
  latestAuthorName: "Bob", latestPreview: "Hello", latestAt: "2026-01-01T00:00:00Z",
});
const answers: Record<string, TeamChatAttentionItem[]> = {};

let host: HTMLDivElement;
let root: Root;
let client: QueryClient;
beforeEach(() => {
  vi.clearAllMocks();
  fixture.companyId = "one";
  answers.one = [item("dm-one", "m1")];
  answers.two = [item("dm-two", "m9")];
  fixture.attention.mockImplementation(async (companyId: string) => ({ unreadRoomCount: answers[companyId]!.length, items: answers[companyId] }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  host.remove();
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});
async function render() {
  await act(async () => root.render(<MemoryRouter><QueryClientProvider client={client}><TeamChatAlerts /></QueryClientProvider></MemoryRouter>));
}
async function settle(calls: number) {
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(fixture.attention).toHaveBeenCalledTimes(calls);
  });
  await act(async () => {});
}

it("announces only new messages, and starts fresh for each company", async () => {
  await render();
  await settle(1);
  // What was already waiting is shown by badges and the Inbox, not toasts.
  expect(fixture.pushToast).not.toHaveBeenCalled();

  answers.one = [item("dm-one", "m2")];
  await act(async () => client.invalidateQueries({ queryKey: teamChatAttentionKey("alice", "one") }));
  await settle(2);
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(fixture.pushToast).toHaveBeenCalledTimes(1);
  });
  expect(fixture.pushToast).toHaveBeenCalledWith(expect.objectContaining({ title: "New message from Bob", dedupeKey: "team-chat:m2" }));

  // Another company's waiting messages are a new baseline, not new arrivals.
  fixture.companyId = "two";
  await render();
  await settle(3);
  await new Promise((resolve) => setTimeout(resolve, 50));
  await act(async () => {});
  expect(fixture.pushToast).toHaveBeenCalledTimes(1);
});
