import type { WebSocket } from "ws";
import { buildApprovalQuestion, buildDeferredDecision, buildPermissionDecision, grantRuleFor, grantsAllow, isApproved, isApprovedAt, planDeferredGrants, resolveGrant } from "../runtimes/defs/claude/index.js";
import { compactToolInput } from "./approvalInput.js";
import { WITHDRAWN_APPROVAL_NOTE, withRelayNote } from "../protocol/relayNote.js";
import { createSessionDriver } from "../runtimes/createSessionDriver.js";
import type { AgentSessionDriver, SessionDriverHost, SubtaskInfo, TurnHooks } from "../runtimes/sessionDriver.js";
import type { HostAgentBinding } from "../runtimes/hostSessionDriver.js";
import type { AgentEvent, RoomCard, SyntheticTurnKind, TurnFailureClass } from "../protocol/agent-event.js";
import { withRoomCard } from "../protocol/roomCard.js";
import type { AgentRuntimeDef, ApprovalRequest, ModelCatalog, ModelOption, ToolGrant, TurnContext, UserInputAnswer, UserInputQuestion } from "../runtimes/types.js";
import { checkDirectory, type FsError } from "../fs/fsBrowse.js";
import { type ChoiceAnswer, type ChoiceQuestion, type McpChoiceBridge } from "../bridges/mcpBridge.js";
import { type McpPermissionBridge, type PermissionDecision } from "../bridges/permissionBridge.js";
import { defaultCwd } from "../host/paths.js";
import { formatPlanChoiceAnswerText, parsePlanChoiceMarkers } from "../bridges/planChoiceMarker.js";
import { generateSuggestion } from "../runtimes/probes/suggestionGenerator.js";
import { ActivityClock } from "./activityClock.js";
import { BridgeToolFilter } from "./bridgeToolFilter.js";
import { INITIAL_HISTORY_TAIL_TURNS, findEditTarget, pageHistoryBefore, type EditTarget } from "./historyPaging.js";
import { buildBackgroundJobFollowupPrompt, buildDeferredApprovalFollowup, offersSilence } from "./turnMessages.js";
import { isNoReply, isSilentEvent, markSilent, NO_REPLY } from "../protocol/silentEvents.js";
import { ContextAttributor, type Attribution } from "./contextAttribution.js";
import { breakdownTotal, computeContextBreakdown, keepsRestoredSetup } from "../context/breakdown.js";
import type { ContextUsage, ModelChoice, PermissionMode, PersistedApproval, PersistedChoice } from "./sessionStore.js";
import { availableModes, isOfferedMode, neverPauses, resolveInitialMode, type PermissionModeOption } from "./permissionModes.js";
import { toHostPlatform } from "../runtimes/hostPlatform.js";
import {
  toBackgroundJobSummary,
  toFailedBackgroundJobSummary,
  type BackgroundJobSummary,
  type FailedBackgroundJobSummary,
  type FinishedBackgroundJob,
  type WatchedJob,
} from "../host/backgroundJobs.js";
import { BOT_LOOKUP_TOOLS } from "../protocol/botTurns.js";
import { promptDraft, turnEndedDraft, turnFailedDraft, type PushNotificationDraft } from "../push/events.js";
import { isAnyoneLooking, leaseExpiry } from "../push/presence.js";
import { ChoiceMachine } from "./choiceMachine.js";
import {
  buildApprovalQuestion as buildNativeApprovalQuestion,
  approvingDecisionIds,
  buildUserInputQuestions,
  deferredNativeCall,
  nativeCallDigest,
  planNativeVerdicts,
  resolveApprovalAnswer,
  resolveUserInputAnswers,
  type NativeGrant,
} from "./nativeApproval.js";
import {
  type BroadcastMessage,
  broadcast,
  broadcastAgentState,
  broadcastBackgroundJobs,
  broadcastContextUsage,
  broadcastContextUsageReset,
  broadcastConversationReset,
  broadcastCwdState,
  broadcastDraftState,
  broadcastExcept,
  broadcastEffortState,
  broadcastModelState,
  broadcastPermissionMode,
  broadcastSuggestion,
  broadcastTitle,
  broadcastTurnState,
  sendAgentState,
  sendBackgroundJobs,
  sendContextUsage,
  sendCwdState,
  sendDraftState,
  sendEffortState,
  sendModelState,
  sendPermissionMode,
  sendSuggestion,
  sendTitle,
  sendTurnState,
} from "./broadcast.js";

export type { BroadcastMessage } from "./broadcast.js";

export interface SharedSessionOptions {
  /** Called when something happened that a person who has walked away would
   * want to hear about (a turn ended or failed, a prompt is waiting).
   * `watched` is whether a client currently claims to be looking at this
   * session — the receiver decides what that means for delivery. `turn` is
   * the kind of turn the relay started itself, when one ended. */
  onNotifiable?: (draft: PushNotificationDraft, watched: boolean, turn?: SyntheticTurnKind) => void;

  /** session_id already persisted for this session, if any. */
  initialSessionId?: string;
  /** Called with the session_id learned after every successful turn — this
   * is how SessionManager writes it to SessionStore. */
  onSessionIdChange?: (sessionId: string) => void;
  /** Called when `/clear` drops local continuity — this is how
   * SessionManager erases the session_id recorded in SessionStore,
   * otherwise a relay restart would go back to `--resume`ing the
   * already-cleared conversation. */
  onSessionIdClear?: () => void;
  /** Session's current cwd (the app's default if the user never picked a folder). */
  initialCwd: string;
  /** If `true`, the folder has already been consumed by a turn and can no
   * longer change — see the comment in `runTurn` for why. */
  initialLocked: boolean;
  /** Called whenever the cwd changes (only possible before the lock) —
   * this is how SessionManager writes it to SessionStore. */
  onCwdChange?: (cwd: string) => void;
  /** Called exactly once, at the moment the session locks (first real turn). */
  onLockChange?: () => void;
  /** Called when a `/clear` unlocks the cwd of a session that was already
   * locked (see `clearConversation`) — counterpart to `onLockChange`. */
  onUnlockChange?: () => void;
  /** Called by `/clear` to drop the persisted title along with the
   * session_id/history — counterpart to `onSessionIdClear`. Without this,
   * `SessionManager`'s `onFirstPrompt` guard (which exists to protect an
   * already-titled session from being overwritten) would also block the new
   * title a cleared conversation needs. */
  onTitleClear?: () => void;
  /** Title already persisted for this session, if any (an old migrated
   * session, or a reload of a new session whose title had already been
   * inferred before the relay restarted). */
  initialTitle?: string | null;
  /** Called exactly once, with the text of the first message that isn't a
   * command (doesn't start with "/") — SessionManager uses this to trigger
   * title generation in parallel with the turn (doesn't block the
   * response). Deliberately decoupled from `onLockChange`: a session whose
   * first messages are `/model opus`/`/clear` locks the cwd normally on the
   * first turn, but only gets a title once a real message arrives —
   * without this the title would come out of the command text. The second
   * argument is the session's `titleGeneration` at call time — SessionManager
   * threads it back through `isCurrentTitleGeneration` once `generateTitle`
   * resolves, so a generation a later `/clear` (or a manual rename) has
   * already moved past discards its result instead of writing a stale title
   * over the current one. */
  onFirstPrompt?: (text: string, generation: number) => void;
  /** Called at the start of EVERY turn (not just the first) — this is what
   * lets SessionManager mark `lastActiveAt` in SessionStore, used to sort
   * the sidebar by last interaction. */
  onActivity?: () => void;
  /** Permission mode already persisted for this session, or
   * `"bypassPermissions"` for a new session — same hardcoded behavior as
   * before this feature existed. */
  initialPermissionMode: PermissionMode;
  /** Called whenever the mode changes — this is how SessionManager writes
   * it to SessionStore. Unlike `onCwdChange`, it can fire at any point in
   * the conversation (not just before the first turn). */
  onPermissionModeChange?: (mode: PermissionMode) => void;
  /** Context usage already persisted for this session (last turn before a
   * possible relay restart), if any. */
  initialContextUsage?: ContextUsage;
  /** Called at the end of every turn that produced a usable `result` — this
   * is how SessionManager writes it to SessionStore. May not fire for a
   * turn that failed before any API call. */
  onContextUsageChange?: (usage: ContextUsage) => void;
  /** Model already persisted for this session, or `undefined` if
   * never chosen via `/model` — in that case `--model` isn't passed on
   * spawn, identical behavior to before this feature existed. */
  initialModel?: ModelChoice;
  /** Called whenever the model changes — same pattern as
   * `onPermissionModeChange`, can fire at any moment. */
  onModelChange?: (model: ModelChoice) => void;
  /** Reasoning effort already persisted for this session's agent, if any. */
  initialEffort?: string;
  /** Called whenever the effort pick changes (`null` = cleared). */
  onEffortChange?: (effort: string | null) => void;
  /** The probed model catalog of an agent, if it has arrived yet. Lets the
   * session know which efforts the effective model accepts: an effort the
   * model doesn't list is never sent (Claude silently ignores bad values,
   * Codex may reject them) and is cleared when a model change makes it stale. */
  getModelCatalog?: (agentId: string) => ModelCatalog | undefined;
  /** Called with every `AgentEvent` of every turn (real or a background
   * follow-up) — this is how `SessionManager` wires up the
   * `BackgroundJobTracker` without `SharedSession` needing to know anything
   * about `anywh-bg`. Purely observational. */
  onEvent?: (event: AgentEvent) => void;
  /** Called with the id of an `anywh-bg` job the user
   * asked to cancel from the UI. Same reasoning as `onEvent`: `SharedSession`
   * doesn't know anything about `BackgroundJobTracker`, it just passes it
   * along for `SessionManager` to decide what to do. */
  onCancelBackgroundJob?: (jobId: string) => void;
  /** Called whenever a pending `ScheduleWakeup` timer for this session needs
   * cancelling — a real user message (or `/clear`) arriving before it fires,
   * or the session being deleted. Same "SharedSession doesn't know about the
   * mechanism, just reports the intent" pattern as `onCancelBackgroundJob`:
   * the timer itself lives in `SessionManager`'s `WakeupScheduler`. No id
   * (unlike `onCancelBackgroundJob`): at most one wakeup can be armed per
   * session. */
  onCancelWakeup?: () => void;
  /** Draft text already persisted for this session (composer content not
   * yet sent), if any — prompt-draft feature. */
  initialDraft?: string;
  /** Called whenever the draft changes (debounced on the client side) —
   * this is how SessionManager writes it to SessionStore. */
  onDraftChange?: (draft: string) => void;
  /** Next-message suggestion already persisted for this session, if any —
   * survives a relay restart the same way `initialDraft` does (see
   * `suggestion` below for why this changed from in-memory-only). */
  initialSuggestion?: string | null;
  /** Called whenever the suggestion changes (new one generated, or cleared
   * by a new turn/`/clear`/edit) — this is how SessionManager writes it to
   * SessionStore. */
  onSuggestionChange?: (suggestion: string | null) => void;
  /** Deferred question persisted before a relay restart, if any. */
  initialPendingChoice?: PersistedChoice;
  /** Called whenever the deferred question is set or cleared (`undefined`) —
   * this is how SessionManager writes it to SessionStore. */
  onPendingChoiceChange?: (choice: PersistedChoice | undefined) => void;
  /** Deferred tool approval persisted before a relay restart, if any. */
  initialPendingApproval?: PersistedApproval;
  /** Called whenever the deferred approval is set or cleared (`undefined`). */
  onPendingApprovalChange?: (approval: PersistedApproval | undefined) => void;
  /** Refused calls waiting behind an approval card on screen, persisted. */
  initialQueuedApproval?: PersistedApproval;
  onQueuedApprovalChange?: (approval: PersistedApproval | undefined) => void;
  /** An approval was withdrawn without the model being told. */
  initialWithdrawnApproval?: boolean;
  onWithdrawnApprovalChange?: (withdrawn: boolean) => void;
  /** The session is driven on behalf of another agent rather than typed into
   * by a person (Claude: inherits the user's MCP servers, none of their
   * plugins/skills/hooks). Turns deferred approval on unless
   * `deferredApproval` says otherwise. */
  agentWorker?: boolean;
  /** Answer a tool approval request on the spot with a refusal that ends the
   * turn, keep the request as a persisted pending approval, and run the
   * human's verdict as a new turn. Off for an ordinary session, whose
   * approval blocks the turn until answered. Defaults to `agentWorker`. */
  deferredApproval?: boolean;
  /** Shared by every session in the process (like
   * `SessionManager` itself); `undefined` only in tests that don't exercise
   * this feature, in which case `present_choice` is simply never offered to
   * the model (no `--mcp-config` passed), same as before this feature
   * existed. */
  mcpChoiceBridge?: McpChoiceBridge;
  /** Base URL the relay's own HTTP server is reachable at from ITS OWN
   * `claude` child process — always `127.0.0.1`, never the Tailscale address
   * clients use to reach the relay remotely (the child is always local to
   * the relay's machine, `spawn()` never crosses a network, see
   * `runtimes/defs/claude/session.ts`). `undefined` alongside `mcpChoiceBridge` in tests. */
  mcpBridgeBaseUrl?: string;
  /** Same lifecycle/sharing as `mcpChoiceBridge`, just for
   * `--permission-prompt-tool` instead of `present_choice`. `undefined` in
   * tests that don't exercise this feature, same reasoning. */
  mcpPermissionBridge?: McpPermissionBridge;
  /** Same "local-only, own HTTP server" reasoning as `mcpBridgeBaseUrl`, on
   * its own path prefix (`/permission/:token`, mounted separately in
   * `server.ts`) so the two bridges' tokens never share a namespace. */
  mcpPermissionBridgeBaseUrl?: string;
  /** Which agent CLI drives this session — resolved once by
   * `SessionManager.createSession` (from the session's persisted `agentId`
   * against a `Registry`) and passed down rather than picked in here:
   * `SharedSession` only ever hands this to `createSessionDriver`, it never
   * branches on it itself. */
  def: AgentRuntimeDef;
  /** Set for an agent of a room: its turns run in the agent host. */
  hostAgent?: HostAgentBinding;
  /** `false` for a session no person types into (a room's worker): no
   * next-message suggestion is generated after its turns. Default on. */
  suggestNextMessage?: boolean;
  /** Called once each turn is over, with how it ended — how a room learns
   * that a worker's turn failed or ended without a report. */
  onTurnSettled?: (outcome: TurnOutcome) => void;
  /** Called whenever a turn starts or ends (what `turn_state` tells clients). */
  onTurnStateChange?: () => void;
  /** Every event of every turn, for a room agent's usage tally. */
  onUsage?: (event: AgentEvent) => void;
  /** A turn began (`startedAt` in epoch ms); `synthetic` is what started it
   * when it was not a person's message or an agent's task. */
  onTurnStarted?: (startedAt: number, synthetic?: SyntheticTurnKind) => void;
  /** The agent called a tool of the MCP server `server`. */
  onMcpServerUsed?: (server: string) => void;
  /** A room agent's note for the model alone on its next turn (news of the
   * room's context), and what to run once that turn went through. */
  roomTurnNote?: () => { text: string; commit: () => void } | undefined;
  /** Why answering a card must wait, for a room agent: the answer starts a
   * turn, which is refused while the room is full. */
  answerRefusal?: () => AnswerChoiceError | undefined;
}

