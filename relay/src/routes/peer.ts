import type { ServerResponse } from "node:http";
import { readJsonBody } from "../protocol/httpBody.js";
import type { RouteHandler } from "./context.js";
import type { PeerHandoffRequest, PeerSessionReply, PeerTurnRequest } from "../session/peerSessions.js";

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value !== "";

function isTurn(value: unknown): value is PeerTurnRequest {
  if (!isRecord(value) || !isText(value.text) || !isText(value.label) || !isRecord(value.replyTo)) return false;
  return isText(value.replyTo.profileId) && isText(value.replyTo.botId) && isText(value.replyTo.sessionRef);
}

function isHandoff(value: unknown): value is PeerHandoffRequest {
  if (!isRecord(value) || !isText(value.brief) || !isText(value.profileLabel) || !isRecord(value.source)) return false;
  return isText(value.source.profileId) && isText(value.source.sessionId) && typeof value.source.title === "string";
}

function isReply(value: unknown): value is PeerSessionReply {
  return isRecord(value) && isText(value.sessionRef) && typeof value.title === "string" && typeof value.reply === "string" && (value.why === undefined || isText(value.why));
}

/**
 * What the other profiles' relays on this computer call, for a bot of theirs
 * to reach a session or a bot here (session/peerSessions.ts). Same trust as
 * every other route: the network's.
 *   GET  /peer/sessions                          the titled sessions
 *   GET  /peer/bots/:id                          `{ name }`, what the brief for the bot is written to
 *   GET  /peer/sessions/:id/transcript           `{ blocks }`, the conversation as text
 *   POST /peer/sessions/:id/turn                 `{ text, label, replyTo }` → 202; the end of the turn is posted back
 *   POST /peer/bots/:id/handoff                  `{ brief, profileLabel, source }` a task from a session
 *   POST /peer/bots/:id/session-reply            `{ sessionRef, title, why?, reply }` a session's answer
 */
export const handlePeerRoutes: RouteHandler = async (req, res, ctx) => {
  const path = req.url?.split("?")[0] ?? "";
  if (!path.startsWith("/peer/")) return false;
  const bots = ctx.botManager;
  const segments = path.slice("/peer/".length).split("/").map((segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return "";
    }
  });
  const [kind, id, action] = segments;
  if (segments.some((segment) => segment === "")) {
    send(res, 404, { error: "not found" });
    return true;
  }
  const body = async (): Promise<unknown> => {
    try {
      return await readJsonBody(req);
    } catch {
      return undefined;
    }
  };

  if (kind === "bots" && id !== undefined && action === undefined && req.method === "GET") {
    const found = bots.get(id);
    if (!found) send(res, 404, { error: "bot not found" });
    else send(res, 200, { name: found.name });
    return true;
  }
  if (kind === "sessions" && id === undefined && req.method === "GET") {
    send(res, 200, { sessions: bots.peerSessions() });
    return true;
  }
  if (kind === "sessions" && id !== undefined && action === "transcript" && req.method === "GET") {
    const blocks = await bots.peerBlocks(id);
    if (!blocks) send(res, 404, { error: "session not found" });
    else send(res, 200, { blocks });
    return true;
  }
  if (kind === "sessions" && id !== undefined && action === "turn" && req.method === "POST") {
    const input = await body();
    if (!isTurn(input)) {
      send(res, 400, { error: "invalid turn" });
      return true;
    }
    const accepted = bots.acceptPeerTurn(id, input);
    if (!accepted.ok) send(res, accepted.status, { error: accepted.error });
    else send(res, 202, { ok: true });
    return true;
  }
  if (kind === "bots" && id !== undefined && action === "handoff" && req.method === "POST") {
    const input = await body();
    if (!isHandoff(input)) {
      send(res, 400, { error: "invalid hand-off" });
      return true;
    }
    const received = bots.receiveRemoteHandoff(id, input);
    if (!received.ok) send(res, received.status, { error: received.error });
    else send(res, 200, { ok: true });
    return true;
  }
  if (kind === "bots" && id !== undefined && action === "session-reply" && req.method === "POST") {
    const input = await body();
    if (!isReply(input)) {
      send(res, 400, { error: "invalid reply" });
      return true;
    }
    const received = bots.receiveSessionReply(id, input);
    if (!received.ok) send(res, received.status, { error: received.error });
    else send(res, 200, { ok: true });
    return true;
  }
  send(res, 404, { error: "not found" });
  return true;
};
