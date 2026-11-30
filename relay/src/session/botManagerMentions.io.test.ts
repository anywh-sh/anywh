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
async function withMentions(run: (ctx: { manager: BotManager; store: BotStore; turns: Turn[] }) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "anywh-botmention-"));
  const store = new BotStore(join(dir, "p-bots.json"));
  store.put(bot);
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
    sessionStore: { getAgentId: () => "claude", listRoomMembers: () => [], getPendingChoice: () => undefined, getPendingApproval: () => undefined, getRoom: () => undefined, getTitle: (id: string) => (id === "sess-1" ? "Android gaps" : null) } as never,
    rooms: { agentState: () => undefined, stopAgent: () => Promise.resolve({ ok: true }) } as never,
    sessions: { getOrCreate: session, peek: session, renameTitle: () => true, deleteSession: () => true },
    profile: () => Promise.resolve({ id: "work", label: "Work" }),
    runtimes: () => ["claude"],
    hostConnected: () => true,
    now: () => Date.parse("2026-11-30T13:30:00Z"),
    setTimer: () => () => {},
    timezone: "America/Sao_Paulo",
  });
  try {
    await run({ manager, store, turns });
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
