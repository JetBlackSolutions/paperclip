// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Costs, UnbudgetedExecutionPanel } from "./Costs";
import { MemoryRouter } from "react-router-dom";

const scopedAgentMock = vi.hoisted(() => vi.fn());
vi.mock("../api/agents", () => ({ agentsApi: { get: scopedAgentMock } }));

const resolveIncidentMock = vi.hoisted(() => vi.fn());
const upsertPolicyMock = vi.hoisted(() => vi.fn());
const budgetOverviewMock = vi.hoisted(() => vi.fn());
const setExecutionMock = vi.hoisted(() => vi.fn());
const setBreadcrumbsMock = vi.hoisted(() => vi.fn());
const decisionHistoryMock = vi.hoisted(() => vi.fn());
const costsApiMocks = vi.hoisted(() => ({
  summary: vi.fn(),
  byAgent: vi.fn(),
  byUser: vi.fn(),
  byProject: vi.fn(),
  byAgentModel: vi.fn(),
  financeSummary: vi.fn(),
  financeByBiller: vi.fn(),
  financeByKind: vi.fn(),
  financeEvents: vi.fn(),
  byProvider: vi.fn(),
  byBiller: vi.fn(),
  windowSpend: vi.fn(),
  quotaWindows: vi.fn(),
  dataQuality: vi.fn(),
  retryAccounting: vi.fn(),
}));
const subscriptionsMocks = vi.hoisted(() => ({ report: vi.fn(), refresh: vi.fn(), update: vi.fn(), link: vi.fn() }));
vi.mock("../api/subscriptions", () => ({ subscriptionsApi: subscriptionsMocks }));

vi.mock("../api/budgets", () => ({
  budgetsApi: {
    overview: (...args: unknown[]) => budgetOverviewMock(...args),
    setExecution: setExecutionMock,
    upsertPolicy: upsertPolicyMock,
    resolveIncident: resolveIncidentMock,
  },
}));

vi.mock("../api/costs", () => ({ costsApi: costsApiMocks }));
vi.mock("../api/decision-models", () => ({ decisionModelsApi: { history: decisionHistoryMock } }));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1" }),
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: setBreadcrumbsMock }),
}));

vi.mock("../context/ToastContext", () => ({ useToastActions: () => ({ pushToast: vi.fn() }) }));

