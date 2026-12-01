import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { agentName, useHostAgents } from "@/components/chat/AgentModelEffortButton";
import { AgentLoginDialog, type AgentLoginTarget } from "@/components/shell/AgentLoginDialog";
import { useAgentSignedOut } from "@/hooks/planUsage/useAgentSignedOut";
import { useCatalogSignedOut } from "@/hooks/relay/useCatalogSignedOut";
import { requestPlanUsageRefresh } from "@/lib/planUsage/signedOutAgents";
import { Button } from "@/components/ui/button";
import { trackError, trackFeature, trackPromptSent, trackSessionStarted } from "@/lib/telemetry/instrument";
import { createPortal } from "react-dom";
import { ImagePlus } from "lucide-react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { invoke } from "@tauri-apps/api/core";
import { guessMimeFromExtension } from "@/lib/mimeTypes";
import { useRelayClient } from "@/hooks/relay/useRelayClient";
import { getDefaultPath } from "@/hooks/useDefaultPaths";
import { useRelayHome } from "@/hooks/useRelayHome";
import { resolveDefaultAgent } from "@/hooks/relay/useAgentPreference";
import { getHostInfo } from "@/lib/relay/filesClient";
import { getPreferredModel, setLastModel } from "@/hooks/relay/useModelPreference";
import { getLastEffort, setLastEffort } from "@/hooks/relay/useEffortPreference";
import { useNativeBottomInset } from "@/hooks/platform/useNativeBottomInset";
import { useUserIdle } from "@/hooks/platform/useUserIdle";
import { useWindowFocus } from "@/hooks/platform/useWindowFocus";
import { useMessageLog, type LogEntry } from "@/hooks/relay/useMessageLog";
import { recentToolCallLines, runningSubagents } from "@/lib/format/backgroundActivity";
import { useImageUpload, type PendingAttachment } from "@/hooks/media/useImageUpload";
import { buildWireMessage } from "@/lib/composer/wireMessage";
import { MessageLog, type MessageLogHandle } from "@/components/chat/MessageLog";
import { ChatMediaProvider } from "@/components/chat/media/ChatMediaProvider";
import { useRelayChatMedia } from "@/components/chat/media/useRelayChatMedia";
import { lacksFeature, useRelayFeatures } from "@/hooks/relay/useRelayFeatures";
import { MessageLogSkeleton } from "@/components/chat/MessageLogSkeleton";
import { ChatIdleState } from "@/components/chat/ChatIdleState";
import { useMentionTargets } from "@/hooks/bots/useMentionTargets";
import type { BotMention } from "@/lib/composer/mentions";
import { Composer } from "@/components/chat/Composer";
import { NativeTopBarMenu } from "@/components/chat/NativeTopBarMenu";
import { NativeComposer, type NativeComposerHandle } from "@/components/chat/NativeComposer";
import { ChoiceCard } from "@/components/chat/ChoiceCard";
import { NativeChoiceSheet } from "@/components/chat/NativeChoiceSheet";
import { NativeCwdPicker } from "@/components/chat/NativeCwdPicker";
import { WorkingDirectoryButton } from "@/components/chat/WorkingDirectoryButton";
import { usePanelTogglesSlot } from "@/hooks/usePanelTogglesSlot";
import { FilesToggleButton } from "@/components/shell/FilesToggleButton";
import { TerminalToggleButton } from "@/components/shell/TerminalToggleButton";
import { BackgroundJobIndicator } from "@/components/chat/BackgroundJobIndicator";
import { LaunchedInBackground } from "@/components/chat/LaunchedInBackground";
import { PRESENCE_IDLE_MS, type BackgroundJobSummary, type ContextUsage, type FailedBackgroundJobSummary, type PermissionMode, type PermissionModeOption } from "@/lib/relay/relayClient";
import { isIOS } from "@/lib/platform/platform";
import { physicalPositionToClientPoint } from "@/lib/dragDropPosition";
import { cn } from "@/lib/utils";
import { parseSlashCommand } from "@/lib/composer/slashCommands";
import { activeModelLabel, catalogHasModel } from "@/lib/composer/modelCatalog";
import { effortChoicesFor, modelAcceptsEffort } from "@/lib/composer/effortCatalog";
import type { Profile } from "@/lib/profiles/profiles";
import { Spinner } from "@/components/ui/spinner";
import type { HistoryPageMessage } from "@/lib/relay/relay-types";
import { useDict, useLocale } from "@/i18n";
import { formatClockTime } from "@/lib/format/relativeTime";
import { useWakeHold } from "@/hooks/profiles/useWakeHold";
import { createRoom } from "@/lib/relay/roomClient";
import { SessionTypeSelector, type SessionType } from "@/components/sala/SessionTypeSelector";

/** See `ChatPanelProps.onBackgroundActionsReady`. */
/** Most older pages a resync reloads to rebuild what was on screen before the
 * drop; whatever is further back comes again on demand, by scrolling. */
const MAX_RESYNC_OLDER_PAGES = 5;

/** A reconnection's log being rebuilt off screen (`resyncRef`). */
interface Resync {
  /** `historyCursor` of the oldest page the screen had before the drop;
   * `null` if it had none. */
  target: number | null;
  /** The relay's fresh tail; `null` until it arrives. */
  tail: HistoryPageMessage | null;
  /** Older pages fetched to reach `target`, in arrival order (newest first). */
  older: HistoryPageMessage[];
  /** Live events that arrived meanwhile, applied after the swap. */
  queue: Array<() => void>;
  /** The swap is done; `queue` is waiting for the render that shows it. */
  draining: boolean;
}

export interface BackgroundJobActions {
  cancelBackgroundJob: (id: string) => void;
  dismissFailedBackgroundJob: (id: string) => void;
  stopTurn: () => void;
}

/** See `ChatPanelProps.onTurnProgressChange`. */
export interface TurnProgress {
  startedAt: number;
  latestToolCall: string | null;
  /** Subagents this turn has running — the tray lists each one. */
  subagents: TraySubagent[];
}

export interface TraySubagent {
  toolUseId: string;
  description: string | null;
  activity: string | null;
  startedAt: number | null;
}

/** What an embedder's own composer needs off the panel's session (see
 * `ChatPanelProps.renderComposer`). */
export interface EmbeddedComposerSession {
  connected: boolean;
  /** The normal composer's send: slash commands, the optimistic bubble and
   * the turn's clock all behave as they do in a tab. */
  send: (text: string) => void;
  permissionMode: PermissionMode | null;
  permissionModes: PermissionModeOption[];
  setPermissionMode: (mode: PermissionMode) => void;
  contextUsage: ContextUsage | null;
}

