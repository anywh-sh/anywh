import { basename } from "node:path";
import { parseCliVersion, type AgentDetection } from "../runtimes/detection.js";
import { runAgentLogout } from "../runtimes/login/agentLogout.js";
import { AuthNotProbableError, probeRuntimeAuth } from "../runtimes/probes/runtimeAuth.js";
import type { AgentRuntimeDef } from "../runtimes/types.js";
import { afterAccountChange } from "./accountChange.js";
import type { RouteHandler } from "./context.js";

/** One agent as the onboarding's "your agents" screen shows it. Unlike
 * `/host-info`'s `agents`, a CLI that isn't installed is listed too — the
 * screen offers its install link — and each installed one says whether it
 * is logged in. Display names stay in the client's dictionary. */
export interface AgentCatalogEntry {
  readonly id: string;
  /** The binary's file name, never a full path: the relay's own path layout
   * is nothing a client needs to see. */
  readonly bin: string;
  readonly installed: boolean;
  readonly version: string | null;
  /** `null` when nothing was measured: the CLI isn't installed, it only
   * reports auth from inside a session, or the probe failed or timed out.
   * `false` is a measured answer and nothing else: a client blocks sending
   * on it, so a probe that couldn't answer (a CLI that crashed, a machine
   * too busy to reply in time) must never read as a lost login. */
  readonly loggedIn: boolean | null;
  /** Who and what plan the CLI says is signed in, when it names either
   * (`AuthStatus.account`/`plan`); `null` otherwise. */
  readonly account: string | null;
  readonly plan: string | null;
  /** Whether the relay can sign this agent in itself (`/agent-login`).
   * Which flow it runs is the socket's business, not the catalog's: the
   * app never shows a command to type. */
  readonly signIn: boolean;
  /** Whether the relay can sign this agent out (`auth.logout`). */
  readonly signOut: boolean;
  readonly installUrl: string | null;
  /** A fuller reference beside `installUrl`, for a CLI whose setup page
   * leaves out commands a person may need (`identity.install.docsUrl`). */
  readonly docsUrl: string | null;
}

/** What the auth probe said for one installed agent. */
export type AuthOutcome =
  | { readonly kind: "status"; readonly loggedIn: boolean; readonly account?: string; readonly plan?: string }
  | { readonly kind: "failed" }
  | { readonly kind: "unprobable" };

/** Pure: one def, its detection and (when installed) its auth outcome, in
 * the shape the endpoint answers with. */
export function catalogEntry(def: AgentRuntimeDef, detection: AgentDetection, auth: AuthOutcome | undefined): AgentCatalogEntry {
  const bin = basename(def.identity.bin);
  const loggedIn = detection.installed && auth?.kind === "status" ? auth.loggedIn : null;
  return {
    id: def.identity.id,
    bin,
    installed: detection.installed,
    version: (detection.installed && parseCliVersion(detection.version)) || null,
    loggedIn,
    account: (loggedIn && auth?.kind === "status" && auth.account) || null,
    plan: (loggedIn && auth?.kind === "status" && auth.plan) || null,
    signIn: def.auth.login !== undefined,
    signOut: def.auth.logout !== undefined,
    installUrl: def.identity.install?.url ?? null,
    docsUrl: def.identity.install?.docsUrl ?? null,
  };
}

function probeAuthOutcome(def: AgentRuntimeDef, homeOverride: string | undefined): Promise<AuthOutcome> {
  return probeRuntimeAuth(def, homeOverride).then(
    (status): AuthOutcome => ({
      kind: "status",
      loggedIn: status.loggedIn,
      ...(status.account ? { account: status.account } : {}),
      ...(status.plan ? { plan: status.plan } : {}),
    }),
    (error: unknown): AuthOutcome => {
      if (error instanceof AuthNotProbableError) return { kind: "unprobable" };
      console.warn(`[relay] ${def.identity.id} auth probe failed:`, (error as Error).message);
      return { kind: "failed" };
    },
  );
}

const LOGOUT_PATH = /^\/control\/agents\/([^/]+)\/logout$/;

export const handleAgentCatalogRoutes: RouteHandler = async (req, res, ctx) => {
  const logout = req.method === "POST" ? LOGOUT_PATH.exec(req.url?.split("?")[0] ?? "") : null;
  if (logout) {
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Access-Control-Allow-Origin", "*");
    const runtimeId = decodeURIComponent(logout[1]);
    const def = ctx.registry.get(runtimeId);
    if (!def) {
      res.writeHead(404);
      res.end(JSON.stringify({ error: `unknown runtime "${runtimeId}"` }));
      return true;
    }
    if (!def.auth.logout) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: `runtime "${runtimeId}" has no sign-out` }));
      return true;
    }
    try {
      const result = await runAgentLogout(def, ctx.homeOverride);
      if (!result.ok) {
        console.warn(`[relay] ${runtimeId} logout failed: ${result.detail ?? "no detail"}`);
        res.writeHead(502);
        res.end(JSON.stringify({ error: "logout failed", ...(result.detail ? { detail: result.detail } : {}) }));
        return true;
      }
    } catch (error) {
      console.error(`[relay] ${runtimeId} logout could not run:`, (error as Error).message);
      res.writeHead(502);
      res.end(JSON.stringify({ error: "logout failed" }));
      return true;
    }
    console.log(`[relay] ${runtimeId} signed out`);
    afterAccountChange(runtimeId, ctx);
    // Answered as soon as the CLI's own logout succeeded: the caller re-reads
    // the catalog anyway, and a second auth probe here only spends the time
    // the client is willing to wait.
    res.end(JSON.stringify({ loggedIn: false }));
    return true;
  }

  if (req.method !== "GET" || req.url?.split("?")[0] !== "/control/agents") return false;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Access-Control-Allow-Origin", "*");

  // No cache on purpose: the screen's "check again" exists for a CLI
  // installed or logged in a moment ago. The refresh also republishes
  // `/host-info`'s list, so an agent installed after boot shows up in the
  // new-session picker without restarting the relay.
  const detections = await ctx.refreshAgents();
  const entries = await Promise.all(
    detections.map(async (detection) => {
      const def = ctx.registry.get(detection.id);
      if (!def) return undefined;
      const auth = detection.installed ? await probeAuthOutcome(def, ctx.homeOverride) : undefined;
      return catalogEntry(def, detection, auth);
    }),
  );
  res.end(JSON.stringify({ agents: entries.filter((entry) => entry !== undefined) }));
  return true;
};
