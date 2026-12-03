import { memo, useCallback, useMemo, type ReactNode } from "react";
import { BotTemplatesView } from "@/components/bots/BotTemplatesView";
import { isBotTemplatesTab } from "@/lib/bots/botTabs";
import { openNewBot } from "@/lib/bots/newBotRequest";
import { createPortal } from "react-dom";
import { ChatPanel, type BackgroundJobActions, type TurnProgress } from "@/components/chat/ChatPanel";
import { RoomCardActionsContext } from "@/components/chat/roomCardActions";
import { RoomPanel } from "@/components/sala/RoomPanel";
import type { RoomDock, RoomPaneKind } from "@/components/sala/roomDock";
import { SessionDock } from "@/components/shell/SessionDock";
import { FilesToggleButton } from "@/components/shell/FilesToggleButton";
import { TerminalToggleButton } from "@/components/shell/TerminalToggleButton";
import { RoomAboutToggleButton, RoomAgentToggleButton } from "@/components/shell/RoomPaneToggleButtons";
import { usePanelTogglesSlot } from "@/hooks/usePanelTogglesSlot";
import { FilesPanelSlot } from "@/components/files/FilesPanelSlot";
import { FileTabViewSlot } from "@/components/files/FileTabViewSlot";
import { TerminalPanelSlot } from "@/components/terminal/TerminalPanelSlot";
import type { BackgroundJobSummary, FailedBackgroundJobSummary } from "@/lib/relay/relayClient";
import { DockEmptyState } from "@/components/shell/DockEmptyState";
import { BotPanel } from "@/components/bots/BotPanel";
import { BotPaneToggleButton } from "@/components/bots/BotPaneToggleButton";
import { BotCompactBar } from "@/components/bots/BotCompactBar";
import { askPanelTask, dropPanelTask } from "@/lib/bots/botTaskRequest";
import { useBotByRoom } from "@/lib/bots/botsStore";
import type { DockPaneKind, DockState } from "@/hooks/tabs/useSessionDock";
import type { useFileTabs } from "@/hooks/tabs/useFileTabs";
import type { useTerminalTabs } from "@/hooks/tabs/useTerminalTabs";
import type { Tab } from "@/hooks/tabs/useTabs";
import type { Profile } from "@/lib/profiles/profiles";
import { isIOS } from "@/lib/platform/platform";
import { cn } from "@/lib/utils";
import { trackBotAction } from "@/lib/telemetry/instrument";

/**
 * Everything a tab's panel needs to call back into `App`, as one object
 * built once (`useMemo` there) instead of a closure per tab per render.
 *
 * Every callback takes what it operates on as an argument — the tab, the
 * profile, the path — and closes over nothing that changes. That is the
 * whole point: it lets `TabPanel` below be `memo`'d, and it means none of
 * these can go stale. The two values that made the old inline closures
 * unmemoizable (`windowFocused` and the active tab id, both read at the
 * moment a turn finishes rather than at render time) are read from refs on
 * the `App` side for the same reason.
 */
