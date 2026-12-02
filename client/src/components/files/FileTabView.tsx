import { useCallback, useEffect, useRef, useState } from "react";
import { Code2, FileText, Save } from "lucide-react";
import type { Text } from "@codemirror/state";
import { trackFeature } from "@/lib/telemetry/instrument";
import { useFilesWatch } from "@/hooks/files/useFilesWatch";
import { fetchRawFile, rawFileUrl, readFile, writeFile, type FileReadResult } from "@/lib/relay/filesClient";
import { isTailnetProfile, type Profile } from "@/lib/profiles/profiles";
import { CodeEditor, type CodeEditorHandle } from "@/lib/editor/CodeEditor";
import { setFileTabDirty } from "@/lib/files/fileTabDirty";
import { formatBytes } from "@/lib/format/bytes";
import { MarkdownContent } from "@/components/chat/MarkdownContent";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useDict } from "@/i18n";
import { cn } from "@/lib/utils";

interface FileTabViewProps {
  profile: Profile;
  tabId: string;
  sessionId: string;
  path: string;
  /** The session's folder, when known — the breadcrumb is relative to it. */
  root: string | null;
  isVisible: boolean;
  isPreview: boolean;
  /** The first edit keeps the tab: a preview with unsaved work must never
   * be the one the next click in the tree replaces. */
  onPin: (tabId: string) => void;
}

type Loaded = { kind: "loading" } | { kind: "error" } | { kind: "file"; result: FileReadResult };

/** What the editor's document is measured against: the file as last read
 * from (or written to) disk. */
interface Baseline {
  /** Built lazily by the editor (`toDoc`), so it is split on the same line
   * separator as the live document — or a mixed-EOL file would never read
   * as clean again. */
  doc: Text | null;
  text: string;
  /** Absent from a relay older than saving — the tab is read-only then. */
  sha256: string | undefined;
}

/** The disk state that the person has to choose about: the file changed
 * under unsaved edits, or disappeared. */
type External = { kind: "changed"; sha256: string | undefined } | { kind: "deleted" } | null;

function isMarkdown(path: string): boolean {
  return /\.(md|markdown|mdx)$/i.test(path);
}

/** The folder part and the file name of `path`, relative to the session's
 * folder when it is inside it: `src/lib/` and `app.ts`. */
function splitPath(root: string | null, path: string): { folder: string; name: string } {
  const relative = root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
  const cut = relative.lastIndexOf("/");
  return cut === -1 ? { folder: "", name: relative } : { folder: relative.slice(0, cut + 1), name: relative.slice(cut + 1) };
}

/**
 * A direct-mode profile's `host`/`relayPort` are real, dialable — a plain
 * `<img src>` works as-is. A tailnet profile's connect token is single-use per
 * connection, which a bare image tag has no way to attach, so that case
 * fetches the bytes with the right header and swaps in an object URL.
 */
function RawImage({ profile, sessionId, path, mtimeMs }: { profile: Profile; sessionId: string; path: string; mtimeMs: number }) {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!isTailnetProfile(profile)) return;
    let objectUrl: string | null = null;
    let cancelled = false;
    fetchRawFile(profile, sessionId, path, mtimeMs)
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setBlobUrl(objectUrl);
      })
      .catch((error: unknown) => {
        console.error("[anywh] failed to fetch raw image over the tailnet tunnel:", error);
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [profile, sessionId, path, mtimeMs]);

  const src = isTailnetProfile(profile) ? blobUrl : rawFileUrl(profile, sessionId, path, mtimeMs);
  if (!src) return null;
  return <img src={src} alt={path} className="max-h-full max-w-full object-contain" />;
}

/** Only mounted while the tab is visible: a hidden file tab holds no watch
 * connection, and catches up with one read when it is shown again. */
function FileWatch({ profile, sessionId, path, onChanged }: { profile: Profile; sessionId: string; path: string; onChanged: () => void }) {
  const files = useStableArray(path);
  const { fileChanged, opened } = useFilesWatch(profile, sessionId, NO_DIRS, files);
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  useEffect(() => {
    if (fileChanged && fileChanged.path === path) onChangedRef.current();
  }, [fileChanged, path]);
  // Whatever happened before this connection was watching went unannounced.
  useEffect(() => {
    if (opened > 0) onChangedRef.current();
  }, [opened]);
  return null;
}

const NO_DIRS: string[] = [];

function useStableArray(value: string): string[] {
  const ref = useRef<{ value: string; array: string[] } | null>(null);
  if (ref.current?.value !== value) ref.current = { value, array: [value] };
  return ref.current.array;
}

