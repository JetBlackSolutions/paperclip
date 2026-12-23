import type { Request } from "express";
import { and, eq, isNotNull } from "drizzle-orm";
import { approvals, budgetIncidents, type Db } from "@paperclipai/db";
import { accessService } from "../services/index.js";

/**
 * A hard stop opens an approval, and raising the limit or resolving the stop approves or rejects it. So every route
 * that changes a budget or resolves a stop needs the same right as deciding the approval itself: an owner, or an
 * admin or operator given "approvals:decide". A budget change that decides nothing is open to whoever could make
 * it before.
 *
 * Returns false after answering 403.
 */
export function budgetDecisionGuard(db: Db) {
  const access = accessService(db);
  return async function assertMayDecideBudgetApprovals(
    req: Request,
    res: any,
    companyId: string,
    where: { incidentId?: string; scopeType?: string; scopeId?: string },
  ): Promise<boolean> {
    if (req.actor.type === "board" && req.actor.source === "local_implicit") return true;
    if (req.actor.type === "board" && (await access.canDecideApprovals(companyId, req.actor.userId))) return true;
    const linked = await db
      .select({ id: budgetIncidents.id })
      .from(budgetIncidents)
      .innerJoin(approvals, eq(approvals.id, budgetIncidents.approvalId))
      .where(and(
        eq(budgetIncidents.companyId, companyId),
        isNotNull(budgetIncidents.approvalId),
        where.incidentId ? eq(budgetIncidents.id, where.incidentId) : eq(budgetIncidents.status, "open"),
        where.scopeType ? eq(budgetIncidents.scopeType, where.scopeType) : undefined,
        where.scopeId ? eq(budgetIncidents.scopeId, where.scopeId) : undefined,
      ))
      .limit(1);
    if (!linked.length) return true;
    res.status(403).json({
      error: "approval_decision_not_allowed",
      message: "This budget change decides an approval. Only an owner, or an admin or operator an owner has allowed, can make it.",
    });
    return false;
  };
}
