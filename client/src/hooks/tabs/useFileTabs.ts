import { useCallback, useEffect, useState } from "react";

interface FileTabsState {
  /** Directories currently expanded in the tree, persisted so reopening the
   * panel doesn't collapse everything. */
  expanded: string[];
  /** Last root confirmed by the relay (`/files/list`'s own `root` field) —
   * `null` until the first fetch resolves. Used by `syncRoot` to notice the
   * session's cwd changed since last time. */
  root: string | null;
  /** "Show dotfiles" in the pane's menu — per session, so it holds across
   * the session's tab and its file tabs (each mounts its own pane). */
  showHidden: boolean;
}

const STORAGE_KEY = "anywh:file-tabs";
const EMPTY_STATE: FileTabsState = { expanded: [], root: null, showHidden: false };

type FileTabsMap = Record<string, FileTabsState>;

function loadPersisted(): FileTabsMap {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    // Older versions also kept the pane's own open files and tree width here;
    // files open as tabs of their own now, so only the tree's state is kept.
    const parsed = JSON.parse(raw) as Record<string, Partial<FileTabsState>>;
    return Object.fromEntries(
      Object.entries(parsed).map(([id, entry]) => [
        id,
        { expanded: Array.isArray(entry.expanded) ? entry.expanded : [], root: typeof entry.root === "string" ? entry.root : null, showHidden: entry.showHidden === true },
      ]),
    );
  } catch {
    return {};
  }
}

/**
 * Content specific to the dock's `"files"` pane (see useSessionDock.ts) —
 * which tree folders are expanded, and the root they belong to, per session.
 * The files themselves open as tabs (`useTabs`' `file`). Deliberately separate from the
 * dock's own shell state, same split `useTerminalTabs` already does for the
 * terminal pane.
 */
export function useFileTabs() {
  const [state, setState] = useState<FileTabsMap>(loadPersisted);

  useEffect(() => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  }, [state]);

  const getTabs = useCallback((tabId: string): FileTabsState => state[tabId] ?? EMPTY_STATE, [state]);

  const toggleExpanded = useCallback((tabId: string, dirPath: string) => {
    setState((prev) => {
      const existing = prev[tabId] ?? EMPTY_STATE;
      const expanded = existing.expanded.includes(dirPath)
        ? existing.expanded.filter((path) => path !== dirPath)
        : [...existing.expanded, dirPath];
      return { ...prev, [tabId]: { ...existing, expanded } };
    });
  }, []);

  /** Ensures every dir in `dirPaths` is expanded, additively — unlike
   * `toggleExpanded`, never collapses one that's already open. Used when a
   * chat path click resolves an ancestor chain (`App.tsx`'s
   * `handleOpenFilePath`) and needs all of it visible at once, not just the
   * single folder a tree click would target. */
  const expandDirs = useCallback((tabId: string, dirPaths: string[]) => {
    setState((prev) => {
      const existing = prev[tabId] ?? EMPTY_STATE;
      const merged = Array.from(new Set([...existing.expanded, ...dirPaths]));
      if (merged.length === existing.expanded.length) return prev;
      return { ...prev, [tabId]: { ...existing, expanded: merged } };
    });
  }, []);

  /** Compares the just-fetched root against the persisted one — if the cwd
   * changed since last time (only possible before the
   * first turn locks it), everything tied to paths under the old root
   * (open tabs, active file, expanded folders) is stale and gets cleared;
   * `treeWidth` survives, it's not path-based. The very first call for a
   * tab (no persisted root yet) just records it — nothing to reset. */
  const syncRoot = useCallback((tabId: string, newRoot: string) => {
    setState((prev) => {
      const existing = prev[tabId] ?? EMPTY_STATE;
      if (existing.root === newRoot) return prev;
      if (existing.root === null) return { ...prev, [tabId]: { ...existing, root: newRoot } };
      return { ...prev, [tabId]: { ...EMPTY_STATE, root: newRoot, showHidden: existing.showHidden } };
    });
  }, []);

  const setShowHidden = useCallback((tabId: string, showHidden: boolean) => {
    setState((prev) => {
      const existing = prev[tabId] ?? EMPTY_STATE;
      if (existing.showHidden === showHidden) return prev;
      return { ...prev, [tabId]: { ...existing, showHidden } };
    });
  }, []);

  /** Called when the chat tab is closed/deleted — same cleanup as
   * `useTerminalTabs.removeSession`. */
  const removeSession = useCallback((tabId: string) => {
    setState((prev) => {
      if (!(tabId in prev)) return prev;
      const next = { ...prev };
      delete next[tabId];
      return next;
    });
  }, []);

  return {
    getTabs,
    toggleExpanded,
    expandDirs,
    syncRoot,
    setShowHidden,
    removeSession,
  };
}
