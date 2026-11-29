import { test } from "node:test";
import assert from "node:assert/strict";
import { claudeRuntimeDef } from "../runtimes/defs/claude/index.js";
import { codexRuntimeDef } from "../runtimes/defs/codex.js";
import type { AgentDetection } from "../runtimes/detection.js";
import type { AgentRuntimeDef } from "../runtimes/types.js";
import { catalogEntry } from "./agentCatalog.js";

function detection(def: AgentRuntimeDef, installed: boolean, version?: string): AgentDetection {
  return { id: def.identity.id, installed, version, capabilities: def.capabilities };
}

test("catalogEntry: an installed, logged-in agent carries its parsed version, sign-in support and install link", () => {
  assert.deepEqual(catalogEntry(codexRuntimeDef, detection(codexRuntimeDef, true, "codex-cli 0.154.0"), { kind: "status", loggedIn: true }), {
    id: "codex",
    bin: "codex",
    installed: true,
    version: "0.154.0",
    loggedIn: true,
    account: null,
    plan: null,
    signIn: true,
    signOut: true,
    installUrl: "https://developers.openai.com/codex/cli",
    docsUrl: "https://github.com/openai/codex",
  });
});

test("catalogEntry: the binary is named by its file name, never its full path", () => {
  const def = { ...claudeRuntimeDef, identity: { ...claudeRuntimeDef.identity, bin: "/home/someone/.local/bin/claude" } };
  const entry = catalogEntry(def, detection(def, true, "2.1.303 (Claude Code)"), { kind: "status", loggedIn: false });
  assert.equal(entry.bin, "claude");
  assert.equal(entry.signIn, true);
  assert.equal(entry.loggedIn, false);
});

test("catalogEntry: a missing agent has no version and no login state, but keeps its install link", () => {
  const entry = catalogEntry(codexRuntimeDef, detection(codexRuntimeDef, false), undefined);
  assert.equal(entry.installed, false);
  assert.equal(entry.version, null);
  assert.equal(entry.loggedIn, null);
  assert.equal(entry.installUrl, "https://developers.openai.com/codex/cli");
});

test("catalogEntry: a probe that couldn't answer is unknown, never a lost login", () => {
  // `false` makes a client block sending, so only a measured answer may say
  // it: a CLI that crashed or a probe that timed out on a busy machine is
  // "couldn't check", the same as an agent that can't be probed at all.
  const installed = detection(codexRuntimeDef, true, "codex-cli 0.154.0");
  assert.equal(catalogEntry(codexRuntimeDef, installed, { kind: "failed" }).loggedIn, null);
  assert.equal(catalogEntry(codexRuntimeDef, installed, { kind: "unprobable" }).loggedIn, null);
  assert.equal(catalogEntry(codexRuntimeDef, installed, { kind: "status", loggedIn: false }).loggedIn, false);
});

test("catalogEntry: a failed probe carries no account or plan", () => {
  const installed = detection(claudeRuntimeDef, true, "2.1.323 (Claude Code)");
  const entry = catalogEntry(claudeRuntimeDef, installed, { kind: "failed" });
  assert.equal(entry.account, null);
  assert.equal(entry.plan, null);
});

test("catalogEntry: a version line with nothing version-shaped is null, and a def without links answers null", () => {
  const bare: AgentRuntimeDef = { ...codexRuntimeDef, identity: { ...codexRuntimeDef.identity, install: undefined }, auth: { kind: "none" } };
  const entry = catalogEntry(bare, detection(bare, true, "dev build"), { kind: "status", loggedIn: true });
  assert.equal(entry.version, null);
  assert.equal(entry.signIn, false);
  assert.equal(entry.signOut, false);
  assert.equal(entry.installUrl, null);
  assert.equal(entry.docsUrl, null);
});

test("catalogEntry: a signed-in agent carries the account and plan its CLI names; a signed-out one carries neither", () => {
  const installed = detection(claudeRuntimeDef, true, "2.1.323 (Claude Code)");
  const signedIn = catalogEntry(claudeRuntimeDef, installed, { kind: "status", loggedIn: true, account: "me@example.com", plan: "max" });
  assert.equal(signedIn.account, "me@example.com");
  assert.equal(signedIn.plan, "max");
  const signedOut = catalogEntry(claudeRuntimeDef, installed, { kind: "status", loggedIn: false, account: "stale@example.com" });
  assert.equal(signedOut.account, null);
  assert.equal(signedOut.plan, null);
});
