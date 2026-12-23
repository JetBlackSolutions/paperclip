// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import { TeamChat } from "./TeamChat";
import { queryKeys } from "../lib/queryKeys";
import { ApiError } from "../api/api-error";

const fixture = vi.hoisted(() => ({
  viewerId: "alice",
  breadcrumbs: vi.fn(),
  contacts: vi.fn(),
  rooms: vi.fn(),
  openDm: vi.fn(),
  messages: vi.fn(),
  send: vi.fn(),
  access: vi.fn(),
  discover: vi.fn(),
  join: vi.fn(),
  createRoom: vi.fn(),
  members: vi.fn(),
  markRead: vi.fn(),
  attention: vi.fn(),
}));
vi.mock("../context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company" }) }));
vi.mock("../hooks/useAgentChatEnabled", () => ({ useAgentChatEnabled: () => ({ enabled: false }) }));
vi.mock("../context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: fixture.breadcrumbs }) }));
vi.mock("../hooks/useResolvedViewerId", () => ({ useResolvedViewerId: () => ({ loaded: true, userId: fixture.viewerId }) }));
vi.mock("../api/team-chat", () => ({ teamChatApi: fixture }));
vi.mock("../api/access", () => ({ accessApi: { getCurrentBoardAccess: fixture.access } }));

let host: HTMLDivElement;
let root: Root;
let client: QueryClient;
beforeEach(() => {
  fixture.viewerId = "alice";
  vi.clearAllMocks();
  fixture.contacts.mockResolvedValue([{ userId: "bob", name: "Bob" }]);
  fixture.members.mockResolvedValue({ canManage: false, canLeave: false, members: [{ userId: "alice", name: "Alice" }, { userId: "bob", name: "Bob" }] });
  fixture.markRead.mockResolvedValue({ id: "dm" });
  fixture.attention.mockResolvedValue({ unreadRoomCount: 0, items: [] });
  fixture.access.mockResolvedValue({ memberships: [{ companyId: "company", status: "active", membershipRole: "operator" }] });
  fixture.rooms.mockResolvedValue([{ id: "dm", name: "Bob", kind: "dm", updatedAt: "2026-01-01T00:00:00Z" }]);
  fixture.messages.mockResolvedValue({ messages: [
    { id: "1", authorUserId: "bob", authorName: "Bob", body: "<b>plain text</b>", createdAt: "2026-01-01T00:00:00Z" },
  ], nextBefore: null });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  client.setQueryDefaults(queryKeys.auth.session, { gcTime: Infinity });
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
  await act(async () => root.render(<MemoryRouter initialEntries={["/chats/people/rooms"]}><QueryClientProvider client={client}><TeamChat /></QueryClientProvider></MemoryRouter>));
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

it("keeps a message that leaves the newest page after earlier history was loaded", async () => {
  const message = (id: string, minute: number) => ({
    id, authorUserId: "bob", authorName: "Bob", body: `message ${id}`, createdAt: `2026-01-01T00:0${minute}:00.000Z`,
  });
  fixture.messages.mockImplementation(async (_company: string, _room: string, before?: string) => before
    ? { messages: [message("1", 1)], nextBefore: null }
    : { messages: [message("2", 2), message("3", 3)], nextBefore: "cursor" });
  await render();
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(host.querySelector('[aria-label="Direct messages"] button')).not.toBeNull();
  });
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Direct messages"] button')!.click());
  await waitForText("message 3");
  const loadEarlier = [...host.querySelectorAll("button")].find((button) => button.textContent === "Load earlier messages")!;
  client.setQueryData(queryKeys.auth.session, { user: { id: "alice" } });
  await act(async () => loadEarlier.click());
  await waitForText("message 1");

  // A new message arrives, and the newest page no longer includes message 2.
  fixture.messages.mockImplementation(async () => ({ messages: [message("3", 3), message("4", 4)], nextBefore: "cursor" }));
  await act(async () => client.refetchQueries({ queryKey: ["team-chat", "alice", "company", "dm", "messages"] }));
  await waitForText("message 4");
  const bodies = [...host.querySelectorAll('[aria-label="Messages"] li p')].map((node) => node.textContent);
  expect(bodies).toEqual(["message 1", "message 2", "message 3", "message 4"]);
});

// Plain-HTTP LAN and tailnet installs are not secure contexts, so the browser
// has no crypto.randomUUID there.
it("sends a message outside a secure context", async () => {
  const randomUUID = Object.getOwnPropertyDescriptor(globalThis.crypto, "randomUUID");
  Object.defineProperty(globalThis.crypto, "randomUUID", { value: undefined, configurable: true });
  try {
    fixture.send.mockResolvedValue({ id: "2", authorUserId: "alice", authorName: "Alice", body: "Hello", createdAt: "2026-01-01T00:01:00Z" });
    await render();
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(host.querySelector('[aria-label="Direct messages"] button')).not.toBeNull();
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Direct messages"] button')!.click());
    await waitForText("<b>plain text</b>");
    const textarea = host.querySelector<HTMLTextAreaElement>("textarea#team-chat-message")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "Hello");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    client.setQueryData(queryKeys.auth.session, { user: { id: "alice" } });
    await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === "Send")!.click());
    await vi.waitFor(() => expect(fixture.send).toHaveBeenCalledWith("company", "dm", "Hello", expect.stringMatching(/^[0-9a-f-]{36}$/)));
  } finally {
    if (randomUUID) Object.defineProperty(globalThis.crypto, "randomUUID", randomUUID);
    else delete (globalThis.crypto as { randomUUID?: unknown }).randomUUID;
  }
});

