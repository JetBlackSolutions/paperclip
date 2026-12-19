# Postgres row-level security as a second tenant boundary

Status: measured, not adopted. No migration, role or policy is part of this change.

## Today

Company isolation is enforced in application code. No table has row-level security. A query
that forgets its `company_id` filter returns every company's rows, and the database will not
object. The default embedded database also connects as a superuser, which ignores policies
even where they exist.

## What was measured

`scripts/rls-prototype.mjs <url> --disposable` runs against a disposable database on this machine with two or
more populated companies (it refuses the names `paperclip` and `postgres`, and holds table locks while it runs). In one transaction, always rolled back, it creates a restricted role, adds a
company policy to every table with a `company_id` column, and tries to break it.

- 357 tables: 314 require `company_id`, 7 allow it to be null, 36 have none.
- With policies but the current role, nothing changes: every company is still visible.
- With the restricted role and no company set, all 321 covered tables return nothing.
- With a company set, unfiltered queries return exactly that company's rows; updates and
  deletes of another company's rows affect none; inserting into another company is refused.

## What adoption needs

1. **A restricted application role**, separate from the owner role that runs migrations.
   `DATABASE_MIGRATION_URL` already allows a second connection.
2. **A company on every query.** The setting must be transaction-local, because pooled
   connections are shared. Requests mostly use plain pooled queries today, and there are
   about 1,400 explicit transactions, so each request has to carry its own scoped handle.
3. **A named system path** for work that crosses companies: schedulers, recovery, instance
   administration, sign-in, and the list of a person's companies.
4. **Rules for the 43 tables** without a required `company_id`. Child tables such as
   `issue_access_grants` and `company_secret_versions` need a policy through their parent.
5. **A performance check.** Policy cost was not measured.

Row-level security would separate companies. It would not replace the privacy rules inside a
company (private tasks and projects), which depend on people and grants.

## Suggested order

Start with the restricted role and no policies. Then scope one read-only route family and turn
policies on for the tables only it uses. Extend table by table, each with its own migration.
