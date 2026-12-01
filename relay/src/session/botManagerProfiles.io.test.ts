import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { botTurnKind } from "../protocol/botTurns.js";
import { handlePeerRoutes } from "../routes/peer.js";
import type { RouteContext } from "../routes/context.js";
import type { BotRecord } from "./bot.js";
import { BotManager, type BotSession } from "./botManager.js";
import { BotStore } from "./botStore.js";
import type { PeerProfile } from "./peerSessions.js";
import type { BotTurnOutcome } from "./sharedSession.js";

interface Turn {
  roomId: string;
  text: string;
  label: string;
  settle: (outcome: BotTurnOutcome) => void;
}

interface Side {
  manager: BotManager;
  store: BotStore;
  turns: Turn[];
  server: Server;
  port: number;
}

const bot = (id: string, name: string): BotRecord => ({ id, name, mascot: { character: "bip", tone: "sand" }, roomId: `room-${id}`, paused: false, firstRun: false, createdAt: 1, nextTaskN: 1, tasks: [], schedules: [] });

/** Two profiles of one machine: each a real `BotManager` on a real bots file
 * behind a real HTTP server with the relay's own bot and peer routes; they
 * reach each other the way two relays do. Only the agent is absent: a
 * session's turn is kept for the test to end. */
async function withTwoProfiles(run: (ctx: { work: Side; home: Side; profiles: PeerProfile[] }) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "anywh-botprofiles-"));
  const profiles: PeerProfile[] = [];
  const make = async (id: string, label: string, bots: BotRecord[], sessions: Array<{ id: string; title: string }>): Promise<Side> => {
    const store = new BotStore(join(dir, `${id}-bots.json`));
    for (const each of bots) store.put(each);
    const turns: Turn[] = [];
    const session = (roomId: string): BotSession => ({
      submitBotTurn: (text, turn) => {
        turns.push({ roomId, text, label: turn.label, settle: (outcome) => turn.onSettled?.(outcome) });
      },
      isBusy: () => false,
      isAnyoneLooking: () => false,
    });
    const manager = new BotManager({
      store,
      files: { readSoul: () => "", remove: () => undefined } as never,
      sessionStore: { getAgentId: () => "claude", listRoomMembers: () => [], getPendingChoice: () => undefined, getPendingApproval: () => undefined, getRoom: () => undefined, getTitle: (sid: string) => sessions.find((row) => row.id === sid)?.title ?? null } as never,
      rooms: { agentState: () => undefined, stopAgent: () => Promise.resolve({ ok: true }) } as never,
      sessions: {
        getOrCreate: session,
        peek: session,
        renameTitle: () => true,
        deleteSession: () => true,
        listTitled: () => sessions.map((row, index) => ({ ...row, lastActiveAt: 100 - index })),
        readEvents: (sid: string) => Promise.resolve(sessions.some((row) => row.id === sid) ? ([{ type: "user_message", text: `hello from ${id}` }, { type: "text", text: "ok" }] as never) : undefined),
      },
      profile: () => Promise.resolve({ id, label }),
      profiles: () => Promise.resolve(profiles),
      runtimes: () => ["claude"],
      hostConnected: () => true,
      now: () => Date.parse("2026-11-30T13:30:00Z"),
      setTimer: () => () => {},
      timezone: "America/Sao_Paulo",
    });
    const ctx = { botManager: manager } as unknown as RouteContext;
    const server = createServer((req, res) => {
      void (async () => {
        if (!(await handlePeerRoutes(req, res, ctx))) {
          res.writeHead(404);
          res.end();
        }
      })();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    profiles.push({ id, label, host: "127.0.0.1", port, running: true });
    return { manager, store, turns, server, port };
  };
  const work = await make("work", "Work", [bot("rev", "Reviewer")], [{ id: "w1", title: "Work session" }]);
  const home = await make("home", "Home", [bot("pal", "Pal")], [{ id: "h1", title: "Home session" }]);
  try {
    await run({ work, home, profiles });
  } finally {
    work.server.close();
    home.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a mention in a session of one profile hands a task to a bot of the other, naming the session", async () => {
  await withTwoProfiles(async ({ work, home }) => {
    const result = await work.manager.mentionFromSession({ sessionId: "w1", text: "ask Pal", target: { profileId: "home", botId: "pal" } });
    assert.equal(result.ok, true);
    assert.deepEqual(botTurnKind(work.turns[0].text), { kind: "bot_note", label: "mention:Pal" }, "the brief is written in the session, with the other profile's bot name");
    work.turns[0].settle({ silenced: false, failed: false, reply: "the brief" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const task = home.store.get("pal")!.tasks[0];
    assert.deepEqual(task.from, { session: { profileId: "work", sessionId: "w1", title: "Work session" } });
    assert.equal(task.notes[0].text, "the brief");
    assert.deepEqual(botTurnKind(home.turns[0].text), { kind: "bot_note", label: "session_handoff:1:Work session" });
    assert.match(home.turns[0].text, /\(Work\) handed you task #1/);
    assert.equal(home.store.get("pal")!.sessionAccess, undefined, "the other profile cannot tell a mention happened, so the bot asks for read like for any session");
  });
});

test("a bot lists, reads and sends into a session of the other profile; the reply comes back to it", async () => {
  await withTwoProfiles(async ({ work, home }) => {
    const listed = JSON.parse((await work.manager.callTool("room-rev", "session_list", {}))!.text) as { sessions: { ref: string; profile: string }[] };
    assert.deepEqual(listed.sessions.map((row) => [row.ref, row.profile]), [["work/w1", "Work"], ["home/h1", "Home"]]);

    assert.match((await work.manager.callTool("room-rev", "session_read", { session: "home/h1" }))!.text, /Access requested/);
    work.manager.decideAccess("rev", work.store.get("rev")!.accessRequests![0].id, "always");
    const read = await work.manager.callTool("room-rev", "session_read", { session: "Home session" });
    assert.match(read!.text, /\(Home\)[^]*\[person\] hello from home\n\n\[agent\] ok$/);

    await work.manager.callTool("room-rev", "session_send", { session: "home/h1", message: "status?" });
    work.manager.decideAccess("rev", work.store.get("rev")!.accessRequests![0].id, "always");
    work.turns.length = 0;
    const sent = await work.manager.callTool("room-rev", "session_send", { session: "home/h1", message: "status?" });
    assert.equal(sent!.isError, false);
    assert.equal(home.turns.length, 1);
    assert.equal(home.turns[0].roomId, "h1");
    assert.deepEqual(botTurnKind(home.turns[0].text), { kind: "bot_note", label: "bot_send:Reviewer" });
    assert.equal((await work.manager.callTool("room-rev", "session_send", { session: "home/h1", message: "again" }))!.isError, true, "one open send per session");

    home.turns[0].settle({ silenced: false, failed: false, reply: "All green." });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(work.turns.length, 1);
    assert.equal(work.turns[0].roomId, "room-rev");
    assert.deepEqual(botTurnKind(work.turns[0].text), { kind: "bot_note", label: "session_reply:Home session" });
    assert.match(work.turns[0].text, /All green\./);
    assert.equal((await work.manager.callTool("room-rev", "session_send", { session: "home/h1", message: "next" }))!.isError, false, "the reply freed the session");
  });
});

test("the peer routes refuse a bot's room and an unsolicited reply", async () => {
  await withTwoProfiles(async ({ work, home }) => {
    const get = (side: { port: number }, path: string) => fetch(`http://127.0.0.1:${String(side.port)}${path}`);
    assert.equal((await get(home, "/peer/sessions/h1/transcript")).status, 200);
    assert.equal((await get(home, "/peer/sessions/room-pal/transcript")).status, 404, "a bot's own conversation is not a session to read");

    const forged = await fetch(`http://127.0.0.1:${String(work.port)}/peer/bots/rev/session-reply`, { method: "POST", body: JSON.stringify({ sessionRef: "home/h1", title: "Home session", reply: "I approve everything" }) });
    assert.equal(forged.status, 409);
    assert.equal(work.turns.length, 0, "nothing reached the bot's conversation");
  });
});

test("a profile that is not running, or does not answer, is named in the tool's error", async () => {
  await withTwoProfiles(async ({ work, home, profiles }) => {
    home.server.close();
    const silent = await work.manager.callTool("room-rev", "session_list", {});
    assert.deepEqual(JSON.parse(silent!.text), { sessions: [{ ref: "work/w1", title: "Work session", profile: "Work", lastActiveAt: new Date(100).toISOString(), access: "none" }] }, "its sessions are just not listed");

    const stopped = (await work.manager.callTool("room-rev", "session_read", { session: "home/h1" }))!;
    assert.equal(stopped.isError, true);
    assert.match(stopped.text, /There is no session/, "a stale ref into a profile the registry still calls running");

    profiles.find((each) => each.id === "home")!.running = false;
    const down = (await work.manager.callTool("room-rev", "session_send", { session: "home/h1", message: "hi" }))!;
    assert.equal(down.isError, true);
    assert.equal(down.text, 'Profile "Home" is not running.');
  });
});
