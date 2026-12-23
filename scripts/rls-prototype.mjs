#!/usr/bin/env node
// What would Postgres row-level security give this schema, and what does it need?
//
// Runs on a disposable database only. Everything happens in one transaction that is
// always rolled back, so no role, policy or setting survives the run.
//
//   node scripts/rls-prototype.mjs postgres://user:pass@127.0.0.1:5432/throwaway --disposable
//
// While it runs it holds ACCESS EXCLUSIVE locks on every table it changes, so anything else using that database
// waits. That is why it asks for --disposable and refuses a database that looks like a running instance's.
//
// The database needs at least two companies with data. See doc/plans/2026-12-17-row-level-security.md.
import { createRequire } from "node:module";

const url = process.argv[2];
const disposable = process.argv.includes("--disposable");
let target = null;
try { target = url ? new URL(url) : null; } catch {}
const database = target ? decodeURIComponent(target.pathname.replace(/^\//, "")) : "";
if (!target || !["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) || !disposable) {
  console.error("Usage: rls-prototype.mjs <url of a disposable database on this machine> --disposable");
  process.exit(2);
}
if (!database || /^(paperclip|postgres)$/i.test(database)) {
  console.error(`Refusing database "${database || "(default)"}": that is a running instance's name. Restore a copy under another name.`);
  process.exit(2);
}
const postgres = createRequire(new URL("../packages/db/package.json", import.meta.url))("postgres");
const sql = postgres(url, { max: 1, onnotice() {} });
const rollback = new Error("rollback");
const failures = [];
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures.push(name);
};

try {
  await sql.begin(async (tx) => {
    const [role] = await tx`select rolname, rolsuper, rolbypassrls from pg_roles where rolname = current_user`;
    const tables = await tx`
      select c.relname as name, c.relrowsecurity as rls, a.attnotnull as required
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      left join pg_attribute a on a.attrelid = c.oid and a.attname = 'company_id' and not a.attisdropped
      where n.nspname = 'public' and c.relkind = 'r' order by 1`;
    const scoped = tables.filter((table) => table.required !== null);
    const optional = tables.filter((table) => table.required === false).map((table) => table.name);
    const unscoped = tables.filter((table) => table.required === null).map((table) => table.name);
    console.log(`tables ${tables.length}; row security on today ${tables.filter((table) => table.rls).length}`);
    console.log(`company_id: required on ${scoped.length - optional.length}, optional on ${optional.length}, absent on ${unscoped.length}`);
    console.log(`optional: ${optional.join(", ")}\nabsent: ${unscoped.join(", ")}`);
    console.log(`connection role: superuser ${role.rolsuper}, bypasses row security ${role.rolbypassrls}`);

    const companies = await tx`select company_id as id, count(*)::int as tasks from issues group by 1 order by 2 desc limit 2`;
    if (companies.length < 2) throw new Error("This database needs two companies with tasks");
    const [a, b] = companies.map((company) => company.id);

    const expected = new Map();
    for (const { name } of scoped) {
      const [row] = await tx`select count(*)::int as n, count(*) filter (where company_id = ${a})::int as a from ${tx(name)}`;
      expected.set(name, row);
    }

    await tx.unsafe(`create role rls_prototype_tenant nologin nosuperuser nobypassrls;
      grant usage on schema public to rls_prototype_tenant;
      grant select, insert, update, delete on all tables in schema public to rls_prototype_tenant;`);
    for (const { name } of scoped) {
      await tx.unsafe(`alter table "${name}" enable row level security;
        create policy rls_prototype on "${name}"
          using (company_id = nullif(current_setting('app.company_id', true), '')::uuid)
          with check (company_id = nullif(current_setting('app.company_id', true), '')::uuid);`);
    }

    const [ownerView] = await tx`select count(distinct company_id)::int as n from issues`;
    check("policies alone do not restrict today's connection role", ownerView.n >= 2, `still sees ${ownerView.n} companies`);

    await tx.unsafe("set local role rls_prototype_tenant");
    let leaked = 0;
    for (const { name } of scoped) leaked += (await tx`select count(*)::int as n from ${tx(name)}`)[0].n;
    check("with no company set, nothing is visible", leaked === 0, `${leaked} rows in ${scoped.length} tables`);

    await tx`select set_config('app.company_id', ${a}, true)`;
    const wrong = [];
    for (const { name } of scoped) {
      const [{ n }] = await tx`select count(*)::int as n from ${tx(name)}`;
      if (n !== expected.get(name).a) wrong.push(name);
    }
    check("with a company set, an unfiltered query returns that company's rows only", wrong.length === 0, wrong.join(", "));

    const updated = await tx`update issues set title = 'x' where company_id = ${b} returning id`;
    check("another company's rows cannot be updated", updated.length === 0);
    const deleted = await tx`delete from issues where company_id = ${b} returning id`;
    check("another company's rows cannot be deleted", deleted.length === 0);
    const refused = await tx.savepoint((sp) => sp`insert into labels (company_id, name, color) values (${b}, 'x', '#000000')`)
      .then(() => false, (error) => error.code === "42501");
    check("a row cannot be written into another company", refused);

    const open = [];
    for (const name of unscoped) {
      const [{ n }] = await tx`select count(*)::int as n from ${tx(name)}`;
      if (n > 0) open.push(`${name} ${n}`);
    }
    console.log(`not covered by this policy, still visible: ${open.join(", ") || "none"}`);
    throw rollback;
  });
} catch (error) {
  if (error !== rollback) throw error;
  const [left] = await sql`select (select count(*)::int from pg_roles where rolname = 'rls_prototype_tenant') as roles,
    (select count(*)::int from pg_policies where policyname = 'rls_prototype') as policies`;
  check("the database is unchanged", left.roles === 0 && left.policies === 0);
} finally {
  await sql.end();
}
process.exit(failures.length ? 1 : 0);
