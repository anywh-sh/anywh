// Reaching the other profiles' relays on this computer. Each profile is a
// relay of its own; a bot on one reads and writes the sessions of another
// through that relay's `/peer/*` routes (routes/peer.ts). Same trust as the
// rest of the relay's HTTP: the network's, and only the profiles in this
// machine's registry are ever called.
import type { SessionNoAnswer } from "./botSessions.js";

/** A profile of this machine, as the registry lists it. */
export interface PeerProfile {
  id: string;
  label: string;
  host: string;
  port: number;
  running: boolean;
}

export interface PeerSessionRow {
  id: string;
  title: string;
  lastActiveAt: number;
}

/** What the relay that owns the session tells the bot's relay once the
 * session's turn ends. */
export interface PeerSessionReply {
  /** `profileId/sessionId`: which send this answers. */
  sessionRef: string;
  title: string;
  why?: SessionNoAnswer;
  reply: string;
}

export interface PeerTurnRequest {
  text: string;
  label: string;
  replyTo: { profileId: string; botId: string; sessionRef: string };
}

export interface PeerHandoffRequest {
  brief: string;
  profileLabel: string;
  source: { profileId: string; sessionId: string; title: string };
}

export type PeerResult<T> = { ok: true; value: T } | { ok: false; error: string };

const TIMEOUT_MS = 8000;

export class PeerSessions {
  constructor(
    private readonly profiles: () => Promise<readonly PeerProfile[]>,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /** The other running profiles. */
  async others(ownId: string | undefined): Promise<PeerProfile[]> {
    return (await this.profiles()).filter((profile) => profile.id !== ownId);
  }

  private async call<T>(profileId: string, method: "GET" | "POST", path: string, body?: unknown): Promise<PeerResult<T>> {
    const profile = (await this.profiles()).find((each) => each.id === profileId);
    if (!profile) return { ok: false, error: `There is no profile "${profileId}" on this computer.` };
    if (!profile.running) return { ok: false, error: `Profile "${profile.label}" is not running.` };
    try {
      const response = await this.fetchImpl(`http://${profile.host}:${profile.port}${path}`, {
        method,
        ...(body !== undefined ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const text = await response.text();
      const parsed: unknown = text === "" ? {} : JSON.parse(text);
      if (!response.ok) {
        const error = typeof parsed === "object" && parsed !== null && typeof (parsed as { error?: unknown }).error === "string" ? (parsed as { error: string }).error : `HTTP ${response.status}`;
        return { ok: false, error };
      }
      return { ok: true, value: parsed as T };
    } catch {
      return { ok: false, error: `Profile "${profile.label}" did not answer.` };
    }
  }

  /** A bot's name on another profile, which the brief for it is written to. */
  async botName(profileId: string, botId: string): Promise<PeerResult<string>> {
    const result = await this.call<{ name?: unknown }>(profileId, "GET", `/peer/bots/${encodeURIComponent(botId)}`);
    if (!result.ok) return result;
    const name = result.value.name;
    return typeof name === "string" ? { ok: true, value: name } : { ok: false, error: "that bot was not found" };
  }

  async list(profileId: string): Promise<PeerResult<PeerSessionRow[]>> {
    const result = await this.call<{ sessions: PeerSessionRow[] }>(profileId, "GET", "/peer/sessions");
    return result.ok ? { ok: true, value: result.value.sessions } : result;
  }

  async blocks(profileId: string, sessionId: string): Promise<PeerResult<string[]>> {
    const result = await this.call<{ blocks: string[] }>(profileId, "GET", `/peer/sessions/${encodeURIComponent(sessionId)}/transcript`);
    return result.ok ? { ok: true, value: result.value.blocks } : result;
  }

  sendTurn(profileId: string, sessionId: string, request: PeerTurnRequest): Promise<PeerResult<unknown>> {
    return this.call(profileId, "POST", `/peer/sessions/${encodeURIComponent(sessionId)}/turn`, request);
  }

  handoff(profileId: string, botId: string, request: PeerHandoffRequest): Promise<PeerResult<unknown>> {
    return this.call(profileId, "POST", `/peer/bots/${encodeURIComponent(botId)}/handoff`, request);
  }

  reply(profileId: string, botId: string, reply: PeerSessionReply): Promise<PeerResult<unknown>> {
    return this.call(profileId, "POST", `/peer/bots/${encodeURIComponent(botId)}/session-reply`, reply);
  }
}
