import { Router, type Request, type Response } from "express";
import type { Db } from "@paperclipai/db";
import { confirmToolOutcomeSchema, type UnconfirmedToolOutcomesResponse } from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { accessService, issueService } from "../services/index.js";
import { authorizationDeniedDetails } from "../services/authorization.js";
import { confirmToolOutcome, listUnconfirmedToolOutcomes } from "../services/tool-outcome-confirmations.js";
import { forbidden } from "../errors.js";
import { assertBoard, getAccessibleResource, getActorInfo } from "./authz.js";

/**
 * Tool calls whose outcome Paperclip could not confirm, and the person-only
 * action that confirms one. Agents cannot reach either route: the recovery
 * fence exists so an agent never decides for itself that an uncertain write
 * is safe to repeat.
 */
export function toolOutcomeConfirmationRoutes(db: Db) {
  const router = Router();
  const issues = issueService(db);
  const access = accessService(db);

  async function readableIssue(req: Request, res: Response) {
    assertBoard(req);
    const issue = await getAccessibleResource(req, res, issues.getById(req.params.id as string), "Issue not found");
    if (!issue) return null;
    const decision = await access.decide({
      actor: req.actor,
      action: "issue:read",
      resource: {
        type: "issue", companyId: issue.companyId, issueId: issue.id, projectId: issue.projectId,
        parentIssueId: issue.parentId, assigneeAgentId: issue.assigneeAgentId,
        assigneeUserId: issue.assigneeUserId, status: issue.status,
      },
    });
    if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
    return issue;
  }

  router.get("/issues/:id/unconfirmed-tool-outcomes", async (req, res) => {
    const issue = await readableIssue(req, res);
    if (!issue) return;
    const body: UnconfirmedToolOutcomesResponse = {
      outcomes: await listUnconfirmedToolOutcomes(db, { companyId: issue.companyId, issueId: issue.id }),
    };
    res.json(body);
  });

  router.post("/issues/:id/unconfirmed-tool-outcomes/:invocationId/confirm",
    validate(confirmToolOutcomeSchema),
    async (req, res) => {
      const issue = await readableIssue(req, res);
      if (!issue) return;
      // Same authority as resolving the task's other recovery actions.
      const decision = await access.decide({
        actor: req.actor, action: "runtime:manage", resource: { type: "company", companyId: issue.companyId },
      });
      if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
      const receipt = await confirmToolOutcome(db, {
        companyId: issue.companyId,
        issueId: issue.id,
        invocationId: req.params.invocationId as string,
        outcome: req.body.outcome,
        note: req.body.note,
        actorUserId: getActorInfo(req).actorId,
      });
      res.status(receipt.created ? 201 : 200).json(receipt);
    });

  return router;
}
