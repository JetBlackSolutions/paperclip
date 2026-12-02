import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import postgres from "postgres";
import { afterEach, describe, expect, it } from "vitest";
import { applyPendingMigrations, inspectMigrations } from "./client.js";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./test-embedded-postgres.js";

const RENUMBERED = "0514_heavy_mystique.sql";

const cleanups: Array<() => Promise<void>> = [];
const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

describeEmbeddedPostgres("renumbered human staff migration", () => {
  it(
    "re-applies cleanly on a database that already ran the fork's 0478_heavy_mystique",
    async () => {
      const database = await startEmbeddedPostgresTestDatabase("paperclip-heavy-mystique-");
      cleanups.push(database.cleanup);
      const sql = postgres(database.connectionString, { max: 2, onnotice: () => {} });
      cleanups.push(async () => sql.end());

      // A database upgraded from the fork has the staff tables and indexes,
      // but its history records the old 0478 file, not 0514. Point the 0514
      // history row at a hash no current file has, as the old entry would be.
      const content = await readFile(new URL(`./migrations/${RENUMBERED}`, import.meta.url), "utf8");
      const hash = createHash("sha256").update(content).digest("hex");
      const [table] = await sql<{ schema: string }[]>`
        SELECT table_schema AS schema FROM information_schema.tables
        WHERE table_name = '__drizzle_migrations' ORDER BY table_schema = 'drizzle' DESC LIMIT 1
      `;
      const history = sql(table!.schema);
      const updated = await sql`
        UPDATE ${history}.__drizzle_migrations
        SET hash = ${createHash("sha256").update("fork:0478_heavy_mystique.sql").digest("hex")}
        WHERE hash = ${hash}
      `;
      expect(updated.count).toBe(1);

      const before = await inspectMigrations(database.connectionString);
      expect(before.status).toBe("needsMigrations");
      expect(before.status === "needsMigrations" ? before.pendingMigrations : []).toEqual([RENUMBERED]);

      await applyPendingMigrations(database.connectionString);

      const after = await inspectMigrations(database.connectionString);
      expect(after.status).toBe("upToDate");
      const [column] = await sql`
        SELECT 1 AS one FROM information_schema.columns
        WHERE table_name = 'agents' AND column_name = 'reports_to_user_id'
      `;
      expect(column).toBeDefined();
    },
    EMBEDDED_POSTGRES_TEST_TIMEOUT_MS * 2,
  );
});
