import { describe, expect, it } from "vitest";
import type { Tab, TabsState } from "@/hooks/tabs/useTabs";
import { fileTabId, fileTabIdsOf, isFileTabId, openFileTabInState, pinFileTabInState, renameFileTabInState } from "@/hooks/tabs/fileTabsState";

function sessionTab(id: string): Tab {
  return { id, profileId: "p", title: id, hasUnreadCompletion: false, isRunning: false, hasBackgroundJob: false, isNew: false };
}

function state(groups: string[][], tabs: Tab[] = groups.flat().map(sessionTab)): TabsState {
  return {
    tabs,
    groups: groups.map((tabIds, index) => ({ id: `g${String(index)}`, tabIds, activeTabId: tabIds[0] ?? null, size: 1 / groups.length })),
    focusedGroupId: "g0",
  };
}

const open = (s: TabsState, originTabId: string, path: string, pinned = false, sessionId = "s1") =>
  openFileTabInState(s, { originTabId, profileId: "p", sessionId, path, pinned });

describe("file tab ids", () => {
  it("never look like a session id and are stable per session + path", () => {
    expect(isFileTabId(fileTabId("s1", "/repo/a.ts"))).toBe(true);
    expect(isFileTabId("s1")).toBe(false);
    expect(fileTabId("s1", "/repo/a.ts")).toBe(fileTabId("s1", "/repo/a.ts"));
    expect(fileTabId("s1", "/repo/a.ts")).not.toBe(fileTabId("s2", "/repo/a.ts"));
  });
});

describe("openFileTabInState", () => {
  it("opens the file right after the session it came from, in the session's group, and activates it", () => {
    const next = open(state([["s1", "s2"], ["s3"]]), "s1", "/repo/a.ts");
    const id = fileTabId("s1", "/repo/a.ts");
    expect(next.groups[0].tabIds).toEqual(["s1", id, "s2"]);
    expect(next.groups[0].activeTabId).toBe(id);
    expect(next.focusedGroupId).toBe("g0");
    // The session itself is still a tab — the file is a new one, not a split.
    expect(next.groups).toHaveLength(2);
    const tab = next.tabs.find((t) => t.id === id);
    expect(tab?.title).toBe("a.ts");
    expect(tab?.file).toEqual({ sessionId: "s1", path: "/repo/a.ts", preview: true });
  });

  it("follows the origin into another group", () => {
    const next = open(state([["s1"], ["s2"]]), "s2", "/repo/a.ts", false, "s2");
    expect(next.groups[1].tabIds).toEqual(["s2", fileTabId("s2", "/repo/a.ts")]);
    expect(next.focusedGroupId).toBe("g1");
  });

  it("a second single click replaces the preview in place instead of adding a tab", () => {
    let s = open(state([["s1", "s2"]]), "s1", "/repo/a.ts");
    s = { ...s, groups: s.groups.map((g) => ({ ...g, activeTabId: "s1" })) };
    s = open(s, "s1", "/repo/b.ts");
    expect(s.groups[0].tabIds).toEqual(["s1", fileTabId("s1", "/repo/b.ts"), "s2"]);
    expect(s.tabs.some((t) => t.id === fileTabId("s1", "/repo/a.ts"))).toBe(false);
  });

  it("a pinned tab is never the one a single click replaces", () => {
    let s = open(state([["s1"]]), "s1", "/repo/a.ts", true);
    s = open(s, "s1", "/repo/b.ts");
    expect(s.groups[0].tabIds).toEqual(["s1", fileTabId("s1", "/repo/b.ts"), fileTabId("s1", "/repo/a.ts")]);
  });

  it("only replaces a preview of the same session", () => {
    let s = open(state([["s1", "s2"]]), "s1", "/repo/a.ts", false, "s1");
    s = open(s, "s2", "/other/b.ts", false, "s2");
    expect(s.tabs.filter((t) => t.file)).toHaveLength(2);
  });

  it("an already open file is activated, not duplicated — and a double click pins it", () => {
    let s = open(state([["s1", "s2"]]), "s1", "/repo/a.ts");
    s = { ...s, groups: s.groups.map((g) => ({ ...g, activeTabId: "s2" })) };
    s = open(s, "s2", "/repo/a.ts", true);
    const id = fileTabId("s1", "/repo/a.ts");
    expect(s.groups[0].tabIds.filter((t) => t === id)).toHaveLength(1);
    expect(s.groups[0].activeTabId).toBe(id);
    expect(s.tabs.find((t) => t.id === id)?.file?.preview).toBe(false);
  });

  it("opening from a file tab's own tree places the new file after it", () => {
    let s = open(state([["s1", "s2"]]), "s1", "/repo/a.ts", true);
    s = open(s, fileTabId("s1", "/repo/a.ts"), "/repo/b.ts", true);
    expect(s.groups[0].tabIds).toEqual(["s1", fileTabId("s1", "/repo/a.ts"), fileTabId("s1", "/repo/b.ts"), "s2"]);
  });
});

describe("pin, lookup and rename", () => {
  it("pinning turns a preview into a kept tab", () => {
    const s = open(state([["s1"]]), "s1", "/repo/a.ts");
    const id = fileTabId("s1", "/repo/a.ts");
    expect(pinFileTabInState(s, id).tabs.find((t) => t.id === id)?.file?.preview).toBe(false);
  });

  it("finds a session's file tabs, optionally only under a folder", () => {
    let s = open(state([["s1", "s2"]]), "s1", "/repo/src/a.ts", true);
    s = open(s, "s1", "/repo/readme.md", true);
    s = open(s, "s2", "/repo/src/a.ts", true, "s2");
    expect(fileTabIdsOf(s, "s1").sort()).toEqual([fileTabId("s1", "/repo/readme.md"), fileTabId("s1", "/repo/src/a.ts")].sort());
    expect(fileTabIdsOf(s, "s1", "/repo/src")).toEqual([fileTabId("s1", "/repo/src/a.ts")]);
    expect(fileTabIdsOf(s, "s1", "/repo/src/a.ts")).toEqual([fileTabId("s1", "/repo/src/a.ts")]);
    expect(fileTabIdsOf(s, "s1", "/repo/sr")).toEqual([]);
  });

  it("a renamed file keeps its tab, position and activation under the new id", () => {
    const s = open(state([["s1"]]), "s1", "/repo/a.ts", true);
    const next = renameFileTabInState(s, "s1", "/repo/a.ts", "/repo/b.ts");
    const newId = fileTabId("s1", "/repo/b.ts");
    expect(next.groups[0].tabIds).toEqual(["s1", newId]);
    expect(next.groups[0].activeTabId).toBe(newId);
    expect(next.tabs.find((t) => t.id === newId)?.title).toBe("b.ts");
  });
});
