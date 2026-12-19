// @vitest-environment jsdom

import type { ComponentProps, ReactNode } from "react";
import { act as reactAct } from "react";
import { webcrypto } from "node:crypto";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "../lib/queryKeys";
import { markCachedSession } from "../lib/cached-session";
import { startPersistedQueryCache } from "../lib/persisted-query-cache";
import { trackRecentAssignee, trackRecentAssigneeUser } from "../lib/recent-assignees";
import { getLastProjectId, trackRecentProject } from "../lib/recent-projects";
import { rememberComposerEffort } from "../lib/recent-composer-effort";
import { addStagedFilesToIssue, NewIssueDialog } from "./NewIssueDialog";

const primaryState = vi.hoisted(() => ({ primaryAgentId: null as string | null, loading: false }));
const storedFiles = vi.hoisted(() => new Map<string, import("../lib/staged-issue-files").StagedIssueFile[]>());
vi.mock("../lib/staged-issue-files", () => ({
  readStagedIssueFiles: vi.fn(async (key: string) => storedFiles.get(key) ?? []),
  writeStagedIssueFiles: vi.fn(async (key: string, files: import("../lib/staged-issue-files").StagedIssueFile[]) => {
    storedFiles.set(key, files);
  }),
}));
vi.mock("./primary-agent/PrimaryAgentPresentation", () => ({ usePrimaryAgentPresentation: () => primaryState }));
const coordinatorState = vi.hoisted(() => ({ enabled: false }));
vi.mock("../hooks/useCoordinatorWorkspaceEnabled", () => ({ useCoordinatorWorkspaceEnabled: () => coordinatorState }));

const dialogState = vi.hoisted(() => ({
  newIssueOpen: true,
  newIssueDefaults: {} as Record<string, unknown>,
  closeNewIssue: vi.fn(),
  openNewIssue: vi.fn(),
}));

const dialogContentState = vi.hoisted(() => ({
  onEscapeKeyDown: null as null | ((event: KeyboardEvent) => void),
  onPointerDownOutside: null as null | ((event: {
    detail: { originalEvent: { target: EventTarget | null } };
    preventDefault: () => void;
  }) => void),
}));

const companyState = vi.hoisted(() => ({
  companies: [
    {
      id: "company-1",
      name: "Paperclip",
      status: "active",
      issuePrefix: "PAP",
    },
  ],
  selectedCompanyId: "company-1",
  selectedCompany: {
    id: "company-1",
    name: "Paperclip",
    status: "active",
    issuePrefix: "PAP",
  },
}));

const toastState = vi.hoisted(() => ({
  pushToast: vi.fn(),
}));
const navigateMock = vi.hoisted(() => vi.fn());

const mockIssuesApi = vi.hoisted(() => ({
  get: vi.fn(),
  list: vi.fn(),
  create: vi.fn(),
  upsertDocument: vi.fn(),
  uploadAttachment: vi.fn(),
}));

const mockExecutionWorkspacesApi = vi.hoisted(() => ({
  list: vi.fn(),
  listSummaries: vi.fn(),
}));

const mockProjectsApi = vi.hoisted(() => ({
  list: vi.fn(),
}));

const mockAgentsApi = vi.hoisted(() => ({
  list: vi.fn(),
  adapterModels: vi.fn(),
}));

const mockAuthApi = vi.hoisted(() => ({
  getSession: vi.fn(),
}));

const mockAssetsApi = vi.hoisted(() => ({
  uploadImage: vi.fn(),
}));

const mockInstanceSettingsApi = vi.hoisted(() => ({
  getExperimental: vi.fn(),
}));
const mockMissingUserSecretsBannerRender = vi.hoisted(() => vi.fn());

vi.mock("../context/DialogContext", () => ({
  useDialog: () => dialogState,
}));

vi.mock("../context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false }) }));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => companyState,
}));

vi.mock("../context/ToastContext", () => ({
  useToastActions: () => toastState,
}));

vi.mock("../lib/router", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/router")>(),
  useNavigate: () => navigateMock,
}));

vi.mock("../api/issues", () => ({
  issuesApi: mockIssuesApi,
}));

vi.mock("../api/execution-workspaces", () => ({
  executionWorkspacesApi: mockExecutionWorkspacesApi,
}));

vi.mock("../api/projects", () => ({
  projectsApi: mockProjectsApi,
}));

vi.mock("../api/agents", () => ({
  agentsApi: mockAgentsApi,
}));

