/**
 * End-to-end coverage for the credential sign-up and sign-in that a
 * self-hosted install depends on, driven through the real Better Auth mount
 * against the real Drizzle schema and a migrated Postgres.
 *
 * The other Better Auth suites mount either a stub handler or the in-memory
 * adapter, so neither notices when Better Auth's `account` model grows a field
 * the Drizzle table does not have. The Drizzle adapter validates the model
 * against the schema on every write and throws
 * `The field "<name>" does not exist in the "account" Drizzle schema`, which
 * the mount turns into a 500 with an empty body — a fresh install cannot
 * create its first user at all. This suite is the one that fails when that
 * happens.
 */

import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authAccounts, createDb } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resolvePasswordResetDelivery } from "../auth/password-reset-delivery.js";
import { createBetterAuthHandler, createBetterAuthInstance } from "../auth/better-auth.js";
import type { Config } from "../config.js";

const ORIGIN = "http://127.0.0.1:41999";
const EMAIL = "founder@example.com";
const PASSWORD = "correct-horse-battery-staple";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

function testConfig(): Config {
  // Only the auth-relevant fields are read by `createBetterAuthInstance`; the
  // rest of `Config` describes storage, backups, and scheduling that the Better
  // Auth instance never looks at.
  return {
    deploymentMode: "authenticated",
    deploymentExposure: "private",
    authBaseUrlMode: "explicit",
    authPublicBaseUrl: ORIGIN,
    authDisableSignUp: false,
    allowedHostnames: ["127.0.0.1"],
    port: 41999,
  } as unknown as Config;
}

function sessionCookies(response: request.Response): string[] {
  const raw = response.headers["set-cookie"];
  const cookies = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return cookies.filter((cookie) => cookie.includes("session_token"));
}

