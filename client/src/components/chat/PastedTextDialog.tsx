import { useCallback, useRef } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/input";
import { useDict } from "@/i18n";

export interface PastedTextDialogProps {
  /** The attachment's file name, shown as the title. */
  name: string;
  /** Read once, on mount — the owner mounts the dialog only while it is open. */
  initialText: string;
  /** Called once with whatever the field holds, however the dialog closes
   * (Esc, the backdrop, the close button). Closing is saving: there is no
   * save button. */
  onClose: (text: string) => void;
}

function countLines(text: string): number {
  let lines = 1;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) lines++;
  return lines;
}

// Shared by the field and its gutter: a number only sits next to its line
// while both lay out text the same way.
const TEXT_METRICS = "py-3 font-mono text-[12.5px] leading-relaxed";

/**
 * A large paste's text, open for editing before it is sent. The field is
 * uncontrolled on purpose: a paste can be a whole log, and typing must not
 * re-render anything — each keystroke only lands in the DOM and a ref, and
 * the text leaves this component once, on close.
 *
 * The line numbers follow the same rule: React renders their gutter empty,
 * and it is written to directly, only when the number of lines changes, and
 * moved with the field's scroll. Lines don't wrap (the field scrolls
 * sideways), or one long line would take several rows next to one number.
 */
export function PastedTextDialog({ name, initialText, onClose }: PastedTextDialogProps) {
  const copy = useDict().chat.composer;
  const draftRef = useRef(initialText);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const numbersRef = useRef<HTMLDivElement>(null);
  const lineCountRef = useRef(0);

  // Reads and writes refs only, so one function serves every render.
  const syncLineNumbers = useCallback((text: string) => {
    const numbers = numbersRef.current;
    const count = countLines(text);
    if (!numbers || count === lineCountRef.current) return;
    lineCountRef.current = count;
    numbers.textContent = Array.from({ length: count }, (_, i) => String(i + 1)).join("\n");
    numbers.style.width = `${String(String(count).length)}ch`;
  }, []);
  // The dialog's content mounts in a portal after this component's own
  // effects have run, so the gutter is filled when its node attaches —
  // before the first paint, so it never shows up empty.
  const attachNumbers = useCallback(
    (node: HTMLDivElement | null) => {
      numbersRef.current = node;
      if (node) syncLineNumbers(draftRef.current);
    },
    [syncLineNumbers],
  );

  return (
    <Dialog open onOpenChange={(open) => !open && onClose(draftRef.current)}>
      <DialogContent
        size="large"
        // Caret at the very start, the top of the text in view — not wherever
        // the browser would put it (the end, scrolled to the bottom).
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          const field = fieldRef.current;
          if (!field) return;
          field.focus();
          field.setSelectionRange(0, 0);
          field.scrollTop = 0;
        }}
        // The owner puts the focus back in the composer; Radix returning it
        // to the chip would race that.
        onCloseAutoFocus={(event) => event.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle className="font-mono text-sm font-normal tracking-normal">{name}</DialogTitle>
        </DialogHeader>
        <div className="flex min-h-0 flex-1 bg-bg-sidebar">
          <div aria-hidden className="flex-none overflow-hidden border-r border-border px-3 select-none">
            <div
              ref={attachNumbers}
              data-testid="pasted-text-line-numbers"
              className={`box-content text-right whitespace-pre text-text-faint tabular-nums ${TEXT_METRICS}`}
            />
          </div>
          <Textarea
            ref={fieldRef}
            defaultValue={initialText}
            wrap="off"
            onInput={(event) => {
              draftRef.current = event.currentTarget.value;
              syncLineNumbers(draftRef.current);
            }}
            onScroll={(event) => {
              // A transform, not the gutter's own scrollTop: the field's
              // horizontal scrollbar lets it scroll further down than a
              // gutter of the same height could.
              if (numbersRef.current) numbersRef.current.style.transform = `translateY(${String(-event.currentTarget.scrollTop)}px)`;
            }}
            aria-label={copy.pastedTextField}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            className={`min-h-0 min-w-0 flex-1 border-0 bg-transparent px-3 whitespace-pre focus:border-0 ${TEXT_METRICS}`}
          />
        </div>
        <div className="flex-none border-t border-border bg-bg-chrome px-4 py-2">
          <DialogDescription className="text-xs">{copy.pastedTextHint}</DialogDescription>
        </div>
      </DialogContent>
    </Dialog>
  );
}
