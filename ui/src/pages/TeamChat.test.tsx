// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TeamChat } from "./TeamChat";
import { queryKeys } from "../lib/queryKeys";

const fixture = vi.hoisted(() => ({
  viewerId: "alice",
  breadcrumbs: vi.fn(),
  contacts: vi.fn(),
  rooms: vi.fn(),
  openDm: vi.fn(),
  messages: vi.fn(),
  send: vi.fn(),
}));
vi.mock("../context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company" }) }));
vi.mock("../context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: fixture.breadcrumbs }) }));
vi.mock("../hooks/useResolvedViewerId", () => ({ useResolvedViewerId: () => ({ loaded: true, userId: fixture.viewerId }) }));
vi.mock("../api/team-chat", () => ({ teamChatApi: fixture }));

let host: HTMLDivElement;
let root: Root;
let client: QueryClient;
beforeEach(() => {
  fixture.viewerId = "alice";
  vi.clearAllMocks();
  fixture.contacts.mockResolvedValue([{ userId: "bob", name: "Bob" }]);
  fixture.rooms.mockResolvedValue([{ id: "dm", name: "Bob", kind: "dm", updatedAt: "2026-01-01T00:00:00Z" }]);
  fixture.messages.mockResolvedValue({ messages: [
    { id: "1", authorUserId: "bob", authorName: "Bob", body: "<b>plain text</b>", createdAt: "2026-01-01T00:00:00Z" },
  ], nextBefore: null });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  client.setQueryData(queryKeys.auth.session, { user: { id: "alice" } });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  host.remove();
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});
async function render() {
  await act(async () => root.render(<QueryClientProvider client={client}><TeamChat /></QueryClientProvider>));
}
async function waitForText(text: string) {
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(host.textContent).toContain(text);
  });
}

it("opens a human DM from Team Chat and renders message bodies literally", async () => {
  await render();
  await waitForText("Bob");
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(host.querySelector('[aria-label="Direct messages"] button')).not.toBeNull();
  });
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Direct messages"] button')!.click());
  await waitForText("<b>plain text</b>");
  expect(host.querySelector("ol b")).toBeNull();
  expect(fixture.messages).toHaveBeenCalledWith("company", "dm");
  expect(host.querySelector('textarea[aria-label="Message"], textarea#team-chat-message')).not.toBeNull();
});

it("does not keep the previous person's selected conversation when the account changes", async () => {
  await render();
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(host.querySelector('[aria-label="Direct messages"] button')).not.toBeNull();
  });
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Direct messages"] button')!.click());
  await waitForText("<b>plain text</b>");
  fixture.viewerId = "chris";
  fixture.rooms.mockResolvedValue([]);
  fixture.contacts.mockResolvedValue([]);
  client.setQueryData(queryKeys.auth.session, { user: { id: "chris" } });
  await render();
  expect(host.textContent).not.toContain("<b>plain text</b>");
  expect(host.querySelector("textarea")).toBeNull();
});