it("restarts from the newest page when more than a page arrived between polls", async () => {
  const message = (id: string, minute: number) => ({
    id, authorUserId: "bob", authorName: "Bob", body: `message ${id}`, createdAt: `2026-01-01T00:${String(minute).padStart(2, "0")}:00.000Z`,
  });
  fixture.messages.mockImplementation(async (_company: string, _room: string, before?: string) => before
    ? { messages: [message("1", 1)], nextBefore: null }
    : { messages: [message("2", 2), message("3", 3)], nextBefore: "cursor" });
  await render();
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(host.querySelector('[aria-label="Direct messages"] button')).not.toBeNull();
  });
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Direct messages"] button')!.click());
  await waitForText("message 3");
  const loadEarlier = () => [...host.querySelectorAll("button")].find((button) => button.textContent === "Load earlier messages");
  client.setQueryData(queryKeys.auth.session, { user: { id: "alice" } });
  await act(async () => loadEarlier()!.click());
  await waitForText("message 1");

  // Messages 4 to 9 arrived while the tab slept; the newest page is 8 and 9.
  fixture.messages.mockImplementation(async (_company: string, _room: string, before?: string) => before === "cursor-8"
    ? { messages: [message("6", 6), message("7", 7)], nextBefore: "cursor-6" }
    : { messages: [message("8", 8), message("9", 9)], nextBefore: "cursor-8" });
  await act(async () => client.refetchQueries({ queryKey: ["team-chat", "alice", "company", "dm", "messages"] }));
  await waitForText("message 9");
  const bodies = () => [...host.querySelectorAll('[aria-label="Messages"] li p')].map((node) => node.textContent);
  expect(bodies()).toEqual(["message 8", "message 9"]);
  client.setQueryData(queryKeys.auth.session, { user: { id: "alice" } });
  await act(async () => loadEarlier()!.click());
  await waitForText("message 6");
  expect(bodies()).toEqual(["message 6", "message 7", "message 8", "message 9"]);
});

it("keeps the open conversation and its draft when a room-list refresh fails", async () => {
  await render();
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(host.querySelector('[aria-label="Direct messages"] button')).not.toBeNull();
  });
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Direct messages"] button')!.click());
  await waitForText("<b>plain text</b>");
  const textarea = host.querySelector<HTMLTextAreaElement>("textarea#team-chat-message")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "Half-written reply");
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  fixture.rooms.mockRejectedValue(new Error("Network hiccup"));
  await act(async () => client.refetchQueries({ queryKey: ["team-chat", "alice", "company", "rooms"] }));
  await waitForText("Network hiccup");
  expect(host.querySelector<HTMLTextAreaElement>("textarea#team-chat-message")?.value).toBe("Half-written reply");
  expect(host.textContent).toContain("<b>plain text</b>");
});

it("keeps history and the draft through a failed message poll, and hides them when access ends", async () => {
  await render();
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(host.querySelector('[aria-label="Direct messages"] button')).not.toBeNull();
  });
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Direct messages"] button')!.click());
  await waitForText("<b>plain text</b>");
  const textarea = host.querySelector<HTMLTextAreaElement>("textarea#team-chat-message")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "Half-written reply");
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const messagesKey = ["team-chat", "alice", "company", "dm", "messages"];
  fixture.messages.mockRejectedValue(new Error("Network hiccup"));
  await act(async () => client.refetchQueries({ queryKey: messagesKey }));
  await waitForText("Network hiccup");
  expect(host.querySelector<HTMLTextAreaElement>("textarea#team-chat-message")?.value).toBe("Half-written reply");
  expect(host.querySelector('[aria-label="Messages"]')?.textContent).toContain("<b>plain text</b>");

  fixture.messages.mockRejectedValue(new ApiError("Conversation not found", 404, { error: "Conversation not found" }));
  await act(async () => client.refetchQueries({ queryKey: messagesKey }));
  await waitForText("Conversation not found");
  expect(host.querySelector('[aria-label="Messages"]')).toBeNull();
  expect(host.querySelector("textarea#team-chat-message")).toBeNull();
});

