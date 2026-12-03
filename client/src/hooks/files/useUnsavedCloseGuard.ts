import { useEffect, useRef } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { hasDirtyFileTabs } from "@/lib/files/fileTabDirty";
import { isIOS } from "@/lib/platform/platform";

interface GuardCopy {
  title: string;
  body: string;
  discard: string;
  cancel: string;
}

/**
 * Quitting with unsaved edits in a file tab asks first, the way closing that
 * one tab does. Desktop only: iOS has no window to close and no file tabs.
 *
 * Each `onCloseRequested` listener closes the window on its own unless it
 * cancels, so this one only cancels while something is unsaved and finishes
 * the close itself once the person agrees. The close-time update install
 * (`installOnClose`) is a separate listener and does not wait for this one.
 */
export function useUnsavedCloseGuard(copy: GuardCopy): void {
  const copyRef = useRef(copy);
  copyRef.current = copy;

  useEffect(() => {
    if (isIOS()) return;
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    let window: ReturnType<typeof getCurrentWindow>;
    try {
      window = getCurrentWindow();
    } catch {
      // Outside a Tauri window (a plain browser, the test runner): nothing
      // to guard.
      return;
    }
    let confirmed = false;
    void window
      .onCloseRequested(async (event) => {
        if (confirmed || !hasDirtyFileTabs()) return;
        event.preventDefault();
        const { title, body, discard, cancel } = copyRef.current;
        const discardEdits = await confirmDialog(body, { title, kind: "warning", okLabel: discard, cancelLabel: cancel });
        if (!discardEdits) return;
        confirmed = true;
        await window.destroy();
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch((error: unknown) => {
        console.error("[anywh] failed to guard the window close for unsaved edits:", error);
      });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);
}