/** Why a `choice_answer` was refused; the card stays open. */
export type AnswerChoiceError = "room_cap_reached";

/** How a turn ended, as `onTurnSettled` reports it. */
export interface TurnOutcome {
  readonly startedAt: number;
  /** The turn was already running when this relay started following it. */
  readonly adopted?: boolean;
  readonly stopped: boolean;
  /** The failure's message, when the turn failed. */
  readonly error?: string;
  /** What started the turn when it was neither a person's message nor an
   * agent's: the relay's own follow-ups. */
  readonly synthetic?: SyntheticTurnKind;
}

/**
 * Every failure the folder picker can report, as a code. Never a sentence:
 * this crosses the wire and the client owns the wording (and the language).
 * `FsError` already worked this way — `locked` is the one case `setCwd` adds
 * on top of it, and it used to be a Portuguese sentence sitting in a field
 * typed `string`, which is how the other four ended up reaching the user as
 * raw enum text.
 */
export type SetCwdError = FsError | "locked";

export type SetCwdResult = { ok: true } | { ok: false; error: SetCwdError };

/** Why an `edit_message` request could not be honored. Same contract as
 * `SetCwdError`: a code, rendered by the client. */
export type EditMessageError = "not_found" | "truncate_failed" | "relay_restarting" | "unsupported";

/**
 * A session shared by every client connected to it, driven by an
 * `AgentSessionDriver` for whichever def `options.def` names —
 * `createSessionDriver` still only has a real driver for Claude's exec
 * plan, so a def routed here with any other plan throws at construction
 * time; nothing upstream of this class picks a non-Claude def yet either
 * (`SessionManager.createSession` always resolves `agentId` back to
 * Claude's def today). New clients receive a history replay before
 * switching over to live events — this is what gives the "real-time shared
 * session" across devices.
 */
/** How a bot's relay turn ended (`submitBotTurn`). `reply` is the turn's
 * last text as the model wrote it, when it got that far. */
export interface BotTurnOutcome {
  silenced: boolean;
  failed: boolean;
  limited?: boolean;
  stopped?: boolean;
  reply?: string;
}

/**
 * Events of a background-job report turn that was offered the `NO_REPLY`
 * escape, held back until the turn shows it will say something. It starts
 * out able to be silent and gives that up on the first sign of content: a
 * tool call, or text that can no longer spell `NO_REPLY`. At that point the
 * buffer is flushed in order and the turn continues live like any other.
 */
export class HeldTurn {
  readonly buffer: BroadcastMessage[] = [];
  released = false;
  /** A bot's scheduled run may look things up (run a command, read a file)
   * and still end in silence: lookups do not release it. What changes
   * something the person would want to see does: the bot's own tools that
   * change its tasks, delegations, schedules or memory, and any edit or new
   * file. What it wrote after its last tool call decides. */
  constructor(private readonly toolsAllowed = false) {}
  /** Committed top-level text blocks, in order. */
  private readonly committed: string[] = [];
  /** The ones since the last tool call: with tools allowed, the answer. */
  private sinceTool: string[] = [];
  /** Streaming previews not yet committed, per block index. */
  private readonly streaming = new Map<number | string, string>();

  /** Whether `event` proves the turn is not (only) `NO_REPLY`. */
  shouldRelease(event: AgentEvent): boolean {
    if (event.type === "tool_started" && this.toolsAllowed) {
      this.sinceTool = [];
      const subject = event.subject;
      if (subject?.kind === "edit" || subject?.kind === "write") return true;
      return subject?.kind === "mcp" && subject.server === "anywh-room" && !BOT_LOOKUP_TOOLS.has(subject.tool);
    }
    if (event.type === "tool_started" || event.type === "plan" || event.type === "subagent" || event.type === "error") return true;
    if (event.type === "text_delta") {
      this.streaming.set(event.index, (this.streaming.get(event.index) ?? "") + event.text);
      return !this.couldBeNoReply();
    }
    if (event.type === "text") {
      if (event.parentToolUseId !== undefined) return !this.toolsAllowed;
      this.committed.push(event.text);
      this.sinceTool.push(event.text);
      this.streaming.clear();
      return !this.couldBeNoReply();
    }
    return false;
  }

  private currentText(): string {
    return [...this.committed, ...this.streaming.values()].join("\n");
  }

