import { agents, heartbeatRuns } from "@paperclipai/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { parseObject } from "../../adapters/utils.js";

export const EXTERNAL_BOT_START_WAIT_MS = 30 * 60_000;
export const EXTERNAL_AGENT_WAIT_KEY = "externalAgentWaitStartedAt";

export function readExternalAgentWaitStartedAtMs(resultJson: unknown): number | null {
  const raw = parseObject(resultJson)[EXTERNAL_AGENT_WAIT_KEY];
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const asNumber = Number(raw);
    if (Number.isFinite(asNumber)) return asNumber;
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

const externalAgentWaitStartedAtSql = sql`${heartbeatRuns.resultJson}->${EXTERNAL_AGENT_WAIT_KEY}`;

export function externalBotUnreadyWaitStartedAtSql() {
  return sql<number | null>`case
    when jsonb_typeof(${externalAgentWaitStartedAtSql}) = 'number'
    then (${externalAgentWaitStartedAtSql})::text::double precision
    when jsonb_typeof(${externalAgentWaitStartedAtSql}) = 'string'
      and btrim(${externalAgentWaitStartedAtSql} #>> '{}') ~ '^[0-9]+$'
    then (${externalAgentWaitStartedAtSql} #>> '{}')::double precision
    else null
  end`;
}

export function nextExternalBotUnreadyWaitDeadlineAtSql() {
  const startedAt = externalBotUnreadyWaitStartedAtSql();
  return sql<string | null>`min((${startedAt} + ${EXTERNAL_BOT_START_WAIT_MS})::bigint::text)`;
}

export async function nextExternalBotUnreadyWaitDeadlineAt(db: Db, now = new Date()): Promise<number | null> {
  const [row] = await db.select({ at: nextExternalBotUnreadyWaitDeadlineAtSql() }).from(heartbeatRuns)
    .innerJoin(agents, and(eq(agents.id, heartbeatRuns.agentId), eq(agents.companyId, heartbeatRuns.companyId)))
  .where(and(
    eq(heartbeatRuns.status, "queued"),
    isNull(heartbeatRuns.startedAt),
    eq(agents.adapterType, "paperclip_runner"),
    sql`${agents.adapterConfig}->>'provider' = 'grok_bot'`,
    sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) ? ${EXTERNAL_AGENT_WAIT_KEY}::text`,
    sql`${externalBotUnreadyWaitStartedAtSql()} is not null`,
  ));
  const at = row?.at ? Number(row.at) : NaN;
  if (!Number.isFinite(at)) return null;
  return at > now.getTime() ? at : now.getTime();
}

export async function listDueExternalBotUnreadyWaitAgentIds(db: Db, now = new Date()) {
  const startedAt = externalBotUnreadyWaitStartedAtSql();
  const rows = await db.select({ agentId: heartbeatRuns.agentId }).from(heartbeatRuns)
    .innerJoin(agents, and(eq(agents.id, heartbeatRuns.agentId), eq(agents.companyId, heartbeatRuns.companyId)))
    .where(and(
      eq(heartbeatRuns.status, "queued"),
      isNull(heartbeatRuns.startedAt),
      eq(agents.adapterType, "paperclip_runner"),
      sql`${agents.adapterConfig}->>'provider' = 'grok_bot'`,
      sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) ? ${EXTERNAL_AGENT_WAIT_KEY}::text`,
      sql`${startedAt} is not null`,
      sql`${startedAt} + ${EXTERNAL_BOT_START_WAIT_MS} <= ${now.getTime()}`,
    ));
  return [...new Set(rows.map(row => row.agentId))];
}