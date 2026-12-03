import { useEffect, useRef, useState } from "react";
import { Mascot } from "@/components/bots/Mascot";
import { useBotByRoom } from "@/lib/bots/botsStore";
import { mascotStateOf } from "@/lib/bots/mascot";
import { isBotTemplatesTab } from "@/lib/bots/botTabs";
import { TitleSkeleton } from "@/components/ui/title-skeleton";
import { FileText, LayoutGrid, Plus, X } from "lucide-react";
import { useFileTabDirty } from "@/lib/files/fileTabDirty";
import { useDroppable } from "@dnd-kit/core";
import { SortableContext, horizontalListSortingStrategy, useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { TabTrigger } from "@/components/ui/tab-trigger";
import { RoomGlyph } from "@/components/sala/SalaIcons";
import { useDict } from "@/i18n";
import { cn, scrollHorizontallyOnWheel, truncateWords } from "@/lib/utils";
import type { Tab } from "@/hooks/tabs/useTabs";
import { useContextMenu } from "@/hooks/platform/useContextMenu";
import { SessionDeleteMenu } from "@/components/shell/SessionDeleteMenu";
import { RenameSessionDialog } from "@/components/shell/RenameSessionDialog";
import { profileColorClass } from "@/lib/profiles/profiles";
import { RoomTabIndicator } from "@/components/sala/RoomTabIndicator";
import { TabStripScrollbar } from "@/components/shell/TabStripScrollbar";
import { RightPanelToggleButton } from "@/components/shell/RightPanelToggleButton";

// A long enough session title (auto-inferred from the first prompt, or
// hand-typed via rename) could otherwise stretch the tooltip arbitrarily
// wide — this caps it to roughly a glance's worth of text, kept on the one
// line TooltipContent below forces with `whitespace-nowrap`.
const MAX_TOOLTIP_TITLE_WORDS = 12;

/** Id of a group's trailing drop zone — matched against `over.id` by
 * `TabGroupLayout`'s single `onDragEnd` to mean "append at the end of this
 * group" (also the only drop target an empty group has, since it has no
 * tabs of its own to drop onto). */
export function groupEndDropId(groupId: string): string {
  return `group-end-${groupId}`;
}

interface TabGroupStripProps {
  groupId: string;
  tabs: Tab[];
  activeTabId: string | null;
  /** Split is desktop-only (same gate as the dock) — below the compact
   * breakpoint there's nowhere to put a second column, so the "Mover para
   * novo grupo" context-menu item (the third of the three ways to split,
   * alongside the edge drag and `Ctrl+\`) stays hidden regardless of how
   * many tabs are in the group. */
  allowSplit: boolean;
  onSelect: (tabId: string) => void;
  onClose: (tabId: string) => void;
  onRenameSession: (tabId: string, title: string) => void;
  onDelete: (tabId: string) => void;
  onSplitToNewGroup: (tabId: string) => void;
  /** A double click on a file's preview tab keeps it. */
  onPinTab?: (tabId: string) => void;
  /** The `+` right after the tab list (the files/terminal toggle pair comes
   * after it — see the toggle slot below) — opens a new conversation in
   * THIS group, which is why it isn't just the sidebar's own handler:
   * `openTab` always appends to the focused group, so the caller has to
   * focus this one first (see `TabGroupLayout`). */
  onNewTab: () => void;
  /** The side panel's toggle at the strip's right end. Absent where there is
   * no side panel (compact and iOS), and then so is the button. `shown` is
   * whether the panel is on screen; the buttons that open its panes are in
   * the panel's rail, there either way. */
  rightPanel?: { shown: boolean; onToggle: () => void };
  /** Right padding that keeps the strip's own controls clear of something
   * pinned over its end (the window controls). */
  trailingInsetClass?: string;
  /** Left padding for the first group when something is pinned over the start
   * of the strip (the shell buttons, once the sidebar is collapsed). */
  leadingInsetClass?: string;
}

interface SortableTabProps {
  tab: Tab;
  isActive: boolean;
  canSplit: boolean;
  onSelect: (tabId: string) => void;
  onClose: (tabId: string) => void;
  onRename: (tab: Tab) => void;
  onDelete: (tabId: string) => void;
  onSplitToNewGroup: (tabId: string) => void;
  onPin?: (tabId: string) => void;
  buttonRef: (id: string, el: HTMLButtonElement | null) => void;
}

/** A file tab's status: a dot while it holds unsaved edits. Its own
 * component so the dirty store's flips re-render only this. */
function FileTabStatus({ tabId, label }: { tabId: string; label: string }) {
  const dirty = useFileTabDirty(tabId);
  return dirty ? <span className="size-1.5 shrink-0 rounded-full bg-foreground" role="img" aria-label={label} /> : <FileText className="size-3.5 shrink-0" aria-hidden="true" />;
}

// Was Radix's `TabsTrigger` (`components/ui/tabs.tsx`) before a group could
// have more than one strip alive at once — Radix's `Tabs` root only supports
// a single active `value` shared by every descendant, which stopped working
// the moment two groups each needed their own independently-active tab. What
// stood here was the exact resolved class string of Radix's "line" variant,
// carried over verbatim so nothing broke in the swap; the redesign is where
// that debt gets paid, since the tab is being restyled anyway. It still sets
// `data-state`/`aria-selected` itself instead of delegating to Radix, which
// is what keeps the `data-[state=active]:*` utilities below working.
//
// Hovering an inactive tab brightens its text, washes its fill and shows its
// close button; nothing else about it moves. What marks the active tab is only its fill,
// its profile rule stretched to the full width, and full opacity — never a
// different font weight or spacing.
const TAB_TRIGGER_CLASS =
  "relative z-10 inline-flex h-full min-w-0 flex-1 items-center gap-2 pl-[13px] text-[length:calc(13px*var(--chrome-scale))] whitespace-nowrap text-text-faint hover:text-muted-foreground data-[state=active]:text-foreground";

/**
 * Only spreads dnd-kit's `listeners`/`setNodeRef`, not `attributes` — avoids
 * generic `role`/`tabIndex` colliding with the `role="tab"` the inner button
 * sets itself. No `KeyboardSensor` on the `DndContext` for the same reason:
 * ArrowLeft/Right already moves focus between tabs (roving focus, see
 * `TabGroupStrip`'s `handleTabListKeyDown`), would collide with "move
 * dragged item".
 */
function SortableTab({ tab, isActive, canSplit, onSelect, onClose, onRename, onDelete, onSplitToNewGroup, onPin, buttonRef }: SortableTabProps) {
  const { setNodeRef, listeners, transform, transition, isDragging } = useSortable({ id: tab.id });
  const menu = useContextMenu();
  const dict = useDict();
  const title = isBotTemplatesTab(tab.id) ? dict.bots.templatesTab.title : (tab.title ?? dict.common.untitledSession);

  return (
    <Tooltip>
      {/* Wraps the whole row (not just the tab button) for two reasons: (1)
          this plain `div` has no `data-state` of its own, so the tooltip's
          `asChild` prop merge landing on it can't clobber anything — an
          earlier attempt wrapped the tab button directly, which merged the
          tooltip's own open/closed `data-state` on top of the tab's own
          active/inactive one, silently breaking both the profile tint and
          the border override that key off it. (2) unlike a `display:contents`
          wrapper (tried first, to dodge exactly that collision), this `div`
          has a real box — Radix Popper positions the tooltip off the
          trigger's `getBoundingClientRect()`, which is empty for a `contents`
          element, so it anchored at the viewport's top-left instead of under
          the tab. */}
      <TooltipTrigger asChild>
        <div
          ref={setNodeRef}
          {...listeners}
          onContextMenu={tab.file && !canSplit ? undefined : menu.onContextMenu}
          // Chrome-style middle-click-to-close, anywhere on the tab (not just
          // the X). `onMouseDown` (not `onClick`, which never fires for the
          // middle button) prevents the browser's autoscroll-mode cursor —
          // that starts on mousedown, so `onAuxClick` alone would still flash it.
          onMouseDown={(event) => {
            if (event.button === 1) event.preventDefault();
          }}
          onAuxClick={(event) => {
            if (event.button === 1) onClose(tab.id);
          }}
          style={{
            transform: CSS.Transform.toString(transform),
            transition,
            opacity: isDragging ? 0.5 : 1,
            zIndex: isDragging ? 40 : undefined,
          }}
          className={cn(
            // 31px tall and sitting on the plane's top rule: the active tab
            // is the plane's own colour and covers that rule by a pixel, so
            // it reads as the plane's tab rather than a button above it.
            // Auto width up to 196px — a short title makes a short tab.
            "group flex h-8 max-w-[196px] min-w-[72px] flex-none items-center border border-b-0 border-transparent",
            // Sticky on both sides: scrolled out of view in either direction,
            // the active tab stops at that edge and stays on screen, so the
            // person never loses which tab they are in. Scrolling is natural
            // until the tab reaches an edge of the strip. `z-30`, above the
            // `z-20` of what an unselected tab paints (its button, its rule,
            // its close button — a plain `relative` wrapper is no stacking
            // context, so those compete at the strip's level): any lower and
            // the tabs after the pinned one, scrolling under it, draw over it.
            isActive ? "sticky right-0 left-0 z-30 border-border-soft bg-background" : "relative hover:bg-bg-hover",
          )}
        >
          {/* The profile, as a 2px rule across the top of the tab, over the
              tab's own top border. It is always the tab's full width; what
              differs is how much of it shows — all of it on the active tab,
              inset by the tab's padding and a touch dimmer on the others —
              and the clip animates, so selecting a tab makes the rule grow
              out from its ends instead of jumping. */}
          <span
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute -top-px -right-px -left-px z-20 h-0.5 transition-[clip-path,opacity] motion-reduce:transition-none",
              profileColorClass(tab.profileId),
              isActive ? "[clip-path:inset(0)]" : "[clip-path:inset(0_13px)] opacity-85",
            )}
          />
          <TabTrigger
            ref={(el) => buttonRef(tab.id, el)}
            selected={isActive}
            data-tab-id={tab.id}
            onClick={() => onSelect(tab.id)}
            onDoubleClick={tab.file?.preview ? () => onPin?.(tab.id) : undefined}
            // The close button's room is always reserved, so a tab keeps its width
            // when it is hovered or becomes the active one.
            className={cn(TAB_TRIGGER_CLASS, "pr-[34px]")}
          >
            {/* The status slot keeps its width whether or not there is a
                status to show, so the title never moves when one appears or
                clears (a finished turn is marked "seen" the moment its tab
                is opened). */}
            <span className="flex size-3.5 shrink-0 items-center justify-center">
              {isBotTemplatesTab(tab.id) && <LayoutGrid className="size-3.5 shrink-0" aria-hidden="true" />}
              {tab.file && <FileTabStatus tabId={tab.id} label={dict.panels.files.viewer.unsaved} />}
              {tab.isNew && tab.title === null && !isBotTemplatesTab(tab.id) && !tab.isRunning && !tab.hasUnreadCompletion && (
                // A conversation that has not started: the tab wears the same plus as
                // the new-session row it came from.
                <Plus className="size-3.5 shrink-0" aria-hidden="true" />
              )}
              {tab.room ? (
                <RoomTabIndicator roomId={tab.id} />
              ) : tab.isRunning ? (
                <Spinner size="sm" label={dict.chat.tabs.agentWorking} role="img" />
              ) : (
                tab.hasUnreadCompletion && (
                  // "Turn finished, not seen yet": a plain light dot.
                  <span className="size-1.5 shrink-0 rounded-full bg-foreground" aria-label={dict.chat.tabs.sessionDone} />
                )
              )}
            </span>
            {tab.room && <RoomGlyph size={14} className="shrink-0" aria-label={dict.sala.roomGlyph} role="img" />}
            {tab.bot && <BotTabFace roomId={tab.id} />}
            {/* A file's preview tab is italic, as in the editors it borrows the
                convention from: the next click in the tree replaces it. */}
            <span className={cn("min-w-0 flex-1 truncate", tab.file?.preview && "pr-0.5 italic")}>{tab.titlePending === true ? <TitleSkeleton className="w-24" /> : title}</span>
          </TabTrigger>
          <Button
            variant="quiet"
            size="icon-xs"
            onClick={(event) => {
              event.stopPropagation();
              onClose(tab.id);
            }}
            aria-label={dict.chat.tabs.close.replace("{title}", title)}
            className={cn(
              // `z-20`: the tab button sits at `z-10` and, being `position:
              // relative`, paints above this sibling `button` otherwise —
              // its clickable box covers the full row including the `pr-7`
              // padding reserved for this button, so without a higher
              // z-index the trigger intercepts every click meant for the X.
              "absolute right-2 z-20 size-[22px]",
              isActive ? "opacity-100" : "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100",
            )}
          >
            <X className="size-3" />
          </Button>
          {/* A file tab is no session: nothing to rename or delete on the
              relay, only where it sits. */}
          <SessionDeleteMenu
            menu={menu}
            title={title}
            onRename={tab.file ? undefined : () => onRename(tab)}
            onDelete={tab.file ? undefined : () => onDelete(tab.id)}
            onMoveToNewGroup={canSplit ? () => onSplitToNewGroup(tab.id) : undefined}
          />
        </div>
      </TooltipTrigger>
      {/* `whitespace-nowrap` overrides TooltipContent's own `text-balance`
          (which wraps to balance line lengths) — with the word cap above,
          there's no need to wrap at all, and wrapping read as a bug here. */}
      <TooltipContent side="bottom" className="whitespace-nowrap">
        {tab.file ? tab.file.path : truncateWords(title, MAX_TOOLTIP_TITLE_WORDS)}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * One group's tab strip — extracted out of `TabBar` (now `TabGroupLayout`'s
 * per-group piece) so a multi-group layout can mount one of these per
 * column without duplicating the drag/rename/context-menu wiring. Self-
 * contained: no Radix `Tabs` ancestor needed (each strip owns its own
 * active-tab state via `activeTabId`/`onSelect`), which is exactly what lets
 * more than one of these be mounted at once with independently active tabs.
 *
 * No `DndContext`/sensors of its own — `TabGroupLayout` owns a single one
 * covering every group, which is what makes dragging a tab *between* groups
 * possible at all. This only contributes its `SortableContext` (for
 * same-strip reordering) and the trailing drop zone.
 */
