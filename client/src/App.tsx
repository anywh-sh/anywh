import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { trackFeature } from "@/lib/telemetry/instrument";
import { Menu } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Sidebar } from "@/components/shell/Sidebar";
import { EmptyState } from "@/components/shell/EmptyState";
import { SessionSearch } from "@/components/shell/SessionSearch";
import { SettingsDialog } from "@/components/settings/SettingsDialog";
import { TabGroupLayout } from "@/components/shell/TabGroupLayout";
import { TabPanel } from "@/components/shell/TabPanel";
import type { BackgroundJobActions } from "@/components/chat/ChatPanel";
import { TitleBar } from "@/components/shell/TitleBar";
import { StatusBar } from "@/components/shell/StatusBar";
import { UsageCard } from "@/components/shell/UsageCard";
import { REFRESH_CLICK_DEBOUNCE_MS } from "@/components/shell/UsageRefreshButton";
import { UsageIndicator } from "@/components/shell/UsageIndicator";
import { groupByProfile } from "@/lib/planUsage/derive";
import { Popover as PopoverPrimitive } from "radix-ui";
import { usePlanUsage } from "@/hooks/relay/usePlanUsage";
import { publishPlanUsage, publishPlanUsageRefresh } from "@/lib/planUsage/signedOutAgents";
import type { PlanUsageRuntime } from "@/lib/planUsage/model";
import type { Profile } from "@/lib/profiles/profiles";
import { useSessionCompletionTracking } from "@/hooks/useSessionCompletionTracking";
import { RoomStatusProbes } from "@/components/sala/RoomStatusProbes";
import { WINDOW_CONTROLS_INSET_CLASS, WindowControls } from "@/components/shell/WindowControls";
import { useBackgroundActivity, type BackgroundActivityEntry, type BackgroundActivityItem } from "@/hooks/useBackgroundActivity";
import { RevokedProfileBanners } from "@/components/shell/RevokedProfileBanner";
import { RelayUpgradeBanners } from "@/components/shell/RelayUpgradeBanner";
import { FirstLaunchBanner } from "@/components/shell/FirstLaunchBanner";
import { UpdateModal } from "@/components/shell/UpdateModal";
import { ProfileSetupDialog } from "@/components/shell/ProfileSetupDialog";
import { FirstRun } from "@/components/firstrun/FirstRun";
import { DownloadToasts } from "@/components/files/DownloadToasts";
import { Toaster } from "@/components/ui/sonner";
import { confirmCloseTab } from "@/lib/files/confirmDiscard";
import { useUnsavedCloseGuard } from "@/hooks/files/useUnsavedCloseGuard";
import { useDict } from "@/i18n";
import { useActiveProfile } from "@/hooks/profiles/useActiveProfile";
import { useKeyboardShortcuts } from "@/hooks/useKeyboardShortcuts";
import { useLayoutCommands } from "@/hooks/useLayoutCommands";
import { useProfileSwitching } from "@/hooks/useProfileSwitching";
import { useNativeShell } from "@/hooks/platform/useNativeShell";
import { useSessionActions } from "@/hooks/useSessionActions";
import { useTabPanelActions } from "@/hooks/useTabPanelActions";
import { useSessionNames } from "@/hooks/relay/useSessionNames";
import { useSessionListBootstrap } from "@/hooks/tabs/useSessionListBootstrap";
import { useMergedSessions } from "@/hooks/tabs/useMergedSessions";
import { useBotActions } from "@/hooks/useBotActions";
import { botTemplatesTabId, isBotPageTab, isBotTemplatesTab } from "@/lib/bots/botTabs";
import { NewBotDialog } from "@/components/bots/NewBotDialog";
import { useBots } from "@/lib/bots/botsStore";
import { loadSidebarSection, saveSidebarSection, type SidebarSection } from "@/components/shell/SidebarSections";
import { useProfiles } from "@/hooks/profiles/useProfiles";
import { useRelayAutoUpdate } from "@/hooks/relay/useRelayAutoUpdate";
import { useResizableSidebar } from "@/hooks/tabs/useResizableSidebar";
import { useIsCompactViewport } from "@/hooks/platform/useIsCompactViewport";
import { useTabs, type Tab } from "@/hooks/tabs/useTabs";
import { useSessionDock, type DockPaneKind } from "@/hooks/tabs/useSessionDock";
import { usePanelTransition } from "@/hooks/usePanelTransition";
import { useTerminalTabs } from "@/hooks/tabs/useTerminalTabs";
import { useFileTabs } from "@/hooks/tabs/useFileTabs";
import { useWindowFocus } from "@/hooks/platform/useWindowFocus";
import { useNotificationClick } from "@/hooks/platform/useNotificationClick";
import { usePushRegistration } from "@/hooks/platform/usePushRegistration";
import { useVisibleSession } from "@/hooks/platform/useVisibleSession";
import { useContextMenuGuard } from "@/hooks/platform/useContextMenuGuard";
import { useQuitCompletelyMenu } from "@/hooks/platform/useQuitCompletelyMenu";
import { useProfileImport } from "@/hooks/profiles/useProfileImport";
import { useProfileSetup } from "@/hooks/profiles/useProfileSetup";
import { useFirstRun } from "@/hooks/useFirstRun";
import { getPendingAgentsProfileId } from "@/lib/install/pendingAgents";
import { isAdoptionPending } from "@/lib/profiles/adoptLocal";
import { useActiveTheme } from "@/hooks/relay/useThemes";
import { useProfileSync } from "@/hooks/relay/useProfileSync";
import { useTailnetSidecarOwner } from "@/hooks/profiles/useTailnetSidecarOwner";
import { findProfile, getProfiles } from "@/lib/profiles/profiles";
import { pruneCachedProfiles } from "@/lib/format/sessionListCache";
import type { MergedSession } from "@/lib/format/sessionGrouping";
import { abandonProfileSetup, retryProfileSetup } from "@/lib/profiles/profileSetup";
import { ensureNotificationPermission } from "@/lib/platform/notifications";
import { isIOS, isMacOS } from "@/lib/platform/platform";
import { cn } from "@/lib/utils";
import { useInstallOnClose } from "@/hooks/platform/useAppUpdate";
import { UPDATE_CHECK_INTERVAL_MS, forceUpdateCheck, performUpdateCheck } from "@/lib/install/appUpdate";

