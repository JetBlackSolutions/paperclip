import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleHelp } from "lucide-react";
import type { ToolOutcomeConfirmation, UnconfirmedToolOutcome } from "@paperclipai/shared";
import { accessApi } from "../api/access";
import { toolOutcomesApi } from "../api/toolOutcomes";
import { useToast } from "../context/ToastContext";
import { canBoardResolveRecoveryAction } from "../lib/recovery-reconcile";
import { queryKeys } from "../lib/queryKeys";
import { timeAgo } from "../lib/timeAgo";
import { cn } from "../lib/utils";
import { InlineBanner } from "./InlineBanner";
import { useQueryView } from "./QueryView";
import { Button } from "./ui/button";
import { Textarea } from "./ui/textarea";

const STATUS_COPY: Record<UnconfirmedToolOutcome["status"], string> = {
  timed_out: "Timed out",
  failed: "Failed partway through",
  executing: "Run ended mid-call",
};

const ANSWER_COPY: Record<ToolOutcomeConfirmation, { button: string; confirm: string; toast: string }> = {
  applied: { button: "It went through", confirm: "Confirm it went through", toast: "Marked as applied" },
  not_applied: { button: "Nothing changed", confirm: "Confirm nothing changed", toast: "Marked as not applied" },
};

function appName(outcome: UnconfirmedToolOutcome) {
  return outcome.connectionName ?? outcome.toolName.split(":")[0] ?? outcome.toolName;
}

function operationName(outcome: UnconfirmedToolOutcome) {
  return outcome.upstreamToolName ?? outcome.toolName.split(":").pop() ?? outcome.toolName;
}

/**
 * Lists tool calls on this task whose outcome Paperclip could not confirm. A
 * Retry will not repeat those calls until a person says what happened, so an
 * uncertain write is never done twice. Renders nothing when there are none.
 */
export function UnconfirmedToolOutcomeNotice({ issueId, companyId, refreshToken, className }: {
  issueId: string;
  companyId: string;
  /** Changes when the task changes (for example, `issue.updatedAt`), so the list refreshes without polling. */
  refreshToken: string | null;
  className?: string;
}) {
  const list = useQuery({
    queryKey: queryKeys.issues.unconfirmedToolOutcomes(issueId, refreshToken),
    queryFn: () => toolOutcomesApi.listUnconfirmed(issueId),
    placeholderData: previous => previous,
  });
  const access = useQuery({ queryKey: queryKeys.access.currentBoardAccess,
    queryFn: () => accessApi.getCurrentBoardAccess() });
  const accessView = useQueryView(access);
  const canConfirm = (accessView.kind === "ready" || accessView.kind === "stale")
    && canBoardResolveRecoveryAction(companyId, access.data);

  const listView = useQueryView(list);
  if (listView.kind === "error" && listView.data === undefined) {
    return (
      <InlineBanner tone="danger" compact className={className} title="Couldn’t check this task’s tool calls"
        actions={<Button variant="outline" size="sm" onClick={() => void list.refetch()}>Try again</Button>}>
        Paperclip couldn’t load tool calls that may need your confirmation.
      </InlineBanner>
    );
  }
  const outcomes = list.data?.outcomes ?? [];
  if (outcomes.length === 0) return null;

  const single = outcomes.length === 1;
  return (
    <InlineBanner tone="warning" icon={CircleHelp} className={className}
      title={single ? "Confirm what happened with a tool call" : `Confirm what happened with ${outcomes.length} tool calls`}>
      <div className="space-y-3">
        <p>
          {single ? "A run ended before Paperclip could tell whether this call took effect."
            : "Runs ended before Paperclip could tell whether these calls took effect."}{" "}
          Until you check the app and confirm, a retry won’t repeat {single ? "it" : "them"}, so nothing is done twice.
        </p>
        {!canConfirm && (accessView.kind === "loading" || accessView.kind === "reconnecting"
          ? <p className="text-xs">Checking access…</p>
          : <p className="text-xs">A company owner, admin, or member with runtime access can confirm these.</p>)}
        <ul className="divide-y divide-current/15 rounded-md border border-current/20">
          {outcomes.map(outcome => (
            <UnconfirmedToolOutcomeRow key={outcome.invocationId} outcome={outcome} issueId={issueId} canConfirm={canConfirm} />
          ))}
        </ul>
      </div>
    </InlineBanner>
  );
}