// The assignee suggestion reads routines and checks the decision model.
vi.mock("../api/routines", () => ({ routinesApi: { list: vi.fn(async () => []) } }));
vi.mock("../api/decision-models", () => ({
  decisionModelsApi: { availability: vi.fn(async () => ({ available: false, reason: "not_configured" })) },
}));

vi.mock("../api/auth", () => ({
  authApi: mockAuthApi,
}));

vi.mock("../api/assets", () => ({
  assetsApi: mockAssetsApi,
}));

vi.mock("../api/instanceSettings", () => ({
  instanceSettingsApi: mockInstanceSettingsApi,
}));

vi.mock("../pages/secrets/MissingUserSecretsBanner", async () => {
  const React = await import("react");
  return {
    MissingUserSecretsBanner: (props: { definitionKeys?: string[] }) => {
      mockMissingUserSecretsBannerRender(props);
      return React.createElement(
        "div",
        { "data-testid": "missing-user-secrets-banner" },
        props.definitionKeys?.join(",") ?? "",
      );
    },
  };
});

vi.mock("../hooks/useProjectOrder", () => ({
  useProjectOrder: ({ projects }: { projects: unknown[] }) => ({
    orderedProjects: projects,
  }),
}));

vi.mock("../api/access", () => ({
  accessApi: { listUserDirectory: async () => ({ users: [] }) },
}));

vi.mock("../lib/assignees", () => ({
  assigneeValueFromSelection: ({
    assigneeAgentId,
    assigneeUserId,
  }: {
    assigneeAgentId?: string;
    assigneeUserId?: string;
  }) => assigneeAgentId ? `agent:${assigneeAgentId}` : assigneeUserId ? `user:${assigneeUserId}` : "",
  currentUserAssigneeOption: (id: string | null) => id ? [{ id: `user:${id}`, label: "Me" }] : [],
  parseAssigneeValue: (value: string) => ({
    assigneeAgentId: value.startsWith("agent:") ? value.slice("agent:".length) : null,
    assigneeUserId: value.startsWith("user:") ? value.slice("user:".length) : null,
  }),
}));

vi.mock("./MarkdownEditor", async () => {
  const React = await import("react");
  return {
    MarkdownEditor: React.forwardRef<
      { focus: () => void },
      { value: string; onChange?: (value: string) => void; placeholder?: string }
    >(function MarkdownEditorMock({ value, onChange, placeholder }, ref) {
      React.useImperativeHandle(ref, () => ({
        focus: () => undefined,
      }));
      return (
        <textarea
          aria-label={placeholder ?? "Description"}
          value={value}
          onChange={(event) => onChange?.(event.target.value)}
        />
      );
    }),
  };
});

vi.mock("./InlineEntitySelector", async () => {
  const React = await import("react");
  return {
    InlineEntitySelector: React.forwardRef<
      HTMLButtonElement,
      {
        value: string;
        placeholder?: string;
        className?: string;
        triggerDataSlot?: string;
        noneAtTop?: boolean;
        options?: { id: string; label: string }[];
        onChange?: (id: string) => void;
        renderTriggerValue?: (option: { id: string; label: string } | null) => ReactNode;
      }
    >(function InlineEntitySelectorMock({ value, placeholder, className, triggerDataSlot, noneAtTop, renderTriggerValue, options = [], onChange }, ref) {
      return (
        <button ref={ref} type="button" className={className} data-slot={triggerDataSlot} data-none-at-top={noneAtTop || undefined} onClick={() => onChange?.(options[options.findIndex((option) => option.id === value) + 1]?.id ?? "")}>
          {(renderTriggerValue?.(value ? { id: value, label: value } : null) ?? value) || placeholder}
        </button>
      );
    }),
  };
});

vi.mock("./AgentIconPicker", () => ({
  AgentIcon: () => null,
}));

vi.mock("@/components/ui/dialog", () => ({
  DialogTitle: ({ children, ...props }: ComponentProps<"h2">) => <h2 {...props}>{children}</h2>,
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? <div>{children}</div> : null),
  DialogContent: ({
    children,
    showCloseButton: _showCloseButton,
    onEscapeKeyDown,
    onPointerDownOutside,
    ...props
  }: ComponentProps<"div"> & {
    showCloseButton?: boolean;
    onEscapeKeyDown?: (event: KeyboardEvent) => void;
    onPointerDownOutside?: (event: unknown) => void;
  }) => {
    dialogContentState.onEscapeKeyDown = onEscapeKeyDown ?? null;
    dialogContentState.onPointerDownOutside = onPointerDownOutside as typeof dialogContentState.onPointerDownOutside;
    return <div {...props}>{children}</div>;
  },
}));