export interface TabPanelActions {
  onTurnActiveChange: (tabId: string, active: boolean) => void;
  onBackgroundJobsChange: (tabId: string, jobs: BackgroundJobSummary[], failedJobs: FailedBackgroundJobSummary[]) => void;
  onTurnProgressChange: (tabId: string, progress: TurnProgress | null) => void;
  onBackgroundActionsReady: (tabId: string, actions: BackgroundJobActions | null) => void;
  onTurnComplete: (
    tab: Tab,
    profile: Profile,
    result: { stopped: boolean; lastUserText: string | null; lastAssistantText: string | null },
  ) => void;
  onTitle: (tab: Tab, title: string, pending?: boolean) => void;
  onActivity: (tab: Tab) => void;
  onDeleted: (tab: Tab) => void;
  onConnectedChange: (tabId: string, connected: boolean) => void;
  onModelLabelChange: (tabId: string, label: string | null) => void;
  onTogglePane: (tabId: string, kind: DockPaneKind) => void;
  /** Opens a pane without toggling it shut when it is already open. */
  onOpenPane: (tabId: string, kind: DockPaneKind) => void;
  onClosePane: (tabId: string, kind: DockPaneKind) => void;
  onToggleMaximized: (tabId: string, kind: DockPaneKind) => void;
  onOpenPath: (profile: Profile, tabId: string, path: string) => void;
  /** A file picked in a tree: opens it as a tab right after `originTabId`
   * (`fileTabsState.ts`). */
  onOpenFile: (profile: Profile, originTabId: string, sessionId: string, path: string, pinned: boolean) => void;
  onPinFileTab: (tabId: string) => void;
  onFilePathDeleted: (sessionId: string, path: string) => void;
  onFilePathRenamed: (sessionId: string, oldPath: string, newPath: string) => void;
  onOpenTerminalAt: (tabId: string, path: string) => void;
  onDockWidthChange: (tabId: string, width: number) => void;
  onDockDragEnd: () => void;
  /** A new-session tab opened a room: `tab` is now the room, `roomId` its id. */
  onRoomCreated: (tab: Tab, profile: Profile, roomId: string, title: string) => void;
  /** Opens (or focuses) another session of the profile as a tab: a room's
   * agent, from its panel. */
  onOpenSession: (profile: Profile, sessionId: string, title: string | null) => void;
}

interface TabChatProps {
  tab: Tab;
  profile: Profile;
  /** `null` in flat/compact mode and on iOS — see `TabGroupLayoutProps.renderPanel`. */
  groupId: string | null;
  terminalOpen: boolean;
  filesOpen: boolean;
  isVisible: boolean;
  isCompact: boolean;
  actions: TabPanelActions;
}

/**
 * The conversation itself, split from `TabPanel` below so that the dock's
 * own state (a file opened, a terminal added — `terminalTabs`/`fileTabs`,
 * which change identity whenever ANY tab touches them) can't reach it. With
 * both in one component, opening a file in one tab re-rendered every other
 * tab's `ChatPanel`, Tiptap editor included.
 */
const TabChat = memo(function TabChat({
  tab,
  profile,
  groupId,
  terminalOpen,
  filesOpen,
  isVisible,
  isCompact,
  actions,
}: TabChatProps) {
  const noPanes = isCompact || isIOS();
  // Outside a room panel a card opens the agent as a tab. `actions` is stable
  // (see the note on `TabPanelActions`), so this is too.
  const cardActions = useMemo(
    () => ({ openAgent: (agentId: string) => actions.onOpenSession(profile, agentId, null) }),
    [actions, profile],
  );
  // A bot's task named in its conversation opens in its side panel — the
  // dock's pane on desktop, the compact bar's sheet elsewhere (it listens).
  const isBot = tab.bot === true;
  const openTask = useCallback(
    (n: number) => {
      trackBotAction("open_task");
      askPanelTask(tab.id, n);
      if (!noPanes) actions.onOpenPane(tab.id, "bot");
    },
    [actions, noPanes, tab.id],
  );
  return (
    <RoomCardActionsContext.Provider value={cardActions}>
    <ChatPanel
      // On iOS (no TabGroupLayout/flat panel layer), the panel is a single
      // JSX slot whose `sessionId` just changes value — without a `key` tied
      // to the session, React reuses the same instance when switching
      // conversations (only updates props), and internal state
      // (useMessageLog etc.) doesn't reset on its own. `onReconnecting`
      // doesn't help here: it only fires on a real reconnection of the SAME
      // RelayClient instance, not when useRelayClient swaps sessionId and
      // creates a new instance. The result was a real bug: clicking "+"
      // would open a genuinely new session (connecting,
      // "Reconnecting"→"Connected") but the screen kept showing the
      // previous conversation's log. On desktop this didn't happen
      // (TabGroupLayout's flat panel layer already has `key={tab.id}` on
      // each tab's panel wrapper) — here it's just made explicit in the
      // same spot.
      key={tab.id}
      profile={profile}
      sessionId={tab.id}
      isNewConversation={tab.isNew}
      onRoomCreated={(roomId, title) => actions.onRoomCreated(tab, profile, roomId, title)}
      onTurnActiveChange={(active) => actions.onTurnActiveChange(tab.id, active)}
      onBackgroundJobsChange={(jobs, failedJobs) => actions.onBackgroundJobsChange(tab.id, jobs, failedJobs)}
      onTurnProgressChange={(progress) => actions.onTurnProgressChange(tab.id, progress)}
      onBackgroundActionsReady={(jobActions) => actions.onBackgroundActionsReady(tab.id, jobActions)}
      onTurnComplete={(result) => actions.onTurnComplete(tab, profile, result)}
      onTitle={(title) => actions.onTitle(tab, title)}
      onActivity={() => actions.onActivity(tab)}
      onDeleted={() => actions.onDeleted(tab)}
      onConnectedChange={(connected) => actions.onConnectedChange(tab.id, connected)}
      onModelLabelChange={(label) => actions.onModelLabelChange(tab.id, label)}
      groupId={noPanes ? null : groupId}
      terminal={noPanes ? undefined : { open: terminalOpen, onToggle: () => actions.onTogglePane(tab.id, "terminal") }}
      files={noPanes ? undefined : { open: filesOpen, onToggle: () => actions.onTogglePane(tab.id, "files") }}
      onOpenPath={noPanes ? undefined : (path) => actions.onOpenPath(profile, tab.id, path)}
      onOpenTask={isBot ? openTask : undefined}
      isActiveTab={isVisible}
    />
    </RoomCardActionsContext.Provider>
  );
});

