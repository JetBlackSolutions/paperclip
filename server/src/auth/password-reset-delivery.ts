import { createHmac } from "node:crypto";
import type { Config } from "../config.js";
import { logger } from "../middleware/logger.js";

const DELIVERY_TIMEOUT_MS = 10_000;
const MIN_SECRET_LENGTH = 32;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export const PASSWORD_RESET_TOKEN_TTL_SECONDS = 30 * 60;

export type PasswordResetDelivery = (input: { user: { email: string; name?: string | null }; url: string }) => Promise<void>;

/**
 * Paperclip does not send email itself. An operator who wants self-service password
 * reset names an endpoint that does, and Paperclip posts each reset link to it, signed.
 *
 * Returns null when no endpoint is set, which leaves password reset disabled. A partial
 * or unsafe setting throws, so a deployment never believes reset works when it does not.
 */
export function resolvePasswordResetDelivery(
  config: Pick<Config, "authBaseUrlMode" | "authPublicBaseUrl">,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): PasswordResetDelivery | null {
  const rawUrl = env.PAPERCLIP_AUTH_PASSWORD_RESET_WEBHOOK_URL?.trim();
  const secret = env.PAPERCLIP_AUTH_PASSWORD_RESET_WEBHOOK_SECRET?.trim();
  if (!rawUrl && !secret) return null;
  if (!rawUrl || !secret) {
    throw new Error("Set both PAPERCLIP_AUTH_PASSWORD_RESET_WEBHOOK_URL and PAPERCLIP_AUTH_PASSWORD_RESET_WEBHOOK_SECRET, or neither.");
  }
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`PAPERCLIP_AUTH_PASSWORD_RESET_WEBHOOK_SECRET must be at least ${MIN_SECRET_LENGTH} characters.`);
  }
  const endpoint = URL.canParse(rawUrl) ? new URL(rawUrl) : null;
  if (!endpoint || !(endpoint.protocol === "https:" || (endpoint.protocol === "http:" && LOOPBACK_HOSTS.has(endpoint.hostname)))) {
    throw new Error("PAPERCLIP_AUTH_PASSWORD_RESET_WEBHOOK_URL must be an https URL, or http on this machine.");
  }
  // Without a fixed base URL the link is built from the request's Host header, so whoever
  // asks for a reset could have the victim's token sent to a host of their choosing.
  if (config.authBaseUrlMode !== "explicit" || !config.authPublicBaseUrl) {
    throw new Error("Password reset needs an explicit public base URL (PAPERCLIP_AUTH_PUBLIC_BASE_URL).");
  }

  return async ({ user, url }) => {
    const body = JSON.stringify({
      type: "auth.password_reset_requested",
      email: user.email,
      name: user.name ?? null,
      url,
      expiresInSeconds: PASSWORD_RESET_TOKEN_TTL_SECONDS,
    });
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signature = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
    // Never log the body, the link or the address: the link alone is enough to take the account.
    try {
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-paperclip-timestamp": timestamp,
          "x-paperclip-signature": `sha256=${signature}`,
        },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      });
      await response.body?.cancel();
      if (!response.ok) logger.error({ status: response.status }, "password reset delivery was refused");
    } catch (error) {
      logger.error({ reason: error instanceof Error ? error.name : "unknown" }, "password reset delivery failed");
    }
  };
}
