import { lazy, Suspense, type ComponentProps } from "react";

// CodeMirror and its language parsers only enter the bundle the first time a
// file opens as a tab — same reason `TerminalPanelSlot` lazily imports the
// terminal.
const FileTabView = lazy(() => import("@/components/files/FileTabView").then((mod) => ({ default: mod.FileTabView })));

export function FileTabViewSlot(props: ComponentProps<typeof FileTabView>) {
  return (
    <Suspense fallback={<div className="h-full bg-background" />}>
      <FileTabView {...props} />
    </Suspense>
  );
}
