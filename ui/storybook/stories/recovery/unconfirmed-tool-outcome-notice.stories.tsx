import { useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Meta, StoryObj } from "@storybook/react-vite";
import type { UnconfirmedToolOutcome } from "@paperclipai/shared";
import { expect, userEvent, within } from "storybook/test";
import { UnconfirmedToolOutcomeNotice } from "@/components/UnconfirmedToolOutcomeNotice";
import { queryKeys } from "@/lib/queryKeys";

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const executorTimeout: UnconfirmedToolOutcome = {
  invocationId: "0fa6743e-4268-44f8-b815-f307f0f4b677", issueId: "story-task", runId: "story-run-1",
  connectionId: "executor", connectionName: "Executor", toolName: "executor:execute", upstreamToolName: "execute",
  status: "timed_out", errorCode: "tool_timeout",
  errorMessage: "Run exceeded the adapter execution timeout while the call was running.", startedAt: minutesAgo(42),
};
const githubFailure: UnconfirmedToolOutcome = {
  invocationId: "story-github-push", issueId: "story-task", runId: "story-run-0",
  connectionId: "github", connectionName: "GitHub", toolName: "github:create_or_update_file",
  upstreamToolName: "create_or_update_file", status: "failed", errorCode: "tool_execution_failed",
  errorMessage: "socket hang up", startedAt: minutesAgo(180),
};
const runtimeManager = { source: "local_implicit", isInstanceAdmin: true, companyIds: ["company-storybook"],
  memberships: [], userId: "storybook-user" };
const viewer = { source: "session", isInstanceAdmin: false, companyIds: ["company-storybook"], userId: "viewer",
  memberships: [{ companyId: "company-storybook", membershipRole: "viewer", status: "active" }] };

function Seeded({ outcomes, access }: { outcomes: UnconfirmedToolOutcome[]; access: unknown }) {
  const [client] = useState(() => {
    const cache = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false, refetchOnWindowFocus: false } } });
    cache.setQueryData(queryKeys.issues.unconfirmedToolOutcomes("story-task", "v1"), { outcomes });
    cache.setQueryData(queryKeys.access.currentBoardAccess, access);
    return cache;
  });
  return <QueryClientProvider client={client}>
    <UnconfirmedToolOutcomeNotice issueId="story-task" companyId="company-storybook" refreshToken="v1" />
  </QueryClientProvider>;
}

const meta = {
  id: "task-chat-unconfirmed-tool-outcome",
  title: "Projects and execution/Recovery/Task chat/Unconfirmed tool outcome",
  component: Seeded,
  parameters: { paperclip: {
    capabilities: ["recovery/diagnosis"], implementation: "production", boundary: "fixtures",
    notes: "A run ended before Paperclip knew whether a write took effect. Retry will not repeat that tool until a person confirms what happened. Fixtures do not prove the confirmation request.",
  } },
  decorators: [(Story) => <div className="mx-auto flex w-full max-w-2xl flex-col gap-4 p-4"><Story /></div>],
  args: { outcomes: [executorTimeout], access: runtimeManager },
} satisfies Meta<typeof Seeded>;
export default meta;
type Story = StoryObj<typeof meta>;

export const OneCall: Story = {};
export const ChoosingAnAnswer: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "It went through" }));
    await expect(canvas.getByRole("button", { name: "Confirm it went through" })).toBeVisible();
    await expect(canvas.getByRole("textbox")).toBeVisible();
  },
};
export const SeveralCalls: Story = { args: { outcomes: [executorTimeout, githubFailure] } };
export const ReadOnlyViewer: Story = {
  args: { access: viewer },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).queryByRole("button")).not.toBeInTheDocument();
  },
};
export const Mobile: Story = { globals: { viewport: { value: "mobile", isRotated: false } } };
