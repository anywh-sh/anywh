import { useRef } from "react";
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

/**
 * A large paste's text, open for editing before it is sent. The field is
 * uncontrolled on purpose: a paste can be a whole log, and typing must not
 * re-render anything — each keystroke only lands in the DOM and a ref, and
 * the text leaves this component once, on close.
 */
export function PastedTextDialog({ name, initialText, onClose }: PastedTextDialogProps) {
  const copy = useDict().chat.composer;
  const draftRef = useRef(initialText);
  const fieldRef = useRef<HTMLTextAreaElement>(null);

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
      >
        <DialogHeader>
          <DialogTitle className="font-mono text-sm font-normal tracking-normal">{name}</DialogTitle>
        </DialogHeader>
        <Textarea
          ref={fieldRef}
          defaultValue={initialText}
          onInput={(event) => {
            draftRef.current = event.currentTarget.value;
          }}
          aria-label={copy.pastedTextField}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          className="min-h-0 w-full flex-1 border-0 bg-bg-sidebar px-4 py-3 text-[12.5px] leading-relaxed focus:border-0"
        />
        <div className="flex-none border-t border-border bg-bg-chrome px-4 py-2">
          <DialogDescription className="text-xs">{copy.pastedTextHint}</DialogDescription>
        </div>
      </DialogContent>
    </Dialog>
  );
}
