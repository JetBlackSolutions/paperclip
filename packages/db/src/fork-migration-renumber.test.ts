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

// The fork's own migrations, renumbered after upstream's each time the fork
// merges upstream migrations, with the name each one had before.
const RENUMBERED = [
  { file: "0521_heavy_mystique.sql", previous: "fork:0514_heavy_mystique.sql" },
  { file: "0522_team_chat.sql", previous: "fork:0515_team_chat.sql" },
];

const cleanups: Array<() => Promise<void>> = [];
const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

describeEmbeddedPostgres("renumbered fork migrations", () => {
  it(
    "re-apply cleanly on a database that already ran them under their earlier numbers",
    async () => {
      const database = await startEmbeddedPostgresTestDatabase("paperclip-fork-renumber-");
      cleanups.push(database.cleanup);
      const sql = postgres(database.connectionString, { max: 2, onnotice: () => {} });
      cleanups.push(async () => sql.end());

      // A database upgraded from the fork has the staff and Team Chat tables,
      // but its history records the files under their earlier numbers. Point
      // each history row at a hash no current file has, as the old entry would be.
      const [table] = await sql<{ schema: string }[]>`
        SELECT table_schema AS schema FROM information_schema.tables
        WHERE table_name = '__drizzle_migrations' ORDER BY table_schema = 'drizzle' DESC LIMIT 1
      `;
      const history = sql(table!.schema);
      for (const migration of RENUMBERED) {
        const content = await readFile(new URL(`./migrations/${migration.file}`, import.meta.url), "utf8");
        const hash = createHash("sha256").update(content).digest("hex");
        const updated = await sql`
          UPDATE ${history}.__drizzle_migrations
          SET hash = ${createHash("sha256").update(migration.previous).digest("hex")}
          WHERE hash = ${hash}
        `;
        expect(updated.count).toBe(1);
      }

      const before = await inspectMigrations(database.connectionString);
      expect(before.status).toBe("needsMigrations");
      expect(before.status === "needsMigrations" ? before.pendingMigrations : []).toEqual(
        RENUMBERED.map((migration) => migration.file),
      );

      await applyPendingMigrations(database.connectionString);

      const after = await inspectMigrations(database.connectionString);
      expect(after.status).toBe("upToDate");
      const [column] = await sql`
        SELECT 1 AS one FROM information_schema.columns
        WHERE table_name = 'agents' AND column_name = 'reports_to_user_id'
      `;
      expect(column).toBeDefined();
      const teamChatTables = await sql<{ name: string }[]>`
        SELECT table_name AS name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name LIKE 'team_chat_%' ORDER BY table_name
      `;
      expect(teamChatTables.map((row) => row.name)).toEqual([
        "team_chat_members",
        "team_chat_messages",
        "team_chat_rooms",
      ]);
    },
    EMBEDDED_POSTGRES_TEST_TIMEOUT_MS * 2,
  );
});