export function TabGroupStrip({
  groupId,
  tabs,
  activeTabId,
  allowSplit,
  onSelect,
  onClose,
  onRenameSession,
  onDelete,
  onSplitToNewGroup,
  onPinTab,
  onNewTab,
  rightPanel,
  trailingInsetClass,
  leadingInsetClass,
}: TabGroupStripProps) {
  const dict = useDict();
  const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null);
  const buttonRefs = useRef(new Map<string, HTMLButtonElement>());
  const scrollerRef = useRef<HTMLDivElement>(null);
  // Fills whatever width the tabs don't — a separate, non-overlapping
  // droppable rather than wrapping the whole strip, so it never competes
  // with an individual tab's own droppable rect for `over` (dnd-kit doesn't
  // give a nested droppable priority over its overlapping parent).
  const { setNodeRef: setEndDropRef, isOver: isOverEnd } = useDroppable({ id: groupEndDropId(groupId) });

  // Selecting a tab from elsewhere (the sidebar, a shortcut) brings it to
  // where it naturally sits in the strip. Measured from the widths of the tabs
  // before it, not from its own position: a sticky tab reports where it is
  // pinned, which is always on screen and says nothing about where it belongs.
  useEffect(() => {
    const scroller = scrollerRef.current;
    const index = tabs.findIndex((tab) => tab.id === activeTabId);
    if (!scroller || index < 0) return;
    let left = 0;
    for (let i = 0; i < index; i += 1) left += (scroller.children[i] as HTMLElement | undefined)?.offsetWidth ?? 0;
    const width = (scroller.children[index] as HTMLElement | undefined)?.offsetWidth ?? 0;
    if (left < scroller.scrollLeft) scroller.scrollTo({ left, behavior: "smooth" });
    else if (left + width > scroller.scrollLeft + scroller.clientWidth) scroller.scrollTo({ left: left + width - scroller.clientWidth, behavior: "smooth" });
    // Only a change of the active tab moves the strip: opening or closing
    // other tabs must not yank it back.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTabId]);

  // Manual roving focus (ArrowLeft/Right) — replaces the Radix `Tabs` root's
  // own `RovingFocusGroup`, which went away along with it. "Automatic
  // activation" to match its default: moving focus also selects, exactly
  // like Radix's `activationMode="automatic"` did.
  function handleTabListKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const target = event.target as HTMLElement;
    const currentId = target.dataset.tabId;
    if (!currentId) return;
    const currentIndex = tabs.findIndex((tab) => tab.id === currentId);
    if (currentIndex === -1) return;
    const nextIndex = event.key === "ArrowLeft" ? currentIndex - 1 : currentIndex + 1;
    const nextTab = tabs[nextIndex];
    if (!nextTab) return;
    event.preventDefault();
    onSelect(nextTab.id);
    buttonRefs.current.get(nextTab.id)?.focus();
  }

  return (
    <>
      <SortableContext items={tabs.map((tab) => tab.id)} strategy={horizontalListSortingStrategy}>
        {/* The height, the chrome background and the bottom rule live on this
            wrapper rather than on the tablist, so the `+` can sit OUTSIDE the
            horizontal scroller and stay pinned to the right edge instead of
            scrolling away with the tabs. */}
        <div className={cn("flex h-10 w-full items-center bg-bg-chrome", "transition-[padding-left] duration-(--motion-medium) ease-(--motion-ease) motion-reduce:transition-none", trailingInsetClass, leadingInsetClass)}>
          {/* The scrollbar is an overlay drawn by `TabStripScrollbar`: the
              native one takes height from the strip when it shows up, which
              squeezed the tabs and clipped the profile rule on their top
              edge. */}
          <div className="relative isolate -mb-px flex h-[41px] min-w-0 self-end">
          <div
            ref={scrollerRef}
            role="tablist"
            aria-orientation="horizontal"
            onWheel={scrollHorizontallyOnWheel}
            onKeyDown={handleTabListKeyDown}
            // `overflow-y-hidden` isn't decorative here: per the CSS overflow
            // spec, `overflow-x: auto` with `overflow-y` left at its default
            // `visible` gets that default computed up to `auto` too — so
            // without this, shrinking the window narrow enough for a tab's
            // content to wrap could pop a vertical scrollbar on a strip
            // that's meant to only ever scroll horizontally.
            className="scrollbar-hidden flex h-[41px] min-w-0 flex-nowrap items-end justify-start gap-0 overflow-x-auto overflow-y-hidden p-0 text-muted-foreground"
          >
            {tabs.map((tab) => (
              <SortableTab
                key={tab.id}
                tab={tab}
                isActive={tab.id === activeTabId}
                canSplit={allowSplit && tabs.length > 1}
                onSelect={onSelect}
                onClose={onClose}
                onRename={(renamedTab) => setRenaming({ id: renamedTab.id, title: renamedTab.title ?? "" })}
                onDelete={onDelete}
                onSplitToNewGroup={onSplitToNewGroup}
                onPin={onPinTab}
                buttonRef={(id, el) => {
                  if (el) buttonRefs.current.set(id, el);
                  else buttonRefs.current.delete(id);
                }}
              />
            ))}
          </div>
          <TabStripScrollbar scrollerRef={scrollerRef} contentKey={tabs} />
          </div>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="chrome"
                size="icon-sm"
                onClick={onNewTab}
                aria-label={dict.chat.tabs.newTab}
                className="mt-[11px] ml-[5px] self-start hover:bg-bg-hover"
              >
                <Plus className="size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{dict.chat.tabs.newTab}</TooltipContent>
          </Tooltip>
          {/* Fills whatever the tabs and the `+` leave — the window's drag
              handle, and the group's "append at the end" drop zone. */}
          <div ref={setEndDropRef} data-tauri-drag-region className={cn("h-full min-w-2 flex-1", isOverEnd && "bg-border")} />
          {rightPanel && <RightPanelToggleButton shown={rightPanel.shown} onToggle={rightPanel.onToggle} />}
        </div>
      </SortableContext>

      <RenameSessionDialog
        open={renaming !== null}
        onOpenChange={(open) => {
          if (!open) setRenaming(null);
        }}
        initialTitle={renaming?.title ?? ""}
        onSave={(title) => {
          if (renaming) onRenameSession(renaming.id, title);
          setRenaming(null);
        }}
      />
    </>
  );
}

/** A bot's face on its conversation's tab, as on its sidebar row; nothing
 * while the bot is not known (its list not in yet). */
function BotTabFace({ roomId }: { roomId: string }) {
  const bot = useBotByRoom(roomId);
  if (!bot) return null;
  return <Mascot mascot={bot.mascot} state={mascotStateOf(bot)} size={16} />;
}
