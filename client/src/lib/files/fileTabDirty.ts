import { useSyncExternalStore } from "react";

// Which file tabs hold unsaved edits. Kept outside the tab state on purpose:
// the editor reports on every keystroke, and only the flip between clean and
// dirty should reach anything else (the tab strip's dot, the close guard) —
// never a re-render of `App` per character typed.

const dirtyTabs = new Set<string>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function setFileTabDirty(tabId: string, dirty: boolean): void {
  if (dirtyTabs.has(tabId) === dirty) return;
  if (dirty) dirtyTabs.add(tabId);
  else dirtyTabs.delete(tabId);
  emit();
}

export function isFileTabDirty(tabId: string): boolean {
  return dirtyTabs.has(tabId);
}

export function hasDirtyFileTabs(): boolean {
  return dirtyTabs.size > 0;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useFileTabDirty(tabId: string): boolean {
  return useSyncExternalStore(subscribe, () => dirtyTabs.has(tabId));
}