function UnconfirmedToolOutcomeRow({ outcome, issueId, canConfirm }: {
  outcome: UnconfirmedToolOutcome; issueId: string; canConfirm: boolean;
}) {
  const client = useQueryClient();
  const { pushToast } = useToast();
  const [answer, setAnswer] = useState<ToolOutcomeConfirmation | null>(null);
  const [note, setNote] = useState("");
  const noteId = `tool-outcome-note-${outcome.invocationId}`;
  const confirm = useMutation({ retry: false, // query-error-ok: an explicit board confirmation; the error is shown in the row.
    mutationFn: (selected: ToolOutcomeConfirmation) =>
      toolOutcomesApi.confirm(issueId, outcome.invocationId, { outcome: selected, ...(note.trim() ? { note: note.trim() } : {}) }),
    onSuccess: receipt => {
      pushToast({
        tone: "success",
        title: receipt.created ? ANSWER_COPY[receipt.outcome].toast : "Someone already confirmed this call",
        body: `The agent can use ${appName(outcome)} again on its next run.`,
      });
      void client.invalidateQueries({ queryKey: queryKeys.issues.allUnconfirmedToolOutcomes(issueId) });
    },
  });

  return (
    <li className="space-y-2 p-3" data-invocation-id={outcome.invocationId}>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-0.5">
          <p className="font-medium leading-5">
            {appName(outcome)} <span className="font-mono text-xs font-normal opacity-80">{operationName(outcome)}</span>
          </p>
          <p className="text-xs opacity-80">
            {STATUS_COPY[outcome.status]} · <time dateTime={outcome.startedAt} title={new Date(outcome.startedAt).toLocaleString()}>
              {timeAgo(outcome.startedAt)}</time>
          </p>
          {outcome.errorMessage && (
            <p className="line-clamp-2 break-words font-mono text-xs opacity-70" title={outcome.errorMessage}>{outcome.errorMessage}</p>
          )}
        </div>
        {canConfirm && !answer && (
          <div className="flex shrink-0 flex-col gap-2 sm:flex-row">
            <Button variant="outline" size="sm" className="w-full sm:w-auto" onClick={() => setAnswer("applied")}>
              {ANSWER_COPY.applied.button}</Button>
            <Button variant="outline" size="sm" className="w-full sm:w-auto" onClick={() => setAnswer("not_applied")}>
              {ANSWER_COPY.not_applied.button}</Button>
          </div>
        )}
      </div>
      {canConfirm && answer && (
        <form className="flex flex-col gap-2"
          onSubmit={event => { event.preventDefault(); if (!confirm.isPending) confirm.mutate(answer); }}>
          <label htmlFor={noteId} className="text-xs">
            {answer === "applied"
              ? "What did you see? (optional) This is saved to the task’s activity. If the agent shouldn’t redo the change, tell it in the chat too."
              : "How did you check? (optional) This is saved to the task’s activity."}
          </label>
          <Textarea id={noteId} rows={2} maxLength={2000} value={note} onChange={event => setNote(event.target.value)}
            className="bg-background text-foreground"
            placeholder={answer === "applied" ? "For example: the branch and its commit are on GitHub." : "For example: no new commits on the repo."} />
          <div className="flex items-center justify-between gap-2">
            <Button type="button" variant="ghost" size="sm" disabled={confirm.isPending}
              onClick={() => { setAnswer(null); confirm.reset(); }}>Cancel</Button>
            <Button type="submit" size="sm" disabled={confirm.isPending}>
              {confirm.isPending ? "Confirming…" : ANSWER_COPY[answer].confirm}</Button>
          </div>
        </form>
      )}
      {confirm.error ? (
        <p role="alert" className={cn("text-xs text-destructive")}>
          {confirm.error instanceof Error ? confirm.error.message : "The confirmation was not accepted. Refresh the task and try again."}
        </p>
      ) : null}
    </li>
  );
}