interface ChatPanelProps {
  profile: Profile;
  sessionId: string;
  /** Tab opened via "new conversation" — shows the idle state instead of the
   * loading skeleton while the log is still empty. */
  isNewConversation?: boolean;
  /** A new-session tab opened a room instead of a conversation: `roomId` is
   * the room's id. */
  onRoomCreated?: (roomId: string, title: string) => void;
  /** `lastUserText`/`lastAssistantText` are this turn's last user message and
   * the assistant's final text reply — both extracted synchronously from the
   * log, no round-trip needed. `App` uses `lastAssistantText` (cleaned up and
   * truncated) as the OS notification's body, falling back to `lastUserText`
   * when the turn produced no text (e.g. tool-only response). */
  onTurnComplete?: (result: { stopped: boolean; lastUserText: string | null; lastAssistantText: string | null }) => void;
  onTurnActiveChange?: (active: boolean) => void;
  /** Title inferred from the first prompt (or from a live rename on another
   * device) arriving over this session's WS — see sharedSession.ts. */
  onTitle?: (title: string) => void;
  /** Message sent — only used to bump the session to the top of the sidebar
   * (ordering by last interaction); the relay already persists this on its
   * own (SharedSession.onActivity), this callback is just the local
   * optimistic update, no round-trip. */
  onActivity?: () => void;
  /** `anywh-bg` jobs currently observed in this session, whenever the list
   * changes — same pattern as `onTurnActiveChange`: `App`
   * uses this to feed the tab/sidebar badge, which needs to know even with
   * the tab out of focus (it stays mounted, WS alive). */
  onBackgroundJobsChange?: (jobs: BackgroundJobSummary[], failedJobs: FailedBackgroundJobSummary[]) => void;
  /** The in-flight turn's real start instant and its latest tool call, as
   * one line — `null` between turns. Same "report up via ref" pattern as
   * `onBackgroundJobsChange`: the background-activity tray lists this tab as
   * a running agent while it isn't focused, and needs both to say for how
   * long and doing what. */
  onTurnProgressChange?: (progress: TurnProgress | null) => void;
  /** Registers this session's own `cancelBackgroundJob`/
   * `dismissFailedBackgroundJob`/`stopTurn` for the global background-activity
   * tray (`StatusBar`) to call into from OUTSIDE this tab — the tray shows
   * activity from every open tab, not just the focused one, and each tab's
   * `RelayClient`/WebSocket only exists inside that tab's own `ChatPanel`.
   * Called once on mount with the (stable, `useCallback`'d) functions, and
   * again with `null` on unmount to deregister. */
  onBackgroundActionsReady?: (actions: BackgroundJobActions | null) => void;
  /** Session deleted, by this device or another one — see
   * sharedSession.ts::closeAllClients. */
  onDeleted?: () => void;
  /** This session's connection state — `App` uses this to feed iOS's
   * consolidated top bar, which lives outside ChatPanel. */
  onConnectedChange?: (connected: boolean) => void;
  /** Label of the model the session is on (`null` until known) — for chrome
   * that lives outside the panel, like the iOS native top bar. */
  onModelLabelChange?: (label: string | null) => void;
  /** This tab's group, for portaling the files/terminal toggle pair into
   * that group's side panel rail (see `usePanelTogglesSlot`) — `null` on compact/iOS,
   * where panels aren't available and nothing is portaled regardless. */
  groupId?: string | null;
  /** Embedded terminal — desktop only, `App` passes `undefined` on
   * iOS/compact viewport and the toggle doesn't even appear. */
  terminal?: {
    open: boolean;
    onToggle: () => void;
  };
  /** Work dir file panel — same desktop-only gating as `terminal`. */
  files?: {
    open: boolean;
    onToggle: () => void;
  };
  /** Opens a path mentioned in assistant text in the file panel — `App`
   * passes `undefined` on compact/iOS (there's no file panel to open it in
   * there). */
  onOpenPath?: (path: string) => void;
  /** Opens one of a bot's tasks in its side panel, from a line of its
   * conversation ("Asked you about task #2") — only a bot's tab has it. */
  onOpenTask?: (n: number) => void;
  /** Only the active tab should react to Tauri's native drag-and-drop —
   * unlike the old HTML5 DnD (scoped by the DOM itself), the native event
   * reaches ALL mounted instances (background tabs stay mounted),
   * so each `ChatPanel` needs to know whether it's its turn to handle the
   * drop. */
  isActiveTab: boolean;
  /** Draws a composer of the embedder's own in place of the session one —
   * a room agent's side panel keeps its compact box. The log, the choice
   * card and the session's socket stay this panel's, so there is still
   * exactly one connection. */
  renderComposer?: (session: EmbeddedComposerSession) => ReactNode;
  /** This is a room agent's conversation shown beside the room's canvas,
   * where its subagents already have a card each: the log says that they were
   * launched instead of drawing one row for every one. */
  besideRoom?: boolean;
}

/** Message editing — counts how many `kind: "user"` entries exist
 * between `id` and the end of `entries` (inclusive), counting from the end
 * (`1` = the last one). Always computable from what's already loaded: history
 * pagination loads back-to-front, so anything AFTER an already-rendered
 * message is also already loaded. `null` if `id` isn't found (shouldn't
 * happen — the id comes from an entry rendered right now). */
function computeFromEnd(entries: LogEntry[], id: string): number | null {
  let count = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.kind !== "user") continue;
    count++;
    if (entry.id === id) return count;
  }
  return null;
}

