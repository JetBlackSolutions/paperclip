import express from "express";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAssigneeSuggestionRateLimiter } from "../services/assignee-suggestion-rate-limit.js";

const mockAgentService = vi.hoisted(() => ({
  getById: vi.fn(),
  getChainOfCommand: vi.fn(async () => []),
  list: vi.fn(),
}));

const mockAccessService = vi.hoisted(() => ({
  canUser: vi.fn(),
  decide: vi.fn(),
  hasPermission: vi.fn(),
  getMembership: vi.fn(async () => null),
  listPrincipalGrants: vi.fn(async () => []),
}));

const mockDecisionDecide = vi.hoisted(() => vi.fn());
const mockRoutineList = vi.hoisted(() => vi.fn(async () => []));

vi.mock("../services/index.js", () => ({
  agentService: () => mockAgentService,
  agentInstructionsService: () => ({}),
  accessService: () => mockAccessService,
  approvalService: () => ({}),
  builtInAgentService: () => ({ ensureCompanyDefaultAgentGrants: vi.fn() }),
  companySkillService: () => ({
    listRuntimeSkillEntries: vi.fn(async () => []),
    resolveRequestedSkillKeys: vi.fn(async () => []),
  }),
  budgetService: () => ({}),
  heartbeatService: () => ({
    wakeup: vi.fn(),
    cancelActiveForAgent: vi.fn(),
    cancelBudgetScopeWork: vi.fn(),
  }),
  ISSUE_LIST_DEFAULT_LIMIT: 50,
  issueApprovalService: () => ({}),
  issueService: () => ({}),
  logActivity: vi.fn(),
  syncInstructionsBundleConfigFromFilePath: vi.fn((_agent, config) => config),
  workspaceOperationService: () => ({}),
}));

vi.mock("../services/decision-models.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/decision-models.js")>()),
  decisionModelService: () => ({ decide: mockDecisionDecide }),
}));

vi.mock("../services/routines.js", () => ({
  routineService: () => ({ list: mockRoutineList }),
}));

vi.mock("../services/environments.js", () => ({
  environmentService: () => ({
    getById: vi.fn(),
    releaseLease: vi.fn(),
    listBoundCompanyIds: vi.fn(async () => []),
    findManagedSandboxEnvironment: vi.fn(async () => null),
    findKubernetesEnvironment: vi.fn(async () => null),
  }),
}));

vi.mock("../services/secrets.js", () => ({
  secretService: () => ({
    normalizeAdapterConfigForPersistence: vi.fn(async (_companyId: string, config: Record<string, unknown>) => config),
    resolveAdapterConfigForRuntime: vi.fn(async (_companyId: string, config: Record<string, unknown>) => ({ config })),
    collectMissingRuntimeBindings: vi.fn(async () => []),
    resolveEnvBindings: vi.fn(async () => ({ env: {}, secretKeys: new Set<string>(), manifest: [] })),
  }),
}));

vi.mock("../services/environment-runtime.js", () => ({
  environmentRuntimeService: () => ({
    acquireRunLease: vi.fn(),
    realizeWorkspace: vi.fn(),
    supportsTasks: vi.fn(async () => false),
    getDriver: vi.fn(() => ({ releaseRunLease: vi.fn() })),
  }),
}));

vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: () => ({
    get: vi.fn(async () => ({ defaultEnvironmentId: null })),
    getGeneral: vi.fn(async () => ({ censorUsernameInLogs: false, executionMode: "local" })),
    getExperimental: vi.fn(async () => ({ enableManagedSandboxOnly: false })),
  }),
}));

vi.mock("../services/adapter-settings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/adapter-settings.js")>()),
  adapterSettingsService: () => ({ getDisabledTypes: async () => [] }),
}));

vi.mock("../services/dot-runner-broker.js", () => ({
  dotRunnerBroker: () => ({ enabled: async () => true, bindingForAgent: async () => null }),
}));

let agentRoutesModule: typeof import("../routes/agents.js");
let errorHandler: typeof import("../middleware/index.js").errorHandler;

async function loadAppModules() {
  if (!agentRoutesModule) {
    [agentRoutesModule, { errorHandler }] = await Promise.all([
      import("../routes/agents.js"),
      import("../middleware/index.js"),
    ]);
  }
  return { agentRoutes: agentRoutesModule.agentRoutes, errorHandler };
}

const companyId = "11111111-1111-1111-1111-111111111111";
const agentA = randomUUID();
const agentB = randomUUID();
const agentPaused = randomUUID();

const validBody = {
  text: "Fix the WordPress plugin conflict",
  candidateAgentIds: [agentA, agentB],
};