  /** Text so far is empty or a prefix of what would still normalise to
   * `NO_REPLY` — the streaming-time version of `isNoReply`. */
  private couldBeNoReply(): boolean {
    // With tools allowed, text before a lookup ("let me check") is not the
    // answer: only the end of the turn says whether it stays silent.
    if (this.toolsAllowed) return true;
    const text = this.currentText().trim().replace(/^[`"']+/, "").replace(/[`"'.]+$/, "").trim();
    return text === "" || NO_REPLY.startsWith(text);
  }

  isNoReply(): boolean {
    return isNoReply((this.toolsAllowed ? this.sinceTool : this.committed).join("\n"));
  }
}

export class SharedSession implements SessionDriverHost {
  /** Not `readonly`: `switchAgent` replaces it when the user picks a
   * different agent mid-conversation — see that method's own doc comment. */
  private driver: AgentSessionDriver;
  private readonly history: BroadcastMessage[] = [];
  private readonly clients = new Set<WebSocket>();
  /** Per socket, when its "I am looking at this session" claim lapses — see
   * push/presence.ts for why a claim is a lease. */
  private readonly presenceExpiry = new Map<WebSocket, number>();
  private turnQueue: Promise<void> = Promise.resolve();
  /** Sequence numbers of enqueued turns: the last enqueued, the last that
   * reached the front of the queue, and the last dropped by
   * `discardQueuedTurns` (waiting turns up to it never run). */
  private enqueuedSeq = 0;
  /** A queued turn has left the queue and has not started yet (it reads the
   * conversation's history first): cleared as `turnStartedAt` takes over. */
  private runningFromQueue = false;
  /** Tool calls the person approved for the turn in flight (see
   * `checkPermission`); only for an agent whose CLI lives in the host. */
  private turnGrants: readonly ToolGrant[] = [];
  /** The native calls a person approved on a deferred card, for the turn
   * that carries their verdict (see `deferNativeApproval`). */
  private nativeGrants: readonly NativeGrant[] = [];
  private dequeuedSeq = 0;
  private discardedUpTo = 0;
  private cwd: string;
  private locked: boolean;
  private title: string | null;
  private def: AgentRuntimeDef;
  /** This session's agent's own mode vocabulary for the host's platform —
   * derived from `def` once at construction (see `session/permissionModes.ts`).
   * `permissionMode` is validated against this, not against a fixed union. */
  private permissionModes: readonly PermissionModeOption[];
  private permissionMode: PermissionMode;
  private model: ModelChoice | undefined;
  private effort: string | undefined;
  /** Whether the last turn this session ran carried an explicit effort —
   * Codex's `turn/start.effort` is sticky, so going back to "no pick" has to
   * re-send the model's default once. */
  private lastTurnSentEffort = false;
  private draft: string;
  private contextUsage: ContextUsage | undefined;
  /** Next-message suggestion (generated asynchronously at the end of every
   * successful turn, see `runTurn`) — persisted like `draft` (via
   * `onSuggestionChange`/`initialSuggestion`): originally in-memory only,
   * but that meant a relay restart (or rebuild+restart while iterating on
   * the relay itself, a routine occurrence per CLAUDE.md) silently dropped
   * a suggestion that was already showing in the composer's placeholder,
   * with no way to get it back short of a whole new turn. */
  private suggestion: string | null;
  /** Separate from `locked`: a session can lock the cwd on the first turn
   * (e.g. an opening `/model opus`) without yet having a real message for
   * the title — see `onFirstPrompt` above. */
  private firstPromptSeeded = false;
  /** Bumped by `/clear` and by every `setTitle` call (manual rename or a
   * completed title-generation) — lets `isCurrentTitleGeneration` tell a
   * `generateTitle()` call in flight from `onFirstPrompt` that it's stale
   * (started for a conversation that got cleared, or resolving after a
   * rename/another generation already won) before it overwrites the title. */
  private titleGeneration = 0;
  /** `true` after a `/clear` — prevents `ensureHistoryLoaded` from
   * reloading the old transcript from disk for a client that connects
   * after the clear (its normal guard only looks at `history.length`,
   * which we deliberately zero out on clear). */
  private historyCleared = false;
  /** Set once history recovery starts, so a session with nothing to recover
   * is not asked again on every connection (for Codex, each ask is a daemon
   * round trip). */
  private historyLoad: Promise<void> | undefined;
  /** `null` outside of a turn — timestamp (epoch ms) of when the current
   * turn started, while one is running. "Current" state (like `cwd`),
   * doesn't go into `history`: a client connecting (or reconnecting) picks
   * up the current value via `addClient`, same as `sendCwdState`. */
  private turnStartedAt: number | null = null;
  /** Set when the agent's account changed mid-turn (`recycleAgentProcess`). */
  private recycleAfterTurn = false;
  /** `anywh-bg` jobs currently watched in this session.
   * Same as `contextUsage`/`suggestion`: in-memory only (doesn't persist
   * across a relay restart), it's `BackgroundJobTracker` itself that
   * survives (or not) between restarts — this list is just a mirror of
   * what it knows RIGHT NOW. */
  private backgroundJobs: BackgroundJobSummary[] = [];
  /** Jobs `submitBackgroundJobResult` saw finish with a non-zero exit code,
   * kept here until `dismissFailedBackgroundJob` clears one — unlike
   * `backgroundJobs` above, `BackgroundJobTracker` stops watching a job the
   * moment it finishes, so nothing else remembers a failure happened.
   * In-memory only (same as `contextUsage`/`suggestion`): a relay restart
   * loses whichever failures the user hadn't acted on yet, same tradeoff as
   * losing the synthetic follow-up turn that reports failures. Capped to
   * the most recent 20 — a session that keeps failing shouldn't grow this
   * without bound. */
  private failedBackgroundJobs: FailedBackgroundJobSummary[] = [];
  /** Owns `pendingApproval`/`pendingChoice` — the two pending-question slots
   * a session can have open at once — as explicit state instead of fields
   * here. See the class doc comment on `ChoiceMachine` for the full
   * reasoning on why they're separate slots. */
  private readonly choiceMachine: ChoiceMachine;
  /** `parentToolUseId` of the tool calls the current turn has announced, by
   * their own tool-use id. The permission request carries no agent id (measured
   * with CLI 2.1.303), but a call made by a native subagent is announced in the
   * stream with the id of the `Agent` call that started it; this is how a
   * deferred approval learns it came from a subagent. Best effort: the stream
   * line and the permission request travel on different channels. */
  private readonly parentToolUse = new Map<string, string>();
  /** Id of the latest turn started, and of the one running now: refusals are
   * staged per turn so one turn's interruption cannot drop another's. */
  private turnSeq = 0;
  private currentTurnId = 0;
  /** Correlates each response's `usage` with whatever ran since the last
   * one — see its own doc comment. Seeded once, at construction: a session
   * whose driver already has a session id (resuming after a relay restart)
   * never gets a `baseline`, since the conversation didn't start now. */
  private attributor: ContextAttributor;
  /** Set at most once per session's lifetime, from `AttributionStep.baseline`
   * — the conversation's first response's own prefix. Kept separately from
   * `contextUsage` (rather than folded into it once and forgotten) because
   * every later turn's `contextUsage` gets fully REPLACED by the driver's
   * own end-of-turn object, which knows nothing about this field; re-merged
   * back in every time (see `runTurn`). Restored from `initialContextUsage`
   * so it survives a relay restart, since `ContextAttributor` itself never
   * re-derives it for a resumed session (`hasPriorConversation: true`). */
  private baselineTokens: number | undefined;

  constructor(
    private readonly homeOverride: string | undefined,
    private readonly options: SharedSessionOptions,
  ) {
    this.driver = this.createDriver(options.def, options.initialSessionId);
    this.attributor = new ContextAttributor({ hasPriorConversation: this.driver.getSessionId() !== undefined });
    this.cwd = options.initialCwd;
    this.locked = options.initialLocked;
    this.title = options.initialTitle ?? null;
    this.def = options.def;
    this.permissionModes = availableModes(this.def, toHostPlatform());
    this.permissionMode = resolveInitialMode(this.permissionModes, options.initialPermissionMode, this.def.permissions.defaultModeId);
    this.model = options.initialModel;
    this.effort = options.initialEffort;
    this.contextUsage = options.initialContextUsage;
    this.baselineTokens = options.initialContextUsage?.baselineTokens;
    if (this.setupIsEstimated() && this.contextUsage && !keepsRestoredSetup(this.contextUsage)) {
      // A record written before the setup was estimated may carry a whole
      // first turn as its baseline; the next breakdown sets the real one. One
      // written since carries the estimated setup it was computed with.
      const { baselineTokens: _stale, ...rest } = this.contextUsage;
      this.contextUsage = rest;
      this.baselineTokens = undefined;
    }
    this.draft = options.initialDraft ?? "";
    this.suggestion = options.initialSuggestion ?? null;
    this.choiceMachine = new ChoiceMachine(this.clients, (kind, questions) =>
      // Deliberately NO push for a rehydrated question: the person was
      // already notified when it was first asked, and re-notifying on every
      // relay restart would be noise. It simply reappears on connect.
      this.notify(promptDraft({ title: this.title, kind, firstQuestion: questions[0]?.question })),
      options.initialPendingChoice,
      options.onPendingChoiceChange,
      undefined,
      {
        initial: options.initialPendingApproval,
        onChange: options.onPendingApprovalChange,
        initialQueued: options.initialQueuedApproval,
        onQueuedChange: options.onQueuedApprovalChange,
        initialWithdrawn: options.initialWithdrawnApproval,
        onWithdrawnChange: options.onWithdrawnApprovalChange,
      },
    );
    // A rehydrated question belongs to a conversation; with no session_id
    // left for the active agent (cleared, lost, never created) answering it
    // would start a turn with no context, so drop it (and its stored copy).
    if (!this.driver.getSessionId()) this.choiceMachine.dropRehydrated();
  }

  /** `agentId` was just signed in or out, and a daemon this session still
   * runs holds the credentials it started with. Stops it: the next turn
   * starts a fresh process and resumes the same thread, the path the
   * driver's own idle reaper already takes. A turn in flight is not cut
   * short — its daemon is let go once it ends. Another agent, or a session
   * run by the agent host, is left alone. Returns whether a process was let
   * go now. */
  recycleAgentProcess(agentId: string): boolean {
    if (this.def.identity.id !== agentId || this.runsOutsideRelay()) return false;
    if (this.turnStartedAt !== null) {
      this.recycleAfterTurn = true;
      return false;
    }
    this.driver.dispose();
    return true;
  }

  /** Tears down anything the driver holds open beyond a single turn (a
   * Codex daemon process) — called once, from `SessionManager.deleteSession`/
   * `disposeAll`, never from `stopTurn` (invariant 3: killing a turn never
   * destroys the session). A no-op for a spawn-per-turn driver, whose own
   * `dispose()` already is one — nothing outlives a single turn there to
   * begin with. */
  dispose(): void {
    this.driver.dispose();
  }

  /** Factored out of the constructor so `switchAgent` can build the
   * replacement driver the same way — the MCP bridge wiring only ever
   * applies to Claude's driver (`createSessionDriver` ignores `claudeMcp`
   * for any other def), so passing it unconditionally here is harmless for
   * a session that switches to Codex and back. */
  private createDriver(def: AgentRuntimeDef, initialSessionId: string | undefined): AgentSessionDriver {
    return createSessionDriver(def, {
      homeOverride: this.homeOverride,
      initialSessionId,
      host: this,
      ...(this.options.hostAgent ? { hostAgent: this.options.hostAgent } : {}),
      agentWorker: this.options.agentWorker,
      claudeMcp:
        this.options.mcpChoiceBridge || this.options.mcpPermissionBridge
          ? {
              choiceBridge: this.options.mcpChoiceBridge,
              bridgeBaseUrl: this.options.mcpBridgeBaseUrl,
              permissionBridge: this.options.mcpPermissionBridge,
              permissionBridgeBaseUrl: this.options.mcpPermissionBridgeBaseUrl,
            }
          : undefined,
    });
  }

  getCwdState(): { cwd: string; locked: boolean } {
    return { cwd: this.cwd, locked: this.locked };
  }

  getAgentId(): string {
    return this.def.identity.id;
  }

  /**
   * Swaps the engine under a live session without touching its transcript:
   * the log is the conversation's, not an agent's. The outgoing driver is
   * disposed (a Codex daemon would otherwise leak until the session is
   * deleted) and the incoming one starts from whatever thread/session id
   * THIS agent had last — which is why `SessionStore` keys those per
   * `agentId` (`SessionManager.setAgent`, which resolves all four `initial*`
   * fields below before calling this).
   *
   * Refused mid-turn (`turnStartedAt !== null`): swapping the driver under
   * an in-flight `sendTurn` would strand its promise on a driver nobody
   * holds a reference to anymore. The client finds out via the
   * `agent_state`/`permission_mode_state`/`model_state` re-broadcast this
   * method skips in that case — `SessionManager.setAgent` still wrote the
   * new choice to `SessionStore`, so the picker will show it correctly on
   * this session's NEXT connection, just not this one, mid-turn.
   */
  switchAgent(next: { def: AgentRuntimeDef; initialSessionId?: string; initialPermissionMode: string; initialModel?: string; initialEffort?: string }): void {
    if (this.turnStartedAt !== null) return;
    // The question was asked by the outgoing agent's conversation; the
    // incoming one has none of that context, so an answer would be a turn
    // out of nowhere.
    // Only on a REAL change: a redundant set_agent for the current agent
    // (e.g. a client re-sending its picked agent on reconnect) keeps it.
    if (next.def.identity.id !== this.def.identity.id && this.discardStaleChoice()) {
      // Not told to the incoming agent (it never waited for it); owed to the
      // next turn of one that did.
      this.choiceMachine.markWithdrawn();
    }
    this.driver.dispose();
    this.def = next.def;
    this.driver = this.createDriver(next.def, next.initialSessionId);
    this.permissionModes = availableModes(next.def, toHostPlatform());
    this.permissionMode = resolveInitialMode(this.permissionModes, next.initialPermissionMode, next.def.permissions.defaultModeId);
    this.model = next.initialModel;
    this.effort = next.initialEffort;
    this.lastTurnSentEffort = false;
    // The previous agent's usage — Codex and Claude don't share a context
    // window, so there's nothing honest to translate it to. The indicator
    // simply won't show anything until this agent's next turn.
    this.contextUsage = undefined;
    // Same reasoning, extended to attribution: a fresh agent's prefix isn't
    // comparable to the outgoing one's, and `baselineTokens` was THIS
    // agent's own setup cost, not the new one's. `hasPriorConversation`
    // mirrors `next.initialSessionId`: this agent may already have history
    // of its own from before the LAST time it was active on this session
    // (see this method's own doc comment on per-`agentId` continuity), in
    // which case it doesn't get a fresh `baseline` either.
    this.baselineTokens = undefined;
    this.attributor = new ContextAttributor({ hasPriorConversation: next.initialSessionId !== undefined });
    this.broadcastAgentState();
    this.broadcastPermissionMode();
    this.broadcastModelState();
    this.broadcastEffortState();
  }

  getPermissionMode(): PermissionMode {
    return this.permissionMode;
  }

  /** This session's own def's mode vocabulary for the host's platform — what
   * `PermissionModeButton` needs to render a dropdown, sent over the wire
   * alongside `mode` itself (`sendPermissionMode`/`broadcastPermissionMode`),
   * never through `GET /host-info` (that's per-relay, not per-session). */
  getPermissionModes(): readonly PermissionModeOption[] {
    return this.permissionModes;
  }

  getModel(): ModelChoice | undefined {
    return this.model;
  }

  getEffort(): string | undefined {
    return this.effort;
  }

  /** The catalog entry of the model a turn would run on now: the explicit
   * pick, else the CLI's own default. `undefined` while the catalog hasn't
   * been probed or doesn't know the model. */
  private effectiveModelOption(): ModelOption | undefined {
    const catalog = this.options.getModelCatalog?.(this.def.identity.id);
    const id = this.model ?? catalog?.defaultId;
    return id === undefined ? undefined : catalog?.options.find((option) => option.id === id);
  }

  /** The effort a turn carries: only one the effective model lists. With no
   * pick after a turn that sent one, the model's default is sent explicitly,
   * because Codex keeps the last `turn/start.effort` for later turns. */
  private effortForTurn(): string | undefined {
    const option = this.effectiveModelOption();
    let sent: string | undefined;
    if (this.effort !== undefined) {
      if (option?.efforts?.some((entry) => entry.id === this.effort)) sent = this.effort;
    } else if (this.lastTurnSentEffort) {
      sent = option?.defaultEffort;
    }
    this.lastTurnSentEffort = sent !== undefined && this.effort !== undefined;
    return sent;
  }

  /** Whether this session's agent reports usage in a way that never isolates
   * its setup, which is then estimated (`ContextAccounting.fixedSetupTokens`). */
  private setupIsEstimated(): boolean {
    return this.def.contextAccounting?.fixedSetupTokens !== undefined;
  }

  getContextUsage(): ContextUsage | undefined {
    return this.contextUsage;
  }

  /** Answers a client's `request_context_breakdown` — sent once, when the
   * popover first opens. No-ops when there's nothing to attach a breakdown
   * to yet (no turn has completed, so `contextUsage` itself doesn't exist)
   * or when this session's def declares no `contextAccounting` (an honest
   * "can't break this one down", not a bug to work around). Otherwise reads
   * the rule file straight from this session's own `cwd`/def and caches the
   * result onto `contextUsage.breakdown`, so reopening the popover later is
   * free — the whole point of not putting this behind a capability the UI
   * would otherwise poll on every render. */
  async requestContextBreakdown(): Promise<void> {
    const accounting = this.def.contextAccounting;
    if (!accounting || !this.contextUsage) return;
    const breakdown = await computeContextBreakdown({
      cwd: this.cwd,
      home: defaultCwd(this.homeOverride),
      ruleFileName: this.def.identity.projectInstructionsFile,
      accounting,
      baselineTokens: this.contextUsage.baselineTokens,
    });
    if (!this.contextUsage) return;
    if (accounting.fixedSetupTokens !== undefined) {
      // The setup can't be observed for this def, only estimated: it is
      // what the breakdown names, and the conversation is the rest.
      this.baselineTokens = Math.min(breakdownTotal(breakdown), this.contextUsage.usedTokens);
      this.contextUsage = { ...this.contextUsage, baselineTokens: this.baselineTokens };
    }
    this.contextUsage = { ...this.contextUsage, breakdown };
    this.options.onContextUsageChange?.(this.contextUsage);
    this.broadcastContextUsage();
  }

  /** Unlike `setCwd`, has no lock — any offered mode is always acceptable at
   * any point in the conversation. Does validate, though: the mode
   * vocabulary is this session's own def's, and a client can be one build
   * behind (or on another device that already switched agents). An unknown
   * id re-broadcasts the current mode instead of accepting it — a dropdown
   * showing a mode the engine will reject on the next turn is worse than a
   * dropdown that snaps back. */
  setPermissionMode(mode: PermissionMode): void {
    if (!isOfferedMode(this.permissionModes, mode)) {
      this.broadcastPermissionMode();
      return;
    }
    this.permissionMode = mode;
    this.options.onPermissionModeChange?.(mode);
    this.broadcastPermissionMode();
  }

  /** Same pattern as `setPermissionMode` — takes effect from the next turn
   * on, no lock or value validation (the model id is opaque; a bad one makes
   * the CLI itself reject the turn). An effort the new model doesn't accept
   * is cleared, back to that model's default. */
  setModel(model: ModelChoice): void {
    this.model = model;
    this.options.onModelChange?.(model);
    this.broadcastModelState();
    if (this.effort !== undefined) {
      const option = this.effectiveModelOption();
      // An unknown catalog keeps the pick: `runTurn` still gates what is sent.
      // A known model that lists no efforts at all drops it too, or the stale
      // pick would still be broadcast and remembered by the client.
      if (option && !option.efforts?.some((entry) => entry.id === this.effort)) this.setEffort(null);
    }
  }

  /** Never locked: changes at any turn. A level the effective model doesn't
   * list is refused (the client gets the real state back, so a stale dropdown
   * snaps back, as with `setPermissionMode`). */
  setEffort(effort: string | null): void {
    if (effort !== null) {
      const efforts = this.effectiveModelOption()?.efforts;
      if (!efforts?.some((entry) => entry.id === effort)) {
        this.broadcastEffortState();
        return;
      }
    }
    this.effort = effort ?? undefined;
    this.options.onEffortChange?.(effort);
    this.broadcastEffortState();
  }

  getDraft(): string {
    return this.draft;
  }

  setDraft(text: string): void {
    this.draft = text;
    this.options.onDraftChange?.(text);
    this.broadcastDraftState();
  }

  getTitle(): string | null {
    return this.title;
  }

  /** Called both by the title inferred from the first prompt and by a
   * manual rename (SessionManager.renameTitle) — both cases only need to
   * update local state and notify whoever is connected right now (e.g.
   * another device with this session open). Disk persistence is
   * SessionStore's responsibility, not this class's. Bumps
   * `titleGeneration` so a `generateTitle()` call still in flight for an
   * older generation (a rename that landed first, or another attempt that
   * already won) recognizes its own result as stale when it resolves. */
  setTitle(title: string): void {
    this.title = title;
    this.titleGeneration++;
    this.broadcastTitle();
  }

  /** True if `generation` (captured from `onFirstPrompt`'s second argument
   * when a title-generation attempt started) is still this session's
   * current one. SessionManager checks this right before writing a
   * `generateTitle()` result, so a resolution that arrives after `/clear`
   * or a manual rename has moved the generation forward gets discarded
   * instead of overwriting a title that describes a different conversation. */
  /** What `isCurrentTitleGeneration` compares against, for a caller that
   * starts a title generation outside `onFirstPrompt`. */
  currentTitleGeneration(): number {
    return this.titleGeneration;
  }

  isCurrentTitleGeneration(generation: number): boolean {
    return generation === this.titleGeneration;
  }

  /** Only allowed before the first turn (see `runTurn`) — the caller
   * (server.ts) already handles the `ok: false` case by sending an error
   * only to the client that asked, not a broadcast. */
  setCwd(path: string): SetCwdResult {
    if (this.locked) return { ok: false, error: "locked" };
    const check = checkDirectory(path);
    if (!check.ok) return { ok: false, error: check.error };
    this.cwd = check.path;
    this.options.onCwdChange?.(this.cwd);
    this.broadcastCwdState();
    return { ok: true };
  }

  /** Called by `SessionManager` (via
   * `BackgroundJobTracker.onChanged`) whenever this session's list of
   * watched `anywh-bg` jobs changes. Same pattern as
   * `setTitle`/`setPermissionMode`: updates local state and notifies
   * whoever is connected right now. */
  setBackgroundJobs(jobs: WatchedJob[]): void {
    this.backgroundJobs = jobs.map(toBackgroundJobSummary);
    this.broadcastBackgroundJobs();
  }

  /** Cancellation request coming from the UI (the
   * `ChatPanel` chip). Pure passthrough to `SessionManager`;
   * `setBackgroundJobs` (called by it via the tracker's `onChanged`)
   * already takes care of telling clients the job disappeared from the
   * list — nothing extra needed here. */
  cancelBackgroundJob(jobId: string): void {
    this.options.onCancelBackgroundJob?.(jobId);
  }

  /** Thin delegation to `choiceMachine` — see `ChoiceMachine.presentChoice`
   * for the full reasoning. Public: it's `ChoiceHost`'s half of
   * `SessionDriverHost`, called by `ClaudeSessionDriver.sendTurn`'s MCP
   * bridge registration (via `host.presentChoice`) and by the `plan`-mode
   * marker fallback at `runTurn`'s tail. */
  presentChoice(questions: ChoiceQuestion[]): boolean {
    return this.choiceMachine.presentChoice(questions);
  }

  /** `PermissionCheckHost`'s half of `SessionDriverHost` — called by the
   * permission-prompt-tool bridge (`McpPermissionBridge`, via
   * `ClaudeSessionDriver.sendTurn`'s `host.checkPermission`) for every tool
   * call the CLI itself decided needs human approval given the turn's
   * current mode (wired for every mode except `bypassPermissions`).
   * Validated against the real binary before writing this: the CLI, not
   * the relay, already does the risk classification — trivial reads/Bash
   * (e.g. `echo`) never reach here at all in `default`, and `acceptEdits`
   * still routes a dangerous-looking `Bash` (`rm -rf`) here despite
   * auto-allowing harmless file edits. So there's no risk policy left for
   * us to invent: anything that reaches this function already needs a real
   * yes/no, we just have to ask it instead of the blanket auto-allow this
   * replaced.
   *
   * Lives here, not on `choiceMachine`, because `buildApprovalQuestion` is
   * Claude-`--permission-prompt-tool`-shaped — `ChoiceMachine` only owns the
   * generic "publish a question, wait for an answer" slot
   * (`presentApprovalChoice`), reusable by a native approval path (Codex's
   * driver, via `requestApproval` below) that never needs this
   * Claude-specific framing at all. */
  async checkPermission(toolName: string, input: unknown, toolUseId: string | undefined, agentId?: string): Promise<PermissionDecision> {
    if (this.options.deferredApproval ?? this.options.agentWorker ?? false) {
      // An agent in the agent host keeps one CLI process for good, so a
      // turn's grants cannot be handed to it as `--allowedTools`: calls the
      // person already approved are allowed here instead.
      const compact = compactToolInput(input);
      if (this.turnGrants.length > 0 && grantsAllow(this.turnGrants, { tool: toolName, input: compact }, this.cwd)) {
        return { behavior: "allow", updatedInput: input };
      }
      // The call is refused right here, so the CLI is never left waiting on a
      // human: the turn ends, the request is kept (and persisted), and the
      // verdict comes back as a new turn (`answerChoice`).
      const origin = agentId ?? (toolUseId !== undefined ? this.parentToolUse.get(toolUseId) : undefined);
      // Kept small (it is written to disk); the fields a grant is derived
      // from are kept whole.
      const kept = compactToolInput(input);
      // Decided once, here: the card is built from it and the answer, hours
      // later, uses it as is rather than looking at the disk again.
      const grant = grantRuleFor({ tool: toolName, input: kept });
      const broad = grant?.broad === true;
      this.choiceMachine.deferApproval(
        { tool: toolName, input: kept, ...(grant ? { grant } : {}), ...(toolUseId !== undefined ? { toolUseId } : {}), ...(origin !== undefined ? { agentId: origin } : {}) },
        buildApprovalQuestion(toolName, kept, origin, broad),
        this.currentTurnId,
      );
      return buildDeferredDecision();
    }
    const answers = await this.choiceMachine.presentApprovalChoice([buildApprovalQuestion(toolName, input)]);
    return buildPermissionDecision(toolName, input, isApproved(answers));
  }

  /** `TurnHost`'s half of `SessionDriverHost` — where a def whose approval
   * is native (not bridged through `McpPermissionBridge`) routes a
   * server-initiated approval request (Codex's, Kimi's). A request the def
   * marked `deferrable` is refused and kept as a card instead of waiting
   * (`deferNativeApproval`, `docs/deferred-approval.md`). The forced-resolve fallback (`request.safeDecisionId`) is the def's own
   * choice, not a guess made here — `session/` has no business knowing which
   * of another engine's decision ids means "no" (`runtimes/README.md` §0). */
  async requestApproval(request: ApprovalRequest): Promise<string> {
    // The mode the person picked promises no pause, so the agent asking
    // anyway is answered yes, once. Kimi Code does ask: its own guard against
    // commands it finds dangerous (`rm -rf` outside /tmp, …) runs in every
    // mode but `auto`, `yolo` included.
    const approveAnyway = neverPauses(this.permissionModes, this.permissionMode) ? approvingDecisionIds(request)[0] : undefined;
    if (approveAnyway !== undefined) return approveAnyway;
    if (request.deferrable && request.safeDecisionId !== undefined) return this.deferNativeApproval(request, request.safeDecisionId);
    const answers = await this.choiceMachine.presentApprovalChoice([buildNativeApprovalQuestion(request)]);
    return resolveApprovalAnswer(answers, request.safeDecisionId);
  }

  /**
   * A native approval a person may take hours or days to answer. Holding the
   * agent's request open that long loses it to anything that ends the agent's
   * process (a relay restart or update), and leaves every new message queued
   * inside the agent behind it. So the request is refused at once (the def
   * vouched, by marking it `deferrable`, that its agent ends the turn and asks
   * again later), kept as a persisted card, and the verdict runs as a new
   * turn in which the agent's repeat of each approved call is answered with
   * the decision the person picked.
   *
   * Several requests of one turn (an agent that runs tools in parallel asks
   * in parallel) become one card when the turn ends. A request can also
   * arrive with no turn of the session running: an agent may start a turn of
   * its own — Kimi does when a background command it started finishes — and
   * nothing would then end a turn to publish the card, so it is published
   * now.
   */
  private deferNativeApproval(request: ApprovalRequest, refusal: string): string {
    const known = request.deferrable?.call;
    if (known) {
      const digest = nativeCallDigest(known);
      const grant = this.nativeGrants.find((each) => each.digest === digest);
      if (grant) return grant.decisionId;
    }
    this.choiceMachine.deferApproval(deferredNativeCall(request), buildNativeApprovalQuestion(request), this.currentTurnId);
    if (this.turnStartedAt === null) this.choiceMachine.flushDeferredApprovals(this.currentTurnId);
    return refusal;
  }

  /** `TurnHost`'s other half — same "unreachable today" status as
   * `requestApproval` above. Routes through the same `presentApprovalChoice`
   * slot (not `presentChoice`), so a native `requestUserInput` call gets the
   * same forced-resolve-on-turn-end guarantee `checkPermission` already has
   * — this is also why `"deferred"` should be unreachable in practice: a
   * daemon that blocks synchronously on this response (Codex's stdio
   * JSON-RPC transport) can't hold the request open past the current turn
   * the way `present_choice`'s MCP tool call can. Correlating each answer to
   * its question by array position, not by matching question text, mirrors
   * the same convention `ChoiceCard.tsx`'s `finish()` already uses to build
   * its answer array. */
  async requestUserInput(questions: readonly UserInputQuestion[]): Promise<readonly UserInputAnswer[] | "deferred"> {
    const answers = await this.choiceMachine.presentApprovalChoice(buildUserInputQuestions(questions));
    return resolveUserInputAnswers(questions, answers);
  }

  /** The CLI reports its own permission-mode transitions
   * (e.g. right after approving `ExitPlanMode` mid-turn) via a
   * `{"type":"system","subtype":"status","permissionMode":...}` event,
   * observed immediately after the triggering `tool_use` and before its
   * `tool_result` (confirmed against the real binary). Without
   * this, the dropdown would keep showing the mode the human picked before
   * the turn started even though the CLI already moved on, AND the next
   * spawn's `--resume` would pass the stale mode again and silently undo
   * the transition. Guarded on an actual change so a turn with no mode
   * switch doesn't do redundant work on every status event; not
   * `setPermissionMode` (that one is for the human's own dropdown pick and
   * always notifies) because this needs the exact same side effects driven
   * by a different source of truth. Reached through `AgentEvent`'s
   * driver-agnostic `status` variant (`runTurn`), so no driver is
   * special-cased here — narrowing against THIS session's own modes (not a
   * fixed Claude union) is what makes this agent-correct for whichever def
   * is active. */
  private applyPermissionModeFromCli(mode: string): void {
    if (!isOfferedMode(this.permissionModes, mode) || mode === this.permissionMode) return;
    this.permissionMode = mode;
    this.options.onPermissionModeChange?.(mode);
    this.broadcastPermissionMode();
  }

  /** Turns one delta's `Attribution` into the `context_attribution` events
   * `runTurn`'s callback broadcasts — one event per `bySource` entry (see
   * `agent-event.ts`'s own comment on why the wire variant's `toolUseIds`
   * is an array but every synthesized event carries exactly one). Consumed
   * by `ToolCallCard`'s per-call token badge in the chat transcript. */
  private emitContextAttribution(attribution: Attribution, bridgeFilter: BridgeToolFilter, emit: (message: BroadcastMessage) => void): void {
    for (const source of attribution.bySource) {
      const event: AgentEvent = { type: "context_attribution", toolUseIds: [source.toolUseId], tokens: source.tokens, estimated: attribution.estimated };
      if (!bridgeFilter.shouldHide(event)) emit({ type: "agent_event", event });
    }
  }

  /** Thin delegation — see `ChoiceMachine.cancelPendingApproval`. Called
   * unconditionally from `runTurn`'s `finally`, for any turn outcome. */
  private cancelPendingApproval(): void {
    this.choiceMachine.cancelPendingApproval();
  }

  /** Thin delegation — see `ChoiceMachine.discardStaleChoice`. Called from
   * the three sites where a human moves on without answering a deferred
   * choice: `submitTurn`, `editMessage`, `clearConversation` — plus
   * `switchAgent`, since the incoming agent has none of the asking
   * conversation's context. NOT called for wakeup / background-job turns:
   * those are the agent talking to itself, the human hasn't moved on, so the
   * card (and its persisted copy, which always mirrors it) stays. */
  private discardStaleChoice(): boolean {
    return this.choiceMachine.discardStaleChoice(this.turnSeq);
  }

  /** `discardStaleChoice` for a message that carries on the conversation: the
   * note, when the model was left waiting for an approval that is gone (one
   * discarded now, or one dropped earlier with an interrupted turn). */
  private discardAndNote(): string | undefined {
    const dropped = this.discardStaleChoice();
    // Only an agent that defers approvals was left waiting for one; the debt
    // stays on the books for the next turn of one that did.
    if (!this.def.bridges.includes("permission")) {
      if (dropped) this.choiceMachine.markWithdrawn();
      return undefined;
    }
    const flagged = this.choiceMachine.takeWithdrawn();
    return dropped || flagged ? WITHDRAWN_APPROVAL_NOTE : undefined;
  }

  /** Called from the same three sites as `discardStaleChoice`
   * (`submitTurn`, `editMessage`, `clearConversation`): a wakeup a previous
   * turn's model armed for itself is stale the moment a real message (or a
   * fresh conversation) arrives first — firing it afterward would inject an
   * unrelated prompt into a conversation that has already moved on. Thin
   * passthrough to `SessionManager` (via `onCancelWakeup`), same reasoning as
   * `cancelBackgroundJob`: this class doesn't know the timer mechanism
   * exists, only that its intent no longer applies. */
  private cancelPendingWakeup(): void {
    this.options.onCancelWakeup?.();
  }

  /** Called from the WS handler (`server.ts`) when any connected device
   * answers. Delegates the state transition to `choiceMachine` (see
   * `ChoiceMachine.answerChoice` for the full reasoning on the two slots and
   * "first answer wins"), then acts on its `AnswerChoiceResult`: an
   * `"approval"` answer already resolved the blocked tool call inside
   * `choiceMachine` (the `claude` child spawned this turn is still alive
   * waiting for it) — nothing left to do here. A `"choice"` answer has no
   * call left to resolve (the turn that asked already ended, or ended
   * immediately after asking), so it's enqueued as an ordinary new turn
   * instead (`origin: undefined` — no client rendered a bubble for it
   * locally the way `submitTurn` callers do, so everyone connected needs the
   * synthetic `user_message` broadcast, not just "the others"). */
  answerChoice(promptId: string, answers: ChoiceAnswer[], origin?: WebSocket): boolean {
    // Answering puts the agent back to work, which takes a place under the
    // room's cap: refused while the room is full, the card left as it is.
    const refusal = this.choiceMachine.wouldStartTurn(promptId) ? this.options.answerRefusal?.() : undefined;
    if (refusal !== undefined) {
      if (origin && origin.readyState === origin.OPEN) {
        origin.send(JSON.stringify({ type: "choice_answer_error", promptId, code: refusal satisfies AnswerChoiceError }));
        // The device may have cleared the card as it sent the answer.
        this.choiceMachine.sendPendingTo(origin);
      }
      return false;
    }
    const result = this.choiceMachine.answerChoice(promptId, answers);
    if (result.kind === "not_found") return false;
    if (result.kind === "choice") {
      const text = formatPlanChoiceAnswerText(result.answers);
      this.enqueue(() => this.runTurn(undefined, text));
    }
    if (result.kind === "deferredApproval" && result.calls.some((call) => call.native !== undefined)) {
      // Refused through the agent's own approval request: no permission rule
      // to hand the next turn, the session answers the agent's repeat itself.
      const { decisions, grants } = planNativeVerdicts(result.calls, result.questions, result.answers);
      const text = buildDeferredApprovalFollowup(decisions);
      this.enqueue(() => {
        this.nativeGrants = grants;
        return this.runTurn(undefined, text, { kind: "approval" });
      });
      return true;
    }
    if (result.kind === "deferredApproval") {
      // The calls were refused when they were asked; now the human has
      // decided, a new turn repeats the approved ones with the permission
      // granted and tells the model about the rest.
      const verdicts = result.calls.map((call, index) => ({ tool: call.tool, input: call.input, stored: call.grant, approved: isApprovedAt(result.answers, index) }));
      const outcomes = planDeferredGrants(verdicts, { waiting: result.waiting, cwd: this.cwd });
      const decisions = result.calls.map((call, index) => ({
        tool: call.tool,
        detail: result.questions[index]?.approval?.detail ?? "",
        approved: verdicts[index].approved,
        granted: outcomes[index] === "granted",
        ...(call.agentId !== undefined ? { agentId: call.agentId } : {}),
      }));
      const grants: ToolGrant[] = result.calls.flatMap((call, index) => {
        if (outcomes[index] !== "granted") return [];
        const rule = resolveGrant(call.grant, call)?.rule;
        return [{ tool: call.tool, input: call.input, ...(rule !== undefined ? { rule } : {}) }];
      });
      // Approving the plan is what takes the session out of plan mode; the
      // refused call cannot do it on its own.
      if (verdicts.some((verdict) => verdict.approved && verdict.tool === "ExitPlanMode") && this.permissionMode === "plan" && isOfferedMode(this.permissionModes, "default")) {
        this.setPermissionMode("default");
      }
      const text = buildDeferredApprovalFollowup(decisions);
      this.enqueue(() => this.runTurn(undefined, text, { kind: "approval" }, false, undefined, grants));
    }
    return true;
  }

  addClient(socket: WebSocket): void {
    // First thing of all — a freshly opened tab knows the cwd/lock
    // immediately, without waiting for a turn or the history replay to finish.
    this.sendCwdState(socket);
    this.sendAgentState(socket);
    this.sendPermissionMode(socket);
    this.sendModelState(socket);
    this.sendEffortState(socket);
    if (this.title !== null) this.sendTitle(socket, this.title);
    this.sendContextUsage(socket);
    this.sendDraftState(socket);
    this.sendSuggestion(socket);
    this.sendTurnState(socket);
    this.sendBackgroundJobs(socket);
    this.choiceMachine.sendPendingTo(socket);

    const loading = this.ensureHistoryLoaded();
    if (loading) {
      // The log is being recovered from the agent's own storage. This device
      // joins once it's in, so its first page already has everything.
      void loading.then(() => {
        if (socket.readyState === socket.OPEN) this.sendHistoryAndJoin(socket);
      });
    } else {
      this.sendHistoryAndJoin(socket);
    }
  }

  private sendHistoryAndJoin(socket: WebSocket): void {
    // Only the recent tail (`INITIAL_HISTORY_TAIL_TURNS`
    // turns), not the whole `history`: long sessions (a real finding, "IVT
    // Fix" — 1670 reconstructed lines) used to stall the connection by
    // sending everything at once. The rest comes on demand via
    // `loadOlderHistory`, triggered by the user scrolling up in the UI. A
    // single message with the whole array (not one `send` per event) — this
    // is what lets the client hydrate the log with a single dispatch instead
    // of one per event (the reducer's O(n²) cost).
    const page = pageHistoryBefore(this.history, this.history.length, INITIAL_HISTORY_TAIL_TURNS);
    socket.send(JSON.stringify({ type: "history_page", messages: this.visible(page.messages), cursor: page.cursor, hasMore: page.hasMore }));
    // Marks the end of the replay for this client — doesn't enter `history`
    // (it's not a session event, it's per-connection), so it's never resent
    // to the next clients that connect. This is what lets the client tell
    // apart a "turn_ended" from history reconstruction vs a real turn
    // that finished after it connected (relevant for OS notifications).
    socket.send(JSON.stringify({ type: "caught_up" }));
    this.clients.add(socket);
  }

  /** On-demand fetch of turns older than the tail sent
   * in `addClient`, triggered by the user scrolling up in the UI. Only
   * responds to the socket that asked: it's not a session event (doesn't
   * enter `history` again, it's already there), it's a one-off lookup for
   * one client. */
  loadOlderHistory(socket: WebSocket, beforeCursor: number): void {
    const page = pageHistoryBefore(this.history, beforeCursor, INITIAL_HISTORY_TAIL_TURNS);
    socket.send(JSON.stringify({ type: "older_history", messages: this.visible(page.messages), cursor: page.cursor, hasMore: page.hasMore }));
  }

  /** Drops the events of silenced turns (see `protocol/silentEvents.ts`)
   * from what is sent to a client. Applied only on the way out: `history`
   * itself keeps the minimal pair so its turn count still matches the
   * transcript's `user` lines, and cursors (indices into `history`) stay
   * valid. */
  private visible(messages: BroadcastMessage[]): BroadcastMessage[] {
    return messages.some((message) => isSilentEvent(message.event)) ? messages.filter((message) => !isSilentEvent(message.event)) : messages;
  }

  removeClient(socket: WebSocket): void {
    this.clients.delete(socket);
    this.presenceExpiry.delete(socket);
  }

  /** A client's claim about whether this session is on its screen. Not a
   * session event: it never reaches `history` or other clients. */
  setPresence(socket: WebSocket, visible: boolean): void {
    const expiry = leaseExpiry(visible, Date.now());
    if (expiry === null) this.presenceExpiry.delete(socket);
    else this.presenceExpiry.set(socket, expiry);
  }

  private notify(draft: PushNotificationDraft, turn?: SyntheticTurnKind): void {
    this.options.onNotifiable?.(draft, this.isAnyoneLooking(), turn);
  }

  /** A notification's title: a bot's scheduled run also says which of its
   * schedules it was, and keeps that much even in a room with no title. */
  private pushTitle(synthetic?: { kind: SyntheticTurnKind; label?: string }): string | null {
    if (synthetic?.kind !== "bot_schedule" || !synthetic.label) return this.title;
    return this.title ? `${this.title} · ${synthetic.label}` : synthetic.label;
  }

  /** Whether any connected client currently claims to be looking. */
  isAnyoneLooking(): boolean {
    return isAnyoneLooking(this.presenceExpiry.values(), Date.now());
  }

  /** Called when the session is deleted (SessionManager.deleteSession) —
   * notifies whoever is connected right now (this tab, or another device
   * with the same session open) before closing the connection, to tell it
   * apart from a real network error. */
  closeAllClients(): void {
    for (const client of this.clients) {
      client.send(JSON.stringify({ type: "session_deleted" }));
      client.close();
    }
    this.clients.clear();
    this.presenceExpiry.clear();
  }

  /**
   * `history` has always been in-memory only — it disappears on every relay
   * restart, even though Claude Code has the complete transcript on disk
   * (reconstructed from the `.jsonl` transcript, see `transcriptReader.ts`). Runs
   * once per process: once loaded, `history` is never empty again for this
   * session. Without `initialSessionId` there's nothing to read (new session).
   */
  private ensureHistoryLoaded(): Promise<void> | undefined {
    if (this.historyLoad === undefined && !this.needsHistoryLoad()) return undefined;
    this.historyLoad ??= this.loadHistory();
    return this.historyLoad;
  }

  private needsHistoryLoad(): boolean {
    // The driver's id, not only the one this session was created with: an
    // agent's turn followed after a relay restart may be the first time
    // this relay learns it.
    return this.history.length === 0 && !this.historyCleared && this.driver.getSessionId() !== undefined && this.driver.readHistory !== undefined;
  }

  /** The conversation so far, read from the agent's own log when the relay
   * has not looked at it yet, for a bot that reads this session. */
  async readEvents(): Promise<AgentEvent[]> {
    await this.ensureHistoryLoaded();
    return this.history.flatMap((message) => (message.type === "agent_event" ? [message.event] : []));
  }

  private async loadHistory(): Promise<void> {
    let events: AgentEvent[];
    try {
      events = (await this.driver.readHistory?.(this.cwd)) ?? [];
    } catch (error) {
      // A reopened session that can't recover its log still works: a fresh
      // conversation view beats a connection that never completes.
      console.error(`[relay] could not read session history: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (this.historyCleared) return;
    const filter = new BridgeToolFilter();
    // Anything broadcast while this was reading is already in `history` and
    // happened after what was read — the recovered part goes in front of it.
    this.history.unshift(...events.filter((event) => !filter.shouldHide(event)).map((event) => ({ type: "agent_event" as const, event })));
  }

  /** `origin` is the socket that sent this message — used only to know who
   * already has the question bubble locally (the sender's `ChatPanel`
   * already committed it optimistically before calling this) so it doesn't
   * get duplicated by the synthetic `user_message` that `runTurn` broadcasts
   * to the OTHER devices connected to the same session (see comment there). */
  submitTurn(origin: WebSocket, text: string): void {
    // A previous turn's suggestion no longer applies once a new one starts —
    // clear it right away (don't wait for the turn to finish) so it doesn't
    // stay hanging around for the whole duration of the turn in progress.
    this.clearSuggestion();
    // A deferred `pendingChoice` the human ignored in favor of typing a
    // normal message directly is now stale — dismiss it rather than leave
    // the card showing a question for a plan/tool call the conversation has
    // already moved past.
    // The model may have been told to wait for an answer that is not coming.
    const note = this.discardAndNote();
    // Same reasoning for a wakeup a previous turn armed for itself — a real
    // message beat the timer to it.
    this.cancelPendingWakeup();
    // Enqueue: only one `claude -p` turn runs at a time in this session.
    this.enqueue(() => this.runTurn(origin, text, undefined, false, undefined, undefined, note));
  }

  /** Fired by `BackgroundJobTracker` (via
   * `SessionManager`) when a job started with `anywh-bg` finishes AFTER
   * the original turn that launched it has already ended (the reason
   * `anywh-bg` exists: that turn's `claude -p` process has already died,
   * so there's no one left to notify the user on its own). Same queue
   * (`turnQueue`) that serializes `/clear` against real turns — never runs
   * in parallel with a user turn nor corrupts `session_id`/history out of
   * order. No `origin` (no client sent this) — `runTurn` broadcasts the
   * synthetic prompt to everyone connected, not just "to the others". */
  submitBackgroundJobResult(job: FinishedBackgroundJob): void {
    this.clearSuggestion();
    // When silence is on offer the failure tray entry waits for the turn: a
    // job the model reports as nothing-to-say (e.g. a server the agent
    // stopped itself) must not leave a red entry behind. Every other
    // failure is recorded right away, as before.
    const silenceOffered = offersSilence(job);
    const addFailed = (): void => {
      if (job.exitCode === 0) return;
      this.failedBackgroundJobs = [...this.failedBackgroundJobs, toFailedBackgroundJobSummary(job)].slice(-20);
      this.broadcastBackgroundJobs();
    };
    if (!silenceOffered) addFailed();
    const text = buildBackgroundJobFollowupPrompt(job);
    this.enqueue(() =>
      this.runTurn(undefined, text, {
        label: job.label,
        kind: "background_job",
        silenceOffered,
        onSettled: (silenced) => {
          if (silenceOffered && !silenced) addFailed();
        },
      }),
    );
  }

  /** Cancellation from the UI's failed-job row ("descartar") — pure local
   * state, unlike `cancelBackgroundJob`: the job already finished, there's
   * no process left to signal and no `BackgroundJobTracker` involved. */
  dismissFailedBackgroundJob(id: string): void {
    const next = this.failedBackgroundJobs.filter((job) => job.id !== id);
    if (next.length === this.failedBackgroundJobs.length) return;
    this.failedBackgroundJobs = next;
    this.broadcastBackgroundJobs();
  }

  /** Fired by `WakeupScheduler` (via `SessionManager`) when a
   * `ScheduleWakeup` timer armed by a previous turn's model call fires. The
   * `claude -p` process that would have hosted that timer natively already
   * exited at the end of that turn (spawn-per-turn, `runtimes/README.md`),
   * so nothing re-injects `prompt` on its own — this is what does it
   * instead, on the relay's own long-lived process. Same queue (`turnQueue`)
   * as every other turn origin — never runs in parallel with a real turn nor
   * corrupts `session_id`/history out of order. Unlike
   * `submitBackgroundJobResult`, `prompt` isn't wrapped into a synthesized
   * instruction: it's the model's own text, delivered verbatim, since that's
   * exactly what the native tool would have re-injected had it run on a
   * long-lived process. No `origin`, same reasoning as
   * `submitBackgroundJobResult` — no client rendered a bubble for this
   * locally.
   *
   * Known limitation: a `<<autonomous-loop-dynamic>>` sentinel `prompt`
   * (used by an autonomous `/loop` with no explicit prompt) is delivered
   * literally, like any other text — the harness resolves that sentinel
   * back into the loop's real instructions "at fire time" inside the ORIGINAL
   * `claude -p` process, which no longer exists by the time this fires on a
   * brand new invocation. A `/loop` with an explicit user-supplied prompt
   * (the common case, and the one originally reported broken) is unaffected:
   * `prompt` is already literal text either way. */
  submitWakeup(prompt: string): void {
    this.clearSuggestion();
    this.enqueue(() => this.runTurn(undefined, prompt, { kind: "wakeup" }));
  }

  /** Interrupts the turn in progress, if any — doesn't touch the queue
   * (queued turns, if they ever exist, continue normally afterward). */
  stopTurn(): void {
    this.driver.stop();
  }

  /**
   * Message edit: stop the current turn (if any) + cut the real
   * `.jsonl` at the edited message's point + run a new turn with the edited
   * text — automatic from this single call. Interrupts the turn BEFORE
   * enqueueing (not inside `performEdit`) to avoid waiting for the response
   * in progress to finish on its own; the queue (`turnQueue`, the same one
   * that already serializes normal turns and `/clear`) guarantees
   * `performEdit` only runs after that interrupted turn has genuinely
   * resolved — only at that point has the `claude -p` process actually
   * exited and the `.jsonl` has the complete write on disk
   * (`ClaudeSession.stop`, tested against the real binary: `SIGINT` always
   * exits before `sendTurn` resolves).
   */
  editMessage(origin: WebSocket, fromEnd: number, text: string): void {
    const target = findEditTarget(this.history, fromEnd);
    if (!target) {
      origin.send(JSON.stringify({ type: "edit_message_error", code: "not_found" satisfies EditMessageError }));
      return;
    }
    this.clearSuggestion();
    // `driver.stop()` below only unblocks a live `pendingApproval` (it's
    // tied to the turn being interrupted) — a deferred `pendingChoice`
    // outlives its turn and needs the same explicit dismissal as `submitTurn`.
    const note = this.discardAndNote();
    this.cancelPendingWakeup();
    this.driver.stop();
    this.enqueue(() => this.performEdit(origin, target, text, note));
  }

  /** Reuses the normal `runTurn` for the turn with the edited text — same
   * `user_message` broadcast to other devices (excluding `origin`, which
   * already optimistically self-truncated like a normal send), same
   * streaming, same `turn_ended`. Only what comes before (rewinding the
   * driver's continuity + the in-memory `history` + notifying the OTHER
   * devices of the cut) is edit-specific. */
  private async performEdit(origin: WebSocket, target: EditTarget, text: string, note: string | undefined): Promise<void> {
    try {
      if (target.turnsBefore > 0) {
        const sessionId = this.driver.getSessionId();
        // No known session_id but with turns before the cut: only happens
        // if the very first real turn failed before any result (nothing
        // resumable ever came to exist). In that case there's nothing to
        // rewind; the next turn already goes out without resuming anyway,
        // so nothing happens here (correct behavior by omission, not
        // special-cased handling).
        if (sessionId) {
          if (!this.driver.rewind) {
            // The driver's def declares no rewind capability (e.g. Codex's
            // rewindTurn: "none" today) — degrade honestly instead of
            // calling a method that doesn't exist.
            origin.send(JSON.stringify({ type: "edit_message_error", code: "unsupported" satisfies EditMessageError }));
            return;
          }
          const newSessionId = await this.driver.rewind(target.turnsBefore, this.cwd);
          this.driver.setSessionId(newSessionId);
          this.options.onSessionIdChange?.(newSessionId);
        }
      } else {
        // Editing the very first message of the session — nothing left to
        // preserve, equivalent to a `/clear` followed by the edited text.
        this.driver.resetSessionId();
        this.options.onSessionIdClear?.();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("[relay] failed to truncate transcript for edit:", message);
      origin.send(JSON.stringify({ type: "edit_message_error", code: "truncate_failed" satisfies EditMessageError }));
      return;
    }

    this.history.length = target.cutIndex;
    this.contextUsage = undefined;
    if (target.turnsBefore > 0) {
      // Rewound, not reset: the conversation continues (a new session id
      // that still carries the earlier history) — `baselineTokens` is
      // still correct (the setup cost didn't change) and stays. Only the
      // predecessor is now stale (it pointed at a response that no longer
      // exists), so it's dropped the same way a resumed session's is —
      // `hasPriorConversation: true` never re-arms `baseline`.
      this.attributor = new ContextAttributor({ hasPriorConversation: true });
    } else {
      // Truncating back to before the first turn (`driver.resetSessionId()`
      // above) starts a genuinely new conversation — the next response
      // should get its own `baseline`, same as a session created from
      // scratch.
      this.baselineTokens = undefined;
      this.attributor = new ContextAttributor({ hasPriorConversation: false });
    }
    this.broadcastContextUsageReset();

    // Syncs OTHER devices connected to this session to the truncated point
    // — `origin` doesn't receive this because it already optimistically
    // self-truncated before sending `edit_message` (same pattern as the
    // synthetic `user_message` in `runTurn`, which also skips `origin`).
    const page = pageHistoryBefore(this.history, this.history.length, INITIAL_HISTORY_TAIL_TURNS);
    const payload = JSON.stringify({ type: "history_truncated", messages: this.visible(page.messages), cursor: page.cursor, hasMore: page.hasMore });
    for (const client of this.clients) {
      if (client !== origin) client.send(payload);
    }

    await this.runTurn(origin, text, undefined, false, undefined, undefined, note);
  }

  /** Resolves when there's no turn in progress (nor queued) in this session
   * — used by the relay's graceful shutdown (server.ts) to know when it's
   * safe to exit without interrupting anything mid-flight. `turnQueue`
   * never rejects (`runTurn` handles its own errors and never rethrows), so
   * it's fine to return it directly without a try/catch here. */
  /** Queues a turn behind the ones already waiting. `onDiscarded` runs
   * instead of it if `discardQueuedTurns` drops it before it starts. */
  private enqueue(run: () => Promise<void>, onDiscarded?: () => void): void {
    const seq = ++this.enqueuedSeq;
    this.turnQueue = this.turnQueue.then(async () => {
      this.dequeuedSeq = seq;
      if (seq <= this.discardedUpTo) {
        onDiscarded?.();
        return;
      }
      // Between leaving the queue and the turn's own start nothing else says
      // the session is busy.
      this.runningFromQueue = true;
      try {
        await run();
      } finally {
        this.runningFromQueue = false;
      }
    });
  }

  /** Drops every turn still waiting to start (a stopped or removed agent of
   * a room): none of them runs. The turn in flight, if any, is the
   * caller's to stop. */
  discardQueuedTurns(): void {
    this.discardedUpTo = this.enqueuedSeq;
  }

  /** Follows a turn the agent was already running when this relay started
   * (or reconnected to the agent host): shown to every client like any
   * other turn, to its end. Messages sent meanwhile wait their turn behind
   * it. A no-op while this session is busy with its own turns. */
  followTurnInFlight(sessionId?: string): void {
    if (!this.driver.followTurnInFlight || this.isBusy()) return;
    // The agent's conversation id, as the host knows it, when this relay
    // never got to record it (it went down during the agent's first turn).
    if (sessionId && this.driver.getSessionId() === undefined) {
      this.driver.setSessionId(sessionId);
      this.options.onSessionIdChange?.(sessionId);
    }
    this.enqueue(() => this.runTurn(undefined, "", undefined, true));
  }

  /** A turn is running, or one is waiting to. */
  isBusy(): boolean {
    return this.turnStartedAt !== null || this.runningFromQueue || this.enqueuedSeq > Math.max(this.dequeuedSeq, this.discardedUpTo);
  }

  waitForIdle(): Promise<void> {
    // An agent in the host goes on through a relay restart: nothing to wait for.
    if (this.runsOutsideRelay()) return Promise.resolve();
    return this.turnQueue;
  }

  /** The native subagents this session's agent ran as its subtasks. */
  listSubtasks(): SubtaskInfo[] {
    return this.driver.listSubtasks?.() ?? [];
  }

  /** Stops one running subtask of this session's agent. */
  stopSubtask(taskId: string): Promise<"stopping" | "unknown" | "unsupported"> {
    return this.driver.stopSubtask ? this.driver.stopSubtask(taskId) : Promise.resolve("unsupported");
  }

  /** Whether a turn is running in this session right now. */
  isTurnInFlight(): boolean {
    return this.turnStartedAt !== null;
  }

  /** Whether this session's agent lives in the agent host, outside the
   * relay process. */
  runsOutsideRelay(): boolean {
    return this.driver.runsOutsideRelay === true;
  }

  /** The reports of the agents this one started, handed over as one turn
   * that may end in silence (`NO_REPLY`): nothing of it is shown unless the
   * agent does or says something. `onDelivered` runs once the agent has the
   * message. */
  submitRoomDigest(text: string, hooks?: TurnHooks, card?: RoomCard): void {
    this.clearSuggestion();
    this.enqueue(() => this.runTurn(undefined, text, { kind: "room_digest", silenceOffered: true }, false, hooks, undefined, undefined, card));
  }

  /** A turn asked by another agent of the room (a delegated task, a message
   * from the principal) rather than typed by a person on a device: no
   * device has its bubble yet, so everyone connected gets it. */
  submitAgentTurn(text: string, hooks?: TurnHooks, card?: RoomCard): void {
    this.clearSuggestion();
    this.enqueue(() => this.runTurn(undefined, text, undefined, false, hooks, undefined, undefined, card));
  }

  /** A turn the relay gives a bot on its own: a schedule firing (offered
   * silence, and allowed to look things up before answering `NO_REPLY`), or
   * a note (its creation, the person's answer to a task). `onSettled` says
   * how it ended. */
  submitBotTurn(text: string, turn: { kind: "bot_schedule" | "bot_note"; label: string; onSettled?: (outcome: BotTurnOutcome) => void }): void {
    this.clearSuggestion();
    const schedule = turn.kind === "bot_schedule";
    // Exactly once, however the turn ends: also when it is dropped from the
    // queue or fails before it starts (loading the history), which would
    // otherwise leave a schedule marked as running.
    let settled = false;
    const settle = (outcome: BotTurnOutcome): void => {
      if (settled) return;
      settled = true;
      turn.onSettled?.(outcome);
    };
    this.enqueue(
      async () => {
        try {
          await this.runTurn(undefined, text, {
            kind: turn.kind,
            label: turn.label,
            ...(schedule ? { silenceOffered: true, toolsAllowed: true } : {}),
            // A usage limit is the agent's plan running out, not the bot
            // failing: the bot waits for the reset instead.
            onSettled: (silenced, failed, failureClass, end) =>
              settle({
                silenced,
                failed: failed === true,
                ...(failureClass === "usage-limit" ? { limited: true } : {}),
                ...(end?.stopped ? { stopped: true } : {}),
                ...(end?.reply !== undefined ? { reply: end.reply } : {}),
              }),
          });
        } catch (error) {
          console.error(`[relay] bot turn "${turn.label}" failed before it started:`, error);
        } finally {
          settle({ silenced: false, failed: true });
        }
      },
      () => settle({ silenced: false, failed: true }),
    );
  }

  /** `/clear` — same queue as real turns (`turnQueue`), so it
   * never runs in parallel with a turn in progress and risks one of the
   * two overwriting the other's `session_id`/`history` out of order.
   * Doesn't touch permissionMode or model — only the conversation's CONTENT
   * resets, same as the CLI's real `/clear` (just without running any
   * process: see `ClaudeSession.resetSessionId`). The cwd IS unlocked,
   * unlike the CLI: with no history or `session_id` left, there's nothing
   * left tying the next turn to the old folder (see the comment about the
   * lock in `runTurn`), so the session can pick another one again, just
   * like a new session. */
  clearConversation(): void {
    // A fresh conversation: nothing left that the model could be waiting for.
    this.discardAndNote();
    this.cancelPendingWakeup();
    this.turnQueue = this.turnQueue.then(() => {
      this.driver.resetSessionId();
      this.history.length = 0;
      this.historyCleared = true;
      this.contextUsage = undefined;
      this.baselineTokens = undefined;
      // Same reasoning as performEdit's turnsBefore === 0 branch: `/clear`
      // resets the session id, so the next turn is a genuinely new
      // conversation and gets its own `baseline`.
      this.attributor = new ContextAttributor({ hasPriorConversation: false });
      this.options.onSessionIdClear?.();
      // Same reasoning as the session_id/history reset above: the title
      // described the conversation that no longer exists. Also rearms
      // `onFirstPrompt` so the next real message gets a fresh one
      // instead of it staying stuck on the old conversation's title forever.
      this.title = null;
      this.firstPromptSeeded = false;
      this.titleGeneration++;
      this.options.onTitleClear?.();
      if (this.locked) {
        this.locked = false;
        this.options.onUnlockChange?.();
        this.broadcastCwdState();
      }
      this.broadcastContextUsageReset();
      this.clearSuggestion();
      this.broadcastConversationReset();
    });
  }

  /** `origin` is `undefined` only for a synthetic turn — `submitBackgroundJobResult`
   * (an `anywh-bg` job's automatic follow-up) or `submitWakeup` (a
   * `ScheduleWakeup` timer firing) — no specific client "already has the
   * bubble locally" in that case, so the synthetic prompt goes to
   * everyone, and the cwd/title lock (only makes sense for the FIRST real
   * turn of the session, which by definition already happened before either
   * kind of synthetic turn could exist) is skipped. `label` is only
   * meaningful for `"background_job"` (the client shows it in the system
   * note); a wakeup's note carries no per-instance label. */
  private async runTurn(
    origin: WebSocket | undefined,
    text: string,
    synthetic?: {
      label?: string;
      kind: SyntheticTurnKind;
      /** The prompt offered the model the `NO_REPLY` escape: hold the turn's
       * events until it is known whether they will ever be shown. */
      silenceOffered?: boolean;
      /** With `silenceOffered`: tool calls do not end the hold (see `HeldTurn`). */
      toolsAllowed?: boolean;
      /** Runs once the turn is over, with whether it was silenced, whether
       * it failed, and how the agent read the failure when its def says. */
      onSettled?: (silenced: boolean, failed?: boolean, failureClass?: TurnFailureClass, end?: { stopped: boolean; reply?: string }) => void;
    },
    /** Follow a turn already running in the agent host instead of sending one. */
    follow = false,
    hooks?: TurnHooks,
    /** Tool calls a human approved after an earlier turn was told to wait. */
    grants?: readonly ToolGrant[],
    /** A note for the model alone, added to the prompt but not shown. */
    note?: string,
    /** What the turn is shown as instead of a bubble (see `RoomCard`). Not a
     * kind of synthetic turn: a delegated first task still locks the cwd. */
    card?: RoomCard,
  ): Promise<void> {
    // The conversation so far is read from the agent's own storage before
    // anything of this turn enters the log: a turn that starts before any
    // device connected (an agent's queued message, a turn picked up after a
    // relay restart) would otherwise leave the log looking loaded, and the
    // earlier conversation would never be read.
    const freshLoad = this.historyLoad === undefined && this.needsHistoryLoad();
    const loading = this.ensureHistoryLoaded();
    if (loading) await loading;
    const fromTranscript = freshLoad && this.history.length > 0;
    this.options.onActivity?.();
    const turnId = ++this.turnSeq;
    this.currentTurnId = turnId;
    this.parentToolUse.clear();

    // A turn in progress is "current" state (same reasoning as
    // cwd/permission/model), not a `history` event — a real finding from
    // testing multi-device: without this, only whoever sent the message saw
    // the "thinking"/timer indicator (`TurnIndicator`), because the
    // client's `turnInFlight` only turns on optimistically for whoever
    // clicked "Send". `startedAt` (not just a boolean) lets another
    // device's timer — or a third device connecting mid-turn — count from
    // the real start, not from when it found out.
    const clock = new ActivityClock(Date.now);
    const bridgeFilter = new BridgeToolFilter();
    this.turnStartedAt = clock.startedAt;
    this.options.onTurnStarted?.(clock.startedAt, synthetic?.kind);
    this.runningFromQueue = false;
    this.broadcastTurnState();

    // First thing in the log for this turn — see `AgentEvent`'s own doc
    // comment on why this (and `turn_ended` below) are synthesized here
    // rather than mapped from anything the CLI emits. Sent to every device,
    // origin included: unlike `user_message` below, no device has already
    // rendered this locally.
    //
    // For a turn that may end up silent (`hold`) nothing below reaches a
    // client or `history` until the turn proves it has something to show —
    // see `HeldTurn`.
    const hold = synthetic?.silenceOffered ? new HeldTurn(synthetic.toolsAllowed === true) : undefined;
    const emit = (message: BroadcastMessage): void => {
      if (hold && !hold.released) hold.buffer.push(message);
      else this.broadcast(message);
    };
    const release = (): void => {
      if (!hold || hold.released) return;
      hold.released = true;
      for (const message of hold.buffer.splice(0)) this.broadcast(message);
    };
    let silenced = false;
    emit({ type: "agent_event", event: clock.turnStarted() });

    // Syncs the question to the OTHER devices connected to this same
    // session — a real finding: without this, whoever didn't send the
    // message would see the assistant's response appear live without the
    // question that prompted it (the protocol never carried the user's
    // text, only the events the CLI emits afterward). Same synthetic format
    // that `transcriptReader.ts` already uses for the replay reconstructed
    // from disk. Doesn't send to `origin`: whoever sent it
    // already committed the bubble locally optimistically (`ChatPanel`),
    // getting it back would duplicate it.
    let syntheticUserEvent: AgentEvent | undefined;
    let shownApart = false;
    if (!follow) {
      const event: AgentEvent = synthetic
        ? { type: "user_message", text, synthetic: synthetic.kind, ...(synthetic.label ? { label: synthetic.label } : {}), ...(card ? { room: card } : {}) }
        : { type: "user_message", text, ...(card ? { room: card } : {}) };
      syntheticUserEvent = event;
      if (origin) {
        this.broadcastExcept({ type: "agent_event", event }, origin);
      } else if (card?.kind === "reports" || synthetic?.kind === "bot_schedule") {
        // The card IS the person's notice of the reports, and a schedule's
        // note is how they know each automation ran: only the model's answer
        // may be silent, never the note.
        shownApart = true;
        this.broadcast({ type: "agent_event", event });
      } else {
        emit({ type: "agent_event", event });
      }
    }

    if (!synthetic && !follow) {
      // Locks the folder at the exact moment of the first real turn — not
      // at the WS connection (which already happens before any message)
      // nor in `submitTurn` (avoids a race between two `submitTurn` calls
      // in sequence before the first one dequeues). The session_id this
      // turn may generate gets tied to the current `this.cwd` so
      // `--resume` works later.
      if (!this.locked) {
        this.locked = true;
        this.options.onLockChange?.();
        this.broadcastCwdState();
      }
      // Commands (`/clear`, `/model` etc) don't count as a real
      // first prompt for the title — generation only runs once the first
      // message that doesn't start with "/" arrives, even if it's not the
      // session's first turn. A synthetic turn never counts (it's not
      // "the first message" from anyone, and the session has had a title
      // for a while already if a job had time to run and finish).
      if (!this.firstPromptSeeded && !text.trim().startsWith("/")) {
        this.firstPromptSeeded = true;
        this.options.onFirstPrompt?.(text, this.titleGeneration);
      }
    }

    // Hoisted out of the `try` below so the plan-mode marker check after it
    // can see the turn's outcome — needs to run AFTER the `finally` block,
    // not before: `finally`'s `cancelPendingApproval` only ever touches
    // `pendingApproval` (never `pendingChoice`, see that method's doc
    // comment), so ordering relative to it doesn't actually matter anymore
    // for THIS specific prompt the way it used to pre-rework — kept in this
    // position regardless, since the turn's outcome (`stopped`,
    // `lastAssistantText`) genuinely isn't known until `sendTurn` resolves.
    let turnStopped = false;
    let turnError: string | undefined;
    let turnFailureClass: TurnFailureClass | undefined;
    let planChoiceText: string | undefined;
    this.turnGrants = this.options.hostAgent && grants ? grants : [];
    const roomNote = follow ? undefined : this.options.roomTurnNote?.();
    try {
      const effortId = this.effortForTurn();
      const prompt = [note, roomNote?.text].reduce<string>((acc, each) => (each === undefined ? acc : withRelayNote(acc, each)), card ? withRoomCard(text, card) : text);
      const ctx: TurnContext = {
        cwd: this.cwd,
        prompt,
        modelId: this.model,
        ...(effortId !== undefined ? { effortId } : {}),
        permissionModeId: this.permissionMode,
        ...(grants && grants.length > 0 ? { grants } : {}),
      };
      const onDriverEvent = (rawEvent: AgentEvent): void => {
        // Timing first, so every consumer below (the log, the job tracker)
        // sees the same stamped event — see `ActivityClock`.
        const agentEvent = clock.stamp(rawEvent);
        if (agentEvent.type === "tool_started" && agentEvent.toolUseId !== undefined && agentEvent.parentToolUseId !== undefined) {
          this.parentToolUse.set(agentEvent.toolUseId, agentEvent.parentToolUseId);
        }
        // Must run BEFORE the broadcast below: a device reconnecting
        // mid-turn right as this arrives should see the updated mode, not a
        // stale one from before this same event was processed. Checked
        // unconditionally since this is a general mechanism, not exclusive
        // to Claude's `ExitPlanMode` path — any driver's `status` event
        // with a `permissionMode` goes through the same update.
        if (agentEvent.type === "status" && agentEvent.permissionMode !== undefined) {
          this.applyPermissionModeFromCli(agentEvent.permissionMode);
        }
        // Live chip during the turn (§6.1: today's gap — 13k of context can
        // disappear into a single tool call with no feedback until the turn
        // ends). `contextWindowSize` comes from this step when the def
        // reports it per-response (Codex) or, failing that, whatever this
        // session's own last completed turn already established (Claude) —
        // never a made-up number. Skipped entirely (not broadcast at a
        // wrong/guessed window size) when neither is known yet, which only
        // happens on a session's very first turn before its first `result`.
        // Never calls `onContextUsageChange` here — that would persist to
        // disk on every tool call; the existing end-of-turn write below
        // already covers persistence once per turn.
        const step = this.attributor.observe(agentEvent);
        if (step) {
          if (step.baseline !== undefined && !this.setupIsEstimated()) this.baselineTokens = step.baseline;
          const contextWindowSize = step.contextWindowSize ?? this.contextUsage?.contextWindowSize;
          const model = this.contextUsage?.model ?? this.model;
          if (contextWindowSize !== undefined && model !== undefined) {
            this.contextUsage = { model, contextWindowSize, usedTokens: step.used, ...(this.baselineTokens !== undefined ? { baselineTokens: this.baselineTokens } : {}) };
            this.broadcastContextUsage();
          }
          if (step.attribution && !this.setupIsEstimated()) this.emitContextAttribution(step.attribution, bridgeFilter, emit);
        }
        // The relay's own bridge calls have their own UI; hiding them here
        // leaves the job tracker below, which sees everything, unaffected.
        if (hold && !hold.released && hold.shouldRelease(agentEvent)) release();
        if (!bridgeFilter.shouldHide(agentEvent)) emit({ type: "agent_event", event: agentEvent });
        // Lets the `anywh-bg` job tracker (owned by
        // `SessionManager`) see every event of every turn, looking for
        // the start marker. Purely observational: never throws nor
        // alters the turn's flow.
        this.options.onEvent?.(agentEvent);
        if (agentEvent.type === "usage") this.options.onUsage?.(agentEvent);
        if (agentEvent.type === "tool_started" && agentEvent.subject?.kind === "mcp") this.options.onMcpServerUsed?.(agentEvent.subject.server);
      };
      const { stopped, contextUsage, lastAssistantText } =
        follow && this.driver.followTurnInFlight ? await this.driver.followTurnInFlight(onDriverEvent, { fromTranscript }) : await this.driver.sendTurn(ctx, onDriverEvent, hooks);
      turnStopped = stopped;
      planChoiceText = lastAssistantText;
      const sessionId = this.driver.getSessionId();
      if (sessionId) this.options.onSessionIdChange?.(sessionId);
      if (contextUsage) {
        // The driver's own object is authoritative for model/window/used
        // (it knows the canonical resolved model, this class doesn't) but
        // carries no opinion on `baselineTokens` — re-attach it, or the
        // live-update merge above would otherwise be the only place it
        // ever survives, and it'd vanish the moment a real turn ends.
        this.contextUsage = {
          ...contextUsage,
          ...(this.baselineTokens !== undefined ? { baselineTokens: this.baselineTokens } : {}),
        };
        this.options.onContextUsageChange?.(this.contextUsage);
        this.broadcastContextUsage();
        // Estimated setup: worked out now rather than when the popover first
        // opens, so the Setup/Conversation split is there from the start.
        if (this.setupIsEstimated()) {
          this.requestContextBreakdown().catch((error: unknown) => {
            console.error("[relay] failed to estimate the context setup:", error instanceof Error ? error.message : String(error));
          });
        }
      }
      const turnEnded = clock.turnEnded(stopped);
      // The relay, not the model, decides what stays silent: only a turn that
      // was offered the escape, ran to completion, used no tool and said
      // exactly `NO_REPLY`. Anything else — including that same word after a
      // real failure, where it was never offered — is shown.
      if (hold && !hold.released && !stopped && hold.isNoReply()) {
        silenced = true;
        hold.buffer.length = 0;
        // Keep the minimal pair in `history` (marked, so the send path skips
        // it) — `findEditTarget`/`forkTruncatedTranscript` count one turn
        // per transcript `user` line.
        if (syntheticUserEvent && !shownApart) this.history.push({ type: "agent_event", event: markSilent(syntheticUserEvent) });
        this.history.push({ type: "agent_event", event: markSilent(turnEnded) });
      } else {
        release();
        this.broadcast({ type: "agent_event", event: turnEnded });
        this.notify(turnEndedDraft({ title: this.pushTitle(synthetic), stopped, lastAssistantText, userText: synthetic ? undefined : text }), synthetic?.kind);
      }
      // Only suggests a follow-up for a turn that genuinely finished (not
      // interrupted) — fire-and-forget, doesn't delay `turn_ended`
      // above. Speed isn't a priority here (it's a convenience, not part
      // of the main flow), so no timeout/cancellation is needed. A
      // synthetic turn (`synthetic`) never suggests: the "user text" that
      // would feed the generator is the follow-up's internal instruction,
      // not something that makes sense to offer as a real next message.
      if (!stopped && !synthetic && !follow && this.options.suggestNextMessage !== false) {
        generateSuggestion(this.def, this.homeOverride, this.cwd, text, lastAssistantText)
          .then((suggestion) => {
            this.suggestion = suggestion ?? null;
            this.options.onSuggestionChange?.(this.suggestion);
            this.broadcastSuggestion();
          })
          .catch((error: unknown) => {
            console.error("[relay] failed to generate next-message suggestion:", error);
          });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      turnError = message;
      console.error("[relay] turn failed:", message);
      release();
      const code = (error as { code?: unknown } | null)?.code;
      const failureClass = this.def.classifyFailure?.({ text: message, ...(typeof code === "number" ? { code } : {}) });
      turnFailureClass = failureClass;
      this.broadcast({ type: "agent_event", event: failureClass ? { type: "error", message, failureClass } : { type: "error", message } });
      this.notify(turnFailedDraft(this.pushTitle(synthetic)));
    } finally {
      this.turnGrants = [];
      this.nativeGrants = [];
      // Only `pendingApproval` — `pendingChoice` deliberately survives the
      // turn that created it (see the doc
      // comment on `cancelPendingApproval`). This is THE inversion this
      // feature made: before it, this line cleared BOTH kinds
      // unconditionally, which is exactly why the `"planText"` prompt (the
      // plan-mode marker below) always had to be created AFTER this
      // `finally` ran — otherwise this same cleanup would have wiped it out
      // the instant it was created. `present_choice` now needs that same
      // survival property, which is what motivated splitting the field.
      this.cancelPendingApproval();
      // The refusals of this turn become one card now that it is over (not
      // for a turn the person stopped).
      if (turnStopped) this.choiceMachine.dropStagedApprovals(turnId);
      else this.choiceMachine.flushDeferredApprovals(turnId);
      // Before the idle `turn_state` goes out, so a client that sees the turn
      // end already has the failure tray the turn's outcome decided.
      synthetic?.onSettled?.(silenced, turnError !== undefined, turnFailureClass, { stopped: turnStopped, ...(planChoiceText !== undefined ? { reply: planChoiceText } : {}) });
      this.turnStartedAt = null;
      // A sign-in or sign-out landed during the turn: its daemon still holds
      // the old credentials.
      if (this.recycleAfterTurn) {
        this.recycleAfterTurn = false;
        this.driver.dispose();
      }
      this.broadcastTurnState();
    }
    if (turnError === undefined && !turnStopped) roomNote?.commit();
    this.options.onTurnSettled?.({
      startedAt: clock.startedAt,
      stopped: turnStopped,
      ...(follow ? { adopted: true } : {}),
      ...(turnError !== undefined ? { error: turnError } : {}),
      ...(synthetic ? { synthetic: synthetic.kind } : {}),
    });

    // Plan mode's `present_choice` fallback: Claude's driver never
    // registers the MCP tool at all in that mode (`ClaudeSessionDriver.sendTurn`'s
    // own `choiceRegistration` gate), so a genuinely closed question only
    // shows up as a text marker in the final response. Checked here, after
    // the turn (and its `finally` cleanup) has fully finished, not inside
    // the `try` — see the comment on `turnStopped`/`planChoiceText`. Goes
    // through the same `presentChoice` the MCP tool uses (not a separate
    // method anymore): both origins feed the same deferred `pendingChoice`
    // slot now, so there's no reason for two publish paths. The acceptance
    // check inside `presentChoice` is a no-op here in practice — plan mode
    // never registers the `present_choice` MCP tool, so nothing else could
    // have set `pendingChoice` for this same turn to collide with.
    if (!turnStopped && !synthetic && this.permissionMode === "plan" && planChoiceText) {
      const questions = parsePlanChoiceMarkers(planChoiceText);
      if (questions.length > 0) this.presentChoice(questions);
    }
  }

  private sendBackgroundJobs(target: WebSocket): void {
    sendBackgroundJobs(target, this.backgroundJobs, this.failedBackgroundJobs);
  }

  private broadcastBackgroundJobs(): void {
    broadcastBackgroundJobs(this.clients, this.backgroundJobs, this.failedBackgroundJobs);
  }

  private sendTurnState(target: WebSocket): void {
    sendTurnState(target, this.turnStartedAt);
  }

  private broadcastTurnState(): void {
    this.options.onTurnStateChange?.();
    broadcastTurnState(this.clients, this.turnStartedAt);
  }

  private sendCwdState(target: WebSocket): void {
    sendCwdState(target, this.cwd, this.locked);
  }

  private broadcastCwdState(): void {
    broadcastCwdState(this.clients, this.cwd, this.locked);
  }

  private sendAgentState(target: WebSocket): void {
    sendAgentState(target, this.def.identity.id);
  }

  private broadcastAgentState(): void {
    broadcastAgentState(this.clients, this.def.identity.id);
  }

  private sendPermissionMode(target: WebSocket): void {
    sendPermissionMode(target, this.permissionMode, this.permissionModes);
  }

  private broadcastPermissionMode(): void {
    broadcastPermissionMode(this.clients, this.permissionMode, this.permissionModes);
  }

  private sendModelState(target: WebSocket): void {
    sendModelState(target, this.model);
  }

  private broadcastModelState(): void {
    broadcastModelState(this.clients, this.model);
  }

  private sendEffortState(target: WebSocket): void {
    sendEffortState(target, this.effort);
  }

  private broadcastEffortState(): void {
    broadcastEffortState(this.clients, this.effort);
  }

  private sendDraftState(target: WebSocket): void {
    sendDraftState(target, this.draft);
  }

  private broadcastDraftState(): void {
    broadcastDraftState(this.clients, this.draft);
  }

  private sendContextUsage(target: WebSocket): void {
    sendContextUsage(target, this.contextUsage);
  }

  private broadcastContextUsage(): void {
    broadcastContextUsage(this.clients, this.contextUsage);
  }

  private broadcastContextUsageReset(): void {
    broadcastContextUsageReset(this.clients);
  }

  private broadcastConversationReset(): void {
    broadcastConversationReset(this.clients);
  }

  private sendSuggestion(target: WebSocket): void {
    sendSuggestion(target, this.suggestion);
  }

  private broadcastSuggestion(): void {
    broadcastSuggestion(this.clients, this.suggestion);
  }

  private clearSuggestion(): void {
    if (this.suggestion === null) return;
    this.suggestion = null;
    this.options.onSuggestionChange?.(null);
    this.broadcastSuggestion();
  }

  private sendTitle(target: WebSocket, title: string): void {
    sendTitle(target, title);
  }

  private broadcastTitle(): void {
    broadcastTitle(this.clients, this.title);
  }

  private broadcast(message: BroadcastMessage): void {
    broadcast(this.clients, this.history, message);
  }

  private broadcastExcept(message: BroadcastMessage, exclude: WebSocket): void {
    broadcastExcept(this.clients, this.history, message, exclude);
  }
}
