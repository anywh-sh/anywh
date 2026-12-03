import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { isFileTabDirty } from "@/lib/files/fileTabDirty";

interface DiscardCopy {
  discardTitle: string;
  discardBody: string;
  discard: string;
  cancel: string;
}

/** Whether closing `tabId` may go ahead: always for a tab with nothing
 * unsaved, after a native confirmation otherwise (never `window.confirm`,
 * which the Tauri webviews don't run reliably). */
export async function confirmCloseTab(tabId: string, name: string, copy: DiscardCopy): Promise<boolean> {
  if (!isFileTabDirty(tabId)) return true;
  return confirmDialog(copy.discardBody.replace("{name}", name), {
    title: copy.discardTitle,
    kind: "warning",
    okLabel: copy.discard,
    cancelLabel: copy.cancel,
  });
}