// Typed as the request's actor so "board" and "session" stay literals rather than widening to string.
function boardActor(overrides: Partial<express.Request["actor"]> = {}): express.Request["actor"] {
  return {
    type: "board",
    userId: "user-1",
    companyIds: [companyId],
    source: "session",
    isInstanceAdmin: false,
    ...overrides,
  };
}

async function createApp(
  actor: express.Request["actor"],
  rateLimiter = createAssigneeSuggestionRateLimiter({ maxRequests: 5, windowMs: 60_000, now: () => 1_000 }),
) {
  const { agentRoutes, errorHandler: handleErrors } = await loadAppModules();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", agentRoutes({} as never, { assigneeSuggestionRateLimiter: rateLimiter }));
  app.use(handleErrors);
  return app;
}

describe("POST /companies/:companyId/agents/assignee-suggestion", () => {
  beforeAll(async () => {
    await loadAppModules();
  }, 120_000);

  beforeEach(() => {
    vi.clearAllMocks();
    mockAccessService.decide.mockResolvedValue({
      allowed: true,
      reason: "allow_explicit_grant",
      explanation: "Allowed by test grant",
    });
    mockAgentService.list.mockResolvedValue([
      { id: agentA, companyId, name: "A", title: "Dev", status: "idle", capabilities: null, reportsTo: null, orgChainHealth: { status: "ok" } },
      { id: agentB, companyId, name: "B", title: "Lead", status: "idle", capabilities: null, reportsTo: null, orgChainHealth: { status: "ok" } },
      { id: agentPaused, companyId, name: "Paused", title: "QA", status: "paused", capabilities: null, reportsTo: null, orgChainHealth: { status: "ok" } },
    ]);
    mockDecisionDecide.mockResolvedValue({
      status: "succeeded",
      invocationId: "inv-1",
      usage: { inputTokens: 1, outputTokens: 1, costCents: null, costStatus: "unpriced" },
      answers: { assignee: { type: "choice", choice: "agent1" } },
    });
  });

  it("rejects unauthenticated callers before validating the body", async () => {
    const app = await createApp({ type: "none", source: "none" });
    const response = await request(app)
      .post(`/api/companies/${companyId}/agents/assignee-suggestion`)
      .send({ text: "", candidateAgentIds: ["not-a-uuid"] });

    expect(response.status).toBe(401);
    expect(mockDecisionDecide).not.toHaveBeenCalled();
    expect(mockAgentService.list).not.toHaveBeenCalled();
  });

  it("rejects board users outside the company and agent actors with 403", async () => {
    for (const actor of [
      boardActor({ companyIds: ["22222222-2222-2222-2222-222222222222"] }),
      { type: "agent", agentId: "agent-1", companyId, source: "agent_key" } as const,
    ]) {
      const app = await createApp(actor);
      const response = await request(app)
        .post(`/api/companies/${companyId}/agents/assignee-suggestion`)
        .send(validBody);
      expect(response.status).toBe(403);
    }
    expect(mockDecisionDecide).not.toHaveBeenCalled();
    expect(mockAgentService.list).not.toHaveBeenCalled();
  });

  it("enforces a per-company, per-actor rate limit", async () => {
    const limiter = createAssigneeSuggestionRateLimiter({ maxRequests: 1, windowMs: 60_000, now: () => 1_000 });
    const app = await createApp(boardActor(), limiter);

    await request(app).post(`/api/companies/${companyId}/agents/assignee-suggestion`).send(validBody).expect(200);
    const limited = await request(app)
      .post(`/api/companies/${companyId}/agents/assignee-suggestion`)
      .send(validBody);

    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ error: "Assignee suggestion rate limit exceeded", retryAfterSeconds: 60 });
    expect(limited.headers["retry-after"]).toBe("60");
    expect(mockDecisionDecide).toHaveBeenCalledTimes(1);
  });

  it("drops paused agents from model candidates server-side", async () => {
    const app = await createApp(boardActor());
    const onlyPaused = {
      text: "Check release quality",
      candidateAgentIds: [agentPaused, agentA],
    };

    await request(app)
      .post(`/api/companies/${companyId}/agents/assignee-suggestion`)
      .send(onlyPaused)
      .expect(422);

    expect(mockDecisionDecide).not.toHaveBeenCalled();
  });

  it("forwards readable idle candidates to the decision model", async () => {
    const app = await createApp(boardActor());
    await request(app)
      .post(`/api/companies/${companyId}/agents/assignee-suggestion`)
      .send(validBody)
      .expect(200);

    expect(mockDecisionDecide).toHaveBeenCalledTimes(1);
    expect(mockAgentService.list).toHaveBeenCalledWith(companyId);
  });
});