interface TabDockProps {
  tab: Tab;
  profile: Profile;
  groupId: string | null;
  dock: DockState;
  terminalTabs: ReturnType<typeof useTerminalTabs>;
  fileTabs: ReturnType<typeof useFileTabs>;
  actions: TabPanelActions;
  /** A room's own panes (an agent's conversation, the room's information). */
  roomPanes?: Partial<Record<RoomPaneKind, ReactNode>>;
  /** The tab is not on screen: only the room's panes stay mounted. */
  background?: boolean;
}

/** The right-hand dock of a tab — its terminal and file panes, and a room's —
 * shared by a conversation and a room, which differ in what sits beside it and
 * nothing else. */
function TabDock({ tab, profile, groupId, dock, terminalTabs, fileTabs, actions, roomPanes, background = false }: TabDockProps) {
  // A file tab's tree is its session's: the relay resolves the folder from
  // the session id, and every file picked here belongs to that session.
  const sessionId = tab.file?.sessionId ?? tab.id;
  return (
    <SessionDock
      dock={dock}
      background={background}
      groupId={groupId}
      onWidthChange={(width) => actions.onDockWidthChange(tab.id, width)}
      onDragEnd={actions.onDockDragEnd}
      panes={{
        none: dock.panes.includes("none") ? <DockEmptyState /> : undefined,
        agent: dock.panes.includes("agent") ? roomPanes?.agent : undefined,
        about: dock.panes.includes("about") ? roomPanes?.about : undefined,
        bot: dock.panes.includes("bot") && tab.bot ? <BotPanel profile={profile} roomId={tab.id} onOpenSession={(sessionId, title) => actions.onOpenSession(profile, sessionId, title)} /> : undefined,
        terminal: dock.panes.includes("terminal") && !background ? (
          <TerminalPanelSlot
            profile={profile}
            chatSessionId={tab.id}
            maximized={dock.maximized === "terminal"}
            terminalTabs={terminalTabs}
            onToggleMaximized={() => actions.onToggleMaximized(tab.id, "terminal")}
            onClose={() => actions.onClosePane(tab.id, "terminal")}
          />
        ) : undefined,
        files: dock.panes.includes("files") && !background ? (
          <FilesPanelSlot
            profile={profile}
            chatSessionId={sessionId}
            maximized={dock.maximized === "files"}
            fileTabs={fileTabs}
            activePath={tab.file?.path ?? null}
            onOpenFile={(path, pinned) => actions.onOpenFile(profile, tab.id, sessionId, path, pinned)}
            onPathDeleted={(path) => actions.onFilePathDeleted(sessionId, path)}
            onPathRenamed={(oldPath, newPath) => actions.onFilePathRenamed(sessionId, oldPath, newPath)}
            onClose={() => actions.onClosePane(tab.id, "files")}
            onOpenTerminal={(path) => actions.onOpenTerminalAt(sessionId, path)}
          />
        ) : undefined,
      }}
    />
  );
}

