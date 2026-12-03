import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useFilesWatch } from "@/hooks/files/useFilesWatch";
import { trackFeature } from "@/lib/telemetry/instrument";
import { Ellipsis, FolderInput } from "lucide-react";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { invoke } from "@tauri-apps/api/core";
import { SessionPanel } from "@/components/shell/SessionPanel";
import { FileTree } from "@/components/files/FileTree";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useDict } from "@/i18n";
import type { useFileTabs } from "@/hooks/tabs/useFileTabs";
import { listFiles, uploadFile } from "@/lib/relay/filesClient";
import { physicalPositionToClientPoint } from "@/lib/dragDropPosition";
import type { Profile } from "@/lib/profiles/profiles";

/** How often a panel with no folder asks again. The folder arrives on the
 * session's own socket, which this panel cannot see, so it asks the relay
 * rather than waiting to be told. */
const FOLDER_RETRY_MS = 1500;

interface FilesPanelProps {
  profile: Profile;
  chatSessionId: string;
  maximized: boolean;
  fileTabs: ReturnType<typeof useFileTabs>;
  /** The file the tab hosting this panel shows, if it is a file tab —
   * highlighted in the tree. */
  activePath: string | null;
  /** A file picked in the tree opens as a tab of its own, beside the
   * session — `pinned` for a double click. */
  onOpenFile: (path: string, pinned: boolean) => void;
  /** A file or folder deleted from the tree's menu — its open tabs close. */
  onPathDeleted: (path: string) => void;
  onPathRenamed: (oldPath: string, newPath: string) => void;
  onClose: () => void;
  /** "Open in terminal" on a folder row — owned by `App.tsx`, the only place
   * with both the terminal tabs and the dock state this needs to touch. */
  onOpenTerminal: (path: string) => void;
}

function fileLabel(path: string): string {
  return path.split("/").pop() || path;
}

/**
 * Drag-and-drop upload — same native Tauri `onDragDropEvent` as
 * `ChatPanel`'s image attach (delivers the dropped file's real path on
 * disk, read via the `read_dropped_file` Rust command), but the target
 * directory depends on *where* inside the panel the drop lands: a folder
 * row in the tree if the cursor is over one (`data-file-tree-dir`, set by
 * `FileTree`), the session's root otherwise (including a drop on the
 * viewer side). The event is window-global (reaches every mounted panel,
 * ChatPanel included — see the comment there), so every `enter`/`over`/`drop`
 * is first checked against this panel's own `containerRef` via
 * `elementFromPoint`, exactly like `ChatPanel` checks against its own.
 */
function useFilesDrop(profile: Profile, sessionId: string, uploadFailed: string) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [dropTargetPath, setDropTargetPath] = useState<string | null>(null);

  const resolveDropTarget = useCallback((clientX: number, clientY: number): { withinPanel: boolean; dir: string | null } => {
    const container = containerRef.current;
    if (!container) return { withinPanel: false, dir: null };
    const target = document.elementFromPoint(clientX, clientY);
    if (!target || !container.contains(target)) return { withinPanel: false, dir: null };
    const folderRow = target.closest<HTMLElement>("[data-file-tree-dir]");
    return { withinPanel: true, dir: folderRow?.dataset.fileTreeDir ?? null };
  }, []);

  // The effect below is set up once per session, and the copy can change
  // under it (a language switch) — so it reads the current wording through a
  // ref instead of capturing whatever was current at subscribe time.
  const uploadFailedRef = useRef(uploadFailed);
  uploadFailedRef.current = uploadFailed;

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;

    async function uploadDroppedPaths(paths: string[], dir: string | null): Promise<void> {
      for (const path of paths) {
        const name = path.split(/[\\/]/).pop() ?? "";
        try {
          const buffer = await invoke<ArrayBuffer>("read_dropped_file", { path });
          await uploadFile(profile, sessionId, name, buffer, dir ?? undefined);
        } catch (error) {
          console.error("[anywh] failed to upload dropped file:", path, error);
          window.alert(uploadFailedRef.current.replace("{name}", name));
        }
      }
    }

    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (event.payload.type === "leave") {
          setIsDraggingOver(false);
          setDropTargetPath(null);
          return;
        }

        const { x, y } = physicalPositionToClientPoint(event.payload.position);
        const { withinPanel, dir } = resolveDropTarget(x, y);

        if (event.payload.type === "drop") {
          setIsDraggingOver(false);
          setDropTargetPath(null);
          if (withinPanel) void uploadDroppedPaths(event.payload.paths, dir);
          return;
        }

        setIsDraggingOver(withinPanel);
        setDropTargetPath(withinPanel ? dir : null);
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      });

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [profile, sessionId, resolveDropTarget]);

  return { containerRef, isDraggingOver, dropTargetPath };
}

/**
 * Work dir file tree, plugged into the generic `SessionPanel` shell. Picking
 * a file opens it as a tab of its own (`FileTabView`), so this pane stays as
 * narrow as a tree needs. Mirrors `TerminalPanel`'s mount lifecycle: only
 * exists while the tab is visible and the pane is open (decided by the
 * caller, App.tsx).
 */
