import { sql, type SQL } from "drizzle-orm";
import { activityLog, approvals, issues, projects, routines, type Db } from "@paperclipai/db";
import {
  actorReadsAllWork,
  approvalReadSqlCondition,
  issueReadSqlCondition,
  projectReadSqlCondition,
  routineReadSqlCondition,
  type AuthorizationActor,
} from "./authorization.js";
import { canonicalExecutionUuid } from "./execution-identity.js";

/**
 * Keep activity behind the same boundary as the work it describes. A row's details can
 * quote a title, so the record it is about must exist and be readable, and so must any
 * task, routine or project its details name. A deleted record can no longer be checked:
 * only people who read all work keep its history.
 */
export async function activityReadSqlCondition(db: Db, actor: AuthorizationActor): Promise<SQL<boolean>> {
  if (await actorReadsAllWork(db, actor)) return sql<boolean>`true`;
  const issueCondition = await issueReadSqlCondition(db, actor);
  const projectCondition = await projectReadSqlCondition(db, actor);
  const routineCondition = await routineReadSqlCondition(db, actor);
  const approvalCondition = await approvalReadSqlCondition(db, actor);
  const entityId = canonicalExecutionUuid(sql`${activityLog.entityId}`);
  const detail = (key: string) => canonicalExecutionUuid(sql`(${activityLog.details}->>${sql.raw(`'${key}'`)})`);
  const readableIssue = (id: SQL) => sql`exists (select 1 from ${issues}
    where ${issues.id} = ${id} and ${issues.companyId} = ${activityLog.companyId} and ${issueCondition})`;
  const readableProject = (id: SQL) => sql`exists (select 1 from ${projects}
    where ${projects.id} = ${id} and ${projects.companyId} = ${activityLog.companyId} and ${projectCondition})`;
  const readableRoutine = (id: SQL) => sql`exists (select 1 from ${routines}
    where ${routines.id} = ${id} and ${routines.companyId} = ${activityLog.companyId} and ${routineCondition})`;
  const named = (key: string, readable: (id: SQL) => SQL) => sql`(${detail(key)} is null or ${readable(detail(key))})`;
  return sql<boolean>`(
    case ${activityLog.entityType}
      when 'issue' then ${readableIssue(entityId)}
      when 'issue_comment' then ${readableIssue(sql`(select c.issue_id from issue_comments c
        where c.id = ${entityId} and c.company_id = ${activityLog.companyId})`)}
      when 'issue_document' then exists (select 1 from issue_documents d
        where (d.id = ${entityId} or d.document_id = ${entityId}) and d.company_id = ${activityLog.companyId}
          and ${readableIssue(sql`d.issue_id`)})
      when 'project' then ${readableProject(entityId)}
      when 'routine' then ${readableRoutine(entityId)}
      when 'routine_trigger' then ${readableRoutine(sql`(select t.routine_id from routine_triggers t where t.id = ${entityId})`)}
      when 'routine_run' then ${readableRoutine(sql`(select r.routine_id from routine_runs r where r.id = ${entityId})`)}
      when 'approval' then exists (select 1 from ${approvals}
        where ${approvals.id} = ${entityId} and ${approvals.companyId} = ${activityLog.companyId} and ${approvalCondition})
      else true
    end
    and ${named("issueId", readableIssue)}
    and ${named("projectId", readableProject)}
    and ${named("routineId", readableRoutine)}
  )`;
}
