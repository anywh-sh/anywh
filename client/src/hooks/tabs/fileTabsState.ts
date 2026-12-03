import type { Tab, TabGroup, TabsState } from "@/hooks/tabs/useTabs";

// A file opened from a session's tree is a tab of its own, next to the
// session it came from — not a pane inside that session's dock. These are
// the pure state transitions behind it, kept out of `useTabs` so they can be
// tested without React.

const FILE_TAB_PREFIX = "file:";

/** A file tab's id is its own, not derived from the path: a rename keeps the
 * tab — and the editor mounted under it, with any unsaved edit — because
 * panels are keyed by tab id. The prefix keeps it from ever being mistaken
 * for a session id (which is what every other tab id is). A file is found by
 * `findFileTab` (session + path), never by computing an id. */
export function newFileTabId(): string {
  return `${FILE_TAB_PREFIX}${crypto.randomUUID()}`;
}

export function findFileTab(state: TabsState, sessionId: string, path: string): Tab | undefined {
  return state.tabs.find((tab) => tab.file?.sessionId === sessionId && tab.file.path === path);
}

export function isFileTabId(tabId: string): boolean {
  return tabId.startsWith(FILE_TAB_PREFIX);
}

export function fileName(path: string): string {
  return path.split("/").pop() || path;
}

export interface OpenFileTabRequest {
  /** The tab whose tree was clicked — a session, a room, or another file
   * tab of the same session. The file opens right after it, in its group. */
  originTabId: string;
  profileId: string;
  sessionId: string;
  path: string;
  /** A double click (or a chat path): the tab stays. A single click opens
   * the group's one preview tab of this session, replaced by the next. */
  pinned: boolean;
}

function newFileTab(request: OpenFileTabRequest): Tab {
  return {
    id: newFileTabId(),
    profileId: request.profileId,
    title: fileName(request.path),
    hasUnreadCompletion: false,
    isRunning: false,
    hasBackgroundJob: false,
    isNew: false,
    file: { sessionId: request.sessionId, path: request.path, preview: !request.pinned, view: crypto.randomUUID() },
  };
}

function activate(groups: TabGroup[], groupId: string, tabId: string): TabGroup[] {
  return groups.map((group) => (group.id === groupId ? { ...group, activeTabId: tabId } : group));
}

export function openFileTabInState(state: TabsState, request: OpenFileTabRequest): TabsState {
  const existing = findFileTab(state, request.sessionId, request.path);
  const existingGroup = existing && state.groups.find((group) => group.tabIds.includes(existing.id));
  if (existing && existingGroup) {
    const id = existing.id;
    const tabs = request.pinned ? pinInTabs(state.tabs, id) : state.tabs;
    return { ...state, tabs, groups: activate(state.groups, existingGroup.id, id), focusedGroupId: existingGroup.id };
  }

  const targetGroup =
    state.groups.find((group) => group.tabIds.includes(request.originTabId)) ??
    state.groups.find((group) => group.id === state.focusedGroupId) ??
    state.groups[0];
  const tab = newFileTab(request);
  const id = tab.id;

  if (!request.pinned) {
    const previewId = targetGroup.tabIds.find((tabId) => {
      const candidate = state.tabs.find((t) => t.id === tabId);
      return candidate?.file?.preview === true && candidate.file.sessionId === request.sessionId;
    });
    if (previewId !== undefined) {
      // The preview tab itself stays — same id, so its panel and side panel
      // are not remounted (no flash of the tree) — and shows the new file
      // under a new `view`, so the editor starts over.
      return {
        ...state,
        tabs: state.tabs.map((t) => (t.id === previewId ? { ...tab, id: previewId } : t)),
        groups: state.groups.map((group) => (group.id === targetGroup.id ? { ...group, activeTabId: previewId } : group)),
        focusedGroupId: targetGroup.id,
      };
    }
  }

  const originIndex = targetGroup.tabIds.indexOf(request.originTabId);
  const insertAt = originIndex === -1 ? targetGroup.tabIds.length : originIndex + 1;
  return {
    ...state,
    tabs: [...state.tabs, tab],
    groups: state.groups.map((group) =>
      group.id === targetGroup.id ? { ...group, tabIds: [...group.tabIds.slice(0, insertAt), id, ...group.tabIds.slice(insertAt)], activeTabId: id } : group,
    ),
    focusedGroupId: targetGroup.id,
  };
}

function pinInTabs(tabs: Tab[], tabId: string): Tab[] {
  return tabs.map((tab) => (tab.id === tabId && tab.file?.preview ? { ...tab, file: { ...tab.file, preview: false } } : tab));
}

/** A preview tab becomes a kept one: double click on it, or its first edit
 * — a tab with unsaved work must never be the one the next click replaces. */
export function pinFileTabInState(state: TabsState, tabId: string): TabsState {
  const tab = state.tabs.find((t) => t.id === tabId);
  if (!tab?.file?.preview) return state;
  return { ...state, tabs: pinInTabs(state.tabs, tabId) };
}

/** Ids of the file tabs a change to `sessionId`'s files touches: every file
 * of the session (`under` omitted), or only those at or below `under`. */
export function fileTabIdsOf(state: TabsState, sessionId: string, under?: string): string[] {
  const prefix = under === undefined ? null : under.endsWith("/") ? under : `${under}/`;
  return state.tabs
    .filter((tab) => tab.file?.sessionId === sessionId && (prefix === null || tab.file.path === under || tab.file.path.startsWith(prefix)))
    .map((tab) => tab.id);
}

/** A file renamed from the tree keeps its tab — same id, so the editor under
 * it (and any unsaved edit) stays mounted — under its new path. */
export function renameFileTabInState(state: TabsState, sessionId: string, oldPath: string, newPath: string): TabsState {
  const tab = findFileTab(state, sessionId, oldPath);
  if (!tab?.file || findFileTab(state, sessionId, newPath)) return state;
  const file = tab.file;
  return { ...state, tabs: state.tabs.map((t) => (t.id === tab.id ? { ...t, title: fileName(newPath), file: { ...file, path: newPath } } : t)) };
}
