import type { Tab, TabGroup, TabsState } from "@/hooks/tabs/useTabs";

// A file opened from a session's tree is a tab of its own, next to the
// session it came from — not a pane inside that session's dock. These are
// the pure state transitions behind it, kept out of `useTabs` so they can be
// tested without React.

const FILE_TAB_PREFIX = "file:";

/** Deterministic, so opening the same file of the same session again lands
 * on the tab already open. The prefix keeps it from ever being mistaken for
 * a session id (which is what every other tab id is). */
export function fileTabId(sessionId: string, path: string): string {
  return `${FILE_TAB_PREFIX}${sessionId}:${path}`;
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
    id: fileTabId(request.sessionId, request.path),
    profileId: request.profileId,
    title: fileName(request.path),
    hasUnreadCompletion: false,
    isRunning: false,
    hasBackgroundJob: false,
    isNew: false,
    file: { sessionId: request.sessionId, path: request.path, preview: !request.pinned },
  };
}

function activate(groups: TabGroup[], groupId: string, tabId: string): TabGroup[] {
  return groups.map((group) => (group.id === groupId ? { ...group, activeTabId: tabId } : group));
}

export function openFileTabInState(state: TabsState, request: OpenFileTabRequest): TabsState {
  const id = fileTabId(request.sessionId, request.path);

  const existingGroup = state.groups.find((group) => group.tabIds.includes(id));
  if (existingGroup) {
    const tabs = request.pinned ? pinInTabs(state.tabs, id) : state.tabs;
    return { ...state, tabs, groups: activate(state.groups, existingGroup.id, id), focusedGroupId: existingGroup.id };
  }

  const targetGroup =
    state.groups.find((group) => group.tabIds.includes(request.originTabId)) ??
    state.groups.find((group) => group.id === state.focusedGroupId) ??
    state.groups[0];
  const tab = newFileTab(request);

  if (!request.pinned) {
    const previewId = targetGroup.tabIds.find((tabId) => {
      const candidate = state.tabs.find((t) => t.id === tabId);
      return candidate?.file?.preview === true && candidate.file.sessionId === request.sessionId;
    });
    if (previewId !== undefined) {
      return {
        ...state,
        tabs: state.tabs.map((t) => (t.id === previewId ? tab : t)),
        groups: state.groups.map((group) =>
          group.id === targetGroup.id ? { ...group, tabIds: group.tabIds.map((tabId) => (tabId === previewId ? id : tabId)), activeTabId: id } : group,
        ),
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

/** A file renamed from the tree keeps its tab, under its new path and id. */
export function renameFileTabInState(state: TabsState, sessionId: string, oldPath: string, newPath: string): TabsState {
  const oldId = fileTabId(sessionId, oldPath);
  const newId = fileTabId(sessionId, newPath);
  if (!state.tabs.some((tab) => tab.id === oldId) || state.tabs.some((tab) => tab.id === newId)) return state;
  return {
    ...state,
    tabs: state.tabs.map((tab) =>
      tab.id === oldId && tab.file ? { ...tab, id: newId, title: fileName(newPath), file: { ...tab.file, path: newPath } } : tab,
    ),
    groups: state.groups.map((group) => ({
      ...group,
      tabIds: group.tabIds.map((id) => (id === oldId ? newId : id)),
      activeTabId: group.activeTabId === oldId ? newId : group.activeTabId,
    })),
  };
}