export function FilesPanel({
  profile,
  chatSessionId,
  maximized,
  fileTabs,
  activePath,
  onOpenFile,
  onPathDeleted,
  onPathRenamed,
  onClose,
  onOpenTerminal,
}: FilesPanelProps) {
  const dict = useDict();
  const copy = dict.panels.files;
  useEffect(() => trackFeature("files_panel"), []);
  const { expanded, root, showHidden } = fileTabs.getTabs(chatSessionId);
  // Whether the relay has said the session has no folder (yet), as opposed to
  // not having answered. The panel can be open before the folder exists — the
  // toggle does not wait for one — and says so instead of a spinner that
  // never ends.
  const [noFolder, setNoFolder] = useState(false);

  // Learns/confirms the session's real root once per mount — if it drifted
  // from what was persisted, `syncRoot` itself resets the expanded folders
  // (only possible before the first turn locks the cwd). With no folder yet
  // it keeps asking, so the tree appears by itself the moment the session
  // has one.
  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    function learnRoot(): void {
      listFiles(profile, chatSessionId)
        .then((result) => {
          if (cancelled) return;
          setNoFolder(false);
          fileTabs.syncRoot(chatSessionId, result.root);
        })
        .catch((error: unknown) => {
          if (cancelled) return;
          // A `TypeError` is the request itself failing (relay unreachable):
          // that is not "no folder", so the panel keeps saying it is loading.
          setNoFolder(!(error instanceof TypeError));
          timer = window.setTimeout(learnRoot, FOLDER_RETRY_MS);
        });
    }
    learnRoot();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile, chatSessionId]);

  // The root's children render unconditionally (FileTree) so it's always
  // visible even though it's never itself an entry in `expanded` — the watch
  // needs to cover it too, or changes made directly at the session's cwd
  // (not inside any expanded subfolder) never surface without a full reopen.
  const watchedDirs = useMemo(() => (root ? [root, ...expanded] : expanded), [root, expanded]);
  const { dirChanged } = useFilesWatch(profile, chatSessionId, watchedDirs, NO_FILES);
  // Stable for the life of the pane, reading the latest props through a ref:
  // the callers rebuild these every render (a resize renders every frame),
  // and the tree is `memo`'d on them.
  const latest = useRef({ fileTabs, chatSessionId, onOpenFile, onPathDeleted, onPathRenamed, onOpenTerminal });
  latest.current = { fileTabs, chatSessionId, onOpenFile, onPathDeleted, onPathRenamed, onOpenTerminal };
  const treeCallbacks = useMemo(
    () => ({
      onToggleExpand: (path: string) => latest.current.fileTabs.toggleExpanded(latest.current.chatSessionId, path),
      onOpenPreview: (path: string) => latest.current.onOpenFile(path, false),
      onOpenPinned: (path: string) => latest.current.onOpenFile(path, true),
      onFileDeleted: (path: string) => latest.current.onPathDeleted(path),
      onFileRenamed: (oldPath: string, newPath: string) => latest.current.onPathRenamed(oldPath, newPath),
      onOpenTerminal: (path: string) => latest.current.onOpenTerminal(path),
    }),
    [],
  );
  const { containerRef: dropContainerRef, isDraggingOver, dropTargetPath } = useFilesDrop(profile, chatSessionId, copy.drop.failed);

  const header = <div className="flex h-8 items-center px-2.5 font-mono text-[11px] text-muted-foreground">{copy.title}</div>;

  // The tree's view options, behind one "more" button instead of a row of
  // toggles. `modal={false}`: a modal Radix menu breaks focus in WKWebView.
  const actions = root ? (
    <DropdownMenu modal={false}>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon-sm" aria-label={copy.moreActions} className="h-full border-0 hover:border-0">
              <Ellipsis className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom">{copy.moreActions}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end">
        <DropdownMenuCheckboxItem checked={showHidden} onCheckedChange={(checked) => fileTabs.setShowHidden(chatSessionId, checked)}>
          {copy.showDotfiles}
        </DropdownMenuCheckboxItem>
      </DropdownMenuContent>
    </DropdownMenu>
  ) : undefined;

  if (!root) {
    return (
      <SessionPanel maximized={maximized} onClose={onClose} headerRule headerExtra={header}>
        <div className="flex h-full items-center justify-center px-4 text-center font-mono text-[11px] text-muted-foreground">
          {noFolder ? copy.noFolder : copy.loading}
        </div>
      </SessionPanel>
    );
  }

  return (
    <SessionPanel maximized={maximized} onClose={onClose} actions={actions} headerRule headerExtra={header}>
      <div ref={dropContainerRef} className="relative h-full min-h-0">
        {/* Covers the panel instead of announcing itself in a strip at the
          * top: the drop target is the whole pane, so that is what should
          * light up. `pointer-events-none` keeps the tree underneath live —
          * the folder row under the cursor is what decides where the file
          * lands, and it can't stop receiving hover just because the overlay
          * is on top of it. */}
        {isDraggingOver && (
          <div className="pointer-events-none absolute inset-2 z-10 flex flex-col items-center justify-center gap-2.5 border border-dashed border-primary bg-primary-soft">
            <span className="flex size-9 items-center justify-center border border-primary text-primary">
              <FolderInput className="size-4" />
            </span>
            <span className="font-mono text-xs text-foreground">{copy.drop.title}</span>
            <span className="max-w-[85%] truncate font-mono text-[11px] text-muted-foreground">
              {dropTargetPath ? copy.drop.toFolder.replace("{folder}", fileLabel(dropTargetPath)) : copy.drop.toRoot}
            </span>
          </div>
        )}
        <FileTree
          profile={profile}
          sessionId={chatSessionId}
          root={root}
          expanded={expanded}
          activePath={activePath}
          showHidden={showHidden}
          changedDir={dirChanged}
          onToggleExpand={treeCallbacks.onToggleExpand}
          onOpenPreview={treeCallbacks.onOpenPreview}
          onOpenPinned={treeCallbacks.onOpenPinned}
          onFileDeleted={treeCallbacks.onFileDeleted}
          onFileRenamed={treeCallbacks.onFileRenamed}
          onOpenTerminal={treeCallbacks.onOpenTerminal}
          dropTargetPath={dropTargetPath}
        />
      </div>
    </SessionPanel>
  );
}

const NO_FILES: string[] = [];
