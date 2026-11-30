import { test } from "node:test";
import assert from "node:assert/strict";
import { botTurnKind } from "../protocol/botTurns.js";
import type { SessionAccessGrant } from "./bot.js";
import { accessDecisionLabel, accessDecisionText, accessLevelOf, mentionBriefText, pendingRequest, sessionHandoffText, useAccess, withGrant, withoutSession } from "./botSessions.js";

const ref = { profileId: "work", sessionId: "s1" };
const grant = (level: "read" | "control", extra: Partial<SessionAccessGrant> = {}): SessionAccessGrant => ({ ...ref, level, at: 1, ...extra });

test("control covers read, read does not cover control", () => {
  assert.equal(useAccess([grant("control")], ref, "read").allowed, true);
  assert.equal(useAccess([grant("read")], ref, "control").allowed, false);
  assert.equal(useAccess([], ref, "read").allowed, false);
  assert.equal(accessLevelOf([grant("read"), grant("control")], ref), "control");
  assert.equal(accessLevelOf([grant("read")], { profileId: "home", sessionId: "s1" }), "none", "the profile is part of the session's identity");
});

test("a single-use grant is spent by its call, a lasting one is tried first and kept", () => {
  const once = useAccess([grant("read", { once: true })], ref, "read");
  assert.equal(once.allowed, true);
  assert.deepEqual(once.grants, []);
  const both = useAccess([grant("read", { once: true }), grant("read")], ref, "read");
  assert.equal(both.grants.length, 2, "the lasting grant answers, the single-use one stays for later");
});

test("a lasting grant replaces what it covers; single-use ones do not replace lasting ones", () => {
  assert.deepEqual(withGrant([grant("read")], grant("control", { at: 2 })), [grant("control", { at: 2 })]);
  assert.equal(withGrant([grant("control")], grant("read", { at: 2, once: true })).length, 2);
  assert.deepEqual(withoutSession([grant("read"), { ...grant("read"), sessionId: "s2" }], ref), [{ ...grant("read"), sessionId: "s2" }]);
});

test("one request is kept per session and level", () => {
  const request = { id: "r1", ...ref, title: "T", level: "read" as const, at: 1 };
  assert.equal(pendingRequest([request], ref, "read"), request);
  assert.equal(pendingRequest([request], ref, "control"), undefined);
});

test("the relay's access and mention turns read back with their labels", () => {
  assert.deepEqual(botTurnKind(accessDecisionText("always", "read", "Android gaps")), { kind: "bot_note", label: accessDecisionLabel("always", "read", "Android gaps") });
  assert.equal(accessDecisionLabel("once", "control", "T"), "access:once:control:T");
  assert.deepEqual(botTurnKind(accessDecisionText("deny", "control", 'Say "hi"')), { kind: "bot_note", label: 'access:denied:control:Say "hi"' });
  assert.deepEqual(botTurnKind(mentionBriefText("Rev", "go")), { kind: "bot_note", label: "mention:Rev" });
  assert.deepEqual(botTurnKind(sessionHandoffText({ title: "T", profileLabel: "Work" }, 2, "T", "brief")), { kind: "bot_note", label: "session_handoff:2:T" });
});