export function ChatPanel({
  profile,
  sessionId,
  isNewConversation,
  onRoomCreated,
  onTurnComplete,
  onTurnActiveChange,
  onBackgroundJobsChange,
  onTurnProgressChange,
  onBackgroundActionsReady,
  onTitle,
  onActivity,
  onDeleted,
  onConnectedChange,
  onModelLabelChange,
  groupId = null,
  terminal,
  files,
  onOpenPath,
  onOpenTask,
  isActiveTab,
  renderComposer,
  besideRoom,
}: ChatPanelProps) {
  const dict = useDict();
  const mentionTargets = useMentionTargets();
  const log = useMessageLog();
  // Recomputed only when an entry is actually appended — `log.entries` keeps
  // its identity while text streams in (that lands in `streamingText`), so
  // this doesn't walk the log once per token.
  const logRef = useRef(log);
  logRef.current = log;
  // A reconnection keeps the conversation on screen and rebuilds it behind the
  // scenes. The relay resends the whole tail (`history_page`) on every
  // connection, so the new log is assembled off screen — the tail plus the
  // older pages that were loaded before the drop (up to
  // `MAX_RESYNC_OLDER_PAGES`) — and swapped in with one `replace`. `null` when
  // no resync is running; while it is, everything live waits in `queue` and is
  // applied, in order, right after the swap.
  const resyncRef = useRef<Resync | null>(null);
  const hydratedRef = useRef(false);
  const loadOlderRef = useRef<(beforeCursor: number) => void>(() => {});
  const whenResynced = (apply: () => void): void => {
    if (resyncRef.current) resyncRef.current.queue.push(apply);
    else apply();
  };
  const continueResync = (resync: Resync, latest: HistoryPageMessage): void => {
    const tail = resync.tail;
    if (!tail) return;
    const reachedOldest = resync.target === null || !latest.hasMore || latest.cursor <= resync.target;
    if (!reachedOldest && resync.older.length < MAX_RESYNC_OLDER_PAGES) {
      loadOlderRef.current(latest.cursor);
      return;
    }
    // Older pages arrive newest first.
    const older = [...resync.older].reverse();
    logRef.current.replace({ messages: [...older.flatMap((page) => page.messages), ...tail.messages], cursor: latest.cursor, hasMore: latest.hasMore });
    resync.draining = true;
    setResyncing(false);
  };
  // Same pattern as `logRef`: the drop handler and the copy callback are
  // deliberately built once (empty dep arrays), so they can't close over a
  // dictionary that changes when the language does.
  const dictRef = useRef(dict);
  dictRef.current = dict;
  // Only this tab's group's own active tab may claim the slot — with split
  // groups, `isActiveTab` can be true for more than one tab at once (one per
  // group).
  const panelTogglesSlot = usePanelTogglesSlot(isActiveTab ? groupId : null);
  const isActiveTabRef = useRef(isActiveTab);
  isActiveTabRef.current = isActiveTab;
  const onTurnActiveChangeRef = useRef(onTurnActiveChange);
  onTurnActiveChangeRef.current = onTurnActiveChange;
  const onBackgroundJobsChangeRef = useRef(onBackgroundJobsChange);
  onBackgroundJobsChangeRef.current = onBackgroundJobsChange;
  const onTurnProgressChangeRef = useRef(onTurnProgressChange);
  onTurnProgressChangeRef.current = onTurnProgressChange;
  const onBackgroundActionsReadyRef = useRef(onBackgroundActionsReady);
  onBackgroundActionsReadyRef.current = onBackgroundActionsReady;
  const onTitleRef = useRef(onTitle);
  onTitleRef.current = onTitle;
  const onDeletedRef = useRef(onDeleted);
  onDeletedRef.current = onDeleted;

  // The relay resends the whole session history on every new connection
  // (`SharedSession.addClient`), including `turn_complete` from old turns —
  // necessary to rebuild the message log when reopening a tab, but shouldn't
  // count as "turn complete" for the badge/notification. `caughtUpRef` only
  // becomes `true` after the `caught_up` marker, which the relay sends right
  // after the replay — from then on events are truly live.
  const caughtUpRef = useRef(false);
  // The first `caught_up` of this tab has arrived: from then on the log is on
  // screen for good. Never goes back to `false` — a reconnection keeps the
  // conversation visible (the skeleton is only for the first load) and
  // resyncs it behind the scenes (`resyncRef`). It also stands in for "the
  // relay has told us its state at least once" (`cwd`, agent, model).
  const [hydrated, setHydrated] = useState(false);
  // `caught_up` of the CURRENT connection: false from the moment a reconnect
  // starts until the relay finishes its burst of state.
  const [caughtUp, setCaughtUp] = useState(false);
  // A resync is rebuilding the log (see `resyncRef`): the screen still shows
  // the old one, and anything that would go to the relay has to wait.
  const [resyncing, setResyncing] = useState(false);

  const images = useImageUpload(profile, (message) => window.alert(message));
  const chatMedia = useRelayChatMedia(profile, sessionId);
  // A relay from before `/files/media` would answer every tile with a 404,
  // read as "no longer available": there the log keeps showing an image as
  // its caption, until the relay is updated (it is asked again meanwhile).
  const relayFeatures = useRelayFeatures(profile, "chat_media");
  const chatMediaServed = !lacksFeature(relayFeatures, "chat_media");
  // Either composer answers to the same handle; only the native one can close
  // the keyboard on its own (`blurIfFocused`).
  const composerRef = useRef<NativeComposerHandle>(null);
  const messageLogRef = useRef<MessageLogHandle>(null);
  // iOS: the "jump to end" arrow is native, the log tells us when to show it.
  const [scrollToEndVisible, setScrollToEndVisible] = useState(false);
  // iOS: the web stack floating above the native composer (the cwd row; a
  // pending question is native, see `NativeChoiceSheet`). Its height pads the
  // log and lifts the native arrow above it.
  const floatingStackRef = useRef<HTMLDivElement>(null);
  const [floatingStackHeight, setFloatingStackHeight] = useState(0);
  const nativeBottomInset = useNativeBottomInset();
  useEffect(() => {
    const el = floatingStackRef.current;
    if (!isIOS() || !el) return;
    const observer = new ResizeObserver(() => setFloatingStackHeight(Math.round(el.getBoundingClientRect().height)));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Message editing. `fromEnd` is computed once, at the moment of
  // clicking "edit" (`computeFromEnd`), and stored here instead of
  // recomputed at save time — avoids depending on the log not having changed
  // in between. `editTargetRef`/`performEditRef` exist so
  // `onStartEdit`/`onSaveEdit`/`onSend` always read the latest value without
  // entering as a dependency of any `useCallback` — that's what keeps those
  // callbacks' identity stable across renders (see the `memo` comment in
  // `Message.tsx`: without this, ALL bubbles would lose the memo bail-out on
  // every `ChatPanel` render, not just the one being edited).
  const [editTarget, setEditTarget] = useState<{ id: string; fromEnd: number } | null>(null);
  const editTargetRef = useRef(editTarget);
  editTargetRef.current = editTarget;
  const performEditRef = useRef<(id: string, text: string) => void>(() => {});

  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  // Tauri's native drag-and-drop (`onDragDropEvent`), not HTML5 DnD — the
  // previous version (DOM dragenter/dragover/drop + `dragDropEnabled:
  // false`) was never actually confirmed with a real drag on macOS (only on
  // Windows); the user reported nothing happened there, consistent
  // with known WKWebView bugs around this browser API. The native event
  // delivers the file's real path on disk — read via the Rust command
  // `read_dropped_file` (raw bytes, without going through the browser's
  // `File` API) and wrapped in a local `File` to reuse the same upload
  // pipeline as the attach button.
  //
  // The event reaches ALL mounted tabs (background tabs stay mounted),
  // not just the visible one — hence the `isActiveTabRef` guard.
  // It also reaches every panel sharing the window (the file panel has its
  // own native drop target since it added drag-and-drop upload) — `position`
  // (physical pixels) is checked against this component's own bounding
  // element via `elementFromPoint` so a drop over the file panel is left
  // entirely to its own handler instead of also being attached here.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;

    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (!isActiveTabRef.current) return;

        if (event.payload.type === "leave") {
          setIsDraggingOver(false);
          return;
        }

        const { x, y } = physicalPositionToClientPoint(event.payload.position);
        const target = document.elementFromPoint(x, y);
        const withinChat = containerRef.current?.contains(target) ?? false;

        if (event.payload.type === "drop") {
          setIsDraggingOver(false);
          if (!withinChat) return;
          const paths = event.payload.paths;
          void (async () => {
            const files: File[] = [];
            for (const path of paths) {
              try {
                const buffer = await invoke<ArrayBuffer>("read_dropped_file", { path });
                const name = path.split(/[\\/]/).pop() ?? dictRef.current.chat.composer.droppedFile;
                files.push(new File([buffer], name, { type: guessMimeFromExtension(name) }));
              } catch (error) {
                console.error("[anywh] failed to read dropped file:", path, error);
              }
            }
            if (files.length > 0) {
              await images.addFiles(files);
              composerRef.current?.focus();
            }
          })();
        } else {
          setIsDraggingOver(withinChat);
        }
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      });

    return () => {
      cancelled = true;
      unlisten?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Covers from clicking "Send" until the turn ends (success or error) — not
  // just the model's response time, also the network round trip, to never
  // give a stuck feeling (user feedback). Stores the start instant (not just
  // a boolean) so `TurnIndicator` can time from the turn's real start, not
  // from when this component found out — important for the device that
  // DIDN'T send the message (see `onTurnState` below, a finding from testing
  // multi-device: without this only the sender saw the "thinking"
  // indicator). Optimistic here (`Date.now()` on the send click, before the
  // round trip with the relay), corrected by the real `startedAt` as soon as
  // `onTurnState` arrives.
  const [turnStartedAt, setTurnStartedAt] = useState<number | null>(null);
  const turnInFlight = turnStartedAt !== null;

  // Reports the state to the Tab (`isRunning`) via ref — background tabs
  // stay mounted, so this also covers turns running outside the
  // currently visible tab/profile.
  useEffect(() => {
    onTurnActiveChangeRef.current?.(turnInFlight);
  }, [turnInFlight]);

  // Profile's default folder (Settings) trying to apply itself on a new
  // conversation — see the effect right below `useRelayClient`. If the relay
  // refuses (deleted folder, no permission), the error shouldn't turn into
  // an alert with no user action behind it: this flag makes `onSetCwdError`
  // swallow only THIS failure, keeping the normal alert for a manual switch
  // via `WorkingDirectoryButton`.
  const suppressNextCwdErrorRef = useRef(false);

  const {
    connected,
    cwd,
    cwdLocked,
    agentId,
    permissionMode,
    permissionModes,
    model,
    modelCatalog,
    contextUsage,
    protocolMismatch,
    compactBoundary,
    suggestion,
    dismissSuggestion,
    sendMessage,
    mentionBot,
    stopTurn,
    setCwd,
    setAgent,
    setPermissionMode,
    setModel,
    effort,
    setEffort,
    clearConversation,
    requestContextBreakdown,
    loadOlderHistory,
    backgroundJobs,
    cancelBackgroundJob,
    failedBackgroundJobs,
    dismissFailedBackgroundJob,
    editMessage,
    draft,
    setDraft,
    setPresence,
    choicePrompt,
    answerChoice,
  } = useRelayClient(profile, sessionId, {
    onEvent: (event) => whenResynced(() => logRef.current.handleEvent(event)),
    onReconnecting: () => {
      caughtUpRef.current = false;
      setCaughtUp(false);
      if (!hydratedRef.current) {
        // Still on the first load: nothing worth keeping on screen, and the
        // tail may already have been hydrated by the attempt that dropped.
        logRef.current.reset();
        return;
      }
      // Whatever a resync interrupted by this drop had collected is stale.
      resyncRef.current = { target: null, tail: null, older: [], queue: [], draining: false };
      setResyncing(true);
    },
    // `/clear` — the conversation stays on screen, it just became empty.
    onConversationReset: () => whenResynced(() => logRef.current.reset()),
    // Initial history tail — arrives before `onCaughtUp`. The first one
    // hydrates the log with a single dispatch; one that comes with a
    // reconnection starts a resync instead (see `resyncRef`).
    onHistoryPage: (page) => {
      const resync = resyncRef.current;
      if (!resync) {
        logRef.current.hydrate(page);
        return;
      }
      resync.target = logRef.current.historyCursor;
      resync.tail = page;
      continueResync(resync, page);
    },
    // Older turns: requested by scrolling up, or by a resync rebuilding the
    // pages that were loaded before the drop.
    onOlderHistory: (page) => {
      const resync = resyncRef.current;
      if (!resync) {
        logRef.current.prependHistory(page);
        return;
      }
      if (!resync.tail) return;
      resync.older.push(page);
      continueResync(resync, page);
    },
    // Message edited on ANOTHER device connected to this session — the log
    // is swapped for the truncated history in one dispatch, without touching
    // `caughtUpRef`: this device is already caught up, it's not a real
    // reconnection.
    onHistoryTruncated: (page) => whenResynced(() => logRef.current.replace(page)),
    onEditMessageError: (code) => window.alert(dict.errors.editMessage[code]),
    onChoiceAnswerError: (code) => window.alert(dict.errors.answerChoice[code]),
    onCaughtUp: () => {
      caughtUpRef.current = true;
      hydratedRef.current = true;
      setCaughtUp(true);
      setHydrated(true);
    },
    onTurnComplete: (stopped, durationMs) =>
      whenResynced(() => {
        logRef.current.handleTurnComplete(stopped, durationMs);
        setTurnStartedAt(null);
        if (!caughtUpRef.current) return;
        const entries = [...logRef.current.entries].reverse();
        // A room card's text is the relay's prompt, not something the person said.
        const lastUserEntry = entries.find((entry) => entry.kind === "user");
        const lastTextEntry = entries.find((entry) => entry.kind === "text");
        onTurnComplete?.({
          stopped,
          lastUserText: lastUserEntry?.kind === "user" && !lastUserEntry.room ? lastUserEntry.text : null,
          lastAssistantText: lastTextEntry?.kind === "text" ? lastTextEntry.text : null,
        });
      }),
    onTurnError: (message, failureClass) =>
      whenResynced(() => {
        logRef.current.handleTurnError(message, failureClass);
        setTurnStartedAt(null);
      }),
    // A turn in progress is SESSION state, not sender state — without this,
    // a device that didn't start the turn (or that connects mid-turn) would
    // never see the "thinking" indicator/timer (a real finding from testing
    // multi-device). The relay's `startedAt` corrects the timer to the real
    // start; the send's optimistic `setTurnStartedAt(Date.now())`
    // (Composer.onSend) already covers the instant between the click and
    // this event coming back.
    onTurnState: (state) => whenResynced(() => setTurnStartedAt(state.active ? (state.startedAt ?? Date.now()) : null)),
    onSetCwdError: (code) => {
      if (suppressNextCwdErrorRef.current) {
        suppressNextCwdErrorRef.current = false;
        return;
      }
      window.alert(`${dict.errors.setCwdTitle}: ${dict.errors.setCwd[code]}`);
    },
    onSessionTitle: (title) => onTitleRef.current?.(title),
    onSessionDeleted: () => onDeletedRef.current?.(),
  });

  // The relay will take what we send: socket open, its burst of state
  // received, and no resync swapping the log. The gate for everything that
  // goes to the relay; typing stays allowed.
  const live = connected && caughtUp && !resyncing;
  const { locale } = useLocale();
  // A resume-budget 429 says when the machine can be woken again, and
  // nothing is attempted before then, so "reconnecting" would be a promise
  // the app isn't keeping. Read from the broker's own hold, which ends on
  // the clock: once that time passes the line goes back to "reconnecting",
  // whatever the next attempt runs into (the machine asleep, say).
  const wakeHold = useWakeHold(profile.id);
  const wakeBlockedUntil = connected ? null : wakeHold;
  // Stopping is something the relay has to hear, same as sending.
  const stopTurnWhenLive = useCallback(() => {
    if (live) stopTurn();
  }, [live, stopTurn]);

  // Tells the relay whether this conversation is in front of the person, so
  // it can skip the remote push for one they are already reading. Every
  // mounted tab says so, not just the visible one: a background tab is the
  // one that has to say "no".
  const windowFocused = useWindowFocus();
  // An open desktop window nobody has touched for two minutes is not being
  // watched; a phone's screen being on already says someone is there.
  const idle = useUserIdle(PRESENCE_IDLE_MS, !isIOS());
  const watching = isActiveTab && windowFocused && !idle;
  useEffect(() => {
    setPresence(watching);
  }, [watching, setPresence]);

  // Applies the profile's default path (Settings) as soon as the new
  // conversation receives its first `cwd_state` — the relay always delivers
  // its own default at this moment (a session never starts locked, see
  // comment in `WorkingDirectoryButton`), so this is the same as the user
  // picking the folder right away, just automatic. Runs at most once per tab
  // (`appliedDefaultPathRef`): after that the user can switch freely without
  // the effect insisting on going back to the default on every re-render.
  const appliedDefaultPathRef = useRef(false);
  // `isNewConversation` stays true after the first send (the tab keeps its
  // flag until it is replaced), so "a new session started" is once per panel.
  const sessionStartedRef = useRef(false);
  useEffect(() => {
    if (!isNewConversation || appliedDefaultPathRef.current || cwd === null) return;
    appliedDefaultPathRef.current = true;
    const defaultPath = getDefaultPath(profile.id);
    if (defaultPath && defaultPath !== cwd) {
      suppressNextCwdErrorRef.current = true;
      setCwd(defaultPath);
    }
  }, [isNewConversation, cwd, profile.id, setCwd]);

  // Prompt-draft feature: restore whatever was saved for this tab, but only
  // once — `draft` keeps arriving on every `draft_state` broadcast (e.g. an
  // echo of our own debounced save, or a change from another device on the
  // same session), and reapplying those into the composer would clobber text
  // the user is actively typing here. Same "apply once" idiom as
  // `appliedDefaultPathRef` above; never resets because `ChatPanel` is
  // mounted once per tab for its whole lifetime (`key={tab.id}` in App.tsx,
  // TabGroupLayout's flat panel layer).
  const appliedDraftRef = useRef(false);
  useEffect(() => {
    if (draft === null || appliedDraftRef.current) return;
    appliedDraftRef.current = true;
    if (draft) composerRef.current?.setContent(draft);
  }, [draft]);

  // Applies the profile's model preference (Settings) on a new conversation
  // — same reasoning as the default-folder effect above, but triggered on
  // `hydrated` (post `caught_up`) instead of `cwd !== null`: the relay's
  // initial `model_state` can genuinely arrive as `null` (session never had
  // `/model`), which would make it indistinguishable from "hasn't arrived
  // yet" — `hydrated` already guarantees that first `model_state` (always sent
  // before `caught_up`, see `SharedSession.addClient`) has been processed.
  //
  // Also waits on the session's agent's catalog, and only applies a
  // preference that catalog actually lists: a preference is a model id of
  // ONE agent ("opus" means nothing to Codex), so it can't be applied
  // blindly to whichever agent this session runs.
  // The profile's default agent goes first, on a new conversation only: the
  // model preference below is one agent's model id, so it must be judged
  // against the agent the conversation ends up on. `agentSettled` flips once
  // the session reports the resolved agent (or the lookup/switch gives up).
  const [agentSettled, setAgentSettled] = useState(false);
  const [switchingTo, setSwitchingTo] = useState<string | null>(null);
  const appliedAgentPreferenceRef = useRef(false);
  useEffect(() => {
    if (!isNewConversation || appliedAgentPreferenceRef.current || !hydrated || !agentId) return;
    appliedAgentPreferenceRef.current = true;
    getHostInfo(profile)
      .then((info) => {
        const selectable = (info.agents ?? []).map((agent) => agent.id);
        const target = resolveDefaultAgent(profile.agentPreference, profile.lastUsedAgentId, selectable);
        if (target === agentId || !selectable.includes(target)) {
          setAgentSettled(true);
          return;
        }
        setAgent(target);
        setSwitchingTo(target);
      })
      .catch(() => setAgentSettled(true));
  }, [isNewConversation, hydrated, agentId, profile, setAgent]);
  useEffect(() => {
    if (switchingTo === null) return;
    if (agentId === switchingTo) {
      setAgentSettled(true);
      return;
    }
    const giveUp = setTimeout(() => setAgentSettled(true), 3000);
    return () => clearTimeout(giveUp);
  }, [switchingTo, agentId]);
  const agentPreferenceDone = !isNewConversation || agentSettled;
  // What the iOS top bar's agent entry offers; the desktop composer's menu
  // fetches its own.
  const hostAgents = useHostAgents(profile, isIOS());

  const appliedModelPreferenceRef = useRef(false);
  useEffect(() => {
    if (!isNewConversation || appliedModelPreferenceRef.current || !hydrated || !agentId || !modelCatalog || !agentPreferenceDone) return;
    appliedModelPreferenceRef.current = true;
    const preferredModel = getPreferredModel(profile.id, agentId);
    const applyModel = preferredModel !== null && preferredModel !== model && catalogHasModel(modelCatalog, preferredModel);
    if (applyModel) setModel(preferredModel);
    // The last-used effort rides along, but only if the model this
    // conversation ends up on lists it (the relay refuses it otherwise). Sent
    // after `set_model` on the same socket, so it's judged against that model.
    const lastEffort = getLastEffort(profile.id, agentId);
    const targetModel = applyModel ? preferredModel : model;
    if (lastEffort !== null && lastEffort !== effort && modelAcceptsEffort(modelCatalog, targetModel, lastEffort)) setEffort(lastEffort);
  }, [isNewConversation, hydrated, agentId, modelCatalog, agentPreferenceDone, model, effort, profile.id, setModel, setEffort]);

  // Records the model in use as the profile's "last used" whenever
  // it changes to a concrete value — covers manual switching (`ModelButton`,
  // `/model`) and the pre-selection above itself, on purpose: turning
  // "lastUsed" mode back on later shouldn't lose what ran while "fixed" was
  // active.
  useEffect(() => {
    if (model && agentId) setLastModel(profile.id, agentId, model);
  }, [model, agentId, profile.id]);

  // Same as above for the effort: remembered on every concrete change (a
  // reset to the default isn't one, so a model switch can't erase the pick).
  useEffect(() => {
    if (effort && agentId) setLastEffort(profile.id, agentId, effort);
  }, [effort, agentId, profile.id]);

  // Same pattern as `onTurnActiveChange` above: reports to the Tab via ref —
  // background tabs stay mounted, so this also covers a job
  // finishing outside the currently visible tab/profile.
  useEffect(() => {
    onBackgroundJobsChangeRef.current?.(backgroundJobs, failedBackgroundJobs);
  }, [backgroundJobs, failedBackgroundJobs]);

  // Only the latest call, and only as a string: the effect below then fires
  // once per tool call rather than once per log append, so a busy turn in a
  // background tab doesn't re-render `App` more than the tray needs.
  const latestToolCall = useMemo(
    () => (turnStartedAt === null ? null : (recentToolCallLines(log.entries, cwd, { limit: 1 })[0] ?? null)),
    [turnStartedAt, log.entries, cwd],
  );
  // Which calls have a subagent behind them. Keyed by the ids, not the record:
  // the record gets a new reference on every progress update, and the log only
  // cares about which calls it names.
  // A subagent that failed has no card left to tell its story (the card is for
  // running ones), so its call must stay on screen — see `isTaskShown`.
  const spawnedKey = Object.values(log.subagents)
    .filter((subagent) => subagent.status !== "failed")
    .map((subagent) => subagent.toolUseId)
    .join(",");
  const spawnedSubagentIds = useMemo(() => new Set(spawnedKey === "" ? [] : spawnedKey.split(",")), [spawnedKey]);
  const subagents = useMemo(() => runningSubagents(log.entries, log.subagents, cwd), [log.entries, log.subagents, cwd]);

  // Keyed on the serialized list so the effect below only reports a change
  // the tray can actually show — not every `log.entries` identity change.
  const traySubagentsKey = JSON.stringify(
    subagents.map(({ toolUseId, description, activity, startedAt }): TraySubagent => ({ toolUseId, description, activity, startedAt })),
  );

  useEffect(() => {
    onTurnProgressChangeRef.current?.(
      turnStartedAt === null
        ? null
        : { startedAt: turnStartedAt, latestToolCall, subagents: JSON.parse(traySubagentsKey) as TraySubagent[] },
    );
  }, [turnStartedAt, latestToolCall, traySubagentsKey]);

  // Desktop: the background work this conversation launched sits right after
  // the latest message, inside the scrolling log — not pinned above the
  // composer — so it reads as the tail of the conversation and scrolls with
  // it. Memoized because `MessageLog` is `memo`'d and this would otherwise be
  // a new element on every `ChatPanel` render.
  // Signing the session's agent back in, from the chat that needs it: a
  // strip above the composer while the profile's agent has no login, and the
  // same action on a turn that failed for one. The desktop knows from the
  // plan usage watch `App` keeps; iOS reads no plan usage, so it asks the
  // relay's agent list instead, while the chat is connected.
  const planUsageSignedOut = useAgentSignedOut(profile.id, agentId);
  const catalogLogin = useCatalogSignedOut(profile, agentId, isIOS() && live);
  const agentSignedOut = isIOS() ? catalogLogin.signedOut : planUsageSignedOut;
  const recheckCatalogLogin = catalogLogin.recheck;
  // Sending is blocked on this reading, so it has to be current: read the
  // login again when the strip appears, on each blocked send, and after a
  // sign-in.
  const recheckLogin = useCallback(() => {
    if (!agentId) return;
    if (isIOS()) recheckCatalogLogin();
    else requestPlanUsageRefresh(profile.id, agentId);
  }, [profile.id, agentId, recheckCatalogLogin]);
  useEffect(() => {
    // The agent list was read just now; only the plan usage reading can be stale.
    if (agentSignedOut && !isIOS()) recheckLogin();
  }, [agentSignedOut, recheckLogin]);
  // A turn that failed for a lost login is news the agent list may not have
  // had when it was read: read it again (iOS; the desktop's watch re-reads).
  const lastAuthErrorId = useMemo(() => {
    const last = log.entries[log.entries.length - 1];
    return last?.kind === "error" && last.failureClass === "auth" ? last.id : null;
  }, [log.entries]);
  useEffect(() => {
    if (lastAuthErrorId !== null && isIOS()) recheckCatalogLogin();
  }, [lastAuthErrorId, recheckCatalogLogin]);
  const [agentLoginOpen, setAgentLoginOpen] = useState(false);
  const agentLoginTarget = useMemo<AgentLoginTarget | null>(() => (agentId ? { profile, runtimeId: agentId } : null), [profile, agentId]);
  const agentDisplayName = agentId ? agentName(dict.chat.composer.agentNames, agentId) : "";
  const reconnect = useMemo(
    () =>
      agentId
        ? {
            label: dict.chat.agentSignedOut.reconnect.split("{agent}").join(agentDisplayName),
            explanation: dict.chat.agentSignedOut.turnFailed.split("{agent}").join(agentDisplayName),
            onClick: () => setAgentLoginOpen(true),
          }
        : undefined,
    [agentId, agentDisplayName, dict],
  );
  const sendBlockedReason = agentSignedOut
    ? dict.chat.agentSignedOut.sendBlocked.split("{agent}").join(agentDisplayName)
    : !live
      ? dict.chat.connection.sendBlocked
      : undefined;

  const hasLaunchedInBackground = backgroundJobs.length > 0 || subagents.length > 0;
  const logTrailing = useMemo(
    () =>
      isIOS() || !hasLaunchedInBackground ? null : (
        <div className="flex flex-col gap-2 pt-1 pb-2.5">
          <LaunchedInBackground
            profile={profile}
            sessionId={sessionId}
            live={isActiveTab}
            jobs={backgroundJobs}
            onCancelJob={cancelBackgroundJob}
            agents={subagents}
            onStopAgent={stopTurnWhenLive}
          />
        </div>
      ),
    // `profile` is a fresh object on most renders; its id is what matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      hasLaunchedInBackground,
      profile.id,
      sessionId,
      isActiveTab,
      backgroundJobs,
      cancelBackgroundJob,
      subagents,
      stopTurnWhenLive,
    ],
  );

  // Registers this tab's own background-job actions once (all three are
  // `useCallback`'d with no deps in `useRelayClient`, so their identity is
  // stable across reconnects — no need to re-register on every change) and
  // deregisters on unmount, so the global tray never holds a stale entry for
  // a closed tab.
  useEffect(() => {
    onBackgroundActionsReadyRef.current?.({ cancelBackgroundJob, dismissFailedBackgroundJob, stopTurn: stopTurnWhenLive });
    return () => onBackgroundActionsReadyRef.current?.(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onConnectedChangeRef = useRef(onConnectedChange);
  onConnectedChangeRef.current = onConnectedChange;
  useEffect(() => {
    onConnectedChangeRef.current?.(connected);
  }, [connected]);

  const onModelLabelChangeRef = useRef(onModelLabelChange);
  onModelLabelChangeRef.current = onModelLabelChange;
  const modelLabel = activeModelLabel(modelCatalog, model);
  useEffect(() => {
    onModelLabelChangeRef.current?.(modelLabel);
  }, [modelLabel]);

  // Message editing: truncates locally (optimistic, like a normal
  // send) and sends `edit_message` — the relay stops the current turn (if
  // any), cuts the real transcript at the right point and runs a new turn.
  // If `target.id` no longer matches the requested `id` (e.g. another edit
  // already ran in between), ignores instead of truncating in the wrong
  // spot.
  performEditRef.current = (id, newText) => {
    const target = editTargetRef.current;
    if (!target || target.id !== id || !live) return;
    log.editUserMessage(id, newText);
    editMessage(target.fromEnd, newText);
    setTurnStartedAt(Date.now());
    setEditTarget(null);
    dismissSuggestion();
    onActivity?.();
  };

  // Stable identity (refs inside, not depending on state/props in the deps
  // array) — see the comment at the top of the component about why this
  // matters for `UserBubble`/`MessageLog`'s `memo`.
  const onStartEdit = useCallback((id: string, text: string) => {
    const fromEnd = computeFromEnd(logRef.current.entries, id);
    if (fromEnd === null) return;
    setEditTarget({ id, fromEnd });
    // On iOS editing happens via the composer (the bubble doesn't
    // turn into an input there) — fills it with the original text and shows
    // the warning (see JSX below). On desktop this does nothing:
    // `editingMessageId` is already enough for `UserBubble` to turn into a
    // `<textarea>` on its own.
    if (isIOS()) {
      composerRef.current?.setContent(text);
      composerRef.current?.focus();
    }
  }, []);

  const onCancelEdit = useCallback(() => {
    setEditTarget(null);
    if (isIOS()) composerRef.current?.setContent("");
  }, []);

  const onSaveEdit = useCallback((id: string, text: string) => {
    performEditRef.current(id, text);
  }, []);

  const onCopyMessage = useCallback((text: string) => {
    navigator.clipboard.writeText(text).catch(() => {
      window.alert(dictRef.current.chat.message.copyFailed);
    });
  }, []);

  loadOlderRef.current = loadOlderHistory;
  // The screen already shows the swapped log (`setResyncing(false)` rendered):
  // now the events that arrived during the resync can be applied, in order.
  // `resyncRef` is only cleared here, so one that lands in between still
  // queues behind them.
  useEffect(() => {
    const resync = resyncRef.current;
    if (resyncing || !resync?.draining) return;
    while (resync.queue.length > 0) resync.queue.shift()?.();
    resyncRef.current = null;
  }, [resyncing]);

  // Fired by `MessageLog` when scrolling near the top —
  // the guard lives here (not just in `MessageLog`) because `logRef` is the
  // most up-to-date source of truth for pagination state, without depending
  // on a re-render.
  const handleLoadOlderHistory = useCallback(() => {
    const current = logRef.current;
    if (!live || current.loadingOlderHistory || !current.hasMoreHistory || current.historyCursor === null) return;
    current.beginLoadingOlderHistory();
    loadOlderHistory(current.historyCursor);
  }, [live, loadOlderHistory]);

  // Focuses the composer as soon as a new conversation's tab mounts — lets
  // you type right away without clicking the field (e.g. Ctrl/Cmd+N and
  // start typing immediately).
  useEffect(() => {
    if (isNewConversation) composerRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The message log itself is on screen (not the idle state or the skeleton).
  const showingIdle = (isNewConversation || hydrated) && log.entries.length === 0 && log.streamingEntries.length === 0;
  // The new-session screen's type choice: a room is opened from the same
  // composer, whose agent/model/effort become its principal.
  const [sessionType, setSessionType] = useState<SessionType>("conversation");
  // Only before the conversation has had a turn: a tab that was emptied with
  // /clear is still the same session, and a room cannot be made out of it.
  const canChooseType = Boolean(isNewConversation) && showingIdle && !isIOS() && !cwdLocked;
  const roomMode = canChooseType && sessionType === "room";
  const openingRoomRef = useRef(false);
  const showingLog = hydrated && !showingIdle;
  useEffect(() => {
    if (!showingLog) setScrollToEndVisible(false);
  }, [showingLog]);
  const logBottomPadding = nativeBottomInset + 8 + floatingStackHeight;
  // iOS without a composer of its own (a room agent's panel brings one): the
  // composer is native, and so are a pending question (`NativeChoiceSheet`
  // instead of `ChoiceCard`) and the working directory (`NativeCwdPicker`
  // instead of `WorkingDirectoryButton`).
  const nativeComposer = !renderComposer && isIOS();
  // How those show a path: from `~` on the relay's machine.
  const relayHomePath = useRelayHome(profile, nativeComposer);

  const openRoom = (text: string, sentImages: PendingAttachment[]): void => {
    if (openingRoomRef.current) return;
    openingRoomRef.current = true;
    const firstLine = text.trim().split("\n")[0] ?? "";
    const title = firstLine.length > 80 ? `${firstLine.slice(0, 79).trimEnd()}…` : firstLine;
    const firstMessage = buildWireMessage(text, sentImages);
    createRoom(profile, {
      // Delivered by the relay with the room, so it cannot be lost between
      // two sockets.
      firstMessage,
      agentId: agentId ?? undefined,
      model: model ?? undefined,
      effort: effort ?? undefined,
      permissionMode: permissionMode ?? undefined,
      cwd: cwd ?? undefined,
      title: title === "" ? undefined : title,
    }).then(
      (roomId) => {
        images.clearWithoutRevoke();
        onRoomCreated?.(roomId, title);
      },
      (error: unknown) => {
        openingRoomRef.current = false;
        console.error("[anywh] failed to open a room", error);
        // The composer was cleared when the message was sent; what was typed
        // comes back, so a failure costs a retry and not the text.
        composerRef.current?.setContent(text);
        window.alert(dict.sala.newSession.createFailed);
      },
    );
  };

  useEffect(() => {
    if (protocolMismatch !== null) trackError("relay_version_mismatch");
  }, [protocolMismatch]);

  const handleSend = (text: string, sentImages: PendingAttachment[], mention?: BotMention): void => {
    // The composers are disabled while not live; this covers the other
    // callers (a room's composer, a suggestion) so nothing is sent into a
    // closed socket and lost.
    if (!live) return;
    // Editing via composer (iOS) — the normal send (slash
    // commands, `addUserMessage`+`sendMessage`) doesn't apply here:
    // the text goes to `edit_message`, not `user_message`. Images
    // attached in this state are ignored on purpose (editing a
    // message with an image is out of scope for v1).
    if (editTargetRef.current) {
      performEditRef.current(editTargetRef.current.id, text);
      return;
    }
    // `/model`/`/clear`: recognized here, before becoming
    // a turn — neither one gets passed as text to `claude -p` (see
    // slashCommands.ts for the reason behind each). A command with
    // an uncurated argument (`/model gpt4`) falls into the `else`,
    // becomes a normal message and the CLI itself responds with its
    // own error. Still recognized on iOS even without the
    // autocomplete menu (see Composer.tsx) — there's no toolbar
    // button there to change model/permission mode, so typing the
    // command is the only way to do it on that platform.
    const command = parseSlashCommand(text, modelCatalog, effortChoicesFor(modelCatalog, model));
    if (command) trackFeature("slash_command");
    if (command?.name === "clear") {
      clearConversation();
      return;
    }
    if (command?.name === "model") {
      setModel(command.model);
      return;
    }
    if (command?.name === "effort") {
      setEffort(command.effort);
      return;
    }
    // `@bot`: the person's words are not a turn of this conversation. The
    // session's own agent writes the brief for the bot in a turn of the
    // relay's, and the note for it is what shows up here.
    if (mention) {
      // Attachments stay in the composer: the brief is the agent's to write
      // and cannot carry them, so they are not silently dropped.
      mentionBot(text, mention);
      setTurnStartedAt(Date.now());
      dismissSuggestion();
      onActivity?.();
      return;
    }
    if (sentImages.length > 0) trackFeature("attachment");
    // A room's own agents (beside its canvas) count as the room, as does
    // the first prompt that creates one.
    trackPromptSent(agentId, roomMode || besideRoom === true ? "sala" : onOpenTask ? "bot" : "chat");
    if (roomMode) {
      trackSessionStarted({ agentId, model, effort, permissionMode, kind: "sala" });
      trackFeature("sala");
      openRoom(text, sentImages);
      return;
    }
    if (isNewConversation && !sessionStartedRef.current) {
      sessionStartedRef.current = true;
      trackSessionStarted({ agentId, model, effort, permissionMode, kind: "chat" });
    }
    log.addUserMessage(text, sentImages);
    sendMessage(buildWireMessage(text, sentImages));
    images.clearWithoutRevoke();
    setTurnStartedAt(Date.now());
    dismissSuggestion();
    onActivity?.();
  };

  return (
    <div ref={containerRef} className={cn("relative flex h-full flex-col", showingIdle && !isIOS() && "justify-center")}>
      {showingIdle && !isIOS() && <div aria-hidden="true" className="idle-grid pointer-events-none absolute inset-0 -z-10" />}
      {protocolMismatch !== null && (
        // Full takeover, not a dismissible toast: past this point nothing
        // the relay sends is guaranteed to render correctly (see
        // relayClient.ts's handling of `protocol_version`), so there's no
        // partial-functionality state to fall back to underneath it.
        <div className="absolute inset-0 z-50 flex flex-col items-center justify-center gap-2 bg-background/95 p-6 text-center">
          <p className="text-sm font-medium">{dict.chat.protocolMismatch.title}</p>
          <p className="max-w-sm text-sm text-muted-foreground">{dict.chat.protocolMismatch.message}</p>
        </div>
      )}

      {isDraggingOver && (
        <div className="pointer-events-none absolute inset-2 z-10 flex items-center justify-center gap-2 border-2 border-dashed border-primary bg-background/90 text-sm text-primary">
          <ImagePlus className="size-4" />
          {dict.chat.composer.dropzone}
        </div>
      )}

      {showingIdle ? (
        // `isNewConversation` covers the freshly opened tab (shows idle right
        // away, without waiting for `hydrated` — there's really nothing to load
        // anyway). `hydrated` covers an existing session that genuinely became
        // empty — after a `/clear`, for example — without this
        // second condition the screen would just be blank (neither idle nor
        // skeleton) until the next turn, because `isNewConversation` had
        // already been `false` for a long time.
        <ChatIdleState selector={canChooseType ? <SessionTypeSelector value={sessionType} onChange={setSessionType} /> : undefined} />
      ) : hydrated ? (
        <ChatMediaProvider source={chatMedia.source} onDownload={chatMedia.onDownload} disabled={!chatMediaServed}>
        <MessageLog
          ref={messageLogRef}
          entries={log.entries}
          streamingEntries={log.streamingEntries}
          attributionByToolUseId={log.attributionByToolUseId}
          spawnedSubagentIds={spawnedSubagentIds}
          foldSubagents={besideRoom === true}
          hasMoreHistory={log.hasMoreHistory}
          loadingOlderHistory={log.loadingOlderHistory}
          onLoadOlderHistory={handleLoadOlderHistory}
          offline={!live}
          className={isIOS() ? "pt-[var(--native-top-inset,calc(env(safe-area-inset-top)+64px))]" : undefined}
          // The native composer floats over the log: pad by its measured
          // strip, a little air, and the web stack above it.
          style={isIOS() ? { paddingBottom: logBottomPadding } : undefined}
          endInsetKey={isIOS() ? logBottomPadding : undefined}
          onScrollToEndVisibleChange={isIOS() ? setScrollToEndVisible : undefined}
          // On iOS editing never turns into an inline `<textarea>`
          // — `ChatPanel` never passes an id along on that platform, even
          // with `editTarget` set (see warning in the composer below).
          editingMessageId={isIOS() ? null : (editTarget?.id ?? null)}
          onStartEdit={onStartEdit}
          onCancelEdit={onCancelEdit}
          onSaveEdit={onSaveEdit}
          sendDisabled={!live}
          onCopy={onCopyMessage}
          onOpenPath={onOpenPath}
          onOpenTask={onOpenTask}
          cwd={cwd}
          isActiveTab={isActiveTab}
          trailing={logTrailing}
          reconnect={reconnect}
        />
        </ChatMediaProvider>
      ) : (
        <MessageLogSkeleton />
      )}

      {/* iOS: the composer is native (and so is the strip under it, a pending
       * question — a row inside the composer that opens a native sheet, see
       * `NativeChoiceSheet` — and the working directory — a capsule above it,
       * see `NativeCwdPicker`). What stays web — the background jobs row —
       * floats above that strip, out of normal flow, so the log keeps
       * scrolling visibly beneath it. `bottom` follows the inset the native side publishes
       * (`--native-bottom-inset`), keyboard included; the CSS variable jumps
       * to its final value while the keyboard animates natively, so a short
       * transition covers the gap. */}
      <div
        ref={floatingStackRef}
        className={cn(isIOS() ? "absolute inset-x-0 z-20 flex flex-col gap-2 px-3.5 pb-2" : "contents")}
        style={isIOS() ? { bottom: "var(--native-bottom-inset, 96px)", transition: "bottom 250ms ease-out" } : undefined}
      >
        {/* iOS keeps this row above the composer — on desktop it moved below
         * (see after `Composer`) to make room for `ChoiceCard` sitting right
         * above the input, like Claude Desktop's own `AskUserQuestion` card.
         * With the native composer only the background jobs stay here, and
         * only while there are some: the folder is the native capsule. */}
        {isIOS() && (!nativeComposer || backgroundJobs.length > 0) && (
          <div className="flex items-center justify-between">
            <div className="flex min-w-0 items-center gap-1.5">
              {!nativeComposer && (
                <WorkingDirectoryButton
                  profile={profile}
                  cwd={cwd}
                  locked={cwdLocked}
                  connected={live}
                  isNewConversation={isNewConversation}
                  onSetCwd={setCwd}
                  onFocusComposer={() => composerRef.current?.focus()}
                />
              )}
              <BackgroundJobIndicator jobs={backgroundJobs} onCancel={cancelBackgroundJob} />
            </div>
          </div>
        )}

        {/* Caps the composer column at 728px, a little wider than MessageLog's content
         * — `contents` on iOS keeps these two wrapper divs out of
         * the box tree entirely, so the phone layout (which never hits the
         * cap anyway) is untouched. */}
        <div className={cn(isIOS() ? "contents" : "w-full px-4")}>
          <div className={cn(isIOS() ? "contents" : "mx-auto flex w-full max-w-[728px] flex-col")}>
            {wakeBlockedUntil ? (
              <div role="status" data-connection-status="throttled" className="mb-2 flex items-center gap-2 px-1 text-xs text-muted-foreground">
                {dict.chat.connection.wakeBudgetExhausted.split("{time}").join(formatClockTime(wakeBlockedUntil.getTime(), locale))}
              </div>
            ) : (
              hydrated &&
              !live && (
                <div role="status" data-connection-status className="mb-2 flex items-center gap-2 px-1 text-xs text-muted-foreground">
                  <Spinner size="xs" />
                  {dict.chat.connection.reconnecting}
                </div>
              )
            )}

            {agentSignedOut && (
              <div data-agent-signed-out className="mb-2 flex items-center gap-2.5 border border-border bg-bg-sidebar py-1.5 pr-1.5 pl-3">
                <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-primary" />
                <span className="min-w-0 flex-1 text-xs text-foreground">{dict.chat.agentSignedOut.message.split("{agent}").join(agentDisplayName)}</span>
                <Button type="button" size="sm" variant="outline" onClick={() => setAgentLoginOpen(true)}>
                  {dict.chat.agentSignedOut.connect}
                </Button>
              </div>
            )}

            {/* Not with the native composer: there the question is native too. */}
            {choicePrompt && !nativeComposer && (
              <ChoiceCard
                promptId={choicePrompt.promptId}
                questions={choicePrompt.questions}
                kind={choicePrompt.kind}
                onAnswer={answerChoice}
                disabled={!live}
              />
            )}

            {renderComposer ? (
              renderComposer({
                connected: live,
                send: (text) => handleSend(text, []),
                permissionMode,
                permissionModes,
                setPermissionMode,
                contextUsage,
              })
            ) : nativeComposer ? (
              <>
                <NativeTopBarMenu
                  catalog={modelCatalog}
                  model={model}
                  locked={cwdLocked}
                  connected={live}
                  onChangeModel={setModel}
                  permissionMode={permissionMode}
                  permissionModes={permissionModes}
                  onChangePermissionMode={setPermissionMode}
                  effort={effort}
                  onChangeEffort={setEffort}
                  agentId={agentId}
                  agents={hostAgents}
                  onChangeAgent={setAgent}
                  cwd={cwd}
                  home={relayHomePath}
                />
                <NativeChoiceSheet prompt={choicePrompt} disabled={!live} onAnswer={answerChoice} />
                <NativeCwdPicker
                  profile={profile}
                  sessionId={sessionId}
                  cwd={cwd}
                  locked={cwdLocked}
                  connected={live}
                  isNewConversation={isNewConversation}
                  home={relayHomePath}
                  onSetCwd={setCwd}
                  onPicked={() => composerRef.current?.focus()}
                />
                <NativeComposer
                  ref={composerRef}
                  disabled={!live}
                  turnInFlight={turnInFlight}
                  turnStartedAt={turnStartedAt}
                  onStop={stopTurnWhenLive}
                  pendingImages={images.pending}
                  uploadingImage={images.uploading}
                  onAddFiles={(files) => images.addFiles(files)}
                  onRemoveImage={images.remove}
                  modelCatalog={modelCatalog}
                  onChangeDraft={setDraft}
                  onSend={handleSend}
                  editBannerText={editTarget ? dict.chat.message.editWarning : null}
                  onCancelEdit={onCancelEdit}
                  onScrollToEnd={() => messageLogRef.current?.scrollToEnd()}
                  scrollToEndVisible={scrollToEndVisible && showingLog}
                  accessoryHeight={floatingStackHeight}
                  sendBlockedReason={agentSignedOut ? sendBlockedReason : undefined}
                  onBlockedSend={agentSignedOut ? recheckLogin : undefined}
                />
              </>
            ) : (
              <Composer
                ref={composerRef}
                profile={profile}
                disabled={!live}
                turnInFlight={turnInFlight}
                turnStartedAt={turnStartedAt}
                onStop={stopTurnWhenLive}
                pendingImages={images.pending}
                uploadingImage={images.uploading}
                onAddFiles={(files) => images.addFiles(files)}
                onRemoveImage={images.remove}
                agentId={agentId}
                onChangeAgent={setAgent}
                permissionMode={permissionMode}
                permissionModes={permissionModes}
                onChangePermissionMode={setPermissionMode}
                model={model}
                modelCatalog={modelCatalog}
                onChangeModel={setModel}
                effort={effort}
                onChangeEffort={setEffort}
                modelLocked={cwdLocked}
                contextUsage={contextUsage}
                onRequestContextBreakdown={requestContextBreakdown}
                compactBoundary={compactBoundary}
                suggestion={suggestion}
                onChangeDraft={setDraft}
                onSend={handleSend}
                // A bot's own conversation, a room's agents and a conversation
                // with no turn yet (nothing to brief from) have no session to hand over.
                mentionTargets={onOpenTask || besideRoom || roomMode || !showingLog ? undefined : mentionTargets}
                className={showingIdle ? "shadow-lift" : undefined}
                sendBlockedReason={sendBlockedReason}
                onBlockedSend={agentSignedOut ? recheckLogin : undefined}
                placeholder={roomMode ? dict.sala.newSession.placeholderRoom : undefined}
                infoStart={
                  <WorkingDirectoryButton
                    profile={profile}
                    cwd={cwd}
                    locked={cwdLocked}
                    connected={live}
                    isNewConversation={isNewConversation}
                    onSetCwd={setCwd}
                    onFocusComposer={() => composerRef.current?.focus()}
                  />
                }
              />
            )}
          </div>
        </div>
      </div>

      {/* This group's own active tab claims the rail's toggle slot — see
       * panelTogglesSlot.ts for why this is a portal rather than `cwd`
       * (only known here, on this tab's own socket) flowing down as a prop.
       * Disabled until the session has a folder: the terminal is born in it
       * (terminalSession.ts) and there's nothing for the file tree to list
       * without one — same gate the keyboard shortcuts don't have (they
       * already no-op on a group with no active tab, which subsumes this). */}
      <AgentLoginDialog open={agentLoginOpen} onOpenChange={setAgentLoginOpen} target={agentLoginTarget} onSignedIn={recheckLogin} />

      {panelTogglesSlot && files && terminal
        ? createPortal(
            <>
              <FilesToggleButton disabled={!cwd} open={files.open} onToggle={files.onToggle} />
              <TerminalToggleButton disabled={!cwd} open={terminal.open} onToggle={terminal.onToggle} />
            </>,
            panelTogglesSlot,
          )
        : null}
    </div>
  );
}