/** A bot conversation's extra rail button (its task list), beside the ones
 * its `ChatPanel` draws. */
function BotPanelToggle({ groupId, dock, actions, tabId }: { groupId: string | null; dock: DockState; actions: TabPanelActions; tabId: string }) {
  const slot = usePanelTogglesSlot(groupId);
  const bot = useBotByRoom(tabId);
  if (!slot) return null;
  return createPortal(
    <BotPaneToggleButton
      open={dock.panes.includes("bot")}
      attention={(bot?.needsYou ?? 0) > 0}
      onToggle={() => {
        // Opened by hand: the list, not a task an earlier click left pending.
        dropPanelTask(tabId);
        if (!dock.panes.includes("bot")) trackBotAction("open_pane");
        actions.onTogglePane(tabId, "bot");
      }}
    />,
    slot,
  );
}

/** A file tab's one rail button: its session's tree. */
function FilePanelToggles({ groupId, dock, actions, tabId }: { groupId: string | null; dock: DockState; actions: TabPanelActions; tabId: string }) {
  const slot = usePanelTogglesSlot(groupId);
  if (!slot) return null;
  return createPortal(<FilesToggleButton open={dock.panes.includes("files")} onToggle={() => actions.onTogglePane(tabId, "files")} />, slot);
}

/** A room's pane buttons, drawn into its group's side panel rail. A
 * conversation's come from its `ChatPanel`, which owns the folder; a room
 * has no `ChatPanel`, and not being disabled for want of a folder is
 * deliberate — the relay knows the room's folder, the client never does. */
function RoomPanelToggles({ groupId, dock, actions, tabId }: { groupId: string | null; dock: DockState; actions: TabPanelActions; tabId: string }) {
  const slot = usePanelTogglesSlot(groupId);
  if (!slot) return null;
  return createPortal(
    <>
      <FilesToggleButton open={dock.panes.includes("files")} onToggle={() => actions.onTogglePane(tabId, "files")} />
      <TerminalToggleButton open={dock.panes.includes("terminal")} onToggle={() => actions.onTogglePane(tabId, "terminal")} />
      <RoomAboutToggleButton open={dock.panes.includes("about")} onToggle={() => actions.onTogglePane(tabId, "about")} />
      <RoomAgentToggleButton open={dock.panes.includes("agent")} onToggle={() => actions.onTogglePane(tabId, "agent")} />
    </>,
    slot,
  );
}

interface TabPanelProps extends Omit<TabChatProps, "terminalOpen" | "filesOpen"> {
  /** `terminalOpen`/`filesOpen` are derived from this and handed down, so
   * `TabChat` doesn't take the whole dock — the width moves on every frame of
   * a drag, and the conversation has no business re-rendering for it. */
  dock: DockState;
  terminalTabs: ReturnType<typeof useTerminalTabs>;
  fileTabs: ReturnType<typeof useFileTabs>;
}