vi.mock("@/components/ui/button", () => ({
  Button: ({ children, onClick, type = "button", ...props }: ComponentProps<"button">) => (
    <button type={type} onClick={onClick} {...props}>{children}</button>
  ),
}));

vi.mock("@/components/ui/toggle-switch", () => ({
  ToggleSwitch: ({ checked, onCheckedChange, ...props }: {
    checked: boolean;
    onCheckedChange: (checked: boolean) => void;
    "aria-label"?: string;
  }) => (
    <button type="button" aria-pressed={checked} onClick={() => onCheckedChange(!checked)} {...props}>toggle</button>
  ),
}));

vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({ children, onSelect, ...props }: Omit<ComponentProps<"button">, "onSelect"> & { onSelect?: () => void }) => <button {...props} onClick={onSelect}>{children}</button>,
}));

vi.mock("@/components/ui/popover", async () => {
  const { cloneElement, createContext, isValidElement, useContext } = await import("react");
  // The run settings picker builds its assignee list only while open, so a
  // trigger click must reach onOpenChange as it does with the real popover.
  const OpenChange = createContext<((open: boolean) => void) | undefined>(undefined);
  return {
    Popover: ({ children, onOpenChange }: { children: ReactNode; onOpenChange?: (open: boolean) => void }) => (
      <OpenChange.Provider value={onOpenChange}><div>{children}</div></OpenChange.Provider>
    ),
    PopoverTrigger: ({ children }: { children: ReactNode }) => {
      const onOpenChange = useContext(OpenChange);
      if (!isValidElement<{ onClick?: (event: unknown) => void }>(children)) return <>{children}</>;
      return cloneElement(children, {
        onClick: (event: unknown) => {
          children.props.onClick?.(event);
          onOpenChange?.(true);
        },
      });
    },
    PopoverAnchor: ({ children }: { children: ReactNode }) => <>{children}</>,
    PopoverContent: ({ children, disablePortal }: { children: ReactNode; disablePortal?: boolean }) => (
      <div data-disable-portal={String(Boolean(disablePortal))}>{children}</div>
    ),
  };
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function act(callback: () => void | Promise<void>): void | Promise<void> {
  let result: unknown;
  flushSync(() => {
    result = callback();
  });
  return result && typeof (result as Promise<void>).then === "function"
    ? (result as Promise<void>).then(() => undefined)
    : undefined;
}

async function flush() {
  await reactAct(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function typeTextareaValue(textarea: HTMLTextAreaElement | HTMLInputElement, value: string) {
  await act(async () => {
    const valueSetter = Object.getOwnPropertyDescriptor(
      textarea instanceof HTMLInputElement ? window.HTMLInputElement.prototype : window.HTMLTextAreaElement.prototype,
      "value",
    )?.set;
    valueSetter?.call(textarea, value);
    textarea.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        data: value,
        inputType: "insertText",
      }),
    );
    textarea.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
}

async function waitForAssertion(assertion: () => void, attempts = 20) {
  let lastError: unknown;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await flush();
    }
  }

  throw lastError;
}

function renderDialog(container: HTMLDivElement, hiddenSettings: string[] = [], client?: QueryClient) {
  const queryClient = client ?? new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  queryClient.setQueryData(queryKeys.health, { hiddenSettings });
  const root = createRoot(container);
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <NewIssueDialog />
      </QueryClientProvider>,
    );
  });
  return { root, queryClient };
}