function Notice({ tone = "muted", children }: { tone?: "muted" | "warn"; children: React.ReactNode }) {
  return (
    <div
      role={tone === "warn" ? "alert" : undefined}
      className={cn(
        "flex shrink-0 flex-wrap items-center gap-2 border-b border-border-soft px-3 py-1.5 font-mono text-[11px]",
        tone === "warn" ? "bg-bg-elevated text-foreground" : "bg-bg-elevated text-muted-foreground",
      )}
    >
      {children}
    </div>
  );
}

/**
 * A file open as a tab of its own: CodeMirror for text (with save), the
 * image or a placeholder otherwise. Changes an agent makes on disk come in
 * live — as precise edits with the changed lines highlighted while there is
 * nothing unsaved, as a choice (reload or overwrite) when there is.
 */
export function FileTabView({ profile, tabId, sessionId, path, root, isVisible, isPreview, onPin }: FileTabViewProps) {
  const copy = useDict().panels.files.viewer;
  const [loaded, setLoaded] = useState<Loaded>({ kind: "loading" });
  const [hasBeenVisible, setHasBeenVisible] = useState(isVisible);
  const [dirty, setDirty] = useState(false);
  const [external, setExternal] = useState<External>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [showFormatted, setShowFormatted] = useState(false);
  const [formattedText, setFormattedText] = useState("");
  const editorRef = useRef<CodeEditorHandle>(null);
  const baselineRef = useRef<Baseline | null>(null);
  const dirtyRef = useRef(false);
  const isPreviewRef = useRef(isPreview);
  isPreviewRef.current = isPreview;

  useEffect(() => {
    if (isVisible) setHasBeenVisible(true);
  }, [isVisible]);

  useEffect(() => {
    if (hasBeenVisible) trackFeature("file_viewer");
  }, [hasBeenVisible]);

  useEffect(() => () => setFileTabDirty(tabId, false), [tabId]);

  const updateDirty = useCallback(
    (next: boolean) => {
      dirtyRef.current = next;
      setDirty(next);
      setFileTabDirty(tabId, next);
      if (next && isPreviewRef.current) onPin(tabId);
    },
    [tabId, onPin],
  );

  const setBaseline = useCallback((text: string, sha256: string | undefined) => {
    baselineRef.current = { doc: null, text, sha256 };
  }, []);

  // First load, once the tab is first shown — a restored tab that is never
  // looked at costs nothing. Only once: after that (the file renamed under
  // the tab, say) the editor keeps its document, and `refresh` reconciles it
  // with the disk like any other change.
  const firstLoadStarted = useRef(false);
  useEffect(() => {
    if (!hasBeenVisible) return;
    if (firstLoadStarted.current) {
      refreshRef.current();
      return;
    }
    firstLoadStarted.current = true;
    let cancelled = false;
    readFile(profile, sessionId, path)
      .then((result) => {
        if (cancelled) return;
        if (result.kind === "text") {
          setBaseline(result.content, result.sha256);
          // Markdown opens in the editor like any other file: the tab is for
          // editing; the formatted view is one click away.
          setShowFormatted(false);
          setFormattedText(result.content);
        }
        setLoaded({ kind: "file", result });
      })
      .catch(() => {
        if (cancelled) return;
        firstLoadStarted.current = false;
        setLoaded({ kind: "error" });
      });
    return () => {
      // An unmount, or the path changing before the read came back: the
      // next run starts over.
      if (cancelled) return;
      cancelled = true;
      if (!baselineRef.current) firstLoadStarted.current = false;
    };
  }, [hasBeenVisible, profile, sessionId, path, setBaseline]);

  /** Re-reads the file after the watch says it changed (or the tab is shown
   * again) and brings the editor in line with the disk. */
  const refreshInFlight = useRef(false);
  const savingRef = useRef(false);
  const refreshQueued = useRef(false);
  const refresh = useCallback(() => {
    // The watch echo of a save in flight: answered once the save is, so it
    // is compared against the new baseline instead of flashing a conflict.
    if (refreshInFlight.current || savingRef.current) {
      refreshQueued.current = true;
      return;
    }
    refreshInFlight.current = true;
    const finish = () => {
      refreshInFlight.current = false;
      if (refreshQueued.current) {
        refreshQueued.current = false;
        refreshRef.current();
      }
    };
    readFile(profile, sessionId, path)
      .then((result) => {
        const baseline = baselineRef.current;
        if (result.kind !== "text" || !baseline) {
          setLoaded({ kind: "file", result });
          return;
        }
        // The watch echo of our own save, or a touch that changed nothing.
        const unchanged = result.sha256 !== undefined && baseline.sha256 !== undefined ? result.sha256 === baseline.sha256 : result.content === baseline.text;
        if (unchanged) {
          setExternal((current) => (current?.kind === "deleted" ? null : current));
          return;
        }
        if (dirtyRef.current) {
          setExternal({ kind: "changed", sha256: result.sha256 });
          return;
        }
        setBaseline(result.content, result.sha256);
        setExternal(null);
        setLoaded((current) => (current.kind === "file" && current.result.kind === "text" && current.result.truncated === result.truncated ? current : { kind: "file", result }));
        editorRef.current?.applyExternal(result.content, true);
        setFormattedText(result.content);
      })
      .catch((error: unknown) => {
        if (error instanceof Error && error.message === "not_found") setExternal({ kind: "deleted" });
      })
      .finally(finish);
  }, [profile, sessionId, path, setBaseline]);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  // The caret is what says "this is editable": the editor takes focus the
  // first time the file is on screen, so it is there blinking right away.
  const focusedOnce = useRef(false);
  useEffect(() => {
    if (focusedOnce.current || !isVisible || loaded.kind !== "file" || loaded.result.kind !== "text") return;
    focusedOnce.current = true;
    editorRef.current?.focus();
  }, [isVisible, loaded]);

  // Shown again after being hidden: catch up with whatever happened meanwhile.
  const wasVisible = useRef(isVisible);
  useEffect(() => {
    if (isVisible && !wasVisible.current && baselineRef.current) refreshRef.current();
    wasVisible.current = isVisible;
  }, [isVisible]);

  const onEditorChange = useCallback(
    (doc: Text) => {
      const baseline = baselineRef.current;
      if (!baseline) {
        updateDirty(true);
        return;
      }
      baseline.doc ??= editorRef.current?.toDoc(baseline.text) ?? null;
      updateDirty(baseline.doc ? !doc.eq(baseline.doc) : doc.toString() !== baseline.text);
    },
    [updateDirty],
  );

  /** The relay's refusal codes, in words; anything else as it came. */
  const saveErrorText = (code: string): string => {
    if (code === "not_editable") return copy.notEditable;
    if (code === "too_large") return copy.tooLarge;
    return code;
  };

  const writeWith = useCallback(
    async (baseSha256: string) => {
      const editor = editorRef.current;
      if (!editor || savingRef.current) return;
      const text = editor.getText();
      savingRef.current = true;
      setSaving(true);
      setSaveError(null);
      try {
        const result = await writeFile(profile, sessionId, path, text, baseSha256);
        if (result.ok) {
          setBaseline(text, result.sha256);
          setExternal(null);
          // Typing may have continued while the request was in flight.
          updateDirty(editor.getText() !== text);
          setFormattedText(text);
          return;
        }
        if (result.reason === "conflict") setExternal({ kind: "changed", sha256: result.sha256 });
        else if (result.reason === "not_found") setExternal({ kind: "deleted" });
        else if (result.reason === "unsupported") setUnsupported(true);
        else setSaveError(saveErrorText(result.error));
      } catch (error) {
        setSaveError(error instanceof Error ? error.message : String(error));
      } finally {
        savingRef.current = false;
        setSaving(false);
        if (refreshQueued.current) {
          refreshQueued.current = false;
          refreshRef.current();
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- saveErrorText only reads the copy
    [profile, sessionId, path, setBaseline, updateDirty, copy],
  );

  const result = loaded.kind === "file" ? loaded.result : null;
  const textResult = result?.kind === "text" ? result : null;
  const readOnly = !textResult || textResult.truncated || unsupported || textResult.sha256 === undefined || external?.kind === "deleted";

  const save = useCallback(() => {
    const baseline = baselineRef.current;
    if (readOnly || savingRef.current || !dirtyRef.current || !baseline?.sha256) return;
    // A known conflict is resolved by choosing, not by saving again blindly.
    if (external?.kind === "changed") return;
    void writeWith(baseline.sha256);
  }, [readOnly, external, writeWith]);

  const overwrite = useCallback(() => {
    if (external?.kind !== "changed" || !external.sha256) return;
    void writeWith(external.sha256);
  }, [external, writeWith]);

  const reload = useCallback(() => {
    readFile(profile, sessionId, path)
      .then((fresh) => {
        if (fresh.kind !== "text") {
          setLoaded({ kind: "file", result: fresh });
          return;
        }
        setBaseline(fresh.content, fresh.sha256);
        setExternal(null);
        editorRef.current?.applyExternal(fresh.content, true, { resetHistory: true });
        setFormattedText(fresh.content);
        updateDirty(false);
      })
      .catch((error: unknown) => {
        if (error instanceof Error && error.message === "not_found") setExternal({ kind: "deleted" });
      });
  }, [profile, sessionId, path, setBaseline, updateDirty]);

  const { folder, name } = splitPath(root, path);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-file-tab={path}>
      {isVisible && hasBeenVisible && <FileWatch profile={profile} sessionId={sessionId} path={path} onChanged={refresh} />}
      {/* Same height and rule as the side panel's header beside it (32px of
        * controls plus its 1px rule), so the two read as one bar across the
        * window. */}
      <div className="flex h-[33px] shrink-0 items-center gap-1 border-b border-border-soft pr-1 pl-3">
        {/* The path the way editors show it: the folder dimmed, the file
          * name in full contrast. The folder gives up its width first. */}
        <div className="flex min-w-0 flex-1 items-center font-mono text-xs whitespace-nowrap" title={path}>
          {folder && <span className="min-w-0 truncate text-muted-foreground">{folder}</span>}
          <span className="shrink-0 truncate text-foreground">{name}</span>
          {dirty && <span className="ml-2 size-1.5 shrink-0 rounded-full bg-foreground" role="img" aria-label={copy.unsaved} />}
        </div>
        {textResult && isMarkdown(path) && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={() => {
                  if (!showFormatted) setFormattedText(editorRef.current?.getText() ?? textResult.content);
                  setShowFormatted((current) => !current);
                }}
                aria-label={showFormatted ? copy.viewSource : copy.viewFormatted}
              >
                {showFormatted ? <Code2 className="size-3.5" /> : <FileText className="size-3.5" />}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{showFormatted ? copy.viewSource : copy.viewFormatted}</TooltipContent>
          </Tooltip>
        )}
        {textResult && !readOnly && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon-sm" onClick={save} disabled={!dirty || external?.kind === "changed"} loading={saving} aria-label={copy.save}>
                <Save className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{copy.save}</TooltipContent>
          </Tooltip>
        )}
      </div>
      {external?.kind === "changed" && (
        <Notice tone="warn">
          <span className="min-w-0 flex-1">{copy.changedOnDisk}</span>
          <Button variant="outline" size="xs" onClick={reload}>
            {copy.reload}
          </Button>
          <Button variant="outline" size="xs" onClick={overwrite} disabled={!external.sha256} loading={saving}>
            {copy.overwrite}
          </Button>
        </Notice>
      )}
      {external?.kind === "deleted" && <Notice tone="warn">{copy.deleted}</Notice>}
      {saveError && <Notice tone="warn">{copy.saveFailed.replace("{error}", saveError)}</Notice>}
      {textResult?.truncated && <Notice>{copy.truncatedReadOnly}</Notice>}
      {textResult && !textResult.truncated && textResult.notEditable === "encoding" && <Notice>{copy.notUtf8}</Notice>}
      {textResult && !textResult.truncated && !textResult.notEditable && (unsupported || textResult.sha256 === undefined) && <Notice>{copy.readOnlyOldRelay}</Notice>}
      <div className="relative min-h-0 flex-1">
        {loaded.kind === "loading" && <div className="flex h-full items-center justify-center font-mono text-[11px] text-muted-foreground">{copy.loading}</div>}
        {loaded.kind === "error" && <div className="flex h-full items-center justify-center font-mono text-[11px] text-destructive">{copy.failed}</div>}
        {result?.kind === "image" && (
          <div className="flex h-full flex-col items-center justify-center gap-2 overflow-auto p-4">
            <RawImage profile={profile} sessionId={sessionId} path={result.path} mtimeMs={result.mtimeMs} />
            <span className="font-mono text-[11px] text-text-faint">{formatBytes(result.size)}</span>
          </div>
        )}
        {result?.kind === "binary" && (
          <div className="flex h-full flex-col items-center justify-center gap-1 font-mono text-[11px] text-muted-foreground">
            <span>{copy.binary}</span>
            <span className="text-text-faint">{formatBytes(result.size)}</span>
          </div>
        )}
        {textResult && (
          <>
            {/* The editor stays mounted under the formatted view — `invisible`
              * rather than unmounted, so its state (and any unsaved edit)
              * survives the toggle. */}
            <div className={cn("h-full", showFormatted && "invisible absolute inset-0")}>
              <CodeEditor ref={editorRef} path={path} initialText={textResult.content} readOnly={readOnly} onChange={onEditorChange} onSave={save} />
            </div>
            {showFormatted && (
              <div className="scrollbar-thin prose-chat absolute inset-0 overflow-auto bg-bg-chrome p-4 text-sm text-foreground">
                <MarkdownContent text={formattedText} />
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