/**
 * One tab's whole panel: the conversation, plus the terminal/files dock on
 * desktop.
 *
 * `memo` here is what keeps a render of `App` from costing one render per
 * open conversation. Every tab stays mounted at all times (that's what keeps
 * its WS alive), so without this boundary, anything that moves `App`'s state
 * — a tab switch, the sidebar collapsing, a turn starting in some other tab
 * — re-rendered every conversation and every Tiptap editor on screen.
 *
 * It only pays off because each prop above is either a value that genuinely
 * belongs to this tab (`tab`, `profile`, `dock` — all referentially stable
 * while they don't change: see `getDock`, `findProfile`, and the per-tab
 * updates in `useTabs`) or the one `actions` object, built once. Adding a
 * prop that is rebuilt on every render of `App` would silently turn this
 * back into what it replaced.
 */
export const TabPanel = memo(function TabPanel({
  tab,
  profile,
  groupId,
  dock,
  isVisible,
  isCompact,
  terminalTabs,
  fileTabs,
  actions,
}: TabPanelProps) {
  // A room has no conversation of its own here: its canvas fills the tab (the
  // principal's conversation comes later). It does have the side panel — the
  // folder is the principal's, which the relay resolves from the room's id
  // (a room's id is its principal's session id), so the file tree and the
  // terminal work on it exactly as they do on a conversation.
  // The bot templates: the whole tab, with no conversation or dock. A card
  // opens "New bot", and the bot made from it takes this tab's place.
  if (isBotTemplatesTab(tab.id)) {
    return <BotTemplatesView onPick={(templateId) => openNewBot({ profileId: profile.id, templateId, fromTabId: tab.id, source: "templates" })} />;
  }

  if (tab.file) {
    const file = tab.file;
    const view = (
      <FileTabViewSlot
        // A preview tab replaced by another file keeps its id (and side
        // panel) but not its editor: `view` changes then, never on a rename.
        key={file.view ?? tab.id}
        profile={profile}
        tabId={tab.id}
        sessionId={file.sessionId}
        path={file.path}
        root={fileTabs.getTabs(file.sessionId).root}
        isVisible={isVisible}
        isPreview={file.preview}
        onPin={actions.onPinFileTab}
      />
    );
    if (isCompact || isIOS()) return view;
    // Same stable shape as a conversation's below: the view never changes
    // position in the tree when the dock comes and goes, or it would remount
    // and lose the editor (and any unsaved edit).
    const viewHidden = isVisible && dock.maximized !== null;
    return (
      <div className="relative flex h-full min-w-0">
        {isVisible && <FilePanelToggles groupId={groupId} dock={dock} actions={actions} tabId={tab.id} />}
        <div className={cn("min-w-0 flex-1", viewHidden && "invisible absolute inset-0")}>{view}</div>
        {isVisible && <TabDock tab={tab} profile={profile} groupId={groupId} dock={dock} terminalTabs={terminalTabs} fileTabs={fileTabs} actions={actions} />}
      </div>
    );
  }

  if (tab.room) {
    // The room draws the dock itself: its panes need what only it has (the
    // agents, the handlers on them). The dock stays mounted while the tab is in
    // the background, so a conversation in it keeps its connection; its
    // terminal and files do not (they close, as they do on any tab).
    const roomDock: RoomDock | null =
      isCompact || isIOS()
        ? null
        : {
            panes: dock.panes,
            maximized: dock.maximized,
            open: (kind) => actions.onOpenPane(tab.id, kind),
            toggle: (kind) => actions.onTogglePane(tab.id, kind),
            close: (kind) => actions.onClosePane(tab.id, kind),
            toggleMaximized: (kind) => actions.onToggleMaximized(tab.id, kind),
            render: (roomPanes) => (
              <TabDock tab={tab} profile={profile} groupId={groupId} dock={dock} terminalTabs={terminalTabs} fileTabs={fileTabs} actions={actions} roomPanes={roomPanes} background={!isVisible} />
            ),
          };
    return (
      <>
        {roomDock && isVisible && <RoomPanelToggles groupId={groupId} dock={dock} actions={actions} tabId={tab.id} />}
        <RoomPanel
          key={tab.id}
          profile={profile}
          roomId={tab.id}
          onTitle={(title, pending) => actions.onTitle(tab, title, pending)}
          onActiveChange={(active) => actions.onTurnActiveChange(tab.id, active)}
          onConnectedChange={(connected) => actions.onConnectedChange(tab.id, connected)}
          onGone={() => actions.onDeleted(tab)}
          onOpenSession={(sessionId, title) => actions.onOpenSession(profile, sessionId, title)}
          dock={roomDock}
        />
      </>
    );
  }

  const chat = (
    <TabChat
      tab={tab}
      profile={profile}
      groupId={groupId}
      terminalOpen={dock.panes.includes("terminal")}
      filesOpen={dock.panes.includes("files")}
      isVisible={isVisible}
      isCompact={isCompact}
      actions={actions}
    />
  );

  if (isCompact || isIOS()) {
    if (!tab.bot) return chat;
    return (
      <div className="flex h-full min-h-0 flex-col">
        <BotCompactBar profile={profile} roomId={tab.id} onOpenSession={(sessionId, title) => actions.onOpenSession(profile, sessionId, title)} />
        <div className="min-h-0 flex-1">{chat}</div>
      </div>
    );
  }

  // Embedded terminal and files pane, desktop only.
  // `isVisible` is what implements "switching to another tab in this same
  // group closes the dock on its own, coming back reopens it the way it
  // was": `TabGroupLayout` keeps ALL tabs mounted in the background (its
  // flat panel layer, to keep the chat WS alive — see comment there), so
  // without this gate the dock's panes would stay connected for every
  // backgrounded tab too. Only each group's own visible tab actually mounts
  // `SessionDock`; the others don't even exist in the DOM, so they don't
  // open any terminal/watch WS either. With up to 3 groups now, that means
  // up to 3 live docks at once (up to 3 terminal + 3 watch WS) — not the
  // single live dock this comment used to promise back when there was only
  // ever one active tab in the whole app.
  //
  // The gate here doesn't include `dock.panes.length === 0` — that's how the
  // open/close animation (same as the left sidebar's, useResizableSidebar)
  // works: `SessionDock` stays mounted the whole time the tab is visible,
  // and IT (internally, lightweight) is what decides the width (0 closed,
  // animating to `dock.width` when open). Without this the dock's content
  // only existed in the DOM while open — there was nothing for the CSS
  // transition to animate, it just popped in/out.
  const chatHidden = isVisible && dock.maximized !== null;

  // The wrapper (this `div` + the `div` right below wrapping the chat) is
  // rendered unconditionally, with the SAME shape always — only the presence
  // of `SessionDock` as a sibling toggles (along with the tab becoming
  // active/inactive). Before this it was conditional (`if (!showTerminal)
  // return chatContent` with no wrapper at all), and
  // opening/closing/switching the terminal tab changed the type of the child
  // at that position in the tree (from `ChatPanel` directly to `div`) —
  // React saw that as a different element and unmounted the whole
  // `ChatPanel` (losing `ready`, closing the WS, reconnecting), which is
  // exactly the skeleton flash reported when opening/expanding/closing the
  // panel. Keeping the shape stable avoids that remount.
  return (
    <div className="relative flex h-full min-w-0">
      {/* `invisible absolute inset-0` instead of shrinking to 0 — same
       * trick (and same reason) as `TabGroupLayout.tsx`'s flat panel layer:
       * `MessageLog` uses `@tanstack/react-virtual`, whose `ResizeObserver`
       * corrupts the height cache if the container measures size 0 even
       * briefly (which is exactly what would happen when maximizing a pane
       * if the chat were hidden via `display:none`/zero width). */}
      {tab.bot && isVisible && <BotPanelToggle groupId={groupId} dock={dock} actions={actions} tabId={tab.id} />}
      <div className={cn("min-w-0 flex-1", chatHidden && "invisible absolute inset-0")}>{chat}</div>
      {isVisible && <TabDock tab={tab} profile={profile} groupId={groupId} dock={dock} terminalTabs={terminalTabs} fileTabs={fileTabs} actions={actions} />}
    </div>
  );
});
