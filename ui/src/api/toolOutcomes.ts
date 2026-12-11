import type {
  ConfirmToolOutcome,
  ToolOutcomeConfirmationReceipt,
  UnconfirmedToolOutcomesResponse,
} from "@paperclipai/shared";
import { api } from "./client";

/** Tool calls on a task whose outcome Paperclip could not confirm. */
export const toolOutcomesApi = {
  listUnconfirmed: (issueId: string) =>
    api.get<UnconfirmedToolOutcomesResponse>(`/issues/${issueId}/unconfirmed-tool-outcomes`),
  confirm: (issueId: string, invocationId: string, input: ConfirmToolOutcome) =>
    api.post<ToolOutcomeConfirmationReceipt>(
      `/issues/${issueId}/unconfirmed-tool-outcomes/${invocationId}/confirm`,
      input,
    ),
};
