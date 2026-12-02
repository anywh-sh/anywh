import { RangeSetBuilder, StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";

// Briefly highlights the lines an agent changed on disk, so the person sees
// the file being worked on without reading a diff. Only lines, never words:
// the point is "something moved here", not what exactly.

export const FLASH_MS = 1500;

const flashLines = StateEffect.define<{ from: number; to: number }[]>();
const clearFlash = StateEffect.define<null>();

const lineMark = Decoration.line({ class: "cm-agent-change" });

const flashField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    let next = value.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(clearFlash)) next = Decoration.none;
      if (effect.is(flashLines)) {
        const builder = new RangeSetBuilder<Decoration>();
        const seen = new Set<number>();
        const starts: number[] = [];
        for (const range of effect.value) {
          const doc = tr.state.doc;
          const first = doc.lineAt(Math.min(range.from, doc.length)).number;
          // A range ending exactly at a line start covers the previous line
          // only (the inserted text ended with its newline).
          const endPos = range.to > range.from ? range.to - 1 : range.to;
          const last = doc.lineAt(Math.min(Math.max(endPos, range.from), doc.length)).number;
          for (let n = first; n <= last; n++) {
            if (seen.has(n)) continue;
            seen.add(n);
            starts.push(doc.line(n).from);
          }
        }
        starts.sort((a, b) => a - b);
        for (const start of starts) builder.add(start, start, lineMark);
        next = builder.finish();
      }
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

export function changeFlash(): Extension {
  return flashField;
}

/** Effects to attach to the transaction that applies the external change —
 * `ranges` are positions in the document AFTER the change. */
export function flashEffects(ranges: { from: number; to: number }[]): StateEffect<unknown>[] {
  return ranges.length > 0 ? [flashLines.of(ranges)] : [];
}

/** Schedules the highlight's removal. Returns a cancel function. */
export function scheduleFlashClear(view: EditorView): () => void {
  const timer = window.setTimeout(() => {
    view.dispatch({ effects: clearFlash.of(null) });
  }, FLASH_MS);
  return () => window.clearTimeout(timer);
}
