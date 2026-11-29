import {
  authHeaders,
  resolveConnection,
} from "@/lib/profiles/connectionResolver";
import type { Profile } from "@/lib/profiles/profiles";
import { getHostInfo } from "@/lib/relay/filesClient";

/**
 * Client for `GET /control/agents`: what the "Your agents" onboarding
 * screen shows, one entry per agent the relay knows how to drive. The relay
 * redoes the detection on every call (it is the only place that knows how
 * to spot a CLI or its login, so the app never duplicates that), which is
 * also why the screen offers a single "check again": the second call is
 * as fresh as the first.
 */

export interface AgentInfo {
  id: string;
  /** Basename of the CLI binary, as the reader would type it. */
  bin: string;
  installed: boolean;
  version: string | null;
  /** `null` = not installed, the agent has no login the relay can probe, or
   * the probe couldn't answer (a failed or timed-out check). Only `false` is
   * a measured "no login". */
  loggedIn: boolean | null;
  /** Who and on which plan, as the CLI names them; `null` when signed out,
   * when it names neither, or from a relay older than the fields. */
  account: string | null;
  plan: string | null;
  /** Whether the relay can sign this agent in (`/agent-login`). */
  signIn: boolean;
  /** Whether the relay can sign this agent out (`POST …/logout`). */
  signOut: boolean;
  installUrl: string | null;
  /** A fuller install reference, for a CLI whose setup page leaves out the
   * commands; `null` from a relay that doesn't send it. */
  docsUrl: string | null;
}

export type AgentCardState = "checking" | "ready" | "noLogin" | "missing";

export interface AgentsCatalog {
  agents: AgentInfo[];
  /** `false` when an older relay answered through `/host-info`: only the
   * installed agents are known, with no login state and no "missing" cards. */
  full: boolean;
}

export function agentCardState(agent: AgentInfo): AgentCardState {
  if (!agent.installed) return "missing";
  return agent.loggedIn === false ? "noLogin" : "ready";
}

/** An agent the reader can start with: installed, signed in or not. */
export function isSelectable(agent: AgentInfo): boolean {
  return agent.installed;
}

/** The agent to mark when the screen opens: the first one that is ready, or
 * else the first installed one (a missing login does not block starting). */
export function preselectedAgent(
  agents: readonly AgentInfo[],
): AgentInfo | null {
  return (
    agents.find((a) => agentCardState(a) === "ready") ??
    agents.find(isSelectable) ??
    null
  );
}

function isAgentInfo(value: unknown): value is AgentInfo {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.id === "string" && typeof v.installed === "boolean";
}

function normalize(raw: AgentInfo): AgentInfo {
  return {
    id: raw.id,
    bin: typeof raw.bin === "string" ? raw.bin : raw.id,
    installed: raw.installed,
    version: typeof raw.version === "string" ? raw.version : null,
    loggedIn: typeof raw.loggedIn === "boolean" ? raw.loggedIn : null,
    account: typeof raw.account === "string" ? raw.account : null,
    plan: typeof raw.plan === "string" ? raw.plan : null,
    signIn: raw.signIn === true,
    signOut: raw.signOut === true,
    installUrl: typeof raw.installUrl === "string" ? raw.installUrl : null,
    docsUrl: typeof raw.docsUrl === "string" ? raw.docsUrl : null,
  };
}

/** How long the agents step waits on a relay before saying it couldn't
 * get an answer. Detection is bounded on the relay (a few seconds per
 * CLI), and a request that arrives during a refresh waits for one more,
 * so an answer can take twice that; past this the machine is unreachable,
 * not slow. */
export const AGENTS_TIMEOUT_MS = 20_000;

/** `promise`, or a rejection once `ms` have passed — for the calls that have
 * no signal of their own to abort. */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${String(ms)} ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

/** Asks `profile`'s relay which agents it has. An older relay has no such
 * route and falls back to `/host-info`, which lists the installed agents
 * only. That older relay answers the unknown route with a 426 that carries
 * no CORS header, so from the app's webview (a different origin) the fetch
 * itself rejects rather than resolving with that status: a rejection is
 * tried against `/host-info` too, and only if that fails as well does the
 * original error stand. A 404 or 426 that does reach us (same origin, or a
 * relay that sets the header) takes the same path. */
export async function fetchAgentsCatalog(profile: Profile): Promise<AgentsCatalog> {
  const { host, port, token } = await resolveConnection(profile);
  let response: Response;
  try {
    response = await fetch(`http://${host}:${String(port)}/control/agents`, {
      headers: authHeaders(token),
      signal: AbortSignal.timeout(AGENTS_TIMEOUT_MS),
    });
  } catch (err) {
    try {
      return await fromHostInfo(profile);
    } catch {
      throw err;
    }
  }
  if (response.status === 404 || response.status === 426) return fromHostInfo(profile);
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
  const body = (await response.json()) as { agents?: unknown };
  if (!Array.isArray(body.agents)) throw new Error("malformed /control/agents response");
  return { agents: body.agents.filter(isAgentInfo).map(normalize), full: true };
}

async function fromHostInfo(profile: Profile): Promise<AgentsCatalog> {
  const info = await getHostInfo(profile);
  const agents = (info.agents ?? []).map((a): AgentInfo => ({
    id: a.id,
    bin: a.id,
    installed: true,
    version: a.version ?? null,
    loggedIn: null,
    account: null,
    plan: null,
    signIn: false,
    signOut: false,
    installUrl: null,
    docsUrl: null,
  }));
  return { agents, full: false };
}

/** Signs `agentId` out on `profile`'s machine with the agent's own logout.
 * Resolves with whether the agent still reads as signed in (`null`: could
 * not tell); rejects when the relay couldn't sign it out. */
export async function signOutAgent(profile: Profile, agentId: string): Promise<boolean | null> {
  const { host, port, token } = await resolveConnection(profile);
  const response = await fetch(`http://${host}:${String(port)}/control/agents/${encodeURIComponent(agentId)}/logout`, {
    method: "POST",
    headers: authHeaders(token),
    signal: AbortSignal.timeout(AGENTS_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
  const body = (await response.json()) as { loggedIn?: unknown };
  return typeof body.loggedIn === "boolean" ? body.loggedIn : null;
}
