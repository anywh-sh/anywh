import { describe, expect, it } from "vitest";
import type { Tab, TabsState } from "@/hooks/tabs/useTabs";
import { fileTabIdsOf, findFileTab, isFileTabId, newFileTabId, openFileTabInState, pinFileTabInState, renameFileTabInState } from "@/hooks/tabs/fileTabsState";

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

/** The id of the tab showing `path` of `sessionId` in `s`. */
function idOf(s: TabsState, path: string, sessionId = "s1"): string {
  const tab = findFileTab(s, sessionId, path);
  if (!tab) throw new Error(`no tab for ${path}`);
  return tab.id;
}

const open = (s: TabsState, originTabId: string, path: string, pinned = false, sessionId = "s1") =>
  openFileTabInState(s, { originTabId, profileId: "p", sessionId, path, pinned });

describe("file tab ids", () => {
  it("never look like a session id, and each tab gets its own", () => {
    expect(isFileTabId(newFileTabId())).toBe(true);
    expect(isFileTabId("s1")).toBe(false);
    expect(newFileTabId()).not.toBe(newFileTabId());
  });
});

describe("openFileTabInState", () => {
  it("opens the file right after the session it came from, in the session's group, and activates it", () => {
    const next = open(state([["s1", "s2"], ["s3"]]), "s1", "/repo/a.ts");
    const id = idOf(next, "/repo/a.ts");
    expect(next.groups[0].tabIds).toEqual(["s1", id, "s2"]);
    expect(next.groups[0].activeTabId).toBe(id);
    expect(next.focusedGroupId).toBe("g0");
    // The session itself is still a tab — the file is a new one, not a split.
    expect(next.groups).toHaveLength(2);
    const tab = next.tabs.find((t) => t.id === id);
    expect(tab?.title).toBe("a.ts");
    expect(tab?.file).toMatchObject({ sessionId: "s1", path: "/repo/a.ts", preview: true });
  });

  it("follows the origin into another group", () => {
    const next = open(state([["s1"], ["s2"]]), "s2", "/repo/a.ts", false, "s2");
    expect(next.groups[1].tabIds).toEqual(["s2", idOf(next, "/repo/a.ts", "s2")]);
    expect(next.focusedGroupId).toBe("g1");
  });

  it("a second single click replaces the preview in place instead of adding a tab", () => {
    let s = open(state([["s1", "s2"]]), "s1", "/repo/a.ts");
    s = { ...s, groups: s.groups.map((g) => ({ ...g, activeTabId: "s1" })) };
    const previewId = idOf(s, "/repo/a.ts");
    const firstView = findFileTab(s, "s1", "/repo/a.ts")?.file?.view;
    s = open(s, "s1", "/repo/b.ts");
    // Same tab (no remount of its panel), now on the other file, with a new
    // view so the editor under it starts over.
    expect(s.groups[0].tabIds).toEqual(["s1", previewId, "s2"]);
    expect(idOf(s, "/repo/b.ts")).toBe(previewId);
    expect(s.groups[0].activeTabId).toBe(previewId);
    expect(findFileTab(s, "s1", "/repo/a.ts")).toBeUndefined();
    expect(findFileTab(s, "s1", "/repo/b.ts")?.file?.view).not.toBe(firstView);
  });

  it("a pinned tab is never the one a single click replaces", () => {
    let s = open(state([["s1"]]), "s1", "/repo/a.ts", true);
    s = open(s, "s1", "/repo/b.ts");
    expect(s.groups[0].tabIds).toEqual(["s1", idOf(s, "/repo/b.ts"), idOf(s, "/repo/a.ts")]);
  });

  it("only replaces a preview of the same session", () => {
    let s = open(state([["s1", "s2"]]), "s1", "/repo/a.ts", false, "s1");
    s = open(s, "s2", "/other/b.ts", false, "s2");
    expect(s.tabs.filter((t) => t.file)).toHaveLength(2);
  });

  it("an already open file is activated, not duplicated — and a double click pins it", () => {
    let s = open(state([["s1", "s2"]]), "s1", "/repo/a.ts");
    s = { ...s, groups: s.groups.map((g) => ({ ...g, activeTabId: "s2" })) };
    s = open(s, "s2", "/repo/a.ts", true, "s1");
    const id = idOf(s, "/repo/a.ts");
    expect(s.groups[0].tabIds.filter((t) => t === id)).toHaveLength(1);
    expect(s.groups[0].activeTabId).toBe(id);
    expect(s.tabs.find((t) => t.id === id)?.file?.preview).toBe(false);
  });

  it("opening from a file tab's own tree places the new file after it", () => {
    let s = open(state([["s1", "s2"]]), "s1", "/repo/a.ts", true);
    s = open(s, idOf(s, "/repo/a.ts"), "/repo/b.ts", true);
    expect(s.groups[0].tabIds).toEqual(["s1", idOf(s, "/repo/a.ts"), idOf(s, "/repo/b.ts"), "s2"]);
  });
});

describe("pin, lookup and rename", () => {
  it("pinning turns a preview into a kept tab", () => {
    const s = open(state([["s1"]]), "s1", "/repo/a.ts");
    const id = idOf(s, "/repo/a.ts");
    expect(pinFileTabInState(s, id).tabs.find((t) => t.id === id)?.file?.preview).toBe(false);
  });

  it("finds a session's file tabs, optionally only under a folder", () => {
    let s = open(state([["s1", "s2"]]), "s1", "/repo/src/a.ts", true);
    s = open(s, "s1", "/repo/readme.md", true);
    s = open(s, "s2", "/repo/src/a.ts", true, "s2");
    expect(fileTabIdsOf(s, "s1").sort()).toEqual([idOf(s, "/repo/readme.md"), idOf(s, "/repo/src/a.ts")].sort());
    expect(fileTabIdsOf(s, "s1", "/repo/src")).toEqual([idOf(s, "/repo/src/a.ts")]);
    expect(fileTabIdsOf(s, "s1", "/repo/src/a.ts")).toEqual([idOf(s, "/repo/src/a.ts")]);
    expect(fileTabIdsOf(s, "s1", "/repo/sr")).toEqual([]);
  });

  it("a renamed file keeps its tab — same id, so the editor under it stays mounted — under the new path", () => {
    const s = open(state([["s1"]]), "s1", "/repo/a.ts", true);
    const id = idOf(s, "/repo/a.ts");
    const viewBefore = findFileTab(s, "s1", "/repo/a.ts")?.file?.view;
    const next = renameFileTabInState(s, "s1", "/repo/a.ts", "/repo/b.ts");
    expect(next.groups[0].tabIds).toEqual(["s1", id]);
    expect(next.groups[0].activeTabId).toBe(id);
    const tab = next.tabs.find((t) => t.id === id);
    expect(tab?.title).toBe("b.ts");
    expect(tab?.file?.path).toBe("/repo/b.ts");
    // A rename is the same document: the editor under it is kept.
    expect(viewBefore).toBeDefined();
    expect(tab?.file?.view).toBe(viewBefore);
    // A new file created at the old path later is a tab of its own.
    const reopened = open(next, "s1", "/repo/a.ts", true);
    expect(idOf(reopened, "/repo/a.ts")).not.toBe(id);
  });
});