describeEmbeddedPostgres("Better Auth credential sign-up against the real schema", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: ReturnType<typeof createDb>;
  let app!: express.Express;
  const originalEnv = {
    secret: process.env.BETTER_AUTH_SECRET,
    rateLimit: process.env.PAPERCLIP_AUTH_RATE_LIMIT_ENABLED,
  };

  beforeAll(async () => {
    process.env.BETTER_AUTH_SECRET = "better-auth-secret-for-credential-signup-tests";
    // The rate limiter is on by default in `authenticated` mode and would score
    // the sign-up and sign-in this suite issues back to back.
    process.env.PAPERCLIP_AUTH_RATE_LIMIT_ENABLED = "false";

    database = await startEmbeddedPostgresTestDatabase("paperclip-better-auth-signup-");
    db = createDb(database.connectionString);

    const auth = createBetterAuthInstance(db, testConfig(), [ORIGIN]);
    app = express();
    // Mounted exactly as `createApp` mounts it, and with no body parser in
    // front of it: Better Auth reads the raw request body itself.
    app.all("/api/auth/{*authPath}", createBetterAuthHandler(auth));
  }, 30_000);

  afterAll(async () => {
    await database?.cleanup();
    if (originalEnv.secret === undefined) delete process.env.BETTER_AUTH_SECRET;
    else process.env.BETTER_AUTH_SECRET = originalEnv.secret;
    if (originalEnv.rateLimit === undefined) delete process.env.PAPERCLIP_AUTH_RATE_LIMIT_ENABLED;
    else process.env.PAPERCLIP_AUTH_RATE_LIMIT_ENABLED = originalEnv.rateLimit;
  });

  it("creates the user and its credential account, then signs that user in", async () => {
    const signUp = await request(app)
      .post("/api/auth/sign-up/email")
      .set("origin", ORIGIN)
      .send({ email: EMAIL, password: PASSWORD, name: "Founder", issuer: "client-forged-issuer" });

    // A missing `account` column fails here with a 500 and an empty body.
    expect(signUp.status).toBe(200);
    expect(signUp.body?.user?.email).toBe(EMAIL);

    // Sign-up has to leave a usable account row behind. A half-created user —
    // a `user` row with no `account` — cannot sign in, cannot sign up again,
    // and cannot reset its password.
    const accounts = await db.select().from(authAccounts);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({
      providerId: "credential",
      issuer: "local:credential",
    });
    expect(accounts[0]?.password).toBeTruthy();
    // Frozen Better Auth 1.7.2 dist/api/routes/sign-in.mjs:320, SHA256
    // 04b21b699fd3f63a6c437eaa8514bd22284a49117d428a037c84f9ab89764916.
    const oldReaderAccount = accounts.find(account => account.providerId === "credential"
      && account.issuer === "local:credential" && account.accountId === signUp.body.user.id);
    expect(oldReaderAccount?.id).toBe(accounts[0]?.id);

    const signIn = await request(app)
      .post("/api/auth/sign-in/email")
      .set("origin", ORIGIN)
      .send({ email: EMAIL, password: PASSWORD });

    expect(signIn.status).toBe(200);
    expect(signIn.body?.user?.email).toBe(EMAIL);
    expect(sessionCookies(signIn).length).toBeGreaterThan(0);

    await db.update(authAccounts).set({ issuer: null });
    const nullableIssuerSignIn = await request(app)
      .post("/api/auth/sign-in/email")
      .set("origin", ORIGIN)
      .send({ email: EMAIL, password: PASSWORD });
    expect(nullableIssuerSignIn.status).toBe(200);
    expect(nullableIssuerSignIn.body?.user?.email).toBe(EMAIL);

    await expect(db.insert(authAccounts).values({ ...accounts[0]!, id: "duplicate-credential" }))
      .rejects.toMatchObject({ cause: { code: "23505", constraint_name: "account_provider_account_id_uq" } });
    await db.insert(authAccounts).values({ ...accounts[0]!, id: "other-provider", providerId: "other" });
  });

  it("refuses a reset request while no delivery endpoint is configured", async () => {
    const response = await request(app).post("/api/auth/request-password-reset").set("origin", ORIGIN).send({ email: EMAIL });
    expect([response.status, response.body.code]).toEqual([400, "RESET_PASSWORD_DISABLED"]);
  });

  describe("with a delivery endpoint", () => {
    const SECRET = "reset-delivery-secret-0123456789abcdef";
    const received: Array<{ headers: Record<string, unknown>; raw: string; body: { email: string; url: string } }> = [];
    let mailer: Server;
    let resetApp: express.Express;

    beforeAll(async () => {
      mailer = createServer((req, res) => {
        let raw = "";
        req.on("data", (chunk) => { raw += chunk; });
        req.on("end", () => { received.push({ headers: req.headers, raw, body: JSON.parse(raw) }); res.end(); });
      });
      await new Promise<void>((resolve) => mailer.listen(0, "127.0.0.1", resolve));
      process.env.PAPERCLIP_AUTH_PASSWORD_RESET_WEBHOOK_URL = `http://127.0.0.1:${(mailer.address() as AddressInfo).port}/reset`;
      process.env.PAPERCLIP_AUTH_PASSWORD_RESET_WEBHOOK_SECRET = SECRET;
      resetApp = express();
      resetApp.all("/api/auth/{*authPath}", createBetterAuthHandler(createBetterAuthInstance(db, testConfig(), [ORIGIN])));
    });

    afterAll(async () => {
      delete process.env.PAPERCLIP_AUTH_PASSWORD_RESET_WEBHOOK_URL;
      delete process.env.PAPERCLIP_AUTH_PASSWORD_RESET_WEBHOOK_SECRET;
      await new Promise((resolve) => mailer.close(resolve));
    });

    const ask = (email: string, redirectTo = `${ORIGIN}/reset`) => request(resetApp)
      .post("/api/auth/request-password-reset").set("origin", ORIGIN).set("host", "attacker.example").send({ email, redirectTo });
    const signIn = (password: string) => request(resetApp)
      .post("/api/auth/sign-in/email").set("origin", ORIGIN).send({ email: EMAIL, password });
    const choose = (token: string, newPassword: string) => request(resetApp)
      .post("/api/auth/reset-password").set("origin", ORIGIN).send({ token, newPassword });

    it("resets the password once, through a signed link, and ends every session", async () => {
      const session = sessionCookies(await signIn(PASSWORD).expect(200));
      const known = await ask(EMAIL).expect(200);
      await expect.poll(() => received.length).toBe(1);
      const unknown = await ask("nobody@example.com").expect(200);
      expect(unknown.body).toEqual(known.body);

      const [{ headers, raw, body }] = received as [(typeof received)[number]];
      expect(headers["x-paperclip-signature"]).toBe(
        `sha256=${createHmac("sha256", SECRET).update(`${headers["x-paperclip-timestamp"]}.${raw}`).digest("hex")}`,
      );
      expect(body.email).toBe(EMAIL);
      // The link uses the configured address, whatever Host the request claimed.
      expect(new URL(body.url).origin).toBe(ORIGIN);

      const link = new URL(body.url);
      const opened = await request(resetApp).get(link.pathname + link.search);
      const landing = new URL(opened.headers.location!);
      expect(landing.origin + landing.pathname).toBe(`${ORIGIN}/reset`);
      const token = landing.searchParams.get("token")!;

      await choose(token, "a-brand-new-passphrase").expect(200);
      await choose(token, "a-second-use-of-the-link").expect(400);
      await signIn(PASSWORD).expect(401);
      await signIn("a-brand-new-passphrase").expect(200);
      const old = await request(resetApp).get("/api/auth/get-session").set("cookie", session.join("; "));
      expect(old.body).toBeNull();
      expect(received).toHaveLength(1);
    });

    it("refuses to send someone on to an untrusted site", async () => {
      await ask(EMAIL, "https://attacker.example/reset").expect(403);
      expect(received).toHaveLength(1);
    });
  });

  it("refuses to start with a partial or unsafe reset configuration", () => {
    const config = testConfig();
    const env = (url?: string, secret?: string) => ({
      PAPERCLIP_AUTH_PASSWORD_RESET_WEBHOOK_URL: url, PAPERCLIP_AUTH_PASSWORD_RESET_WEBHOOK_SECRET: secret,
    });
    const secret = "x".repeat(32);
    expect(resolvePasswordResetDelivery(config, {})).toBeNull();
    for (const bad of [env("https://mail.example"), env(undefined, secret), env("https://mail.example", "short"), env("http://mail.example", secret), env("nonsense", secret)]) {
      expect(() => resolvePasswordResetDelivery(config, bad)).toThrow("PAPERCLIP_AUTH_PASSWORD_RESET_WEBHOOK");
    }
    expect(() => resolvePasswordResetDelivery({ authBaseUrlMode: "auto", authPublicBaseUrl: undefined }, env("https://mail.example", secret)))
      .toThrow("explicit public base URL");
  });
});
