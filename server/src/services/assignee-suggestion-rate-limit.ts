import {
  createCompanySearchRateLimiter,
  type CompanySearchRateLimitActor,
  type CompanySearchRateLimiter,
} from "./company-search-rate-limit.js";

/** Sliding window for model-backed assignee suggestions (per company and actor). */
export const ASSIGNEE_SUGGESTION_RATE_LIMIT_WINDOW_MS = 60_000;
/** Board users may trigger at most this many model suggestions per window per company. */
export const ASSIGNEE_SUGGESTION_RATE_LIMIT_MAX_REQUESTS = 30;

export type AssigneeSuggestionRateLimitActor = CompanySearchRateLimitActor;
export type AssigneeSuggestionRateLimiter = CompanySearchRateLimiter;

export function createAssigneeSuggestionRateLimiter(
  options: {
    windowMs?: number;
    maxRequests?: number;
    now?: () => number;
  } = {},
): AssigneeSuggestionRateLimiter {
  return createCompanySearchRateLimiter({
    windowMs: options.windowMs ?? ASSIGNEE_SUGGESTION_RATE_LIMIT_WINDOW_MS,
    maxRequests: options.maxRequests ?? ASSIGNEE_SUGGESTION_RATE_LIMIT_MAX_REQUESTS,
    now: options.now,
  });
}