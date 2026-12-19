import type {
  BudgetIncidentResolutionAction,
  BudgetIncidentStatus,
  BudgetMetric,
  BudgetScopeType,
  BudgetThresholdType,
  BudgetWindowKind,
  PauseReason,
} from "../constants.js";

export interface BudgetPolicy {
  id: string;
  companyId: string;
  scopeType: BudgetScopeType;
  scopeId: string;
  metric: BudgetMetric;
  windowKind: BudgetWindowKind;
  amount: number;
  reservationCents?: string;
  warnPercent: number;
  hardStopEnabled: boolean;
  unpricedUsagePolicy: "block" | "allow";
  notifyEnabled: boolean;
  isActive: boolean;
  createdByUserId: string | null;
  updatedByUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type BudgetExecutionAction = "pause" | "resume";
export interface BudgetExecutionControlInput {
  scopeType: BudgetScopeType;
  scopeId: string;
  action: BudgetExecutionAction;
}

export interface BudgetPolicySummary {
  policyId: string;
  companyId: string;
  scopeType: BudgetScopeType;
  scopeId: string;
  scopeName: string;
  metric: BudgetMetric;
  windowKind: BudgetWindowKind;
  amount: number;
  reservationCents?: string;
  observedAmount: number;
  observedAmountExact?: string;
  unpricedEventCount: number;
  pendingRunCount: number;
  unpricedUsageBlocked?: boolean;
  remainingAmount: number;
  utilizationPercent: number;
  warnPercent: number;
  hardStopEnabled: boolean;
  unpricedUsagePolicy: "block" | "allow";
  notifyEnabled: boolean;
  isActive: boolean;
  status: "ok" | "warning" | "hard_stop";
  paused: boolean;
  pauseReason: PauseReason | null;
  executionAction?: BudgetExecutionAction | null;
  windowStart: Date;
  windowEnd: Date;
}

export interface BudgetIncident {
  id: string;
  companyId: string;
  policyId: string;
  scopeType: BudgetScopeType;
  scopeId: string;
  scopeName: string;
  metric: BudgetMetric;
  windowKind: BudgetWindowKind;
  windowStart: Date;
  windowEnd: Date;
  thresholdType: BudgetThresholdType;
  amountLimit: number;
  amountObserved: number;
  status: BudgetIncidentStatus;
  approvalId: string | null;
  approvalStatus: string | null;
  resolvedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface BudgetOverview {
  companyId: string;
  /** Present for board operators who can change execution state. */
  organizationExecution?: { action: BudgetExecutionAction | null };
  /** Eligible agent/project controls not already shown on a policy card. */
  unbudgetedExecution?: Array<{
    scopeType: "agent" | "project";
    scopeId: string;
    name: string;
    action: BudgetExecutionAction;
  }>;
  policies: BudgetPolicySummary[];
  activeIncidents: BudgetIncident[];
  pausedAgentCount: number;
  pausedProjectCount: number;
  pendingApprovalCount: number;
}

export interface BudgetPolicyUpsertInput {
  scopeType: BudgetScopeType;
  scopeId: string;
  metric?: BudgetMetric;
  windowKind?: BudgetWindowKind;
  amount?: number;
  reservationCents?: string | number;
  warnPercent?: number;
  hardStopEnabled?: boolean;
  unpricedUsagePolicy?: "block" | "allow";
  notifyEnabled?: boolean;
  isActive?: boolean;
}

export interface BudgetIncidentResolutionInput {
  action: BudgetIncidentResolutionAction;
  amount?: number;
  decisionNote?: string | null;
}
