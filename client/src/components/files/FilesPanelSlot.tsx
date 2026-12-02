import { lazy, Suspense } from "react";
import type { useFileTabs } from "@/hooks/tabs/useFileTabs";
import type { Profile } from "@/lib/profiles/profiles";

// The tree (and its context menu, upload and watch code) only enters the
// bundle if/when the user actually opens the files pane — same reason
// `TerminalPanelSlot` lazily imports `TerminalPanel`.
const FilesPanel = lazy(() => import("@/components/files/FilesPanel").then((mod) => ({ default: mod.FilesPanel })));

interface FilesPanelSlotProps {
  profile: Profile;
  chatSessionId: string;
  maximized: boolean;
  fileTabs: ReturnType<typeof useFileTabs>;
  activePath: string | null;
  onOpenFile: (path: string, pinned: boolean) => void;
  onPathDeleted: (path: string) => void;
  onPathRenamed: (oldPath: string, newPath: string) => void;
  onToggleMaximized: () => void;
  onClose: () => void;
  onOpenTerminal: (path: string) => void;
}

/**
 * Lightweight wrapper around the heavy `FilesPanel` content. `SessionDock`
 * decides sizing/animation/whether this even mounts (see comment there) —
 * this component only fills whatever space it's given.
 */
export function FilesPanelSlot(props: FilesPanelSlotProps) {
  return (
    <Suspense fallback={<div className="h-full bg-bg-sidebar" />}>
      <FilesPanel {...props} />
    </Suspense>
  );
}