it("ignores an earlier-history response that finishes after a history restart", async () => {
  // Keep the signed-in session cached while the slow request is in flight.
  client.setQueryDefaults(queryKeys.auth.session, { gcTime: Infinity });
  client.setQueryData(queryKeys.auth.session, { user: { id: "alice" } });
  const message = (id: string, minute: number) => ({
    id, authorUserId: "bob", authorName: "Bob", body: `message ${id}`, createdAt: `2026-01-01T00:${String(minute).padStart(2, "0")}:00.000Z`,
  });
  let finishOlder: (page: { messages: ReturnType<typeof message>[]; nextBefore: string | null }) => void = () => {};
  fixture.messages.mockImplementation((_company: string, _room: string, before?: string) => before === "cursor"
    ? new Promise((resolve) => { finishOlder = resolve; })
    : Promise.resolve({ messages: [message("2", 2), message("3", 3)], nextBefore: "cursor" }));
  await render();
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(host.querySelector('[aria-label="Direct messages"] button')).not.toBeNull();
  });
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Direct messages"] button')!.click());
  await waitForText("message 3");
  client.setQueryData(queryKeys.auth.session, { user: { id: "alice" } });
  await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === "Load earlier messages")!.click());
  await vi.waitFor(() => expect(fixture.messages).toHaveBeenCalledWith("company", "dm", "cursor"));

  // While that request is in flight, a poll finds a page that does not join the history.
  fixture.messages.mockImplementation(async (_company: string, _room: string, before?: string) => before
    ? { messages: [], nextBefore: null }
    : { messages: [message("8", 8), message("9", 9)], nextBefore: "cursor-8" });
  await act(async () => client.refetchQueries({ queryKey: ["team-chat", "alice", "company", "dm", "messages"] }));
  await waitForText("message 9");
  client.setQueryData(queryKeys.auth.session, { user: { id: "alice" } });
  await act(async () => finishOlder({ messages: [message("1", 1)], nextBefore: null }));
  // Mutation callbacks run on a timer, so let it fire.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  const bodies = [...host.querySelectorAll('[aria-label="Messages"] li p')].map((node) => node.textContent);
  expect(bodies).toEqual(["message 8", "message 9"]);
  expect([...host.querySelectorAll("button")].some((button) => button.textContent === "Load earlier messages")).toBe(true);
});

it("joins a discoverable company channel from the browser and opens it", async () => {
  const channel = { id: "general", name: "general", kind: "channel", visibility: "company", updatedAt: "2026-01-01T00:00:00Z" };
  fixture.discover.mockResolvedValue([channel]);
  fixture.join.mockImplementation(async () => {
    fixture.rooms.mockResolvedValue([channel]);
    fixture.discover.mockResolvedValue([]);
    return { id: channel.id };
  });
  await render();
  await openNew("Browse company channels");
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(document.querySelector('button[aria-label="Join #general"]')).not.toBeNull();
  });
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Join #general"]')!.click());
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(fixture.join).toHaveBeenCalledWith("company", "general");
    expect(fixture.messages).toHaveBeenCalledWith("company", "general");
  });
});

it("offers a viewer no Team Chat actions the server would refuse", async () => {
  fixture.access.mockResolvedValue({ memberships: [{ companyId: "company", status: "active", membershipRole: "viewer" }] });
  await render();
  await waitForText("You have view-only access");
  expect(host.querySelector('[aria-label="New conversation"]')).toBeNull();
  expect(host.textContent).not.toContain("New channel");
  expect(host.textContent).not.toContain("Browse company channels");
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Direct messages"] button')!.click());
  await waitForText("<b>plain text</b>");
  expect(host.querySelector("textarea#team-chat-message")).toBeNull();
});

async function openNew(label: string) {
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(host.querySelector('[aria-label="New conversation"]')).not.toBeNull();
  });
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="New conversation"]')!.click());
  const button = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((item) => item.textContent === label)!;
  await act(async () => button.click());
}

