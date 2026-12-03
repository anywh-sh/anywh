import { act } from "react";
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useFileTabs } from "@/hooks/tabs/useFileTabs";

const STORAGE_KEY = "anywh:file-tabs";

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe("useFileTabs — expanded directories", () => {
  it("toggleExpanded adds then removes a directory", () => {
    const { result } = renderHook(() => useFileTabs());
    act(() => result.current.toggleExpanded("t1", "/dir"));
    expect(result.current.getTabs("t1").expanded).toEqual(["/dir"]);
    act(() => result.current.toggleExpanded("t1", "/dir"));
    expect(result.current.getTabs("t1").expanded).toEqual([]);
  });

  it("expandDirs adds additively and never collapses an already-open directory", () => {
    const { result } = renderHook(() => useFileTabs());
    act(() => result.current.toggleExpanded("t1", "/a"));
    act(() => result.current.expandDirs("t1", ["/a", "/b", "/c"]));
    expect(new Set(result.current.getTabs("t1").expanded)).toEqual(new Set(["/a", "/b", "/c"]));
  });

  it("expandDirs with nothing new is a no-op on the stored value", () => {
    const { result } = renderHook(() => useFileTabs());
    act(() => result.current.expandDirs("t1", ["/a"]));
    const before = result.current.getTabs("t1");
    act(() => result.current.expandDirs("t1", ["/a"]));
    expect(result.current.getTabs("t1")).toBe(before);
  });
});

describe("useFileTabs — syncRoot", () => {
  it("starts empty for a session that was never touched", () => {
    const { result } = renderHook(() => useFileTabs());
    expect(result.current.getTabs("t1")).toEqual({ expanded: [], root: null, showHidden: false });
  });

  it("the first call just records the root without touching anything else", () => {
    const { result } = renderHook(() => useFileTabs());
    act(() => result.current.toggleExpanded("t1", "/repo/src"));
    act(() => result.current.syncRoot("t1", "/repo"));
    expect(result.current.getTabs("t1")).toEqual({ expanded: ["/repo/src"], root: "/repo", showHidden: false });
  });

  it("a matching root on a later call is a no-op", () => {
    const { result } = renderHook(() => useFileTabs());
    act(() => result.current.syncRoot("t1", "/repo"));
    const before = result.current.getTabs("t1");
    act(() => result.current.syncRoot("t1", "/repo"));
    expect(result.current.getTabs("t1")).toBe(before);
  });

  it("a changed root clears the expanded folders", () => {
    const { result } = renderHook(() => useFileTabs());
    act(() => result.current.syncRoot("t1", "/repo-a"));
    act(() => result.current.toggleExpanded("t1", "/repo-a/dir"));
    act(() => result.current.syncRoot("t1", "/repo-b"));
    expect(result.current.getTabs("t1")).toEqual({ expanded: [], root: "/repo-b", showHidden: false });
  });
});

describe("useFileTabs — persistence and removeSession", () => {
  it("persists state to storage on change", () => {
    const { result } = renderHook(() => useFileTabs());
    act(() => result.current.toggleExpanded("t1", "/dir"));
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY)!) as Record<string, { expanded: string[] }>;
    expect(stored.t1.expanded).toEqual(["/dir"]);
  });

  it("loads persisted state on mount, dropping what older versions kept for the pane's own file tabs", () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ t1: { open: [{ path: "/a.ts", pinned: true }], activePath: "/a.ts", expanded: ["/dir"], treeWidth: 180, root: "/repo" } }),
    );
    const { result } = renderHook(() => useFileTabs());
    expect(result.current.getTabs("t1")).toEqual({ expanded: ["/dir"], root: "/repo", showHidden: false });
  });

  it("removeSession drops the session's entry entirely", () => {
    const { result } = renderHook(() => useFileTabs());
    act(() => result.current.toggleExpanded("t1", "/dir"));
    act(() => result.current.removeSession("t1"));
    expect(result.current.getTabs("t1")).toEqual({ expanded: [], root: null, showHidden: false });
  });
});
