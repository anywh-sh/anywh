import { useCallback, useRef, useState } from "react";

/**
 * The side panel's resize drag. While the pointer moves, the new width goes
 * straight to the DOM (`preview`) and React is left alone; the width reaches
 * state once, on pointer up (`onChange`, then `onDragEnd`).
 *
 * Every frame of a drag used to be a state update: a render of `App` and of
 * the visible tab's panel and side panel, plus everything the new width
 * re-laid out. The left sidebar got away with it, the right panel did not —
 * on a real session (several long conversations mounted, a turn streaming)
 * its edge trailed the pointer by a few frames and jumped. A drag is a
 * preview; nothing but the panel itself needs to know about it until it ends.
 */
export function usePanelDrag(
  width: number,
  bounds: { min: number; max: number },
  preview: (width: number) => void,
  onChange: (width: number) => void,
  onDragEnd?: () => void,
) {
  const draggingRef = useRef(false);
  // For the one thing that must know: the panel's width transition, which would
  // make the panel trail the pointer while it is being dragged.
  const [isDragging, setIsDragging] = useState(false);

  const startDrag = useCallback(
    (event: React.PointerEvent) => {
      event.preventDefault();
      draggingRef.current = true;
      setIsDragging(true);

      const startX = event.clientX;
      const startWidth = width;
      let current = width;
      let frame = 0;

      function onMove(moveEvent: PointerEvent): void {
        if (!draggingRef.current) return;
        current = Math.min(bounds.max, Math.max(bounds.min, startWidth - (moveEvent.clientX - startX)));
        // One DOM write per frame, however many pointer events arrive in it.
        if (frame === 0) {
          frame = requestAnimationFrame(() => {
            frame = 0;
            preview(current);
          });
        }
      }

      function onUp(): void {
        draggingRef.current = false;
        if (frame !== 0) cancelAnimationFrame(frame);
        frame = 0;
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        preview(current);
        onChange(current);
        setIsDragging(false);
        onDragEnd?.();
      }

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    },
    [width, bounds.min, bounds.max, preview, onChange, onDragEnd],
  );

  return { startDrag, isDragging };
}