it("uses one DM flow for multiple people without an upfront form", async () => {
  fixture.contacts.mockResolvedValue([{ userId: "bob", name: "Bob" }, { userId: "chris", name: "Chris" }]);
  fixture.openDm.mockImplementation(async () => {
    fixture.rooms.mockResolvedValue([{ id: "multi", kind: "dm", name: "Bob, Chris" }]);
    return { id: "multi" };
  });
  await render();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  await openNew("New direct message");
  const dialog = document.querySelector('[role="dialog"]')!;
  const recipients = Array.from(dialog.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
  expect(recipients).toHaveLength(2);
  await act(async () => recipients.forEach((recipient) => recipient.click()));
  await act(async () => dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
  await waitForText("Bob, Chris");
  expect(fixture.openDm).toHaveBeenCalledWith("company", ["bob", "chris"]);
  expect(fixture.createRoom).not.toHaveBeenCalled();
});

it("opens channel creation directly with private visibility as the default", async () => {
  await render();
  await openNew("New channel");
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.querySelector('input[placeholder="project-delivery"]')).not.toBeNull();
  expect(dialog.querySelector<HTMLSelectElement>("select")?.value).toBe("private");
  expect(dialog.textContent).not.toContain("Conversation type");
});

it("suggests people after @, tags the one picked, and marks the open conversation read", async () => {
  fixture.rooms.mockResolvedValue([{ id: "dm", name: "Bob", kind: "dm", updatedAt: "2026-01-01T00:00:00Z", unreadCount: 1, mentionCount: 0 }]);
  fixture.send.mockResolvedValue({ id: "2" });
  await render();
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(host.querySelector('[aria-label="Direct messages"] button')).not.toBeNull();
  });
  // The unread count shows beside the conversation until it is opened.
  expect(host.querySelector('[aria-label="1 unread message from Bob"]')).not.toBeNull();
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Direct messages"] button')!.click());
  await waitForText("<b>plain text</b>");
  await vi.waitFor(() => expect(fixture.markRead).toHaveBeenCalledWith("company", "dm", "1"));
  const textarea = host.querySelector<HTMLTextAreaElement>("textarea#team-chat-message")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "@Bo");
    textarea.setSelectionRange(3, 3);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await vi.waitFor(() => expect(host.querySelector('[role="listbox"] [role="option"]')?.textContent).toContain("Bob"));
  // The person who is typing is never offered.
  expect(host.querySelector('[role="listbox"]')?.textContent).not.toContain("Alice");
  // Enter that confirms IME composition leaves the text alone.
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true }));
  });
  expect(textarea.value).toBe("@Bo");
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(textarea.value).toBe("@Bob ");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "@Bob are you there?");
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  client.setQueryData(queryKeys.auth.session, { user: { id: "alice" } });
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await vi.waitFor(() => expect(fixture.send).toHaveBeenCalledWith("company", "dm", "@Bob are you there?", expect.stringMatching(/^[0-9a-f-]{36}$/), ["bob"]));
});

it("tags only the person picked when two people share a name, and the longest typed name", async () => {
  const { resolveMentions } = await import("./TeamChatComposer");
  const people = [
    { userId: "alice", name: "Alice" },
    { userId: "ann", name: "Ann" },
    { userId: "ann-marie", name: "Ann Marie" },
    { userId: "sam-1", name: "Sam Lee" },
    { userId: "sam-2", name: "Sam Lee" },
    { userId: "matt", name: "Matthew Cole" },
  ];
  expect(resolveMentions("@Ann Marie can you look?", people, "alice")).toEqual(["ann-marie"]);
  expect(resolveMentions("@Ann can you look?", people, "alice")).toEqual(["ann"]);
  // Two members share the name, so a typed name tags nobody, and a pick tags the one picked.
  expect(resolveMentions("@Sam Lee hi", people, "alice")).toEqual([]);
  expect(resolveMentions("@Sam Lee hi", people, "alice", [{ userId: "sam-2", name: "Sam Lee" }])).toEqual(["sam-2"]);
  // A unique first name tags; an email address and the writer never do.
  expect(resolveMentions("@Matthew ping", people, "alice")).toEqual(["matt"]);
  expect(resolveMentions("mail ann@example.test", people, "alice")).toEqual([]);
  expect(resolveMentions("@Alice note to self", people, "alice")).toEqual([]);
});

it("retries a read that failed, so the conversation does not stay unread", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    fixture.rooms.mockResolvedValue([{ id: "dm", name: "Bob", kind: "dm", updatedAt: "2026-01-01T00:00:00Z", unreadCount: 1, mentionCount: 0 }]);
    fixture.markRead.mockRejectedValueOnce(new Error("Network hiccup")).mockResolvedValue({ id: "dm" });
    await render();
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(host.querySelector('[aria-label="Direct messages"] button')).not.toBeNull();
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Direct messages"] button')!.click());
    await vi.waitFor(() => expect(fixture.markRead).toHaveBeenCalledTimes(1));
    // Nothing is sent again before the retry deadline, however often the page renders.
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(fixture.markRead).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    await vi.waitFor(() => expect(fixture.markRead).toHaveBeenCalledTimes(2));
    expect(fixture.markRead).toHaveBeenLastCalledWith("company", "dm", "1");
  } finally {
    vi.useRealTimers();
  }
});