describe("NewIssueDialog assignee suggestion", () => {
  let container: HTMLDivElement;
  let originalResizeObserver: typeof ResizeObserver | undefined;
  let originalVisualViewportDescriptor: PropertyDescriptor | undefined;
  let originalInnerHeightDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    coordinatorState.enabled = false;
    primaryState.primaryAgentId = null;
    primaryState.loading = false;
    vi.useRealTimers();
    originalResizeObserver = globalThis.ResizeObserver;
    originalVisualViewportDescriptor = Object.getOwnPropertyDescriptor(window, "visualViewport");
    originalInnerHeightDescriptor = Object.getOwnPropertyDescriptor(window, "innerHeight");
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    container = document.createElement("div");
    document.body.appendChild(container);
    dialogState.newIssueOpen = true;
    dialogState.newIssueDefaults = {};
    dialogState.closeNewIssue.mockReset();
    dialogContentState.onEscapeKeyDown = null;
    dialogContentState.onPointerDownOutside = null;
    toastState.pushToast.mockReset();
    navigateMock.mockReset();
    mockIssuesApi.create.mockReset();
    mockIssuesApi.list.mockReset().mockResolvedValue([]);
    mockIssuesApi.upsertDocument.mockReset();
    mockIssuesApi.uploadAttachment.mockReset();
    mockIssuesApi.get.mockResolvedValue({ id: "issue-1", visibility: "open" });
    mockExecutionWorkspacesApi.list.mockReset();
    mockExecutionWorkspacesApi.listSummaries.mockReset();
    mockExecutionWorkspacesApi.listSummaries.mockResolvedValue([]);
    mockProjectsApi.list.mockResolvedValue([
      {
        id: "project-1",
        name: "Alpha",
        description: null,
        archivedAt: null,
        color: "#445566",
      },
    ]);
    mockAgentsApi.list.mockResolvedValue([]);
    mockAgentsApi.adapterModels.mockResolvedValue([]);
    mockAuthApi.getSession.mockResolvedValue({ user: { id: "user-1" } });
    mockAssetsApi.uploadImage.mockResolvedValue({ contentPath: "/uploads/asset.png" });
    mockInstanceSettingsApi.getExperimental.mockResolvedValue({ enableIsolatedWorkspaces: false });
    mockMissingUserSecretsBannerRender.mockReset();
    localStorage.clear();
    storedFiles.clear();
    mockIssuesApi.create.mockResolvedValue({
      id: "issue-2",
      companyId: "company-1",
      identifier: "PAP-2",
    });
  });

  afterEach(() => {
    globalThis.ResizeObserver = originalResizeObserver!;
    if (originalVisualViewportDescriptor) {
      Object.defineProperty(window, "visualViewport", originalVisualViewportDescriptor);
    } else {
      Reflect.deleteProperty(window, "visualViewport");
    }
    if (originalInnerHeightDescriptor) {
      Object.defineProperty(window, "innerHeight", originalInnerHeightDescriptor);
    } else {
      Reflect.deleteProperty(window, "innerHeight");
    }
    document.body.innerHTML = "";
  });

  const defaultAgents = [
    { id: "worker", name: "Worker", role: "engineer", status: "idle", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
    { id: "ceo", name: "CEO", role: "ceo", status: "idle", adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
  ];

  const titledAgents = defaultAgents.map((agent) => (agent.id === "worker" ? { ...agent, title: "WordPress Developer", reportsTo: "ceo" } : agent));
  const assigneeLabel = () => container.querySelector('[data-testid="task-chat-composer-assignee-label"]')?.textContent;
  const describeTask = (text: string) =>
    typeTextareaValue(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Describe a task…"]')!, text);

  it("switches the default assignee to the agent the request describes and offers its lead", async () => {
    mockAgentsApi.list.mockResolvedValue(titledAgents);
    const { root } = renderDialog(container);
    await waitForAssertion(() => expect(assigneeLabel()).toBe("CEO"));
    await describeTask("Update the WordPress theme on the client site");
    // The suggestion waits for a pause in typing.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });
    await waitForAssertion(() => expect(assigneeLabel()).toBe("Worker"));
    expect(container.querySelector('[data-testid="assignee-suggestion"]')?.textContent).toContain("Suggested: Worker · matches “WordPress”");
    // A suggestion is not the person's own choice, so it does not become the next default.
    expect(localStorage.getItem("paperclip:recent-assignees:company-1")).toBeNull();
    const toLead = [...container.querySelectorAll("button")].find((button) => button.textContent === "Send to CEO (lead)")!;
    act(() => toLead.click());
    expect(assigneeLabel()).toBe("CEO");
    await waitForAssertion(() => expect(container.querySelector('[data-testid="assignee-suggestion"]')).toBeNull());
    act(() => root.unmount());
  });

  it("keeps a parked task in Backlog when a suggestion changes the assignee", async () => {
    mockAgentsApi.list.mockResolvedValue(titledAgents);
    dialogState.newIssueDefaults = { status: "backlog" };
    const { root } = renderDialog(container);
    await waitForAssertion(() => expect(assigneeLabel()).toBe("CEO"));
    await describeTask("Update the WordPress theme on the client site");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });
    await waitForAssertion(() => expect(assigneeLabel()).toBe("Worker"));
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Create task"]')!.click());
    await waitForAssertion(() => expect(mockIssuesApi.create).toHaveBeenCalled());
    expect(mockIssuesApi.create.mock.calls[0][1]).toMatchObject({ status: "backlog", assigneeAgentId: "worker" });
    act(() => root.unmount());
    dialogState.newIssueDefaults = {};
  });

  it("keeps following the request after an unfinished task is closed and reopened", async () => {
    mockAgentsApi.list.mockResolvedValue(titledAgents);
    // The draft an earlier session left: the suggestion replaced the CEO default and the person never chose.
    localStorage.setItem("paperclip:issue-draft:user-1", JSON.stringify({
      title: "", description: "Update the WordPress theme on the client site", status: "todo", priority: "", projectId: "",
      assigneeValue: "agent:worker", assigneeDefaultValue: "agent:ceo", reviewerValue: "", approverValue: "",
      assigneeModelOverride: "", assigneeThinkingEffort: "", assigneeChrome: false,
    }));
    const { root } = renderDialog(container);
    await waitForAssertion(() => expect(assigneeLabel()).toBe("Worker"));
    await describeTask("Book flights and a hotel for the conference");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });
    await waitForAssertion(() => expect(assigneeLabel()).toBe("CEO"));
    act(() => root.unmount());
  });

  it("does not return a reopened task to a default that can no longer be assigned", async () => {
    mockAgentsApi.list.mockResolvedValue(titledAgents);
    localStorage.setItem("paperclip:issue-draft:user-1", JSON.stringify({
      title: "", description: "Update the WordPress theme on the client site", status: "todo", priority: "", projectId: "",
      assigneeValue: "agent:worker", assigneeDefaultValue: "agent:deleted", reviewerValue: "", approverValue: "",
      assigneeModelOverride: "", assigneeThinkingEffort: "", assigneeChrome: false,
    }));
    const { root } = renderDialog(container);
    await waitForAssertion(() => expect(assigneeLabel()).toBe("Worker"));
    await describeTask("Book flights and a hotel for the conference");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });
    await waitForAssertion(() => expect(assigneeLabel()).not.toBe("Worker"));
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Create task"]')!.click());
    await waitForAssertion(() => expect(mockIssuesApi.create).toHaveBeenCalled());
    expect(mockIssuesApi.create.mock.calls[0][1].assigneeAgentId).not.toBe("deleted");
    act(() => root.unmount());
  });

  it("does not follow the request in a reopened task whose assignee the person chose", async () => {
    mockAgentsApi.list.mockResolvedValue(titledAgents);
    localStorage.setItem("paperclip:issue-draft:user-1", JSON.stringify({
      title: "", description: "Something for the boss", status: "todo", priority: "", projectId: "",
      assigneeValue: "agent:ceo", reviewerValue: "", approverValue: "",
      assigneeModelOverride: "", assigneeThinkingEffort: "", assigneeChrome: false,
    }));
    const { root } = renderDialog(container);
    await waitForAssertion(() => expect(assigneeLabel()).toBe("CEO"));
    await describeTask("Update the WordPress theme on the client site");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });
    expect(assigneeLabel()).toBe("CEO");
    act(() => root.unmount());
  });

  it("leaves an assignee the task was opened with alone, whatever the request says", async () => {
    mockAgentsApi.list.mockResolvedValue(titledAgents);
    dialogState.newIssueDefaults = { assigneeAgentId: "ceo" };
    const { root } = renderDialog(container);
    await waitForAssertion(() => expect(assigneeLabel()).toBe("CEO"));
    await describeTask("Update the WordPress theme on the client site");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });
    expect(assigneeLabel()).toBe("CEO");
    expect(container.querySelector('[data-testid="assignee-suggestion"]')).toBeNull();
    act(() => root.unmount());
    dialogState.newIssueDefaults = {};
  });

  it("leaves an assignee the person picked alone, whatever the request says", async () => {
    mockAgentsApi.list.mockResolvedValue(titledAgents);
    const { root } = renderDialog(container);
    await waitForAssertion(() => expect(assigneeLabel()).toBe("CEO"));
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Select assignee"]')!.click());
    const me = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="Assignees"] [role="option"]')].find((button) => button.textContent?.includes("Me"))!;
    await act(async () => me.click());
    await describeTask("Update the WordPress theme on the client site");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });
    expect(assigneeLabel()).toBe("Me");
    act(() => root.unmount());
  });
});
