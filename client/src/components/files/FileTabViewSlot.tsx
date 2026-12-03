import { lazy, memo, Suspense, type ComponentProps } from "react";

// CodeMirror and its language parsers only enter the bundle the first time a
// file opens as a tab — same reason `TerminalPanelSlot` lazily imports the
// terminal.
const FileTabView = lazy(() => import("@/components/files/FileTabView").then((mod) => ({ default: mod.FileTabView })));

/** `memo`'d for the same reason `TabChat` is: the tab's panel re-renders on
 * every frame of a side panel resize, and the editor has no business doing
 * so. Every prop is a plain value or a stable callback. */
export const FileTabViewSlot = memo(function FileTabViewSlot(props: ComponentProps<typeof FileTabView>) {
  return (
    <Suspense fallback={<div className="h-full bg-background" />}>
      <FileTabView {...props} />
    </Suspense>
  );
});
