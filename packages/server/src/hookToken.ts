import { randomBytes, timingSafeEqual } from "node:crypto";

/**
 * A secret made fresh each time the server starts. The git HTTP route hands
 * it to the repo hooks it runs (GITLAW_HOOK_TOKEN), and the post-receive
 * hook sends it back to /hook-notify, which ignores any notification that
 * doesn't carry it. Anyone can reach that endpoint, so without this they
 * could open or close PRs, or claim to have pushed a branch as someone else.
 */
export const HOOK_TOKEN = randomBytes(32).toString("hex");

export function isHookToken(value: unknown): boolean {
  if (typeof value !== "string" || value.length !== HOOK_TOKEN.length) return false;
  return timingSafeEqual(Buffer.from(value), Buffer.from(HOOK_TOKEN));
}
