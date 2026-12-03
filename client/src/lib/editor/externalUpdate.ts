import { presentableDiff } from "@codemirror/merge";

// How the editor takes in a file an agent rewrote on disk: as a set of
// precise edits, not by replacing the whole document. Only the changed
// ranges move, so CodeMirror keeps the viewport anchored to the line the
// person is reading, keeps the cursor, and can highlight what changed.

/** Above this, diffing two versions costs more than it is worth on the UI
 * thread: the update falls back to replacing the document, with no
 * highlight. */
export const MAX_DIFF_CHARS = 1024 * 1024;

export interface ExternalChange {
  from: number;
  to: number;
  insert: string;
}

export interface ExternalUpdate {
  changes: ExternalChange[];
  /** Ranges in the NEW document that changed — what gets highlighted. A
   * pure deletion is a zero-length range at the point it happened. Empty
   * when the update was too big to diff. */
  changedRanges: { from: number; to: number }[];
}

export function computeExternalUpdate(oldText: string, newText: string): ExternalUpdate {
  if (oldText === newText) return { changes: [], changedRanges: [] };
  if (oldText.length > MAX_DIFF_CHARS || newText.length > MAX_DIFF_CHARS) {
    return { changes: [{ from: 0, to: oldText.length, insert: newText }], changedRanges: [] };
  }
  const diff = presentableDiff(oldText, newText);
  return {
    changes: diff.map((change) => ({ from: change.fromA, to: change.toA, insert: newText.slice(change.fromB, change.toB) })),
    changedRanges: diff.map((change) => ({ from: change.fromB, to: change.toB })),
  };
}