/** Optional override via query string (`?profile=&session=`) — only to allow
 * a direct deep-link to a specific state in tests via Playwright. */
function readQueryOverride(): { profile: string | null; session: string | null } {
  const params = new URLSearchParams(window.location.search);
  return { profile: params.get("profile"), session: params.get("session") };
}

/**
 * The gate. The shell below assumes at least one profile exists — every
 * hook that takes `activeProfile` gets a non-nullable `Profile`, and some
 * thirty call sites lean on that — so rather than teach all of them about
 * `null`, nothing under `AppShell` ever mounts without one. Until then the
 * window belongs to the first-run screen.
 *
 * Two halves to the predicate, both needed. The list can be empty while the
 * first run is *not* what should be showing (never, today — but the flag
 * is what makes that a decision rather than an accident), and the first run
 * has to stay up while the list is *not* empty: a profile is saved before
 * it is verified (`claimAndSaveProfile` runs first in profileSetup.ts), so
 * the list stops being empty halfway through the flow, and the wizard would
 * vanish mid-step if the list alone decided. `finishFirstRun` is what ends
 * it.
 *
 * A third clause for the run *after* one that died mid-setup: a device
 * whose only profile is still `unverified` (saved, never reached) opens on
 * the first run again, which resumes that profile's verification, instead
 * of on a shell that can't talk to anything. Only for a sole profile — with
 * others around, the shell works and the unverified one is badged there —
 * and only until the user chooses the shell anyway (`shellChosen`).
 *
 * Lives here and not in `main.tsx` because `tests/ui/helpers/renderApp.tsx`
 * mounts `<App />` directly — a gate above it would sit outside the only
 * tier that can drive this flow by click and keystroke.
 */
export default function App() {
  // Deep-link profile import (`anywh://import-profile`) — see
  // useProfileImport.ts. Only feeds the profileSetup.ts queue; nothing
  // switches profile until the user acts on ProfileSetupDialog, wherever
  // that dialog is mounted (the shell or the first run). Listened for here,
  // above the gate, because a link is most likely to arrive precisely when
  // there is no profile yet — the pairing flow's whole point — and a
  // listener inside the shell would be unmounted at that exact moment.
  useProfileImport();
  // Above the gate too: the first run is where a Mac's local relay is
  // created and started, and the app menu must offer to stop it from then on.
  useQuitCompletelyMenu();
  const profiles = useProfiles();
  const firstRun = useFirstRun();
  const soleUnverified = profiles.length === 1 && profiles[0].unverified === true;

  // The agents step is the first run's last, and its profile already
  // exists: a relaunch on it must come back to it, not to the shell.
  const pendingAgents = getPendingAgentsProfileId() !== null;
  // Likewise an adoption closed before its agents step (any number of
  // profiles, all still unverified).
  const adopting = isAdoptionPending() && !firstRun.shellChosen;

  if (profiles.length === 0 || firstRun.active || (soleUnverified && !firstRun.shellChosen) || pendingAgents || adopting) return <FirstRun />;
  return <AppShell />;
}

const NO_PROFILES: readonly Profile[] = [];

/** Everything the app is once a profile exists. Never mounted without one —
 * see `App` above. */
/** What a tab's side panel shows the first time it opens: a room its agent,
 * a bot its tasks, a file its session's tree, a conversation the picker. */
function defaultPaneOf(tab: Tab | undefined): DockPaneKind {
  if (tab?.room) return "agent";
  if (tab?.bot) return "bot";
  if (tab?.file) return "files";
  return "none";
}