vi.mock("../context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false }) }));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

describe("Costs budget execution controls", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    scopedAgentMock.mockReset();
    const usage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costCents: "0", eventCount: 0, estimatedEventCount: 0, unpricedEventCount: 0 };
    subscriptionsMocks.report.mockResolvedValue({ canRefresh: false, asOf: "2026-10-08T00:00:00Z", accounts: [], monthlyTotals: [], activeCount: 0, unknownPriceCount: 0, unidentifiedAccountCount: 0, api: usage, subscription: usage, unknown: usage, unattributedSubscription: usage });
    decisionHistoryMock.mockResolvedValue([]);
    costsApiMocks.byUser.mockResolvedValue({ activeUserCount: 1, rows: [] });
    container = document.createElement("div");
    document.body.appendChild(container);
    budgetOverviewMock.mockResolvedValue({
      policies: [],
      activeIncidents: [],
      pendingApprovalCount: 0,
      pausedAgentCount: 0,
      pausedProjectCount: 0,
    });
  });

  afterEach(() => {
    act(() => root?.unmount());
    container.remove();
    vi.clearAllMocks();
  });

  it("confirms scoped execution changes without editing a budget", async () => {
    const shared = { observedAmount: 1000, utilizationPercent: 10, remainingAmount: 9000, warnPercent: 80,
      amount: 10000, status: "ok", pendingRunCount: 0, unpricedEventCount: 0 };
    const agent = { ...shared, scopeType: "agent", scopeId: "agent-1", scopeName: "Support",
      policyId: "a", windowKind: "calendar_month_utc", executionAction: "pause", paused: false, pauseReason: null };
    const project = { ...shared, scopeType: "project", scopeId: "project-1", scopeName: "Migration",
      policyId: "p", windowKind: "lifetime", executionAction: "pause", paused: false, pauseReason: null };
    const blocked = { ...agent, scopeId: "budget-agent", scopeName: "Over limit", policyId: "b",
      executionAction: null, paused: true, pauseReason: "budget", status: "hard_stop" };
    const overview = { policies: [agent, project, blocked], activeIncidents: [], pendingApprovalCount: 0,
      pausedAgentCount: 1, pausedProjectCount: 0, organizationExecution: { action: "pause" },
      unbudgetedExecution: [
        { scopeType: "agent", scopeId: "uncapped-agent", name: "Support trainee", action: "pause" },
        { scopeType: "project", scopeId: "uncapped-project", name: "Sandbox rollout", action: "resume" },
      ] };
    budgetOverviewMock.mockResolvedValue(overview);
    setExecutionMock.mockImplementation(async (_companyId, input) => {
      if (input.scopeType === "company" && input.action === "pause") {
        budgetOverviewMock.mockResolvedValue({ ...overview, organizationExecution: { action: "resume" } });
      }
      return { ok: true };
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    root = createRoot(container);
    await act(async () => root.render(<MemoryRouter><QueryClientProvider client={queryClient}>
      <Costs embedded initialTab="budgets" lockTab />
    </QueryClientProvider></MemoryRouter>));

    const button = (label: string, parent: ParentNode = document.body) => [...parent.querySelectorAll("button")]
      .find(el => (el.getAttribute("aria-label") ?? el.textContent) === label);
    await act(async () => { await vi.waitFor(() => expect(button("Pause all agent work")).toBeTruthy()); });
    expect(button("Resume agent: Over limit")).toBeUndefined();
    expect(button("Pause agent: Over limit")).toBeUndefined();
    await act(async () => button("Pause all agent work")!.click());
    expect(setExecutionMock).not.toHaveBeenCalled();
    await act(async () => button("Cancel", document.querySelector('[role="alertdialog"]')!)!.click());
    expect(setExecutionMock).not.toHaveBeenCalled();

    const unbudgeted = container.querySelector("details")!;
    expect(unbudgeted.open).toBe(false);
    // Closed, the panel does not render a row per scope.
    expect(unbudgeted.querySelectorAll("li")).toHaveLength(0);
    expect(unbudgeted.querySelector("summary")?.textContent).toContain("without budget policies");
    await act(async () => unbudgeted.querySelector("summary")!.click());
    expect(unbudgeted.open).toBe(true);

    for (const [label, scopeType, scopeId, action] of [
      ["Pause all agent work", "company", "company-1", "pause"],
      ["Resume organization work", "company", "company-1", "resume"],
      ["Pause agent: Support", "agent", "agent-1", "pause"],
      ["Pause new project work: Migration", "project", "project-1", "pause"],
      ["Pause agent: Support trainee", "agent", "uncapped-agent", "pause"],
      ["Resume project work: Sandbox rollout", "project", "uncapped-project", "resume"],
    ]) {
      await act(async () => { await vi.waitFor(() => expect(button(label)?.disabled).toBe(false)); });
      await act(async () => button(label)!.click());
      const dialog = document.querySelector('[role="alertdialog"]')!;
      if (scopeType === "project" && action === "pause") expect(dialog.textContent).toContain("does not send a Stop request to runs that already started");
      await act(async () => button(action === "pause" ? "Confirm pause" : "Confirm resume", dialog)!.click());
      expect(setExecutionMock).toHaveBeenLastCalledWith("company-1", { scopeType, scopeId, action });
    }
    expect(setExecutionMock).toHaveBeenCalledTimes(6);
    expect(upsertPolicyMock).not.toHaveBeenCalled();
    expect(resolveIncidentMock).not.toHaveBeenCalled();
    await act(async () => { queryClient.clear(); });
  });

  it("does not show execution controls to a read-only budget viewer", async () => {
    budgetOverviewMock.mockResolvedValue({ policies: [], activeIncidents: [], pendingApprovalCount: 0,
      pausedAgentCount: 0, pausedProjectCount: 0 });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    root = createRoot(container);
    await act(async () => root.render(<MemoryRouter><QueryClientProvider client={queryClient}>
      <Costs embedded initialTab="budgets" lockTab />
    </QueryClientProvider></MemoryRouter>));
    await act(async () => { await vi.waitFor(() => expect(container.textContent).toContain("Budget control plane")); });
    expect(container.textContent).not.toContain("Pause all agent work");
    expect(container.textContent).not.toContain("Resume organization work");
    queryClient.clear();
  });

  it("renders no scope rows while the uncapped list is closed and one action per scope once opened", async () => {
    const scopes = Array.from({ length: 600 }, (_, index) => ({
      scopeType: index % 2 ? "project" as const : "agent" as const,
      scopeId: `scope-${index}`,
      name: `Scope ${index}`,
      action: index % 3 ? "pause" as const : "resume" as const,
    }));
    let actionCalls = 0;
    const action = (_scopeType: string, scopeId: string) => {
      // Bounded: each open render builds one action per scope, at most.
      if (++actionCalls > scopes.length) throw new Error(`action renderer called ${actionCalls} times`);
      return <button type="button">{scopeId}</button>;
    };
    root = createRoot(container);
    await act(async () => root.render(<UnbudgetedExecutionPanel scopes={scopes} action={action} />));
    const details = container.querySelector("details")!;
    expect(details.open).toBe(false);
    expect(actionCalls).toBe(0);
    expect(container.querySelectorAll("li")).toHaveLength(0);

    await act(async () => container.querySelector("summary")!.click());
    expect(details.open).toBe(true);
    // jsdom fires the toggle event in a later task.
    await act(async () => { await vi.waitFor(() => expect(container.querySelectorAll("li")).toHaveLength(scopes.length)); });
    expect(actionCalls).toBe(scopes.length);
    expect(container.querySelectorAll("li")).toHaveLength(scopes.length);
  });
});
