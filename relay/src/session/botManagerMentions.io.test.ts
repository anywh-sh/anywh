import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { botTurnKind } from "../protocol/botTurns.js";
import type { BotRecord } from "./bot.js";
import { BotManager, type BotSession } from "./botManager.js";
import { BotStore } from "./botStore.js";
import type { BotTurnOutcome } from "./sharedSession.js";

interface Turn {
  roomId: string;
  text: string;
  label: string;
  settle: (outcome: BotTurnOutcome) => void;
}

const bot: BotRecord = {
  id: "rev",
  name: "Reviewer",
  mascot: { character: "bip", tone: "sand" },
  roomId: "room-rev",
  paused: false,
  firstRun: false,
  createdAt: 1,
  nextTaskN: 1,
  tasks: [],
  schedules: [],
};

/** One bot on a real bots file; every relay turn is kept for the test. */
async function withMentions(run: (ctx: { manager: BotManager; store: BotStore; turns: Turn[]; advance: (ms: number) => void }) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "anywh-botmention-"));
  const store = new BotStore(join(dir, "p-bots.json"));
  store.put(bot);
  const turns: Turn[] = [];
  let clock = Date.parse("2026-11-30T13:30:00Z");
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
    sessionStore: { getAgentId: () => "claude", listRoomMembers: () => [], getPendingChoice: () => undefined, getPendingApproval: () => undefined, getRoom: () => undefined, getTitle: (id: string) => (id === "sess-1" ? "Android gaps" : null) } as never,
    rooms: { agentState: () => undefined, stopAgent: () => Promise.resolve({ ok: true }) } as never,
    sessions: {
      getOrCreate: session,
      peek: session,
      renameTitle: () => true,
      deleteSession: () => true,
      listTitled: () => [
        { id: "sess-1", title: "Android gaps", lastActiveAt: 20 },
        { id: "other", title: "Release notes", lastActiveAt: 10 },
        { id: "dup-a", title: "Same", lastActiveAt: 5 },
        { id: "dup-b", title: "same", lastActiveAt: 4 },
      ],
      readEvents: (id: string) =>
        Promise.resolve(
          id === "gone"
            ? undefined
            : ([
                { type: "user_message", text: "hello" },
                { type: "text", text: "hi there" },
                { type: "tool_started", name: "Read", kind: "read", input: {} },
                { type: "user_message", text: "[anywh-bot] x", synthetic: "bot_note" },
              ] as never),
        ),
    },
    profile: () => Promise.resolve({ id: "work", label: "Work" }),
    runtimes: () => ["claude"],
    hostConnected: () => true,
    now: () => clock,
    setTimer: () => () => {},
    timezone: "America/Sao_Paulo",
  });
  try {
    await run({ manager, store, turns, advance: (ms) => (clock += ms) });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const target = { profileId: "work", botId: "rev" };

test("a mention asks the session's own agent for the brief; its reply becomes a task on the bot", async () => {
  await withMentions(async ({ manager, store, turns }) => {
    const result = await manager.mentionFromSession({ sessionId: "sess-1", text: "review the Android gaps", target });
    assert.equal(result.ok, true);
    assert.equal(turns.length, 1);
    assert.equal(turns[0].roomId, "sess-1", "the brief is written in the session itself");
    assert.deepEqual(botTurnKind(turns[0].text), { kind: "bot_note", label: "mention:Reviewer" });
    assert.match(turns[0].text, /review the Android gaps/);

    turns[0].settle({ silenced: false, failed: false, reply: "Review gaps A and B in client/src/x.ts." });
    assert.equal(turns.length, 2);
    assert.equal(turns[1].roomId, "room-rev");
    assert.deepEqual(botTurnKind(turns[1].text), { kind: "bot_note", label: "session_handoff:1:Android gaps" });
    const task = store.get("rev")!.tasks[0];
    assert.equal(task.title, "Android gaps");
    assert.equal(task.status, "planned");
    assert.deepEqual(task.from, { session: { profileId: "work", sessionId: "sess-1", title: "Android gaps" } });
    assert.equal(task.notes[0].text, "Review gaps A and B in client/src/x.ts.");
  });
});

test("a brief that fails, is stopped or comes back empty sends nothing and tells the session", async () => {
  for (const outcome of [{ silenced: false, failed: true }, { silenced: false, failed: false, stopped: true, reply: "x" }, { silenced: false, failed: false, reply: "  " }] as BotTurnOutcome[]) {
    await withMentions(async ({ manager, store, turns }) => {
      await manager.mentionFromSession({ sessionId: "sess-1", text: "do it", target });
      turns[0].settle(outcome);
      assert.equal(store.get("rev")!.tasks.length, 0);
      assert.equal(turns.length, 2);
      assert.equal(turns[1].roomId, "sess-1");
      assert.deepEqual(botTurnKind(turns[1].text), { kind: "bot_note", label: "mention_failed:Reviewer" });
    });
  }
});

test("a mention of a missing, paused or other-profile bot is refused before any turn", async () => {
  await withMentions(async ({ manager, store, turns }) => {
    assert.equal((await manager.mentionFromSession({ sessionId: "sess-1", text: "x", target: { profileId: "work", botId: "nope" } })).ok, false);
    assert.equal((await manager.mentionFromSession({ sessionId: "sess-1", text: "x", target: { profileId: "home", botId: "rev" } })).ok, false);
    assert.equal((await manager.mentionFromSession({ sessionId: "sess-1", text: "   ", target })).ok, false);
    store.update("rev", (current) => ({ ...current, paused: true }));
    assert.equal((await manager.mentionFromSession({ sessionId: "sess-1", text: "x", target })).ok, false);
    assert.equal(turns.length, 0);
  });
});

test("a mention lets the bot read that session, and nothing else", async () => {
  await withMentions(async ({ manager, store, turns }) => {
    await manager.mentionFromSession({ sessionId: "sess-1", text: "do it", target });
    turns[0].settle({ silenced: false, failed: false, reply: "brief" });
    const bot = store.get("rev")!;
    assert.equal(manager.gateSession(bot, { profileId: "work", sessionId: "sess-1", title: "Android gaps" }, "read"), undefined);
    assert.equal(manager.gateSession(store.get("rev")!, { profileId: "work", sessionId: "sess-1", title: "Android gaps" }, "control")?.isError, true, "control is asked for, and the call did not do what it names");
    assert.equal(store.get("rev")!.accessRequests?.length, 1);
  });
});

test("access: a request waits for the person, a decision reaches the bot as a turn, once is spent by one call, revoking cuts it", async () => {
  await withMentions(({ manager, store, turns }) => {
    const other = { profileId: "work", sessionId: "other", title: "Other" };
    const asked = manager.gateSession(store.get("rev")!, other, "read");
    assert.match(asked!.text, /Access requested/);
    assert.equal(manager.gateSession(store.get("rev")!, other, "read")!.text, asked!.text);
    const requests = store.get("rev")!.accessRequests!;
    assert.equal(requests.length, 1, "asking again does not stack a second request");

    assert.equal(manager.decideAccess("rev", requests[0].id, "once").ok, true);
    assert.equal(store.get("rev")!.accessRequests!.length, 0);
    assert.equal(turns.at(-1)!.roomId, "room-rev");
    assert.deepEqual(botTurnKind(turns.at(-1)!.text), { kind: "bot_note", label: "access:once:read:Other" });
    assert.equal(manager.gateSession(store.get("rev")!, other, "read"), undefined, "the one call goes through");
    assert.match(manager.gateSession(store.get("rev")!, other, "read")!.text, /Access requested/, "and the next asks again");

    const again = store.get("rev")!.accessRequests![0];
    manager.decideAccess("rev", again.id, "always");
    assert.equal(manager.gateSession(store.get("rev")!, other, "read"), undefined);
    assert.equal(manager.gateSession(store.get("rev")!, other, "read"), undefined, "always lasts");
    manager.revokeAccess("rev", "work", "other");
    assert.match(manager.gateSession(store.get("rev")!, other, "read")!.text, /Access requested/);

    const last = store.get("rev")!.accessRequests![0];
    manager.decideAccess("rev", last.id, "deny");
    assert.deepEqual(botTurnKind(turns.at(-1)!.text), { kind: "bot_note", label: "access:denied:read:Other" });
    assert.equal(store.get("rev")!.sessionAccess?.length ?? 0, 0);
    assert.equal(manager.decideAccess("rev", "nope", "always").ok, false);
    return Promise.resolve();
  });
});

const ref = (id: string): string => `work/${id}`;

test("session_list shows titles for free, with the access the bot holds", async () => {
  await withMentions(async ({ manager, store, turns }) => {
    await manager.mentionFromSession({ sessionId: "sess-1", text: "go", target });
    turns[0].settle({ silenced: false, failed: false, reply: "brief" });
    const listed = JSON.parse((await manager.callTool("room-rev", "session_list", {}))!.text) as { sessions: { ref: string; title: string; access: string }[] };
    assert.deepEqual(listed.sessions.slice(0, 2).map((row) => [row.ref, row.access]), [[ref("sess-1"), "read"], [ref("other"), "none"]]);
    const filtered = JSON.parse((await manager.callTool("room-rev", "session_list", { query: "RELEASE" }))!.text) as { sessions: unknown[] };
    assert.equal(filtered.sessions.length, 1);
    assert.equal(store.get("rev")!.accessRequests, undefined, "listing never asks for consent");
  });
});

test("session_read asks the first time, then reads the person's words, the agent's and one line per tool, not the relay's own turns", async () => {
  await withMentions(async ({ manager, store }) => {
    const first = await manager.callTool("room-rev", "session_read", { session: "Release notes" });
    assert.match(first!.text, /Access requested/);
    manager.decideAccess("rev", store.get("rev")!.accessRequests![0].id, "once");
    const read = await manager.callTool("room-rev", "session_read", { session: ref("other") });
    assert.equal(read!.isError, false);
    assert.match(read!.text, /\[person\] hello\n\n\[agent\] hi there\n\n\[tool: Read\]$/);
    assert.doesNotMatch(read!.text, /anywh-bot/);
    assert.match((await manager.callTool("room-rev", "session_read", { session: ref("other") }))!.text, /Access requested/, "once was spent");
    assert.equal((await manager.callTool("room-rev", "session_read", { session: "Same" }))!.isError, true, "an ambiguous title is refused");
    assert.equal((await manager.callTool("room-rev", "session_read", { session: "Nothing" }))!.isError, true);
  });
});

test("session_send needs control, runs a turn in the target and brings the reply back; one open send per session; failure says why", async () => {
  await withMentions(async ({ manager, store, turns }) => {
    assert.match((await manager.callTool("room-rev", "session_send", { session: "Release notes", message: "ship it" }))!.text, /Access requested/);
    const request = store.get("rev")!.accessRequests![0];
    assert.equal(request.level, "control");
    manager.decideAccess("rev", request.id, "always");
    turns.length = 0;

    const sent = await manager.callTool("room-rev", "session_send", { session: "Release notes", message: "ship it" });
    assert.equal(sent!.isError, false);
    assert.equal(turns.length, 1);
    assert.equal(turns[0].roomId, "other");
    assert.deepEqual(botTurnKind(turns[0].text), { kind: "bot_note", label: "bot_send:Reviewer" });
    assert.match(turns[0].text, /ship it/);
    assert.equal((await manager.callTool("room-rev", "session_send", { session: "Release notes", message: "again" }))!.isError, true);

    turns[0].settle({ silenced: false, failed: false, reply: "Done, v1 shipped." });
    assert.equal(turns[1].roomId, "room-rev");
    assert.deepEqual(botTurnKind(turns[1].text), { kind: "bot_note", label: "session_reply:Release notes" });
    assert.match(turns[1].text, /<session_reply>\nDone, v1 shipped\.\n<\/session_reply>/);

    await manager.callTool("room-rev", "session_send", { session: "Release notes", message: "and now" });
    turns.at(-1)!.settle({ silenced: false, failed: true });
    assert.deepEqual(botTurnKind(turns.at(-1)!.text), { kind: "bot_note", label: "session_noanswer:Release notes" });
  });
});

test("a send whose reply never came frees its session after ten minutes, not before", async () => {
  await withMentions(async ({ manager, store, advance }) => {
    await manager.callTool("room-rev", "session_send", { session: "Release notes", message: "ship it" });
    manager.decideAccess("rev", store.get("rev")!.accessRequests![0].id, "always");
    assert.equal((await manager.callTool("room-rev", "session_send", { session: "Release notes", message: "ship it" }))!.isError, false);
    advance(9 * 60_000);
    assert.equal((await manager.callTool("room-rev", "session_send", { session: "Release notes", message: "again" }))!.isError, true);
    advance(2 * 60_000);
    assert.equal((await manager.callTool("room-rev", "session_send", { session: "Release notes", message: "again" }))!.isError, false);
  });
});

test("a single-use control approval is not spent by a send that is refused", async () => {
  await withMentions(async ({ manager, store }) => {
    await manager.callTool("room-rev", "session_send", { session: "Release notes", message: "first" });
    manager.decideAccess("rev", store.get("rev")!.accessRequests![0].id, "always");
    await manager.callTool("room-rev", "session_send", { session: "Release notes", message: "first" });
    // Open send now; a lasting grant is not what is under test, so swap it for a single-use one.
    store.update("rev", (bot) => ({ ...bot, sessionAccess: [{ profileId: "work", sessionId: "other", level: "control", at: 1, once: true }] }));
    const refused = await manager.callTool("room-rev", "session_send", { session: "Release notes", message: "second" });
    assert.match(refused!.text, /wait for its reply/);
    assert.equal(store.get("rev")!.sessionAccess?.length, 1, "the approval is still there");
  });
});