function AppShell() {
  const dict = useDict();
  const queryOverride = useMemo(readQueryOverride, []);
  const [activeProfile, setActiveProfileId] = useActiveProfile(queryOverride.profile);
  const { loading: sessionsLoading, error: sessionsError, reload: reloadSessions } = useSessionNames(activeProfile);
  const profiles = useProfiles();
  // One fetch per profile this device has never synced, ever — every other
  // profile's rows come from the cache and are refreshed by whatever
  // connection the app was already making.
  useSessionListBootstrap(activeProfile.id);
  // Which profiles the sidebar shows, deliberately not `activeProfile`:
  // that one means "where work happens" (connection, theme, where a new
  // conversation lands) and already moves on its own when a tab from another
  // profile takes focus. Overloading it with "what am I looking at" would
  // make switching tabs silently change the filter.
  const [selectedProfileIds, setSelectedProfileIds] = useState<ReadonlySet<string>>(
    () => new Set(getProfiles().map((profile) => profile.id)),
  );
  const sessions = useMergedSessions(selectedProfileIds);
  const isCompact = useIsCompactViewport();
  const resizable = useResizableSidebar();
  const tabsState = useTabs();
  const sessionDock = useSessionDock();
  const terminalTabs = useTerminalTabs();
  const fileTabs = useFileTabs();
  const windowFocused = useWindowFocus();
  useContextMenuGuard();
  // Both registry mirrors live here, at the one place that is mounted for
  // the whole life of the app in both layouts. The profile sync used to sit
  // inside ProfileSwitcher, which the collapsible sidebar unmounts and iOS
  // never renders at all — so collapsing the sidebar turned it off and the
  // phone never ran it.
  const { supported: profilesSupported } = useProfileSync(activeProfile);
  // Inert unless a build installs a push address provider (docs/push.md).
  usePushRegistration(profiles);
  useRelayAutoUpdate(profiles);
  // Holds the active profile's tailnet-sidecar reference for as long as it's
  // selected — the sidebar/sync hooks above run against it before any chat
  // tab (the only other thing that used to acquire one) ever mounts for it.
  useTailnetSidecarOwner(activeProfile);

  // The theme is one device-wide choice, so nothing here is scoped to a
  // profile: the catalog the settings dialog offers comes from whichever
  // host this device is connected to, and what gets painted is what the
  // person picked, whatever profile they're reading right now.
  //
  // Mirroring a host's custom themes only matters while the settings dialog
  // can show them, so `useThemeSync` runs there instead (`ThemeSection.tsx`)
  // — keeping it mounted here doubled the keepalive traffic to every host
  // this device talks to, for a catalog nothing was reading between visits.
  useActiveTheme();

  // A profile added (pairing, setup) joins the view; one removed leaves it,
  // along with its cached rows. Reconciled here rather than at each
  // `removeProfile` call site — there are already several, and a persisted
  // cache that stays correct only while every future one remembers to clean
  // up is a bug waiting to be written.
  useEffect(() => {
    const known = new Set(profiles.map((profile) => profile.id));
    pruneCachedProfiles(known);
    setSelectedProfileIds((previous) => {
      const next = new Set([...previous].filter((id) => known.has(id)));
      for (const id of known) if (!previous.has(id)) next.add(id);
      // Every profile deselected would leave an empty sidebar with no way
      // back except the filter menu — fall back to showing everything.
      if (next.size === 0) return known;
      return next.size === previous.size && [...next].every((id) => previous.has(id)) ? previous : next;
    });
  }, [profiles]);

  const clearProfileFilter = useCallback(() => {
    setSelectedProfileIds(new Set(getProfiles().map((profile) => profile.id)));
  }, []);

  // The sidebar's one view switch: every profile, or only the one work is
  // happening in. Anything in between (a subset left over from before) counts
  // as "not all" and goes to every profile on the next press.
  const toggleAllProfiles = useCallback(() => {
    setSelectedProfileIds((previous) =>
      previous.size < getProfiles().length ? new Set(getProfiles().map((profile) => profile.id)) : new Set([activeProfile.id]),
    );
  }, [activeProfile.id]);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const openSearch = useCallback(() => setSearchOpen(true), []);
  useEffect(() => {
    if (searchOpen) trackFeature("global_search");
  }, [searchOpen]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  // Connection state per tab — used by TitleBar and the native iOS top bar, which
  // live outside ChatPanel. Fed by `renderPanel`'s `onConnectedChange` below.
  // Keyed by tab id (not a single flag) because desktop's TabGroupLayout keeps
  // every tab's ChatPanel mounted at once (its flat panel layer, see the
  // `key={tab.id}` comment in `renderPanel`): a background tab's `connected`
  // can flip while it's not the active one, and nothing re-fires once it becomes active
  // again. A single flag reset to `false` on every tab switch (the previous
  // approach) got stuck showing "Reconectando…" forever for a tab that was
  // already connected, since its `connected` value wasn't changing anymore
  // to trigger another update.
  const [connectedByTab, setConnectedByTab] = useState<Record<string, boolean>>({});
  // Same shape and lifecycle as `connectedByTab`, for the active model's label
  // (the native iOS top bar shows it).
  const [modelLabelByTab, setModelLabelByTab] = useState<Record<string, string | null>>({});
  // Each open tab's own `anywh-bg` jobs, lifted here for the global
  // background-activity tray (StatusBar) — see `useTabPanelActions`'s
  // `onBackgroundJobsChange`.
  const [backgroundActivityByTab, setBackgroundActivityByTab] = useState<Record<string, BackgroundActivityEntry>>({});
  // Not React state (see `useTabPanelActions`'s own comment on this type) —
  // a tab's cancel/dismiss/stop functions, registered by its own `ChatPanel`
  // so the tray can act on a tab that isn't focused right now.
  const backgroundActionsRef = useRef<Map<string, BackgroundJobActions>>(new Map());
  const hasBackgroundJobs = Object.values(backgroundActivityByTab).some((entry) => entry.jobs.length > 0);
  useEffect(() => {
    if (hasBackgroundJobs) trackFeature("background_jobs");
  }, [hasBackgroundJobs]);

  useEffect(() => {
    void ensureNotificationPermission();
  }, []);

  // The app stays open for days, so "check on launch" alone would never fire
  // for someone who never restarts — an interval here, not a one-shot
  // effect, is what makes that case checked at all. Deliberately not inside
  // whatever eventually renders the result, so that stays a trivial,
  // timer-free read of what this already found. No updater exists under the
  // App Store, so this never even probes on iOS — the `app_install_source`/
  // `app_check_latest_release` commands aren't compiled into that build.
  useEffect(() => {
    if (isIOS()) return;
    void performUpdateCheck();
    const interval = setInterval(() => void performUpdateCheck(), UPDATE_CHECK_INTERVAL_MS);
    return () => clearInterval(interval);
  }, []);

  // A downloaded update that hasn't been installed (Windows) installs as the
  // window closes.
  useInstallOnClose();
  useUnsavedCloseGuard({
    title: dict.panels.files.viewer.discardTitle,
    body: dict.panels.files.viewer.quitBody,
    discard: dict.panels.files.viewer.discard,
    cancel: dict.common.cancel,
  });

  // The title bar menu's "Check for updates" — bypasses the check cadence
  // (forceUpdateCheck, same as the removed Settings page's button did) and
  // always opens the modal, found or not, so a manual check gets an answer
  // instead of silently doing nothing when already up to date.
  function handleCheckForUpdates(): void {
    // The modal opens at once and follows the check (and any download it
    // starts) through the update store; awaiting the whole thing first left
    // the menu item looking dead for the length of a download. A second press
    // joins the check already running.
    setUpdateModalOpen(true);
    forceUpdateCheck().catch(() => {
      // Nothing to show beyond what the store already reflects; the modal
      // falls back to its up-to-date/available state.
    });
  }

  // First launch: restores last time's tabs (full list + order + which one
  // was active), across all profiles together. Only runs once,
  // while no tab is open yet. The test deep-link via query string
  // takes priority and still opens only the requested session, in the given
  // profile (or the default one).
  useEffect(() => {
    if (tabsState.tabs.length > 0) return;
    if (queryOverride.session) {
      tabsState.openTab(activeProfile.id, queryOverride.session);
      return;
    }
    const persisted = tabsState.getPersistedTabs();
    if (persisted) tabsState.restoreTabs(persisted.tabs, persisted.activeTabId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const activeTabId = tabsState.activeTabId;
  // Feeds the native delegate that decides whether a remote notification is
  // shown over the conversation already on screen (iOS only).
  useVisibleSession(activeTabId, windowFocused);
  // No active tab means no conversation is trying to connect at all — showing
  // "Reconnecting…" on the idle screen would be reporting a disconnect that
  // doesn't exist, since `false` here used to mean "no tab" as much as "really down".
  // A bot page (new bot, settings) has no connection of its own to report: it
  // reads as no tab.
  // A file tab is no conversation: what the status bar and the sidebar
  // speak of is the session it belongs to, and its connection is that
  // session tab's — or nothing to report when that tab isn't open.
  const activeFile = useMemo(() => tabsState.tabs.find((tab) => tab.id === activeTabId)?.file ?? null, [tabsState.tabs, activeTabId]);
  const activeSessionId = activeFile ? activeFile.sessionId : activeTabId;
  const activeConnected = activeFile
    ? (connectedByTab[activeFile.sessionId] ?? true)
    : activeTabId && !isBotPageTab(activeTabId)
      ? (connectedByTab[activeTabId] ?? false)
      : true;

  // Clears the "turn complete" badge of the tab that's visible now.
  useEffect(() => {
    if (activeTabId) tabsState.setUnread(activeTabId, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTabId]);

  // Drops `connectedByTab` entries for tabs that no longer exist (closed via
  // any of the several paths that call `closeTab`), so the map doesn't grow
  // unbounded across a long session.
  useEffect(() => {
    const openIds = new Set(tabsState.tabs.map((tab) => tab.id));
    setConnectedByTab((prev) => {
      const next = Object.fromEntries(Object.entries(prev).filter(([id]) => openIds.has(id)));
      return Object.keys(next).length === Object.keys(prev).length ? prev : next;
    });
    setModelLabelByTab((prev) => {
      const next = Object.fromEntries(Object.entries(prev).filter(([id]) => openIds.has(id)));
      return Object.keys(next).length === Object.keys(prev).length ? prev : next;
    });
  }, [tabsState.tabs]);

  // Same sweep as `connectedByTab` above, for the background-activity
  // registry — belt and suspenders alongside `onDeleted`'s own cleanup,
  // covering any path that removes a tab without going through it.
  useEffect(() => {
    const openIds = new Set(tabsState.tabs.map((tab) => tab.id));
    for (const id of backgroundActionsRef.current.keys()) {
      if (!openIds.has(id)) backgroundActionsRef.current.delete(id);
    }
    setBackgroundActivityByTab((prev) => {
      const next = Object.fromEntries(Object.entries(prev).filter(([id]) => openIds.has(id)));
      return Object.keys(next).length === Object.keys(prev).length ? prev : next;
    });
  }, [tabsState.tabs]);

  // Read side of the deep-link/pairing queue `App` (the gate) feeds — nothing
  // switches profile until the user clicks "Continue" on ProfileSetupDialog
  // below (the old silent auto-switch is gone).
  const setupSnapshot = useProfileSetup();

  const { handleProfileChange, handleSetupContinue, handleSetupUseExisting } = useProfileSwitching({
    setActiveProfileId,
    setDrawerOpen,
    openTab: tabsState.openTab,
    setupSnapshot,
  });

  const {
    handleNewConversation,
    handleNewTabInGroup,
    handleSelectSession,
    focusSession,
    handleSearchSelectSession,
    handleRenameSession,
    handleDeleteSession,
  } = useSessionActions({
    activeProfile,
    selectedProfileIds,
    setActiveProfileId,
    setDrawerOpen,
    dict,
    tabsState,
    sessionDock,
    terminalTabs,
    fileTabs,
  });

  // Click on a turn-complete notification — see useNotificationClick.ts for
  // how each platform delivers this (and the limitation documented there:
  // Windows and iOS work, macOS/Linux desktop has no click hook).
  useNotificationClick(({ sessionId, profileId }) => {
    focusSession(profileId, sessionId);
  });

  // Every way of closing a tab by hand goes through here: a file tab with
  // unsaved edits asks first, and a closed file tab's side panel state goes
  // with it (it is keyed by an id no session has, so nothing else cleans it).
  const requestCloseTab = useCallback(
    (tabId: string) => {
      const tab = tabsState.getState().tabs.find((t) => t.id === tabId);
      if (!tab?.file) {
        tabsState.closeTab(tabId);
        return;
      }
      const viewer = dict.panels.files.viewer;
      void confirmCloseTab(tabId, tab.title ?? tabId, { ...viewer, cancel: dict.common.cancel }).then((confirmed) => {
        if (!confirmed) return;
        tabsState.closeTab(tabId);
        sessionDock.removeSession(tabId);
      });
    },
    [tabsState, sessionDock, dict],
  );

  const {
    handleCloseActiveTab,
    handleToggleSidebarShortcut,
    handleToggleTerminalPanel,
    handleToggleFilesPanel,
    handleOpenTerminalAt,
    handleOpenPane,
    handleTogglePane,
    handleOpenFilePath,
    handleCycleTab,
    handleSplitActiveTab,
    handleFocusGroupByIndex,
  } = useLayoutCommands({
    isCompact,
    activeTabId,
    tabsState,
    sessionDock,
    terminalTabs,
    fileTabs,
    resizable,
    setDrawerOpen,
    requestCloseTab,
  });

  useKeyboardShortcuts({
    onToggleSearch: () => setSearchOpen((open) => !open),
    onCycleTab: handleCycleTab,
    onToggleTerminal: handleToggleTerminalPanel,
    onToggleFiles: handleToggleFilesPanel,
    onSplitTab: handleSplitActiveTab,
    onNewConversation: handleNewConversation,
    onCloseTab: handleCloseActiveTab,
    onToggleSidebar: handleToggleSidebarShortcut,
    onFocusGroup: handleFocusGroupByIndex,
  });

  // Every profile's running sessions, not just the selected profile's — the
  // sidebar lists them all now, and a turn running in another profile's tab
  // is exactly the kind of thing the indicator exists to surface.
  //
  // Still only covers sessions open as a tab: a session with no tab has no
  // live WS connection to know whether it's running, the same limitation
  // `isRunning` always had.
  const runningSessions = useMemo(
    () => new Set(tabsState.tabs.filter((tab) => tab.isRunning).map((tab) => tab.id)),
    [tabsState.tabs],
  );
  // The sidebar's "Completed" group follows the same rule as that badge.
  useSessionCompletionTracking(runningSessions, activeTabId, windowFocused);
  const backgroundJobSessions = useMemo(
    () => new Set(tabsState.tabs.filter((tab) => tab.hasBackgroundJob).map((tab) => tab.id)),
    [tabsState.tabs],
  );

  // The status bar's tray — see `useBackgroundActivity`'s own doc comment
  // for what counts as "agent" vs "proc" and why the focused tab's own
  // `isRunning` is excluded.
  const backgroundActivity = useBackgroundActivity({
    tabs: tabsState.tabs,
    activeTabId,
    byTab: backgroundActivityByTab,
    dict,
  });
  const openBackgroundActivityItem = useCallback(
    (item: BackgroundActivityItem) => {
      tabsState.setActiveTab(item.tabId);
    },
    [tabsState.setActiveTab],
  );
  const stopBackgroundActivityItem = useCallback((item: BackgroundActivityItem) => {
    const jobActions = backgroundActionsRef.current.get(item.tabId);
    if (!jobActions) return;
    if (item.kind === "agent") jobActions.stopTurn();
    else jobActions.cancelBackgroundJob(item.id);
  }, []);
  const dismissBackgroundActivityItem = useCallback((item: BackgroundActivityItem) => {
    backgroundActionsRef.current.get(item.tabId)?.dismissFailedBackgroundJob(item.id);
  }, []);
  const stopAllBackgroundActivity = useCallback(() => {
    for (const item of backgroundActivity) {
      if (item.status === "run") stopBackgroundActivityItem(item);
    }
  }, [backgroundActivity, stopBackgroundActivityItem]);

  // Stable identities for the sidebar's callbacks. `Sidebar` is memoized and
  // it renders one row per session across every profile — a few hundred of
  // them for a real install — so a single prop rebuilt per render is enough
  // to make that `memo` do nothing at all. The bodies stay plain function
  // declarations above, closing over whatever they need; the ref is what
  // keeps this indirection from freezing the first render's copy of them.
  const sidebarHandlersRef = useRef({
    handleProfileChange,
    handleSelectSession,
    handleNewConversation,
    handleRenameSession,
    handleDeleteSession,
  });
  sidebarHandlersRef.current = {
    handleProfileChange,
    handleSelectSession,
    handleNewConversation,
    handleRenameSession,
    handleDeleteSession,
  };
  const onProfileChange = useCallback((profileId: string) => sidebarHandlersRef.current.handleProfileChange(profileId), []);
  const onSelectSession = useCallback((session: MergedSession) => sidebarHandlersRef.current.handleSelectSession(session), []);
  const onNewConversation = useCallback(() => sidebarHandlersRef.current.handleNewConversation(), []);
  const onRenameSessionRow = useCallback(
    (session: MergedSession, title: string) => sidebarHandlersRef.current.handleRenameSession(session.profileId, session.id, title),
    [],
  );
  const onDeleteSessionRow = useCallback(
    (session: MergedSession) => sidebarHandlersRef.current.handleDeleteSession(session.profileId, session.id),
    [],
  );

  const activeTab = tabsState.tabs.find((tab) => tab.id === activeTabId);

  // Plan usage of every profile, for the status bar. The active tab's
  // profile is the one allowed to wake its machine; with no tab open, the
  // active profile. iOS has no status bar, so it opens no sockets at all.
  const usageProfileId = activeTab?.profileId ?? activeProfile.id;
  const planUsage = usePlanUsage(isIOS() ? NO_PROFILES : profiles, usageProfileId);
  // What a chat panel reads to offer signing its agent back in.
  useEffect(() => publishPlanUsage(planUsage.byProfile), [planUsage.byProfile]);
  const refreshPlanUsage = planUsage.refresh;
  useEffect(
    () => publishPlanUsageRefresh((profileId, runtime) => refreshPlanUsage(profileId, true, runtime as PlanUsageRuntime)),
    [refreshPlanUsage],
  );
  const [usageCardOpen, setUsageCardOpen] = useState(false);
  const usageGroups = groupByProfile(
    profiles.map((profile) => profile.id),
    planUsage.byProfile,
    usageProfileId,
  );
  // The card's refresh button and the status bar's send the same request,
  // so a click on one right after a click on the other is still one burst.
  const lastUsageRefresh = useRef(0);
  const refreshUsage = () => {
    const at = Date.now();
    if (at - lastUsageRefresh.current < REFRESH_CLICK_DEBOUNCE_MS) return;
    lastUsageRefresh.current = at;
    planUsage.refresh(undefined, true);
  };

  const closeDrawer = useCallback(() => setDrawerOpen(false), []);
  // The iOS drawer's sections (the desktop sidebar keeps its own, in the same
  // place on disk).
  const activeBots = useBots(activeProfile.id);
  const [drawerSection, setDrawerSection] = useState<SidebarSection>(loadSidebarSection);
  const changeDrawerSection = useCallback((section: SidebarSection) => {
    setDrawerSection(section);
    saveSidebarSection(section);
  }, []);
  const { botActions } = useBotActions({ activeProfile, tabsState, onNavigated: closeDrawer, openPane: handleOpenPane });

  const sidebarProps = {
    activeProfile,
    profiles,
    profilesSupported,
    onProfileChange,
    selectedProfileIds,
    onToggleAllProfiles: toggleAllProfiles,
    onClearProfileFilter: clearProfileFilter,
    onOpenSearch: openSearch,
    newSessionActive: activeTab?.isNew === true && activeTab.title === null && !isBotTemplatesTab(activeTab.id),
    sessions,
    sessionsLoading,
    sessionsError,
    onRetrySessions: reloadSessions,
    selectedSession: activeSessionId,
    runningSessions,
    backgroundJobSessions,
    onSelectSession,
    onNewConversation,
    onRenameSession: onRenameSessionRow,
    onDeleteSession: onDeleteSessionRow,
    botActions,
  };


  // Everything a panel calls back into here, built once. Each callback takes
  // the tab (or profile/path) it acts on as an argument and closes over
  // nothing that changes between renders — that is what lets `TabPanel` be
  // `memo`'d, and `App` stop costing one render per open conversation every
  // time any of its state moves. See the comment on `TabPanelActions`.
  const actions = useTabPanelActions({
    dict,
    activeTabId,
    windowFocused,
    tabsState,
    sessionDock,
    terminalTabs,
    fileTabs,
    onOpenFilePath: handleOpenFilePath,
    onOpenTerminalAt: handleOpenTerminalAt,
    onOpenPane: handleOpenPane,
    onTogglePane: handleTogglePane,
    setConnectedByTab,
    setModelLabelByTab,
    setBackgroundActivityByTab,
    backgroundActionsRef,
  });

  // A tab can belong to any profile — each one's `ChatPanel` uses
  // the profile recorded on the tab itself, not the profile currently
  // selected in the sidebar.
  const renderPanel = (tab: Tab, groupId: string | null) => (
    <TabPanel
      key={tab.id}
      tab={tab}
      groupId={groupId}
      profile={findProfile(tab.profileId) ?? getProfiles()[0]}
      dock={sessionDock.getVisibleDock(tab.id, groupId, defaultPaneOf(tab))}
      // "This tab is the active one of its own group" — drives panel
      // visibility, dock mounting, MessageLog's scroll re-sync and the native
      // drag-drop guard. With a group split, up to one per group can be true
      // at once.
      isVisible={tabsState.visibleTabIds.has(tab.id)}
      isCompact={isCompact}
      terminalTabs={terminalTabs}
      fileTabs={fileTabs}
      actions={actions}
    />
  );

  // Shared between the desktop shell and iOS — what changes between the two
  // is just the surrounding chrome (TitleBar+Sidebar vs. the native iOS shell), not
  // how each session gets mounted.
  //
  // `relative` down here isn't about layout — `backdrop-filter` on real
  // WebKit doesn't sample content under a `position: static` ancestor (real
  // bug, reproduced via Playwright WebKit), and the desktop composer's
  // glass relies on that. Don't remove it even though it looks redundant — harmless for
  // desktop (doesn't change position/size of anything).
  // Drawn by the app only where the window has no OS decorations of its own.
  const windowControls = isMacOS() ? null : <WindowControls />;

  // Drawn between the strip row and the panels (the strip stays level with
  // the sidebar's header). A revoked profile's notice sits here, in the main
  // column, because the conversation and panels are what stop working — the
  // session list keeps working off its local cache. The live connection state
  // is in the footer, next to the version.
  const notices = (
    <>
      <RevokedProfileBanners />
      <RelayUpgradeBanners />
    </>
  );

  // The sidebar is hidden (collapsed on desktop) — the shell buttons then
  // float over the strip, and their measured width tells the strip how much
  // room to leave.
  // The column opens and closes by animating its width. Everything that makes
  // room for the floating controls — the plane's left margin and the strip's
  // inset — follows `sidebarHidden`, which flips at the start of the movement
  // either way, so it eases along with the column instead of after it (which
  // sent the tabs past their place and back). The controls themselves outlive
  // the opening by their own fade-out, so they stay mounted while it runs.
  const sidebarMotion = usePanelTransition(!resizable.collapsed);
  const sidebarHidden = resizable.collapsed && !isCompact;
  const floatingControls = (resizable.collapsed || sidebarMotion.transitioning) && !isCompact;
  const [leadingWidth, setLeadingWidth] = useState(0);
  const leadingRef = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    setLeadingWidth(node.getBoundingClientRect().width);
    new ResizeObserver(() => setLeadingWidth(node.getBoundingClientRect().width)).observe(node);
  }, []);

  const tabsContent = (
    <div className="relative min-h-0 flex-1">
      {tabsState.tabs.length === 0 ? (
        <div className="flex h-full flex-col">
          <div data-tauri-drag-region className={cn("relative h-10 shrink-0 border-b border-border-soft bg-bg-chrome", "transition-[padding-left] duration-(--motion-medium) ease-(--motion-ease) motion-reduce:transition-none", sidebarHidden && "pl-[var(--shell-leading)]")}>
            {windowControls && <div className="absolute top-0 right-0 h-10">{windowControls}</div>}
          </div>
          {notices}
          <div className="min-h-0 flex-1 bg-background">
            <EmptyState />
          </div>
        </div>
      ) : isIOS() ? (
        // iOS: the MVP is one session in focus at a time,
        // without keeping several WebSocket connections alive in parallel in
        // the background — only mounts the active session, without
        // TabGroupLayout's tab mechanism (forceMount/dnd-kit, designed for
        // desktop).
        activeTab && renderPanel(activeTab, null)
      ) : (
        <TabGroupLayout
          tabs={tabsState.tabs}
          groups={tabsState.groups}
          activeTabId={activeTabId}
          splitEnabled={!isCompact}
          onSelect={tabsState.setActiveTab}
          onFocusGroup={tabsState.focusGroup}
          onNewTab={handleNewTabInGroup}
          onClose={requestCloseTab}
          onPinTab={tabsState.pinFileTab}
          onMoveTab={tabsState.moveTab}
          onSplitTabToNewGroup={tabsState.splitTabToNewGroup}
          onCommitSizes={tabsState.setGroupSizes}
          onRenameSession={(tabId, title) => {
            const tab = tabsState.tabs.find((t) => t.id === tabId);
            if (tab) handleRenameSession(tab.profileId, tabId, title);
          }}
          onDelete={(tabId) => {
            const tab = tabsState.tabs.find((t) => t.id === tabId);
            if (tab) handleDeleteSession(tab.profileId, tabId);
          }}
          renderPanel={renderPanel}
          belowStrip={notices}
          stripLeadingInsetClass={sidebarHidden ? "pl-[var(--shell-leading)]" : undefined}
          rightPanelShown={(_groupId, tabId) => tabId !== null && sessionDock.isPanelShown()}
          onToggleRightPanel={(_groupId, tabId) =>
            // A panel with nothing in it opens a room on its agent's conversation, anything else on the "no selection" view.
            sessionDock.togglePanel(tabId, defaultPaneOf(tabsState.tabs.find((tab) => tab.id === tabId)))
          }
          stripTrailing={windowControls}
          stripTrailingInsetClass={windowControls ? WINDOW_CONTROLS_INSET_CLASS : undefined}
        />
      )}
    </div>
  );

  // Mounted in both layout branches below — iOS has no `ProfileSwitcher`
  // (the only other UI that used to trigger a profile import) to hang this
  // off of, and the desktop sidebar unmounts entirely while collapsed, same
  // reasoning `RevokedProfileBanners` follows.
  const profileSetupDialog = (
    <ProfileSetupDialog
      state={setupSnapshot.state}
      queuedCount={setupSnapshot.queuedCount}
      onContinue={handleSetupContinue}
      onUseExisting={handleSetupUseExisting}
      onRetry={retryProfileSetup}
      onDismiss={abandonProfileSetup}
    />
  );

  // One "New bot" dialog for both layouts. A bot made from the templates tab
  // takes that tab's place; from anywhere else it opens a tab of its own.
  const newBotDialog = (
    <NewBotDialog
      onCreated={(bot, botProfile, request) => {
        if (request.fromTabId !== undefined && isBotTemplatesTab(request.fromTabId)) tabsState.convertToBot(request.fromTabId, bot.roomId, bot.name, botProfile.id);
        else tabsState.openTab(botProfile.id, bot.roomId, bot.name, false, false, true);
        closeDrawer();
      }}
      onTemplates={(profileId) => {
        tabsState.openTab(profileId, botTemplatesTabId(profileId), null, true);
        closeDrawer();
      }}
    />
  );

  useNativeShell({
    enabled: isIOS(),
    sessions,
    profiles,
    activeProfileId: activeProfile.id,
    selectedSessionId: activeTabId,
    running: runningSessions,
    backgroundJobSessions,
    sessionsLoading,
    sessionsError,
    title: activeTab?.title ?? dict.common.untitledSession,
    modelLabel: activeTabId ? (modelLabelByTab[activeTabId] ?? null) : null,
    connected: activeConnected,
    onSelectSession: handleSelectSession,
    onProfileChange: handleProfileChange,
    onRetrySessions: reloadSessions,
    onRenameSession: handleRenameSession,
    onDeleteSession: handleDeleteSession,
    onNewConversation: handleNewConversation,
    bots: activeBots,
    section: drawerSection,
    onSelectBot: botActions.onSelectBot,
    onNewBot: () => botActions.onNewBot(undefined, "ios"),
    onSection: changeDrawerSection,
  });

  if (isIOS()) {
    return (
      // `h-full`, not `h-screen`/`h-dvh` — both are independent viewport-height
      // calculations that can disagree with the `body { position: fixed; inset: 0 }`
      // hack in index.css (already pinned to the real visible viewport). `h-full`
      // instead inherits that exact box via `#app { height: 100% }` (found live
      // testing `ChoiceCard` clipping/leaving a gap under the composer on iOS).
      <div className="flex h-full w-screen flex-col overflow-hidden bg-background text-foreground">
        <RevokedProfileBanners />
        <RelayUpgradeBanners />
        {profileSetupDialog}
        {newBotDialog}
        <SessionSearch open={searchOpen} onOpenChange={setSearchOpen} activeProfileId={activeProfile.id} onSelectSession={handleSearchSelectSession} />
        {/* `relative` stays for the web stack floating above the native
         * composer (see the comment on the desktop branch); the drawer, top
         * bar and composer are native. */}
        <div className="relative flex min-h-0 flex-1 flex-col">{tabsContent}</div>
      </div>
    );
  }

  // The floating controls are always the collapsed form (just the toggle): the
  // form with the menu belongs to the column. Were this one to switch to it
  // the moment the sidebar starts opening, it would widen by the menu's width
  // while the strip is still making room for it.
  const floatingTitleBar = (
    <TitleBar
      showSidebarToggle
      sidebarCollapsed
      onToggleSidebar={resizable.toggleCollapsed}
      onOpenSettings={() => setSettingsOpen(true)}
      onCheckForUpdates={handleCheckForUpdates}
    />
  );

  const titleBar = (
    <TitleBar
      showSidebarToggle={!isCompact}
      sidebarCollapsed={resizable.collapsed}
      onToggleSidebar={resizable.toggleCollapsed}
      onOpenSettings={() => setSettingsOpen(true)}
      onCheckForUpdates={handleCheckForUpdates}
    />
  );

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-bg-chrome text-foreground">
      {profileSetupDialog}
      {newBotDialog}
      {/* Bottom offset clears the 28px status bar with the same 12px gap the
          right edge keeps from the window. */}
      <Toaster position="bottom-right" offset={{ bottom: 40, right: 12 }} />
      <DownloadToasts />
      <FirstLaunchBanner />

      <SessionSearch open={searchOpen} onOpenChange={setSearchOpen} activeProfileId={activeProfile.id} onSelectSession={handleSearchSelectSession} />
      <SettingsDialog
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        activeProfile={activeProfile}
        profilesSupported={profilesSupported}
      />
      <UpdateModal open={updateModalOpen} onOpenChange={setUpdateModalOpen} />

      <div className="flex min-h-0 flex-1">
        {!isCompact && (
          // The window's top-left corner and the sidebar are one column: the
          // traffic lights and the shell buttons sit on top of the session
          // list, and the tab strip starts where this column ends. The rule
          // between the sidebar and the plane is the plane's own frame, so the
          // column draws none.
          //
          // The column is always here, and its width is what opens and closes:
          // a box that is not mounted has nothing to animate from. Its content
          // is mounted only while there is something to see (open, or still
          // closing), at the width it will have, and fades with the box — see
          // `SessionDock` for the same arrangement on the right. The transition
          // is off while the edge is being dragged, or the column would trail
          // the pointer.
          <div
            className={cn(
              "relative flex shrink-0 flex-col overflow-hidden bg-bg-sidebar",
              !resizable.isDragging && "transition-[width] duration-(--motion-medium) ease-(--motion-ease) motion-reduce:transition-none",
            )}
            style={{ width: resizable.width, contain: "layout paint" }}
          >
            {/* The wrapper is always here, so the fade has an element that was
             * already drawn at the other opacity to run from; only what is in
             * it comes and goes. */}
            <div
              className={cn(
                "relative flex h-full flex-col transition-opacity duration-(--motion-medium) ease-(--motion-ease) motion-reduce:transition-none",
                resizable.collapsed ? "opacity-0" : "opacity-100 delay-(--motion-fast)",
              )}
              style={{ width: resizable.expandedWidth }}
            >
              {sidebarMotion.present && (
                <>
                  {titleBar}
                  <div className="relative min-h-0 flex-1">
                    <div className="h-full overflow-hidden">
                      <Sidebar {...sidebarProps} />
                    </div>
                    <div
                      onPointerDown={resizable.startDrag}
                      className="absolute top-0 right-0 h-full w-1 cursor-col-resize hover:bg-border"
                    />
                  </div>
                </>
              )}
            </div>
          </div>
        )}

        {isCompact && (
          <Sheet open={drawerOpen} onOpenChange={setDrawerOpen}>
            <SheetContent side="left" className="w-[280px] gap-0 border-r border-border-soft bg-bg-sidebar p-0 sm:max-w-[280px]">
              <SheetTitle className="sr-only">{dict.shell.sidebar.label}</SheetTitle>
              <Sidebar {...sidebarProps} />
            </SheetContent>
          </Sheet>
        )}

        {/* Collapsed, the plane keeps 8px of the frame on its left. */}
        <div
          // The plane's 8px of frame on its left, and the room the strip leaves
          // for the floating controls, ease in and out with the column rather
          // than jumping when it starts to close or finishes opening.
          className={cn("relative flex min-w-0 flex-1 flex-col", "transition-[padding-left] duration-(--motion-medium) ease-(--motion-ease) motion-reduce:transition-none", sidebarHidden && "pl-2")}
          style={sidebarHidden ? ({ "--shell-leading": `${String(Math.max(0, leadingWidth - 8))}px` } as React.CSSProperties) : undefined}
        >
          {/* Collapsed, the sidebar is gone and only the shell buttons stay,
           * floating over the start of the strip row; the plane runs from 8px
           * in, and the strip leaves room for them. */}
          {floatingControls && (
            // They fade out as the sidebar opens (and are out of the way of
            // the pointer while they do), so by the time the tabs have moved
            // over them there is nothing to overlap.
            <div
              ref={leadingRef}
              className={cn(
                "absolute top-0 left-0 z-30 transition-opacity duration-(--motion-fast) ease-(--motion-ease) motion-reduce:transition-none",
                !resizable.collapsed && "pointer-events-none opacity-0",
              )}
            >
              {floatingTitleBar}
            </div>
          )}
          {isCompact && (
            <div className="flex shrink-0 items-center">
              {titleBar}
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="icon-sm" onClick={() => setDrawerOpen(true)} aria-label={dict.shell.titleBar.openSidebar}>
                    <Menu className="size-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">{dict.shell.titleBar.openSidebar}</TooltipContent>
              </Tooltip>
            </div>
          )}
          {tabsContent}
        </div>
      </div>

      {/* Desktop only, like the title bar it mirrors: iOS has no window
       * chrome to frame, and the mobile shell is out of the redesign's scope
       * (decision 1 of the plan). Reads the focused tab straight from `App`'s
       * own state — see StatusBar.tsx for why this one needs no portal. */}
      <RoomStatusProbes sessions={sessions} />
      {/* The usage card is anchored to the whole status bar, not to its
       * trigger: it opens on the bar's top edge, flush with the window's
       * left edge, right above the indicator (the bar's first item).
       * Opening it asks every relay for a cheap re-read (Codex pulled,
       * Claude answered from the relay's cache). */}
      <PopoverPrimitive.Root
        open={usageCardOpen}
        onOpenChange={(next) => {
          if (next) planUsage.refresh(undefined, false);
          setUsageCardOpen(next);
        }}
      >
        <PopoverPrimitive.Anchor className="shrink-0">
          <StatusBar
            profile={activeTab ? (findProfile(activeTab.profileId) ?? null) : null}
            sessionId={activeSessionId}
            isRunning={activeTab?.isRunning ?? false}
            windowFocused={windowFocused}
            connected={activeConnected}
            onOpenUpdateModal={() => setUpdateModalOpen(true)}
            backgroundActivity={backgroundActivity}
            onOpenBackgroundActivityItem={openBackgroundActivityItem}
            onStopBackgroundActivityItem={stopBackgroundActivityItem}
            onDismissBackgroundActivityItem={dismissBackgroundActivityItem}
            onStopAllBackgroundActivity={stopAllBackgroundActivity}
            usageIndicator={
              <PopoverPrimitive.Trigger asChild>
                <UsageIndicator
                  profileId={usageProfileId}
                  byProfile={planUsage.byProfile}
                  now={planUsage.now}
                  expanded={usageCardOpen}
                  refreshGroups={usageGroups}
                  onRefresh={refreshUsage}
                />
              </PopoverPrimitive.Trigger>
            }
          />
        </PopoverPrimitive.Anchor>
        <UsageCard
          groups={usageGroups}
          profileLabel={(id) => findProfile(id)?.label ?? id}
          onRefresh={refreshUsage}
        />
      </PopoverPrimitive.Root>
    </div>
  );
}
