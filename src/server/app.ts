/**
 * The Nadi server core: one durable Harness over one SQLite file, shared by every session, every subagent, and
 * every connected browser. Browsers attach to a conversation's committed view; nothing a browser sees exists only in
 * memory, except who is connected, who is typing, and which tool calls wait for approval.
 *
 * What people ask of Pi lives in `commands.ts`, the people's side of a session in `collab.ts`, push notifications in
 * `alerts.ts`, provider sign-ins in `providers.ts`, and each conversation's shared live view in `room.ts`.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { clampThinkingLevel, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
    getAgentDir,
    getShellConfig,
    ModelRuntime,
    resolveModelScopeWithDiagnostics,
    SettingsManager,
    type Skill,
} from "@earendil-works/pi-coding-agent";
import {
    AgentDoc,
    type AgentState,
    type CommitPublication,
    type Conversation,
    type ConversationId,
    type Cursor,
    createRegistry,
    defineExtension,
    type DocumentCommitChange,
    Harness,
    hook,
    type CompactionSettings,
    type HarnessSettings,
    LiveDoc,
    type LiveState,
    ProviderDoc,
    type Registry,
    type Storage,
    type SubmissionRecord,
    type TaskId,
    ToolTask,
    type Tx,
    UsageDoc,
    type UsageState,
} from "@earendil-works/pi-durable";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { err, ExecutionError, FileError, type ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import {
    type NodeSqliteDatabase,
    openNodeSqliteDatabase,
} from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools, createCodingTools } from "@earendil-works/pi-durable/tools";
import { Alerts } from "./triggers/alerts.ts";
import { EssentialsMonitor } from "./nadi/essentials.ts";
import { gateNoticeHook } from "./triggers/gate-notices.ts";
import { Attribution, type Missing } from "./sessions/submissions/attribution.ts";
import { createAutomationFacade } from "./triggers/automation-tools.ts";
import { BackgroundTasks } from "./sessions/runs/background.ts";
import { Browsers } from "./browser.ts";
import type { BrowserState, HttpAuth } from "./browser/backend.ts";
import { BrowserEngines, type BrowserPersistence } from "./browser/engine.ts";
import { browserMode, hasComputerEngine, hostProfileKey } from "./browser/host-profile.ts";
import { Collab, REACTIONS } from "./sessions/collab.ts";
import { Commands } from "./sessions/submissions/commands.ts";
import { resolveRetrySettings } from "./models/providers/retry-settings.ts";
import { withQuietLimit } from "./runtime/deadline.ts";
import { LinkedSessions } from "./sessions/lifecycle/linked-sessions.ts";
import { TeamRouter } from "./nadi/bots/coordination/team-router.ts";
import { computeWebBuild, WEB } from "./http/assets.ts";
import { isBotOnlyExtension, ToolPolicies } from "./nadi/tools/tool-policy.ts";
import { CapabilityRequest } from "./nadi/tools/capability-request.ts";
import {
    decideCapability,
    isPrivateOwnerChat,
    ownerForkStillPrivate,
    type TurnFacts,
    turnFacts,
} from "./nadi/tools/turn-origin.ts";
import { resolveEscalation } from "./nadi/tools/origin-escalation.ts";
import {
    APP_ROOT,
    ConfigStore,
    type DefaultModelChoice,
    parseBotCreateApprovalMode,
    parseUiPrefsPatch,
    type SettingsChanges,
    type UiPrefs,
    type User,
} from "./runtime/config.ts";
import {
    ArtifactBodyDoc,
    type ArtifactMeta,
    ArtifactsDoc,
    AuthorsDoc,
    BackgroundDoc,
    type BackgroundTask,
    type AntigravityScope,
    BrowserDoc,
    ChatDoc,
    type ChatMessage,
    DecisionsDoc,
    DeletedDoc,
    BotPoliciesDoc,
    type BotPolicies,
    FolderFavoritesDoc,
    MemoryDoc,
    type RemovedSession,
    RunFailureDoc,
    chatIsArchived,
    sessionArchiveFlags,
    type SessionMeta,
    type Schedule,
    ScheduleDoc,
    SessionsDoc,
    type SessionsCatalogue,
    SpendDoc,
    type SubagentRecord,
    SubagentsDoc,
    TurnGrantsDoc,
    TurnsDoc,
} from "./storage/docs.ts";
import { describe, HttpError } from "./runtime/errors.ts";
import { ExtensionCommands } from "./extension-runtime/extension-commands.ts";
import { ExtensionWebs, mayUse } from "./extension-runtime/extension-web.ts";
import { defang, quoted } from "./sessions/runs/fence.ts";
import { FolderFavorites } from "./work/files/folder-favorites.ts";
import { UserAttention } from "./work/files/user-attention.ts";
import { SidebarLayout } from "./work/files/sidebar-layout.ts";
import { Gallery } from "./gallery.ts";
import { Goals } from "./sessions/lifecycle/goals.ts";
import {
    type ApprovalRequest,
    Approvals,
    approvalView,
    type ConversationEnvOptions,
    type IsolatedCompletion,
    type IsolatedCompletionResult,
    type NadiHost,
    type WebAccess,
} from "./extension-runtime/host.ts";
import { type GuardStatus, judgeLiveDatabase, LancetGuard } from "./access/lancet.ts";
import { enforceGuardJudgement } from "./extensions/guard.ts";
import { LocalClassifier, type LocalClassifierStatus } from "./local-classifier.ts";
import {
    CAMOFOX_FILE,
    CamofoxInstall,
    type BrowserSettings,
} from "./extensions/camofox/installer/install.ts";
import { brokenCamofox } from "./extensions/camofox.ts";
import { CamofoxBackend } from "./extensions/camofox/backend.ts";
import { loadSettings as loadCamofoxSettings } from "./extensions/camofox/runtime.ts";
import { refuseDuringRestore } from "../restore-marker.ts";
import { takeLock } from "./runtime/lock.ts";
import { ManagedStorage } from "./work/files/managed-storage.ts";
import { Memory } from "./storage/memory.ts";
import {
    type CompactionLimits,
    compactionReader,
    policyFor,
} from "./sessions/lifecycle/compaction.ts";
import {
    withEffectCheck,
    withImageModel,
    withNormalizedArguments,
    withOutputLimits,
} from "./extension-runtime/output-limits.ts";
import {
    toolOutputHistoryHook,
    toolResultCeilingBytes,
} from "./extension-runtime/tool-output-history.ts";
import {
    isLimitValue,
    type LimitKey,
    LIMITS,
    limitRow,
    MAIN_BOT_COMPACT_KEY,
    parseLimitChanges,
} from "./runtime/limits.ts";
import { createApprovals, NOT_SHOWN } from "./nadi/tools/approvals.ts";
import {
    delegationContextHook,
    type Delegations,
    DelegationsDoc,
} from "./nadi/bots/coordination/delegations.ts";
import {
    ownerSamskaraEnv,
    readParentSamskaraSnapshot,
    resolveSamskaraCutoffView,
    resolveSamskaraPreviewTarget,
    resolveSamskaraTarget,
    resolveSamskaraToolAccess,
    samskaraInjectionAllowed,
    samskaraNeedsRevalidation,
    samskaraOptedOut,
    samskaraTurnEligibility,
    saveSamskaraSnapshot,
    workerNativeAccess,
} from "./nadi/context/samskara-context.ts";
import { BotMail } from "./nadi/bots/coordination/intercom.ts";
import { createRepeatGuard } from "./nadi/tools/repeat-guard.ts";
import { createResourceSignalsExtension } from "./nadi/tools/resource-signals.ts";
import { createCodemodeBudgetExtension } from "./nadi/tools/codemode-budget.ts";
import { programExtension } from "./triggers/routine-program.ts";
import { simulate } from "./triggers/program-test.ts";
import { programEnv, automatedWake } from "./triggers/program-access.ts";
import { createReadOnlySearchTools } from "./nadi/tools/search-tools.ts";
import { BotSettings } from "./nadi/bots/bot-settings.ts";
import { CHAT_SEARCH_TOOL, ChatSearch } from "./nadi/context/chat-search.ts";
import { Bots, type PersonFace } from "./nadi/bots/bots.ts";
import { PI_BOT, SecretVault, valueProblem, VaultUncertain } from "./access/secrets.ts";
import { BrowserLogins } from "./access/browser-logins.ts";
import { sameThread } from "./nadi/bots/coordination/delegation-provenance.ts";
import { hasIndependentBotProvenance, ownerOf, ownerProfileStart } from "./nadi/bots/owner.ts";
import { checkValues } from "./sessions/submissions/asks.ts";
import { Chromium } from "./browser/cdp.ts";
import {
    Computer,
    COMPUTER_HOME,
    type ComputerOptions,
    inComputerWorkspaces,
    onComputer,
} from "./nadi/computer/computer.ts";
import { ComputerCamofox } from "./nadi/computer/computer-camofox.ts";
import {
    type Bind,
    checkFolderList,
    FOLDER_LIMITS,
    type FolderPlaces,
    type HostFolders,
    realpathOr,
    usableFolders,
} from "./nadi/skills/skill-folders.ts";
import { canonicalHostBotWorkspace, computerBotSlug } from "./nadi/bots/bot-workspaces.ts";
import {
    bindSelfWorker,
    sessionPlacement,
    workerMemoryGate,
    type WorkerBindings,
    type WorkerMemory,
    workerOf,
    type WorkerPromptHost,
    workerWorkspaceSection,
} from "./nadi/bots/coordination/worker-context.ts";
import { COMPUTER_SKILLS_UNAVAILABLE, ComputerSkills } from "./nadi/skills/computer-skills.ts";
import { connectHostChrome, windowsPowerShell } from "./nadi/computer/access/host-chrome.ts";
import {
    CLAUDE_CLI_PROVIDER,
    claudeBinary,
    claudeCliProvider,
    stopClaudeCli,
} from "./nadi/function-models/claude-cli.ts";
import { Desktop } from "./nadi/computer/access/desktop.ts";
import {
    COMPUTER_MAINTENANCE_TOOL,
    computerMaintenanceExtension,
} from "./nadi/computer/computer-maintenance.ts";
import {
    applyPendingOmPlacement,
    checkHostCutoverWindow,
    cutoverMainBotToHost,
    liveHostDevelopment,
    setupHostDevelopment,
} from "./nadi/computer/host-cutover.ts";
import { botGrants, grantSourcesVerified } from "./nadi/external-history/connectors/registry.ts";
import { type Group, Groups, GroupsDoc, isGroupCard } from "./nadi/bots/coordination/groups.ts";
import { Terminals } from "./nadi/computer/access/terminal.ts";
import { MCP_FILE } from "./nadi/mcp/config.ts";
import { McpManager } from "./nadi/mcp/manager.ts";
import {
    isolatedOutputCapProblem,
    isThinkingLevel,
    modelInfo,
    modelList,
    resolveModel,
    THINKING_LEVELS,
} from "./models/providers/models.ts";
import { checkedSpeed, requestSpeedHook } from "./models/providers/request-speed.ts";
import { nadiVersion } from "./runtime/versions.ts";
import { configureHttp } from "./runtime/net.ts";
import { createPublicFetch } from "./access/public-fetch.ts";
import { PiSessions } from "./sessions/records/pi-sessions.ts";
import { Hooks } from "./triggers/hooks.ts";
import { isDeletedInTx, SessionCleanup } from "./sessions/lifecycle/session-cleanup.ts";
import { SessionTools } from "./sessions/runs/session-tools.ts";
import { runStartupPurgeIfScheduled } from "./storage/sqlite-purge.ts";
import { NadiCompaction } from "./nadi/context/compaction.ts";
import { admitWithColdResume } from "./nadi/context/cold-resume.ts";
import { createClassifier } from "./nadi/function-models/classify.ts";
import { makeImage } from "./nadi/images/images.ts";
import { imageModel, imageProviders } from "./models/providers/image-models.ts";
import { isTtsConfigured, speechModel, speechProviders } from "./models/providers/speech-models.ts";
import {
    classifierModelSpecs,
    configuredFunctionModel,
    configuredClassifier,
    parseFunctionModels,
    SETTINGS_FUNCTION_MODEL_KEYS,
    TRANSCRIPTION_DEFAULTS,
    transcriptionSettings,
    ttsSettings,
    VISION_TIMEOUT_SEC,
    type FunctionModels,
} from "./nadi/function-models/function-models.ts";
import { testTranscription, transcribe } from "./nadi/function-models/transcription.ts";
import { isFfmpegAvailable } from "./nadi/function-models/tts.ts";
import { closeTtsPlayback } from "./http/tts-route.ts";
import {
    conversationUpload,
    imageAnalyzer,
    toolVisionHook,
} from "./models/functions/tool-vision.ts";
import { RepoWatches } from "./work/code/repo-watches.ts";
import { requestFor } from "./sessions/submissions/requests.ts";
import { snippet } from "./sessions/records/projection.ts";
import {
    loadGlobalPromptTemplates,
    loadPromptTemplates,
    type PromptTemplate,
    type SkillCommand,
} from "./models/functions/prompts.ts";
import { BASE_THEME, Themes } from "./themes.ts";
import { THEME_ID } from "./themes/format.ts";
import { measureModelStreams } from "./runtime/timing.ts";
import { BOT_TRIAL_ISOLATION } from "./extensions/nadi-evals/trial-policy.ts";
import { createTrialStubRegistry } from "./extensions/nadi-evals/trial-stubs.ts";
import {
    captureTrialRuntime,
    installedDeferredTools,
} from "./extensions/nadi-evals/trial-runtime.ts";
import {
    installTrialBudget,
    trialSharedPromptCache,
} from "./extensions/nadi-evals/trial-worker.ts";
import { stripCodexOriginator } from "./models/providers/codex-headers.ts";
import { installSharedPromptCache } from "./models/providers/shared-prompt-cache.ts";
import { CacheKeeper } from "./models/providers/cache-keeper.ts";
import { Providers } from "./models/providers/providers.ts";
import { explicitModelMissing } from "./models/providers/provider-errors.ts";
import { PushStore } from "./triggers/push.ts";
import {
    type ExtensionInfo,
    ExtensionLoader,
    linkTypes,
    prepareDropInFolder,
} from "./extension-runtime/reload.ts";
import { getSessionLineage, isUnscopedOwner } from "./sessions/lifecycle/lineage.ts";
import { Scratch } from "./sessions/lifecycle/scratch.ts";
import { Titles } from "./sessions/lifecycle/titles.ts";
import {
    type Client,
    reportingOf,
    Room,
    ROOM_DOCS,
    type SubagentModel,
    subagentView,
} from "./sessions/room.ts";
import { Schedules } from "./triggers/schedules.ts";
import { FAILED_RUN, whyUnanswered } from "./sessions/runs/subagent-runs.ts";
import { cutWhole } from "./sessions/records/cut.ts";
import { Shell } from "./sessions/runs/shell.ts";
import {
    filterSkills,
    loadSessionSkills,
    projectDistrusted,
    type ProjectTrust,
    readProjectTrust,
    saveProjectTrust,
    skillCategoryRoots,
    type SkillSources,
    type TrustChoice,
} from "./nadi/skills/skills.ts";
import { Spend } from "./models/providers/spend.ts";
import { Transcripts } from "./sessions/records/transcripts.ts";
import { Watches } from "./work/code/watches.ts";
import { Workspace } from "./work/files/workspace.ts";

const context = BACKGROUND_CONTEXT;

/** How other devices reach this server, as reported by the launcher (`bin/nadi.js`). */
export type AccessInfo = {
    mode: string;
    label: string;
    /** The address other devices should use, such as a tunnel's public https URL. */
    url?: string;
};

/** The extension module that runs Lancet Guard on tool calls. */
const GUARD_FILE = "guard.ts";

/** Whether an AgentDoc's extension filter permits `name` (mirrors Pi Durable's `selectExtensions`). */
function selectsExtensionName(
    extensions: readonly string[] | { remove?: readonly string[] } | undefined,
    name: string,
): boolean {
    if (extensions === undefined) {
        return true;
    }

    if (Array.isArray(extensions)) {
        return extensions.includes(name);
    }

    return !("remove" in extensions && extensions.remove?.includes(name));
}

/** Always-on fence for `pocket.sqlite` when `pocket-guard` is not active on the session's agent. */
function liveDatabaseGuardHook(app: NadiApp) {
    return hook(ToolTask, {
        beforeTool: async (call, api, ctx) => {
            const agent = await api.snapshot(AgentDoc, api.conversationId, ctx);

            if (
                app.hasInstalledExtension("pocket-guard") &&
                selectsExtensionName(agent?.extensions, "pocket-guard")
            ) {
                return undefined;
            }

            const cwd = agent?.cwd ?? process.cwd();
            const judged = judgeLiveDatabase(
                call.name,
                call.arguments as Record<string, unknown>,
                cwd,
                app.dataDir,
            );

            if (judged === undefined) {
                return undefined;
            }

            return enforceGuardJudgement(
                {
                    approvals: app.approvals,
                    botOf: (id) => app.bots.of(id),
                    toolsAllowed: (id, toolCtx) => app.toolPolicies.allows(id, toolCtx),
                    isVerifiedOwnerWork: (id, taskId) => app.isVerifiedOwnerWork(id, taskId),
                    notice: () => undefined,
                },
                call,
                api,
                ctx,
                judged,
            );
        },
    });
}

/** How long the server waits, when it stops, for extension modules' cleanups that wait. */
const CLEANUP_LIMIT_MS = 3000;
/** The extension module with the browser tool. While it is off, the Browser panel is off too. */
const BROWSER_FILE = "browser.ts";
const BROWSER_EXTENSION = "pocket-browser";
/** The extension module with the app's session tools. */
const SESSION_TOOLS_FILE = "session-tools.ts";
/** The quick-worker extension module, rebuilt when the models team workers may use change. */
const SUBAGENTS_FILE = "subagents.ts";
/** The most models the owner may allow subagents besides their session's own. */
const MAX_SUBAGENT_MODELS = 50;

/**
 * The most conversations a tab gets live peeks for at once: the sessions on its screen, and the subagents working
 * there, each row asking for its own as the tiles do.
 */
export const MAX_PEEKS = 20;

/** How much of a failed run's reason the session list carries: it goes to every tab on each change. */
const FAILURE_TEXT = 120;
/** How much of a waiting call the session list carries (a tile's peek has more): enough to tell calls apart. */
const ASK_SUBJECT = 200;
const ASK_REASON = 200;
/** The most failed subagents a session's row names: the list goes to every tab. Dismiss deals with all of them. */
const FAILED_AGENTS = 5;

/**
 * The call a session waits on, as its row in the session list carries it (Priority's Needs you). noid: a bot's call
 * (an id starting `noid:`) asks as the bot the session is or works for; the row names it from the list's `bot` and
 * `worksFor`.
 */
type SessionAsk = {
    id: string;
    conversationId: number;
    tool: string;
    subject: string;
    reason: string;
    requestedBy?: string;
    /** When it asked (the server's clock). */
    at: number;
    /** How many calls wait in the session, its subagents' too. */
    count: number;
    /** A question Pi asks (the ask tool): answered on its card only, never allowed from the row. */
    form?: true;
};

/** A conversation's subagents document, as far as the app reads it. */
type SubagentsValue = {
    agents?: Record<string, SubagentRecord>;
    outbox?: readonly { name: string }[];
    sending?: { reports: readonly { name: string }[] };
};

type SubagentsOf = { agents: Record<string, SubagentRecord>; reporting: Set<string> };

/** One subagent as its parent's subagents bar shows it. */
export type SubagentRow = ReturnType<typeof subagentView> & ReturnType<NadiApp["subagentIdentity"]>;
type WorkerBot = { id: string; name: string };

/** One subagent on the subagents board: the subagents bar's view, the session it works in, and the call it waits on. */
export type SubagentEntry = ReturnType<typeof subagentView> & {
    id: number;
    waiting?: true;
    approval?: { tool: string; subject: string };
};

// A delegation-created profile session has the same bot identity as an owner-started one.
// Its request key stays private; only the owner’s Bots sidebar needs to distinguish them.
/** A Scratch's view: the chat it started from, when, and whether a tool may have changed things since. */
function scratchInfo(meta: SessionMeta | undefined) {
    return meta?.scratch === undefined
        ? {}
        : {
              scratch: {
                  of: meta.scratch.of,
                  // The last entry it copied: what comes after is its own.
                  upTo: meta.scratch.at,
                  at: meta.createdAt,
                  effects: meta.scratch.effects === true,
              },
          };
}

function isBotSidebarSession(meta: SessionMeta, profileId: string | undefined): boolean {
    return (meta.bot !== undefined || profileId !== undefined) && hasIndependentBotProvenance(meta);
}

/** What every session list is built from alike (`NadiApp.sessions`). */
type SessionsShared = {
    subagents: Map<string, SubagentEntry[]>;
    asksFor(user?: User): Map<string, SessionAsk>;
    reviews: ReturnType<Delegations["reviewsBySource"]>;
};

/** Where a subagent is. Waiting for an approval comes before working: it is working, held up. */
export type SubagentState = "waiting" | "working" | "failed" | "stopped" | "done";

export function subagentState(entry: SubagentEntry): SubagentState {
    if (entry.waiting === true) {
        return "waiting";
    }

    if (entry.busy) {
        return "working";
    }

    return entry.stopped === true ? "stopped" : entry.failed === true ? "failed" : "done";
}

/**
 * On the subagents board, a session's finished subagents (done, stopped, or failed and dealt with) past this many, the
 * oldest, are left out: the session list counts them, and the board says how many more there are. Those that work,
 * wait, failed with nobody dealing with it yet, or have a report on its way always show.
 */
const BOARD_FINISHED = 24;

/** How often agent files are looked at again (`Bots.syncAgentFiles`). */
const AGENT_FILES_MS = 10_000;

/** How long a read of Pi's settings serves skills and trust before it is read again. */
const SETTINGS_STALE_MS = 30_000;

/** A session's subagents as the board gets them: all but its oldest finished ones past `BOARD_FINISHED`. */
function forBoard(entries: readonly SubagentEntry[]): SubagentEntry[] {
    const finished = (entry: SubagentEntry) =>
        entry.reporting !== true &&
        (["done", "stopped"].includes(subagentState(entry)) ||
            (subagentState(entry) === "failed" && entry.dealt === true));
    const done = entries.filter(finished);

    if (done.length <= BOARD_FINISHED) {
        return [...entries];
    }

    const when = (entry: SubagentEntry) => entry.answeredAt ?? entry.askedAt ?? 0;
    const kept = new Set(done.sort((a, b) => when(b) - when(a)).slice(0, BOARD_FINISHED));

    return entries.filter((entry) => !finished(entry) || kept.has(entry));
}

/**
 * How many of a session's subagents are in each state, without the empty ones, and how many of those that failed a
 * person dealt with (`dealt`): the rest need someone. Undefined for none at all.
 */
function countSubagents(
    entries: readonly SubagentEntry[],
): (Partial<Record<SubagentState, number>> & { dealt?: number }) | undefined {
    if (entries.length === 0) {
        return undefined;
    }

    const counts: Partial<Record<SubagentState, number>> & { dealt?: number } = {};

    for (const entry of entries) {
        const state = subagentState(entry);

        counts[state] = (counts[state] ?? 0) + 1;

        if (state === "failed" && entry.dealt === true) {
            counts.dealt = (counts.dealt ?? 0) + 1;
        }
    }

    return counts;
}

/**
 * A session's failed subagents that nobody dealt with, newest first: what the list's Dismiss needs (the failure is
 * named by when it failed, as `dismissSubagent` takes it). Stopped ones did not fail, and the rest are dealt with.
 */
function failedSubagents(
    entries: readonly SubagentEntry[],
    most = FAILED_AGENTS,
): { name: string; conversationId: number; at: number }[] {
    return entries
        .filter((entry) => subagentState(entry) === "failed" && entry.dealt !== true)
        .sort((a, b) => (b.answeredAt ?? 0) - (a.answeredAt ?? 0))
        .slice(0, most)
        .map((entry) => ({
            name: entry.name,
            conversationId: Number(entry.conversationId),
            at: entry.answeredAt ?? 0,
        }));
}

export interface OpenOptions {
    dataDir: string;
    defaultCwd: string;
    supervised: boolean;
    log?: (line: string) => void;
    /** Tests register scripted providers here. */
    configureModels?: (models: ModelRuntime) => void;
    /** The clock durable work runs by, such as scheduled messages. Tests move it ahead. */
    now?: () => number;
    /** The browser to run for the Browser panel and tool; null for none. Undefined finds one on this machine. */
    browser?: string | null;
    /** The home folder, whose `.agents/skills/` every session has. Undefined is Pi's: `$HOME`. Tests use their own. */
    home?: string;
    /** Create the main bot when there is none (default true; tests that do not test bots leave it out). */
    mainBot?: boolean;
    /** An operator-only startup window for moving the main bot's original session to Host. */
    hostCutoverUntil?: string;
    /** Override the `web/` directory scanned for `webBuild` (tests only; defaults to `WEB`). */
    webDir?: string;
}

/** How long Nadi's shared computer may sit idle before it stops (NADI_COMPUTER_IDLE_MINUTES; 0 never stops it). */
function idleMinutes(): number {
    const minutes = Number(
        process.env.NADI_COMPUTER_IDLE_MINUTES ?? process.env.NOID_COMPUTER_IDLE_MINUTES ?? 15,
    );

    return minutes > 0 ? minutes : Number.POSITIVE_INFINITY;
}

/**
 * An environment other than this machine (Nadi's shared computer): which folders it runs, and the environment of each.
 * `claims` only looks at the path, so asking costs nothing.
 */
export type EnvironmentProvider = {
    claims(cwd: string): boolean;
    env(cwd: string): ExecutionEnv;
};

// Keep the computer override separate from the public service configuration.
// Opt-in suites use it to run two app instances against their own Docker fixture.
function failingEnv(cwd: string): ExecutionEnv {
    const message = "Isolated eval environment lease expired or missing";

    return new Proxy({ id: "nadi:isolated-missing", cwd } as ExecutionEnv, {
        get(target, key) {
            if (key === "exec") {
                return async () => err(new ExecutionError("spawn_error", message));
            }

            if (key === "cleanup") {
                return async () => {};
            }

            if (key === "then" || typeof key !== "string" || Object.hasOwn(target, key)) {
                return Reflect.get(target, key);
            }

            return async (path: unknown) =>
                err(
                    new FileError(
                        "permission_denied",
                        message,
                        typeof path === "string" ? path : cwd,
                    ),
                );
        },
    });
}

type NadiOpenOptions = OpenOptions & {
    /** Engine, image and lifecycle claim directory for the isolated computer. */
    computer?: ComputerOptions;
    /** Tests with a scripted provider use no live Essentials probes unless they supply a fixture. */
    essentials?: EssentialsMonitor;
    /** Internal opt-out for tests checking disabled mode; production enables group Ask and Secret cards by default. */
    allowGroupCards?: boolean;
};

export class NadiApp {
    readonly config: ConfigStore;
    /** Birth-time-pinned verification for Nadi's own `uploads/` and `worktrees/` folders. */
    readonly managedStorage: ManagedStorage;
    /** Stage 1 tombstone removal, retired bot deletion, and Stage 2 SQLite purge scheduling. */
    readonly sessionCleanup = new SessionCleanup(this);
    /** Push subscriptions and their keys; undefined until the server opened. */
    pushStore: PushStore | undefined;
    /** the owner's secrets (`extensions/secrets.ts`), stored from Secret boxes. */
    readonly secretVault: SecretVault;
    /** HTTP sign-ins the owner remembers from the Browser panel, kept in the vault. */
    readonly browserLogins: BrowserLogins;
    /** When a remembered sign-in last answered a conversation's page for a site, by `id site`. */
    readonly #autoSignIns = new Map<string, number>();
    readonly approvals = new Approvals(
        (id) => this.attribution.requesterOf(id),
        (request) => {
            if (this.sessionMeta(request.conversationId)?.program) {
                throw new Error("An observation cannot ask for approval.");
            }

            this.#checkGroupCard(request);
        },
    );
    readonly guard: LancetGuard;
    readonly mcp = new McpManager({
        harness: () => this.harness,
        registry: () => this.#registry!,
        enabled: () => this.config.extensionChoice(MCP_FILE) !== false,
        codemodeEnabled: () => this.registeredTools().some(({ tool }) => tool.name === "codemode"),
        onCatalogChanged: (tx) => this.toolPolicies.syncMcpCatalog(tx),
        toolsAllowed: (id, ctx) => this.toolPolicies.allows(id, ctx),
        approvals: this.approvals,
    });
    readonly dataDir: string;
    readonly defaultCwd: string;
    readonly supervised: boolean;
    readonly startedAt = Date.now();
    /**
     * This run of the server, which sessions tabs keep (in memory or on the device) name (`have` in `web/sessions/stream/store.js`):
     * what one kept is good for this run only. Not a hash of the code, as upstream Pi Pocket's is: entry ids start again in
     * another data folder (a throwaway copy on the same address, a restored backup), so after a restart the same ids
     * may be other entries. Sixteen hex digits.
     */
    readonly build = randomBytes(8).toString("hex");
    /** Deterministic digest of `web/` assets, refreshed on web edits and `hello()` so hot updates never report stale builds. */
    #webBuild: string;
    readonly #webDir: string;
    /** Set by the launcher over IPC; undefined when the server runs on its own. */
    access: AccessInfo | undefined;
    harness!: Harness;
    scratch!: Scratch;
    models!: ModelRuntime;
    settings!: SettingsManager;
    loader!: ExtensionLoader;
    readonly commands = new Commands(this);
    readonly titles = new Titles(this);
    /** The host's `analyzeImage`; its per-image call count belongs to the app, not to a reloadable module. */
    readonly #analyzeImage = imageAnalyzer(this);
    /** Its pause, daily counters and answer cache belong to the app, not to a reloadable module. */
    readonly localClassifier: LocalClassifier;
    readonly classifier: ReturnType<typeof createClassifier>;
    readonly extensionCommands = new ExtensionCommands(this);
    readonly linkedSessions = new LinkedSessions(this);
    readonly teamRouter = new TeamRouter(this);
    readonly collab = new Collab(this);
    readonly alerts = new Alerts(this);
    readonly providers = new Providers(this);
    readonly schedules = new Schedules(this);
    readonly goals = new Goals(this);
    readonly background: BackgroundTasks;
    readonly shell = new Shell(this);
    readonly spend = new Spend(this);
    /** Keeps the prompt cache warm while a run waits on a tool call (`cache-keeper.ts`). */
    readonly cacheKeeper = new CacheKeeper({
        log: (line) => this.#log(line),
        conversationOf: (sessionId) => this.#conversationOfSession(sessionId),
        isRunning: (conversationId) => this.#busy.has(conversationId as ConversationId),
        accountFor: (conversationId) => {
            const id = conversationId as ConversationId;

            if (this.isEvalConversation(id)) {
                return undefined;
            }

            const payer = this.spend.payer(id);

            return {
                check: () => {
                    const person = this.config.userById(payer);

                    if (
                        person === undefined ||
                        !this.#busy.has(id) ||
                        samskaraOptedOut(this, id) ||
                        samskaraNeedsRevalidation(this, id)
                    ) {
                        return false;
                    }

                    try {
                        this.spend.check(person, id);

                        return true;
                    } catch {
                        return false;
                    }
                },
                recordUsage: (message) => this.spend.recordModelUsage(id, payer, message),
            };
        },
    });
    /** Who Pi works for in each conversation, and who wrote and queued each message. */
    readonly attribution = new Attribution(this);
    /** The conversation's folder: files, the viewer, changes, and uploads. */
    readonly workspace = new Workspace(this);
    /** The conversation's stored history, as people read it. */
    readonly transcripts = new Transcripts(this);
    /** Pi's sessions from the terminal, which the owner can continue here. */
    readonly piSessions = new PiSessions(this);
    /** The session tools: what they do for the main bot and the other bots, and the follows that report to them. */
    readonly sessionTools = new SessionTools(this);
    /** The main bot's context kept small: compacted sooner than a session's, with summaries of its own (`nadi/context/compaction.ts`). */
    readonly nadiCompaction = new NadiCompaction(this);
    /** Sessions' watches of their pull requests (`watches.ts`). */
    readonly watches = new Watches(this);
    /** Standing orders on GitHub repositories: what happens there goes to the main bot or a session (`repo-watches.ts`). */
    readonly repoWatches = new RepoWatches(this);
    /** Webhooks: addresses other services post to, each a message to a session or the main bot (`hooks.ts`). */
    readonly hooks = new Hooks(this);
    /** Lessons Pi keeps across sessions, for a project or everywhere. */
    readonly memory = new Memory(this);
    /** Nadi's bots: sessions with a name, a role, a face, and a place to work. */
    readonly bots = new Bots(this);
    /** Bots messaging bots, and the main bot's management tools. */
    readonly botMail = new BotMail(this);
    /** a bot's own settings, changed from chat, and their Undo. */
    readonly botSettings = new BotSettings(this);
    readonly chatSearch = new ChatSearch(this);
    /** Each person's favorite working folders, shared by their devices. */
    readonly folderFavorites = new FolderFavorites(this);
    readonly userAttention = new UserAttention(this);
    readonly sidebarLayout = new SidebarLayout(this);
    /** Other people's drop-ins, from a reviewed index: found, installed off, read, updated, removed (`gallery.ts`). */
    readonly gallery = new Gallery(this);
    /** Theme folders: the app's look and layout, built in and the owner's (`themes.ts`). */
    readonly themes: Themes;
    /** Each conversation's browser page, which Pi and the people in the conversation share. */
    readonly browsers: BrowserEngines;
    readonly camofox: CamofoxInstall;
    readonly essentials: EssentialsMonitor | undefined;
    // In-flight scripts must keep their VM when the Codemode module is reloaded or disabled.
    readonly #codemodeSandbox = new CodemodeSandbox({ memoryLimitBytes: 256 * 1024 * 1024 });

    testProgram(home: ConversationId, id: string, body: Record<string, unknown>) {
        return simulate(this, this.#codemodeSandbox, home, id, body);
    }
    /** PowerShell on Windows, when bots use the owner's own Chrome there (NADI_BROWSER_MODE=chrome, from WSL). */
    readonly hostChrome: string | undefined;
    /** What extension modules add to the app: their routes, browser modules, and events (`extension-web.ts`). */
    readonly webs: ExtensionWebs;
    #websTimer: NodeJS.Timeout | undefined;
    /** Whose tabs the next `hello` for browser modules goes to: those who may use any of these. */
    readonly #websFor = new Set<WebAccess>();
    /** Whether everyone's tabs must hear `hello` again, for a change to the modules' commands. */
    #websAll = false;
    readonly #clients = new Set<Client>();
    readonly #rooms = new Map<ConversationId, Promise<Room>>();
    /** The chats that had a live Scratch when the session list last went out: one that ended shows it once more. */
    #scratchOrigins: ConversationId[] = [];
    readonly #envs = new Map<string, NodeExecutionEnv>();
    readonly #trialToolView = (id: ConversationId) => {
        const options = this.trialEnvOptions(id);

        return options?.bot && options.toolView;
    };
    readonly #trialStubs = createTrialStubRegistry(
        (id) => {
            const options = this.trialEnvOptions(id);

            return (
                options?.bot && {
                    harness: "bot",
                    memoryCards: options.memoryCards,
                    history: options.history,
                    recall: options.recall,
                }
            );
        },
        (id) => this.isEvalConversation(id),
        this.#trialToolView,
    );
    readonly #conversationEnvs = new Map<
        ConversationId,
        { env: ExecutionEnv; options?: ConversationEnvOptions; children?: Set<ConversationId> }
    >();
    readonly #ready = Promise.withResolvers<Harness | undefined>();
    #computerEngine!: { binary: string; hostArgs: readonly string[] };
    readonly #computerSkills = new ComputerSkills(() => this.computerSkillBinds());
    /** Extensions' environments (Nadi's shared computer): the first that claims a cwd runs its commands. */
    readonly #environments = new Set<EnvironmentProvider>();
    /**
     * Nadi's shared computer. Part of the app, not a module that can be off or reloading: a folder under its home always
     * runs there (or fails, when Docker is not there), never on this machine.
     */
    readonly computer: Computer;
    readonly computerCamofox: ComputerCamofox;
    /** Group threads: the owner and several bots in one room. */
    readonly groups: Groups;
    /** The shared computer's desktop, and the lease of its one mouse. */
    readonly desktop: Desktop;
    /** The owner's shells on the shared computer. */
    readonly terminals: Terminals;
    #stopIdleWatch: () => void = () => {};
    readonly #busy = new Set<ConversationId>();
    /** When each conversation's last run ended, since this server started: peek tiles show sessions done since a look. */
    readonly #endedAt = new Map<ConversationId, number>();
    /** what each bot last said, for its row in the list (Grok's list shows it): read once, and as its runs end. */
    readonly #lastSaid = new Map<string, string | undefined>();
    /** The chat whose hand-off created each older delegated chat, from its creating task (owner-only list nesting). */
    readonly #handedFrom = new Map<string, number>();
    readonly #lastSaidQueue: string[] = [];
    readonly #lastSaidQueued = new Set<string>();
    #lastSaidInFlight = 0;
    /** Cached routine metadata per `${homeId}:${scheduleId}` so `/api/sessions` can project subtype, empty per-run homes and recovery holds. */
    readonly #routineInfo = new Map<string, RoutineMeta | undefined>();
    /** Each Group's current internal room for a member, by room id, to its Group's name (`#groupsCommitted`). */
    #groupRooms = new Map<string, string>();
    /** Group rooms currently running an active or parked Group round (may show Group Secret cards). */
    #activeGroupRoundRooms = new Set<string>();
    /**
     * Sessions whose last run ended because the model or provider failed (not stopped by someone): the session list marks
     * them until their next run starts. Kept in `RunFailureDoc` too, so a restart reads them back (`#recoverFailure`).
     */
    readonly #failed = new Map<ConversationId, string>();
    /** Owner-only failure reason from the last script-only routine run; kept separate from model `RunFailureDoc`. */
    readonly #scriptFailed = new Map<ConversationId, string>();
    readonly #agents = new Map<ConversationId, AgentState>();

    /** The newest chat message (not activity) of each conversation, for unread dots in the session list. */
    readonly #lastChat = new Map<string, { at: number; userId: string }>();
    /** Subagent conversation → the conversation that spawned it. */
    readonly #parents = new Map<ConversationId, ConversationId>();
    /** Each conversation's subagents, and those with a report on its way to it: for the board and the session list. */
    readonly #subagents = new Map<ConversationId, SubagentsOf>();
    /** Each conversation's running background commands, for the session list and top bar. */
    readonly #background = new Map<ConversationId, number>();
    /** Nadi's own bot tools that their definitions mark read-only (`readOnlyTools`). */
    readonly #ownReadOnly = new Set<string>();
    #sessions: Record<string, SessionMeta> = {};
    /** The committed worker bindings, mirrored from `BotPoliciesDoc` for synchronous reads (`worker-context.ts`). */
    #workerBindings: WorkerBindings = {};
    #workerBots?: Map<string, WorkerBot>;
    #deleted: Record<string, RemovedSession> = {};
    #deletedIds = new Set<number>();
    #pendingProfileSessions = new Set<number>();
    #sqliteDb: { db: NodeSqliteDatabase; path: string } | undefined;
    readonly #activeUploads = new Map<
        number,
        Set<{ controller: AbortController; finished: Promise<void> }>
    >();
    #sessionsTimer: NodeJS.Timeout | undefined;
    /** how often agent files are looked at again, for the bots made from them. */
    #agentFilesTimer: NodeJS.Timeout | undefined;
    /** The extensions installed now: every conversation runs with them, except the session tools, which bots select. */
    #registry: Registry | undefined;
    #unsubscribeCommits: (() => void) | undefined;
    #unsubscribeApprovals: (() => void) | undefined;
    #unsubscribeBrowsers: (() => void) | undefined;
    #releaseLock: (() => void) | undefined;
    #openingStorage: Storage | undefined;
    #closing: Promise<void> | undefined;
    #extensionToggleQueue: Promise<void> = Promise.resolve();
    readonly #log: (line: string) => void;
    readonly #configureModels: ((models: ModelRuntime) => void) | undefined;
    readonly #home: string;
    readonly #mainBot: boolean;
    /** The clock durable work runs by. */
    readonly now: () => number;

    /** The home folder: its `.agents/` has skills and agent files. */
    get home(): string {
        return this.#home;
    }

    /** Current digest of `web/` assets, refreshed on web edits and `hello()`. */
    get webBuild(): string {
        return this.#webBuild;
    }

    refreshWebBuild(): string {
        this.#webBuild = computeWebBuild(this.#webDir);

        return this.#webBuild;
    }

    private constructor(options: NadiOpenOptions) {
        this.groups = new Groups(this, options.allowGroupCards !== false);
        this.#configureModels = options.configureModels;
        this.essentials =
            options.essentials ??
            (options.configureModels
                ? undefined
                : new EssentialsMonitor({
                      hostOptions: () => ({ shellConfig: getShellConfig() }),
                  }));
        this.#home = options.home ?? (process.env.HOME || homedir());
        this.#webDir = options.webDir ?? WEB;
        this.#webBuild = computeWebBuild(this.#webDir);
        this.#mainBot = options.mainBot ?? true;
        this.now = options.now ?? Date.now;
        this.dataDir = options.dataDir;
        this.guard = new LancetGuard(options.dataDir);
        this.localClassifier = new LocalClassifier(options.dataDir);
        this.classifier = createClassifier(this, undefined, this.localClassifier);
        this.defaultCwd = options.defaultCwd;
        this.supervised = options.supervised;
        this.config = new ConfigStore(options.dataDir);
        this.managedStorage = new ManagedStorage(options.dataDir);
        this.background = new BackgroundTasks(this);
        this.#log = options.log ?? ((line) => console.log(line));
        this.secretVault = new SecretVault(options.dataDir, (line) => this.#log(line));
        this.browserLogins = new BrowserLogins(this.secretVault);
        this.computer = this.#newComputer(options.computer);
        this.computerCamofox = new ComputerCamofox(
            this.computer,
            () => loadCamofoxSettings(join(this.dataDir, "camofox")),
            (message) => this.#log(message),
        );
        this.computer.beforeStop = (id) => this.computerCamofox.drain(id);
        this.desktop = new Desktop(this);
        this.terminals = new Terminals(this.computer);
        this.hostChrome = this.#findHostChrome();
        this.browsers = this.#newBrowsers(options);
        this.camofox = new CamofoxInstall(options.dataDir);
        this.themes = this.#newThemes(options.dataDir);
        this.webs = new ExtensionWebs({
            browserEngineChanged: (engine) => this.browsers.setEngine(engine),
            changed: (access) => this.#websChanged(access),
            deliver: (part, access, event, data, to) => {
                for (const client of this.#clients) {
                    if (
                        (to === undefined || client.user.id === to) &&
                        mayUse(client.user, access)
                    ) {
                        client.send("ext", { module: part.module, event, data });
                    }
                }
            },
            // Everyone's tabs hear the new list in `hello`: commands are for guests too, not by a browser module's access.
            commandsChanged: () => this.#websChanged("all"),
            log: (line) => this.#log(line),
            // Something about a module only the owner can mend: their tabs, as what it says can name the server's folders.
            warn: (message) => this.ownerNotice("warning", message),
        });
    }

    #newBrowsers(options: NadiOpenOptions): BrowserEngines {
        const mode = browserMode();
        const hostBrowser =
            mode === "host" ||
            (mode !== "computer" &&
                this.hostChrome === undefined &&
                !hasComputerEngine(this.#computerEngine.binary, this.#computerEngine.hostArgs));

        const persistence = this.#browserPersistence();
        const core = new Browsers({
            ...persistence,
            dataDir: options.dataDir,
            ...(options.browser === undefined ? {} : { executable: options.browser }),
            ...(hostBrowser ? { hostProfile: (id) => this.#hostBotBrowser(id) } : {}),
            // bots, and sessions on the shared computer, use one browser, a tab each, logins shared: the one on
            // the computer's desktop, or with NOID_BROWSER=chrome the owner's own Chrome. People watch and use a bot's
            // tab in the Browser panel, and the whole browser on the desktop.
            remote:
                this.hostChrome === undefined
                    ? {
                          claims: (id) => this.#onComputer(id),
                          launch: async () =>
                              Chromium.over(
                                  await this.computer.connectBrowser(),
                                  "the computer's browser",
                              ),
                          ...this.#computerBrowserUse(),
                          downloadPath: `${COMPUTER_HOME}/shared/downloads`,
                          signIns: true,
                          downloadFiles: () => this.computer.env(COMPUTER_HOME),
                          tabs: true,
                      }
                    : {
                          claims: (id) => this.#onComputer(id),
                          launch: async () =>
                              Chromium.over(connectHostChrome(this.hostChrome!), "Chrome", false),
                          tabs: true,
                      },
        });

        // An optional Host engine takes precedence over Docker auto-selection, not explicit Computer or Chrome.
        return new BrowserEngines(
            core,
            persistence,
            (id) =>
                mode !== "computer" && mode !== "chrome" && this.#hostBotBrowser(id) !== undefined,
            mode === "computer" || mode === "chrome"
                ? undefined
                : this.#computerBrowserLane(persistence),
        );
    }

    #computerBrowserLane(persistence: BrowserPersistence) {
        const engine = new CamofoxBackend({
            ...persistence,
            computer: this.computerCamofox,
            workspace: (id) => this.cwdOf(id as unknown as ConversationId),
            profile: (id) => {
                const bot = this.bots.of(id as unknown as ConversationId);
                const settings = loadCamofoxSettings(join(this.dataDir, "camofox"));

                return bot && settings.isolateBots.includes(bot.id)
                    ? `bot-${createHash("sha256").update(bot.id).digest("hex")}`
                    : "computer";
            },
        });

        return {
            engine,
            eligible: (id: number) => this.#computerBotBrowser(id),
            enabled: () => this.loader?.enabled(CAMOFOX_FILE) === true,
            available: () => this.computer.camofoxAvailable,
            prepare: () => this.computer.resolveCamofoxImage(),
            reset: () => engine.reset(),
        };
    }

    #browserPersistence(): BrowserPersistence {
        return {
            log: (line) => this.#log(line),
            load: async (id) =>
                (await this.harness.snapshot(
                    BrowserDoc,
                    id as unknown as ConversationId,
                    context,
                )) ?? undefined,
            save: (id, saved) => {
                void this.harness
                    .commit(async (tx) => {
                        const doc = await tx.doc(BrowserDoc, id as unknown as ConversationId);

                        if (saved.url !== undefined && doc.url !== saved.url) {
                            doc.url = saved.url;
                        }

                        const viewport = saved.viewport;

                        if (
                            viewport !== undefined &&
                            JSON.stringify(doc.viewport) !== JSON.stringify(viewport)
                        ) {
                            doc.viewport = { ...viewport };
                        }
                    }, context)
                    .catch((error: unknown) =>
                        this.#log(`browser page not saved: ${describe(error)}`),
                    );
            },
        };
    }

    #newThemes(dataDir: string) {
        return new Themes({
            builtIn: join(APP_ROOT, "web", "themes"),
            dataDir,
            notify: (message) => this.ownerNotice("warning", message),
            // Everyone's tabs: a theme anyone may have chosen changed, or one came or went.
            changed: () => {
                const lists = { owner: this.themes.list(true), others: this.themes.list(false) };

                for (const client of this.#clients) {
                    client.send(
                        "themes",
                        client.user.role === "owner" ? lists.owner : lists.others,
                    );
                }

                void this.#themeDefaultStillHere();
            },
            log: (line) => this.#log(line),
        });
    }

    /**
     * Browser modules came, went, or changed: the tabs of the people they are for hear which to load, once for changes
     * that come together.
     */
    #websChanged(access: readonly WebAccess[] | "all"): void {
        if (this.#closing !== undefined || this.#clients.size === 0) {
            return;
        }

        if (access === "all") {
            this.#websAll = true;
        } else {
            for (const each of access) {
                this.#websFor.add(each);
            }
        }

        if (this.#websTimer !== undefined) {
            return;
        }

        this.#websTimer = setTimeout(() => {
            const changed = [...this.#websFor];
            const all = this.#websAll;

            this.#websTimer = undefined;
            this.#websFor.clear();
            this.#websAll = false;
            this.#refreshInBackground((user) => all || changed.some((each) => mayUse(user, each)));
        }, 50);
    }

    /** Write a line to the server log. */
    log(line: string): void {
        this.#log(line);
    }

    static async open(options: NadiOpenOptions): Promise<NadiApp> {
        // Own the data directory before ConfigStore reads or writes its startup view.
        refuseDuringRestore(options.dataDir);
        mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
        const releaseLock = takeLock(join(options.dataDir, "harness.lock"));
        let app: NadiApp | undefined;

        try {
            refuseDuringRestore(options.dataDir);
            app = new NadiApp(options);
            app.#releaseLock = releaseLock;
            await app.#open(options.hostCutoverUntil);
            void app.essentials?.warmHost();
        } catch (error) {
            if (app === undefined) {
                releaseLock();
            } else {
                app.#ready.resolve(undefined);
                await app.close();
            }

            throw error;
        }

        return app;
    }

    async #open(hostCutoverUntil: string | undefined): Promise<void> {
        this.config.migrateBuiltInExtensionChoices();
        this.provideEnvironment({ claims: onComputer, env: (cwd) => this.computer.env(cwd) });
        this.#stopIdleWatch = this.computer.watchIdle();

        try {
            this.pushStore = new PushStore(this.dataDir);
        } catch (error) {
            this.#log(`Push notifications are off: ${describe(error)}`);
        }

        this.settings = SettingsManager.create(this.defaultCwd);

        try {
            configureHttp(
                this.settings.getHttpIdleTimeoutMs() || 2_147_483_647,
                this.settings.getGlobalSettings().httpProxy,
            );
        } catch (error) {
            this.#log(`HTTP setup failed, using Node defaults: ${describe(error)}`);
        }

        this.models = await ModelRuntime.create();
        // Innermost: observe the adapter payload as it is sent.
        this.cacheKeeper.installPayloadObserver(this.models);
        this.providers.modelRefresh.watch(this.models);
        this.#configureModels?.(this.models);
        stripCodexOriginator(this.models);
        installSharedPromptCache(this.models, this.#cacheEnabled);

        // Overlap claudeBinary(), modelRefresh.restore(), and extension loading: none depends on the others before #openHarness.
        const claudePromise =
            this.#configureModels === undefined ? claudeBinary() : Promise.resolve(undefined);
        const [, claude] = await Promise.all([
            this.providers.modelRefresh.restore(),
            claudePromise,
            this.#loadExtensions(),
        ]);

        if (claude !== undefined) {
            this.models.registerNativeProvider(
                claudeCliProvider(
                    claude,
                    (line) => this.#log(line),
                    undefined,
                    () => this.config.limit("claudeCodeWindow"),
                    () => {
                        this.#compaction = undefined;
                        this.refreshViews();
                        void this.#refreshClients().catch((error: unknown) =>
                            this.#refreshFailed(error),
                        );
                    },
                ).provider,
            );
            this.#log(`Claude Code models through ${claude}`);
        }

        measureModelStreams(this.models);
        installTrialBudget(this.models);
        // Outermost: it sees each real request finish, and replays it through the wrappers below.
        this.cacheKeeper.install(this.models);
        const dbPath = join(this.dataDir, "pocket.sqlite");
        const db = await openNodeSqliteDatabase(dbPath);
        let storage: Storage;

        try {
            await runStartupPurgeIfScheduled(db, dbPath, this.dataDir, this.#log, {
                managedStorage: this.managedStorage,
            });
            storage = await SqliteStorage.open(db);
        } catch (error) {
            await db.close().catch(() => undefined);

            throw error;
        }

        this.#sqliteDb = { db, path: dbPath };

        await this.#openHarness(storage);
        await this.#recoverAndResume(storage, hostCutoverUntil);
        this.#ready.resolve(this.harness);
        this.providers.modelRefresh.start();
    }

    async #loadExtensions() {
        const registry = createRegistry();

        // Eval trials select coding-tools explicitly, without the other core hooks.
        const coding = await codingTools(this.#log);
        const searchTools = createReadOnlySearchTools();

        registry.install({
            ...coding,
            tools: [...(coding.tools ?? []), ...searchTools],
            hooks: [...(coding.hooks ?? []), toolOutputHistoryHook(this)],
        });

        for (const tool of searchTools) {
            if ((tool as { annotations?: { readOnlyHint?: boolean } }).annotations?.readOnlyHint) {
                this.#ownReadOnly.add(tool.name);
            }
        }

        this.#installCoreToolHooks(registry);

        this.#installBotExtensions(registry);

        // Durable work of the app itself, whatever extension modules are on.
        registry.install(
            defineExtension({
                name: "pocket-core",
                hooks: [
                    delegationContextHook(this),
                    gateNoticeHook(this),
                    toolVisionHook(this),
                    liveDatabaseGuardHook(this),
                    requestSpeedHook(),
                ],
                tasks: [
                    this.commands.resendTask,
                    this.shell.task,
                    this.background.task,
                    this.commands.followTask,
                    this.extensionCommands.task,
                    this.teamRouter.reportTask,
                ],
            }),
        );
        this.#registry = registry;
        await this.#loadExtensionFiles(registry, this.#extensionHost());
    }

    #delegationHost() {
        const service = this.bots.delegations;

        return {
            helperOrigin: service.helperOrigin.bind(service),
            helperRoute: service.helperRoute.bind(service),
            admitDelegatedWake: service.admitDelegatedWake.bind(service),
            checkWorkConflict: service.checkWorkConflict.bind(service),
            team: this.teamRouter,
            registerQuickEngine: (
                engine: import("./extension-runtime/host.ts").QuickWorkerEngine,
            ) => this.teamRouter.registerQuickEngine(engine),
        };
    }

    #extensionHost(): NadiHost {
        return {
            guard: this.guard,
            approvals: this.approvals,
            agentDir: getAgentDir(),
            dataDir: this.dataDir,
            nadiVersion: nadiVersion(),
            modelInfo: (spec) => modelInfo(this.models, spec),
            skillPaths: () => {
                try {
                    return this.settings.getSkillPaths();
                } catch {
                    return [];
                }
            },
            ...this.#extensionSkillAccess(),
            ...this.#isolatedEnvironments(),
            agentFiles: (id) => this.#agentFilesFor(id),
            resolveModel: (spec) => resolveModel(this.models, spec, this.signInNeeded),
            completeIsolated: (request) => this.#completeIsolated(request),
            ...this.#modelToolHost(),
            canReadVisionOnHost: (id, taskId) =>
                this.toolPolicies.canReadVisionOnTurn(id, taskId, "tool"),
            isolatedModelProblem: (spec) => this.#isolatedModelProblem(spec),
            isDirectOwnerTurn: (id, taskId) => this.#isDirectOwnerTurn(id, taskId),
            isDirectOwnerModelTurn: (id, taskId) => this.isDirectOwnerModelTurn(id, taskId),
            turnCapability: (id, taskId, tool, op) => this.#turnCapability(id, taskId, tool, op),
            antigravityBudget: this.#antigravityBudget.bind(this),
            isVerifiedOwnerWork: (id, taskId) => this.isVerifiedOwnerWork(id, taskId),
            ...this.#delegationHost(),
            authorizeFeedbackTurn: (id, taskId) => this.authorizeFeedbackTurn(id, taskId),
            automation: createAutomationFacade(this),
            externalHistory: this.#extensionExternalHistory(),
            samskara: this.#extensionSamskara(),
            recentConversationEntries: async (id, limit, ctx) => {
                const page = await (
                    await this.conversation(id)
                ).entries({}, Math.min(limit, 250), undefined, ctx);

                return page.items.filter((entry) => entry.conversationId === id);
            },
            ownerEvalActor: (id, taskId) => this.#ownerEvalActor(id, taskId),
            ownerDefaultConversationId: () => this.#ownerDefaultConversationId(),
            ...this.#workerHost(),
            deferredTools: this.config.deferredTools.filter(
                (name) => name !== COMPUTER_MAINTENANCE_TOOL,
            ),
            fetchPublic: createPublicFetch(),
            notice: (level, message, target) => this.#extensionNotice(level, message, target),
            onHost: (conversationId) => this.onHost(conversationId),
            cwdOf: (conversationId) => this.cwdOf(conversationId),
            botOf: (conversationId) => this.bots.of(conversationId),
            isLinkedSession: (conversationId) =>
                this.sessionMeta(this.rootOf(conversationId))?.linkedFrom !== undefined,
            isSubagent: (conversationId) => this.parentOf(conversationId) !== undefined,
            secrets: {
                allowed: async (id, taskId) =>
                    this.parentOf(id) === undefined &&
                    (await this.isPrivateOwnerAutomationTurn(id, taskId)),
                vault: this.secretVault,
                workspaceOf: (id) => canonicalHostBotWorkspace(this, id),
                botEnvNames: () => this.config.botEnvNames,
                setBotEnvNames: (value) => this.config.setBotEnvNames(value),
                botChoices: (id) => this.#secretBotChoices(id),
                allBots: () => {
                    const active = new Set(this.bots.list().map(({ bot }) => bot.id));

                    return [
                        ...this.bots.list({ archived: true }).map(({ bot }) => ({
                            id: bot.id,
                            name: bot.name,
                            ...(active.has(bot.id) ? {} : { retired: true }),
                        })),
                        { id: PI_BOT, name: "Pi" },
                    ];
                },
                isOwner: (userId) => {
                    const user = this.config.userById(userId);

                    return user?.role === "owner" && user.sessions === undefined;
                },
            },
            toolsAllowed: (id, ctx) => this.toolPolicies.allows(id, ctx),
            deriveTools: (tx, source, child, named, omit, worker) =>
                this.toolPolicies.derive(tx, source, child, named, omit, worker),
            linkedSessions: this.linkedSessions,
            // These services belong to the app, not to the reloadable modules that use them.
            ...this.#builtInServices(),
            text: Object.freeze({ quoted, defang }),
            thinkingLevels: THINKING_LEVELS,
        };
    }

    #workerHost(): Pick<
        NadiHost,
        | "subagentModels"
        | "selfSubagent"
        | "modelProblem"
        | "requesterOf"
        | "requesterIsOwner"
        | "heldBack"
        | "onLimitsChanged"
        | "escalationRoute"
    > {
        const requesterOf = (id: ConversationId) => this.attribution.requesterOf(id);

        return {
            subagentModels: (id) =>
                id !== undefined && this.isEvalConversation(id)
                    ? [...(this.trialEnvOptions(id)?.subagentModels ?? [])]
                    : this.config.subagentModels,
            selfSubagent: (id) => this.#selfSubagentFor(id),
            modelProblem: (ref, fresh) => this.providers.problem(ref, fresh),
            requesterOf,
            requesterIsOwner: (id) => {
                const requester = requesterOf(id);

                return requester !== undefined && this.config.userById(requester)?.role === "owner";
            },
            heldBack: (id) => this.spend.heldBack(id),
            onLimitsChanged: (listener) => this.spend.onLimitsChanged(listener),
            escalationRoute: (id) => resolveEscalation(this, id),
        };
    }

    #extensionSamskara(): NadiHost["samskara"] {
        return {
            target: (id, taskId) => resolveSamskaraTarget(this, id, taskId),
            injectionAllowed: (id) => samskaraInjectionAllowed(this, id),
            previewTarget: (id) => resolveSamskaraPreviewTarget(this, id),
            toolAccess: (id, taskId, toolName) =>
                resolveSamskaraToolAccess(this, id, taskId, toolName),
            ownerEnv: () => ownerSamskaraEnv(this),
            budgetTokens: () => this.config.samskaraBudgetTokens,
            setBudgetTokens: (tokens) => this.config.setSamskaraBudgetTokens(tokens),
            cardTokenLimit: () => this.config.samskaraCardTokenLimit,
            setCardTokenLimit: (tokens) => this.config.setSamskaraCardTokenLimit(tokens),
            cutoffView: (id, taskId, ctx) => resolveSamskaraCutoffView(this, id, taskId, ctx),
            parentSnapshot: (id, ctx) => readParentSamskaraSnapshot(this, id, ctx),
            saveSnapshot: (id, snapshot, ctx) => saveSamskaraSnapshot(this, id, snapshot, ctx),
            registerReplayCheck: (check) => {
                this.#samskaraReplayCheck = check;

                return () => {
                    if (this.#samskaraReplayCheck === check) {
                        this.#samskaraReplayCheck = undefined;
                    }
                };
            },
            log: (line) => this.#log(line),
        };
    }

    readonly #cacheEnabled = (session?: string) =>
        trialSharedPromptCache(session) ?? this.config.sharedPromptCache;

    #isolatedEnvironments(): Pick<
        NadiHost,
        | "registerConversationEnv"
        | "hasConversationEnv"
        | "inheritConversationEnv"
        | "computerDocker"
        | "ownerAgentFiles"
        | "ownerFunctionModels"
        | "captureTrialRuntime"
        | "trialRuntime"
        | "installedDeferredTools"
        | "trialProfile"
        | "trialHidden"
        | "trialMedia"
        | "trialToolView"
        | "trialBotContext"
        | "trialVisionHook"
        | "ownerAgentFileTools"
        | "ownerGuardedAgentFileModel"
        | "hasExtension"
        | "mcpEval"
        | "whenReady"
        | "requestFor"
    > {
        return {
            registerConversationEnv: (id, env, opts) =>
                this.#registerConversationEnv(id, env, opts),
            hasConversationEnv: (id) => this.hasConversationEnv(id),
            inheritConversationEnv: (source, child) => this.#inheritConversationEnv(source, child),
            computerDocker: () => ({
                ...this.#computerEngine,
                image: this.computer.image,
                currentImage: () => this.computer.currentImage({ forTrial: true }),
            }),
            ownerAgentFiles: () => this.bots.agentFiles(),
            ownerFunctionModels: () => ({
                visionModel: this.config.functionModels.visionModel,
                classifyModel: this.config.functionModels.classifyModel,
                visionMode: this.config.functionModels.visionMode,
                compactionModel: this.config.functionModels.compactionModel,
                compactionThinking: this.config.functionModels.compactionThinking,
            }),
            captureTrialRuntime: (primary, slots) => captureTrialRuntime(this, primary, slots),
            installedDeferredTools: () => installedDeferredTools(this),
            trialProfile: this.toolPolicies.trialProfile.bind(this.toolPolicies),
            trialHidden: this.toolPolicies.trialHidden.bind(this.toolPolicies),
            trialMedia: async ({ visionModel, classifyModel }, includeClassifier) => ({
                vision:
                    !!visionModel &&
                    configuredFunctionModel(this, visionModel)?.input.includes("image") === true,
                classifier:
                    !!classifyModel &&
                    includeClassifier &&
                    !!(await configuredClassifier(this, classifyModel)),
            }),
            trialToolView: this.#trialToolView,
            trialRuntime: (id) => this.trialEnvOptions(id)?.runtime,
            trialBotContext: (id) => this.trialEnvOptions(id)?.bot,
            trialVisionHook: () => toolVisionHook(this),
            ownerAgentFileTools: (file) => this.toolPolicies.fileLocalTools(file.toolSelection),
            ownerGuardedAgentFileModel: (file, admit) => this.bots.agentFileStartModel(file, admit),
            hasExtension: (name) => this.#registry?.snapshot().extension(name) !== undefined,
            mcpEval: this.mcp.eval,
            whenReady: () => this.#ready.promise,
            requestFor,
        };
    }

    #isolatedModelProblem(spec: string): string | undefined {
        const ref = resolveModel(this.models, spec, this.signInNeeded);
        const model = this.models.getModel(ref.provider, ref.modelId)!;

        return isolatedOutputCapProblem(model);
    }

    async #completeIsolated(request: IsolatedCompletion): Promise<IsolatedCompletionResult> {
        const { conversationId, payerId, signal } = request;
        const ref = resolveModel(this.models, request.model, this.signInNeeded);
        const model = this.models.getModel(ref.provider, ref.modelId)!;
        const capProblem = isolatedOutputCapProblem(model);

        if (capProblem !== undefined) {
            throw new Error(capProblem);
        }

        const why = this.spend.heldBack(conversationId, payerId);

        if (why !== undefined) {
            throw new Error(why);
        }

        signal.throwIfAborted();

        const reply = await this.models.completeSimple(
            model,
            {
                systemPrompt: request.systemPrompt,
                messages: [{ role: "user", content: request.prompt, timestamp: this.now() }],
            },
            {
                reasoning: request.thinking === "off" ? undefined : request.thinking,
                maxTokens: request.maxOutputTokens,
                maxRetries: 0,
                cacheRetention: "none",
                signal,
            },
        );
        const { input, output, cacheRead, cacheWrite, totalTokens, cost } = reply.usage;
        const reported = input + output + cacheRead + cacheWrite + totalTokens + cost.total > 0;

        if (reported) {
            // The spend recorder commits in its own background context, even on provider error or Stop.
            await this.spend.recordModelUsage(conversationId, payerId, reply);
        }

        return {
            text: reply.content
                .flatMap((block) => (block.type === "text" ? [block.text] : []))
                .join(""),
            stopReason: reply.stopReason,
            ...(reply.content.some(({ type }) => type === "toolCall" || String(type) === "tool_use")
                ? { toolCallsRejected: true as const }
                : {}),
            ...(reply.errorMessage === undefined ? {} : { errorMessage: reply.errorMessage }),
            usage: reported ? { input, output, cacheRead, cacheWrite } : null,
        };
    }

    /** Who this exact live tool call or model request works for; undefined outside a live turn. */
    turnFacts(id: ConversationId, taskId: TaskId, phase?: "tool" | "generation") {
        return this.harness.commit((tx) => turnFacts(this, tx, id, taskId, phase), context);
    }

    #actsForOwner(id: ConversationId): boolean {
        return this.sessionTools.isBot(id) && this.sessionTools.actsFor(id) === ownerOf(this)?.id;
    }

    async #isDirectOwnerTurn(id: ConversationId, taskId: TaskId): Promise<boolean> {
        return (
            this.rootOf(id) === id &&
            this.#actsForOwner(id) &&
            (await this.turnFacts(id, taskId))?.written === true
        );
    }

    async isDirectOwnerModelTurn(id: ConversationId, taskId: TaskId): Promise<boolean> {
        const facts = await this.turnFacts(id, taskId);

        // Never a Codemode script, and only in the owner's own chat, on Host or Computer.
        return facts?.origin === "direct-owner" && facts.call === "model" && this.#ownerChat(id);
    }

    #modelToolHost(): Pick<
        NadiHost,
        | "analyzeImage"
        | "makeImage"
        | "classify"
        | "conversationUpload"
        | "uploadLineage"
        | "transcription"
        | "isPrivateOwnerAutomationTurn"
    > {
        return {
            analyzeImage: this.#analyzeImage,
            isPrivateOwnerAutomationTurn: (id, taskId) =>
                this.isPrivateOwnerAutomationTurn(id, taskId),
            makeImage: (request, api, ctx) => makeImage(this, request, api, ctx),
            // Built-in classifier callers only; hidden from drop-ins.
            classify: (request, signal, conversationId) =>
                this.classifier.classify(request, signal, conversationId),
            conversationUpload: (id, name) => conversationUpload(this, id, name),
            uploadLineage: (id) => this.workspace.uploadLineage(id),
            transcription: {
                transcribe: (bytes, mime, options, signal) =>
                    transcribe(this, bytes, mime, options, signal),
                test: (options, signal) => testTranscription(this, options, signal),
            },
        };
    }

    async #privateThread(tx: Tx, id: ConversationId, facts?: TurnFacts) {
        if (facts?.origin !== "owner-delegated" || facts.receipts.length !== 1) {
            return {};
        }

        const { items } = await tx.doc(DelegationsDoc);
        const receipt = items[facts.receipts[0]!];

        if (!receipt || receipt.group || receipt.route.target !== id) {
            return {};
        }

        return {
            ownerId: receipt.owner,
            key: { requesterChat: receipt.source, requesterBot: receipt.sender?.id },
            legacyReceipts: Object.keys(items).filter((key) => sameThread(receipt, items[key]!)),
        };
    }

    async #turnCapability(id: ConversationId, taskId: TaskId, tool: string, op: string) {
        const live = await this.harness.commit(async (tx) => {
            const facts = await turnFacts(this, tx, id, taskId);
            const { reasons } = decideCapability({ turn: { facts } }, tool, op);
            const group =
                tool === "antigravity" && facts?.origin === "owner-group" && !reasons.length
                    ? await this.groups.hostLaunchOrigin(tx, id, facts.requestIds, op)
                    : undefined;

            return {
                facts,
                reason: reasons[0],
                group,
                thread: await this.#privateThread(tx, id, facts),
            };
        }, context);

        if (live.reason !== undefined) {
            return { allowed: false, reason: live.reason };
        }

        if (tool !== "antigravity") {
            return { allowed: true };
        }

        const { facts, group } = live;
        const bot = this.bots.toolOrigin(id);
        const execution = group === undefined ? id : bot?.groupAnchor;
        const scope: AntigravityScope | undefined =
            group ??
            (facts?.origin === "owner-delegated" && facts.receipts.length === 1
                ? { kind: "delegated", receipt: facts.receipts[0]!, source: id, ...live.thread.key }
                : undefined);

        if (
            execution === undefined ||
            !this.#ownerHostChat(id) ||
            !this.#ownerHostChat(execution) ||
            (facts?.origin !== "direct-owner" && (scope === undefined || bot?.bot?.kind !== "host"))
        ) {
            return {
                allowed: false,
                reason: "Antigravity runs only in a Host session with private owner placement and one verified work origin.",
            };
        }

        if (group !== undefined && bot?.bot?.main && !(await this.canDevelopOnHost(id, taskId))) {
            return { allowed: false, reason: "Enable Host development for the main bot first." };
        }

        return {
            allowed: true,
            antigravity: {
                ownerId: live.thread.ownerId,
                legacyReceipts: live.thread.legacyReceipts,
                execution,
                botId: bot?.bot?.id,
                profileId:
                    scope?.kind === "delegated" &&
                    bot?.bot?.file &&
                    !bot.bot.fileClaimReleased &&
                    !bot.bot.fileGone
                        ? basename(bot.bot.file, ".md")
                        : undefined,
                scope,
                ...this.#antigravityDelegation(scope, facts, bot?.bot?.name),
            },
        };
    }

    #antigravityDelegation(
        scope: AntigravityScope | undefined,
        facts: TurnFacts | undefined,
        bot?: string,
    ) {
        if (scope?.kind !== "delegated") {
            return {};
        }

        const chat = facts?.ownerRoot;

        return {
            mainRoot: facts?.mainRoot,
            approvalRoute: chat !== undefined && bot !== undefined ? { chat, bot } : undefined,
        };
    }

    async #antigravityBudget(
        turn: import("./extension-runtime/host.ts").AntigravityTurn,
        key: string,
        max: number,
        checkOnly = false,
    ) {
        const root = turn.mainRoot;
        const owner = ownerOf(this);

        if (!root || !owner || turn.scope?.kind !== "delegated") {
            throw new HttpError(
                403,
                "Autonomous Antigravity requires a verified brief from the main bot.",
            );
        }

        await this.harness.commit(async (tx) => {
            const doc = await tx.doc(BackgroundDoc, root.source);

            this.spend.check(owner, root.source);
            this.spend.check(owner, turn.execution);

            const input = String(root.input);
            const calls = doc.antigravityBudget?.[input] ?? [];

            if (calls.includes(key)) {
                return;
            }

            if (calls.length >= max) {
                throw new HttpError(
                    409,
                    `Autonomous Antigravity reached its limit of ${max} actions for this owner request.`,
                );
            }

            if (!checkOnly) {
                (doc.antigravityBudget ??= {})[input] = [...calls, key];
            }
        }, context);
    }

    async isVerifiedOwnerWork(id: ConversationId, taskId: TaskId): Promise<boolean> {
        const origin = (await this.turnFacts(id, taskId))?.origin;

        return origin === "direct-owner" || origin === "owner-delegated";
    }

    #ownerHostChat(id: ConversationId): boolean {
        return this.onHost(id) && this.#ownerChat(id);
    }

    #ownerChat(id: ConversationId): boolean {
        return (
            this.rootOf(id) === id &&
            this.sessionMeta(id)?.linkedFrom === undefined &&
            (!this.sessionTools.isBot(id) || this.#actsForOwner(id))
        );
    }

    #extensionExternalHistory(): NadiHost["externalHistory"] {
        const requireBot = (botId: string) => {
            if (!this.bots.list({ archived: true }).some(({ bot }) => bot.id === botId)) {
                throw new HttpError(404, "Unknown bot");
            }
        };

        return {
            botForTurn: (id, taskId) => this.externalHistoryBotForTurn(id, taskId),
            settings: () => this.config.externalHistory,
            grants: (botId) => {
                requireBot(botId);

                return botGrants(this.config.externalHistory, botId);
            },
            grant: (botId, entries) => {
                requireBot(botId);

                return grantSourcesVerified(this.config, botId, entries);
            },
        };
    }

    async authorizeFeedbackTurn(
        id: ConversationId,
        taskId: TaskId,
        phase: "tool" | "generation" = "tool",
    ): Promise<boolean> {
        const facts = this.rootOf(id) === id ? await this.turnFacts(id, taskId, phase) : undefined;

        return (
            (facts?.written === true && facts.unshared) ||
            (facts?.automation === true && this.sessionTools.isBot(id))
        );
    }

    async externalHistoryBotForTurn(
        id: ConversationId,
        taskId: TaskId,
        phase: "tool" | "generation" = "tool",
    ): Promise<string | undefined> {
        if (
            this.rootOf(id) !== id ||
            !(await this.isPrivateOwnerAutomationTurn(id, taskId, phase))
        ) {
            return undefined;
        }

        return this.#ownBotChat(id);
    }

    samskaraTurnEligibility(
        id: ConversationId,
        taskId: TaskId,
        phase: "tool" | "generation",
        ctx: Context = context,
    ) {
        return samskaraTurnEligibility(this, id, taskId, phase, ctx);
    }

    /**
     * The bot whose own chat `id` is, when this call runs in a turn the owner wrote there in private and the bot has
     * Session history now: who may read other chats' history (`session_read` history modes).
     */
    async historyCaller(id: ConversationId, taskId: TaskId): Promise<string | undefined> {
        const facts = this.rootOf(id) === id ? await this.turnFacts(id, taskId) : undefined;

        if (
            facts?.automation !== true ||
            facts.origin !== "direct-owner" ||
            !facts.written ||
            this.sessionMeta(id)?.program !== undefined ||
            this.isEvalConversation(id) ||
            !this.toolPolicies.historyRoot(id) ||
            !(await this.toolPolicies.historyGrants(id, context)).history
        ) {
            return undefined;
        }

        return this.#ownBotChat(id);
    }

    #ownBotChat(id: ConversationId): string | undefined {
        const meta = this.sessionMeta(id);

        if (
            !meta ||
            (meta.forkedFrom && meta.forkedFrom.ownerBot === undefined) ||
            meta.linkedFrom ||
            meta.botStartedFrom ||
            meta.fromPi ||
            this.config.hasSessionInvite(String(id), this.now())
        ) {
            return undefined;
        }

        return this.bots.of(id)?.id;
    }

    hasLiveHostDevelopment(id: ConversationId): boolean {
        return liveHostDevelopment(this, id);
    }

    async canRunComputerMaintenance(id: ConversationId, taskId: TaskId): Promise<boolean> {
        const facts = this.rootOf(id) === id ? await this.turnFacts(id, taskId) : undefined;
        const own = `u:${ownerOf(this)?.id}:host-owner:`;

        return (
            facts?.written === true &&
            facts.unshared &&
            facts.requestIds.every((requestId) => requestId.startsWith(own)) &&
            liveHostDevelopment(this, id)
        );
    }

    hasHostDevelopmentGrant(id: ConversationId): boolean {
        const origin = this.bots.toolOrigin(id);

        if (origin?.bot?.main === true && (origin.fresh ?? origin.forkAnchor)) {
            return this.#freshOmHostAccess(
                id,
                origin.forkAnchor ?? this.ownerOpenedOmAnchor(origin.id),
                origin.forkAnchor !== undefined ? id : origin.id,
            );
        }

        if (origin?.bot?.setupPlacement === undefined) {
            return this.#operatorHostDevelopment(id, origin);
        }

        const main = this.sessionTools.mainBotSession();

        return main !== undefined && this.onHost(id) && setupHostDevelopment(this, main);
    }

    async canDevelopOnHost(
        id: ConversationId,
        taskId: TaskId,
        phase: "tool" | "generation" = "tool",
    ): Promise<boolean> {
        if (!(await this.isPrivateOwnerAutomationTurn(id, taskId, phase))) {
            return false;
        }

        // Resolve the live grant after validating the turn, so revocation during that check wins.
        return this.hasHostDevelopmentGrant(id);
    }

    #operatorHostDevelopment(id: ConversationId, origin: ReturnType<Bots["toolOrigin"]>): boolean {
        const anchor = origin?.groupAnchor ?? origin?.id;

        return (
            liveHostDevelopment(this, id) ||
            (anchor !== undefined &&
                anchor !== id &&
                origin?.bot?.main === true &&
                origin.bot.kind === "host" &&
                this.onHost(id) &&
                liveHostDevelopment(this, anchor))
        );
    }

    /** The original Om session for a verified owner-opened fresh Om chat, never for derived work. */
    ownerOpenedOmAnchor(id: ConversationId): ConversationId | undefined {
        const owner = ownerOf(this);
        const meta = this.sessionMeta(id);
        const fresh = ownerProfileStart(meta);

        if (
            owner === undefined ||
            owner.sessions !== undefined ||
            fresh === undefined ||
            meta?.createdBy !== owner.id ||
            this.rootOf(id) !== id ||
            this.bots.of(id)?.main !== true
        ) {
            return undefined;
        }

        return fresh.anchor as ConversationId;
    }

    #freshOmHostAccess(
        id: ConversationId,
        anchor = this.ownerOpenedOmAnchor(id),
        originId = id,
    ): boolean {
        const owner = ownerOf(this);

        if (
            owner === undefined ||
            anchor === undefined ||
            !this.onHost(id) ||
            owner.sessions !== undefined ||
            !this.isOwnerPrivateSession(owner, id) ||
            (originId !== id && !this.isOwnerPrivateSession(owner, originId)) ||
            !this.isOwnerPrivateSession(owner, anchor)
        ) {
            return false;
        }

        return this.sessionMeta(anchor)?.bot?.setupPlacement === undefined
            ? liveHostDevelopment(this, anchor)
            : setupHostDevelopment(this, anchor);
    }

    ownerForkAllowsTool(id: ConversationId, name: string): boolean {
        const owner = ownerOf(this);

        return (
            owner !== undefined &&
            owner.sessions === undefined &&
            ownerForkStillPrivate(this, id, owner) &&
            (!name.startsWith("samsk_") || !samskaraOptedOut(this, id))
        );
    }

    /**
     * Private owner turn check used by `automation-tools.ts` for `gate`, `routine`, and `webhook` tools.
     * Allows direct owner messages, delegations, bot-mail, requested-result wakes, owner group chats,
     * routines, and owner subagents; blocks external webhooks and watches, guests/shared sessions, eval trials, and work
     * a Group handed to another chat.
     */
    async isPrivateOwnerAutomationTurn(
        id: ConversationId,
        taskId: TaskId,
        phase: "tool" | "generation" = "tool",
    ): Promise<boolean> {
        return (await this.turnFacts(id, taskId, phase))?.automation === true;
    }

    /** The same, or a Group's hand-off: for a bot's own subagents and vision, which give it no private source. */
    async isPrivateWorkTurn(
        id: ConversationId,
        taskId: TaskId,
        phase: "tool" | "generation" = "tool",
    ): Promise<boolean> {
        const facts = await this.turnFacts(id, taskId, phase);

        return facts?.automation === true || facts?.groupWork === true;
    }

    /** Group cards are enabled by default; when explicitly disabled or unbound, refuse before starting a wait. */
    #checkGroupCard(request: ApprovalRequest): void {
        const { conversationId: id, tool } = request;
        const root = this.rootOf(id);
        const binding = this.sessionMeta(root)?.groupRoom;

        if (
            binding === undefined ||
            (this.groups.cardsEnabled &&
                id === root &&
                isGroupCard(request, binding.botId) &&
                (tool !== "request_secret" || this.#activeGroupRoundRooms.has(String(root))))
        ) {
            return;
        }

        if (request.hostLaunch) {
            throw new Error("Host launch cards are not available in this Group.");
        }

        if (tool === "ask") {
            throw new Error(
                "Ask cards are not available in groups. Ask the owner in your group reply instead.",
            );
        }

        if (tool === "request_secret") {
            throw new Error(
                "Secret cards are not available in groups. In your group reply, ask the owner to set up the secret in a private chat. Never ask them to share its value in the group.",
            );
        }

        if (tool === "request_capability" || tool === "bot_create") {
            throw new Error("Owner approval cards are not available in this Group right now.");
        }
    }

    async #ownerEvalActor(id: ConversationId, taskId: TaskId): Promise<string | undefined> {
        const owner = ownerOf(this);

        if (
            owner === undefined ||
            owner.sessions !== undefined ||
            this.rootOf(id) !== id ||
            !this.sessionTools.isBot(id) ||
            this.sessionTools.actsFor(id) !== owner.id
        ) {
            return undefined;
        }

        return (await this.isPrivateOwnerAutomationTurn(id, taskId)) ? owner.id : undefined;
    }

    #ownerDefaultConversationId(): ConversationId | undefined {
        const main = this.sessionTools.mainBotSession();
        const owner = ownerOf(this);

        if (owner === undefined || owner.sessions !== undefined) {
            return undefined;
        }

        if (main !== undefined && this.canSee(owner, main)) {
            return main;
        }

        const first = Object.entries(this.#sessions).find(
            ([id, meta]) =>
                meta.createdBy === owner.id && this.canSee(owner, Number(id) as ConversationId),
        );

        return first === undefined ? undefined : (Number(first[0]) as ConversationId);
    }

    async #loadExtensionFiles(registry: Registry, host: NadiHost) {
        const dropIn = join(this.dataDir, "extensions");

        try {
            prepareDropInFolder(dropIn, join(APP_ROOT, "node_modules"));
        } catch (error) {
            this.#log(`Drop-in extensions cannot import Nadi's packages: ${describe(error)}`);
        }

        try {
            linkTypes(dropIn, join(APP_ROOT, "types", "nadi.d.ts"));
        } catch (error) {
            this.#log(`Could not prepare the drop-in API types: ${describe(error)}`);
        }

        this.loader = new ExtensionLoader(
            registry,
            host,
            { builtIn: join(APP_ROOT, "src", "server", "extensions"), dropIn },
            (file) => this.config.extensionChoice(file),
            // What a module's load says can name the server's folders, or quote a provider: the owner's to read.
            {
                webs: this.webs,
                notify: (level, message) => this.ownerNotice(level, message),
                persistChoices: (updates) => this.config.setExtensionsEnabled(updates),
            },
        );
        await this.themes.load().catch((error: unknown) => {
            this.#log(`Themes could not be read: ${describe(error)}`);
        });
        // A gallery update the server stopped in the middle of goes back first, so no extension loads half of one, and
        // a theme it had out of its folder is back before the owner's default is checked.
        await this.gallery.recover().catch((error: unknown) => {
            this.#log(`The extension gallery could not check its updates: ${describe(error)}`);
        });
        await this.#themeDefaultStillHere();
        this.#recoverCamofox();
        await this.loader.loadAll();
    }

    async #openHarness(storage: Storage) {
        this.#openingStorage = storage;
        this.scratch = new Scratch(this, storage);
        this.harness = await Harness.open(
            storage,
            {
                models: this.models,
                // Tools without output limits of their own get the owner's (`output-limits.ts`).
                registry: withOutputLimits(
                    withNormalizedArguments(
                        withEffectCheck(
                            withImageModel(
                                this.#registry!,
                                () => this.config.functionModels.imageModel !== undefined,
                            ),
                            (tool, api, ctx, args) =>
                                this.toolPolicies.atEffect(tool, api, ctx, args),
                        ),
                    ),
                    () => ({
                        maxBytes: this.config.limit("toolOutputMaxBytes"),
                        maxLines: this.config.limit("toolOutputMaxLines"),
                    }),
                ),
                settings: this.#harnessSettings(),
                now: this.now,
                env: async ({ conversationId, cwd }, ctx) =>
                    this.#envForConversation(
                        conversationId,
                        cwd,
                        await automatedWake(this, conversationId, ctx),
                    ),
                conversationCreated: async (tx, conversation) => {
                    // Every conversation gets the app's documents up front, so views can read them from the start.
                    await tx.doc(AuthorsDoc, conversation.id);
                    await tx.doc(ArtifactsDoc, conversation.id);
                    await tx.doc(SubagentsDoc, conversation.id);
                    await this.toolPolicies.initChatSearch(tx, conversation.id);
                },
                onReport: (report) => this.notice("warning", describe(report.error)),
            },
            context,
        );

        this.#openingStorage = undefined;
        await this.mcp.syncExtensions();
    }

    /** The guard's and the local classifier's models load in the background, when they are on. */
    #warmClassifiers(): void {
        if (this.guardOn()) {
            void this.guard.warm().catch(() => {});
        }

        if (
            this.config.functionModels.localClassifierEnabled === true &&
            this.localClassifier.isReady()
        ) {
            void this.localClassifier.warm().catch(() => {});
        }
    }

    async #recoverAndResume(storage: Storage, hostCutoverUntil: string | undefined) {
        const conversations = await this.#recover(storage);

        this.#policiesCommitted(await this.harness.snapshot(BotPoliciesDoc, context));

        await this.spend.load(conversations);

        // An observer that throws is detached for good: one commit's error must not stop the app hearing of the rest.
        const commits = this.harness.observeCommits({
            advance: (publication) => {
                try {
                    this.#applyPublication(publication);
                } catch (error) {
                    this.notice("warning", describe(error));
                }
            },
            end: () => {},
        });

        this.#unsubscribeCommits = () => commits.detach();
        this.#unsubscribeApprovals = this.approvals.subscribe((id) => {
            void this.#rooms.get(id)?.then(
                (room) => room.schedule(),
                () => {},
            );
            const root = this.rootOf(id);

            // A subagent's call waits on its session's peek tile too.
            if (root !== id) {
                void this.#rooms.get(root)?.then(
                    (room) => room.schedulePeek(),
                    () => {},
                );
            }

            // A Group room's subagents too: the Group's lineage shows whether each still works.
            const groupRoom = this.sessionMeta(root)?.groupRoom;

            if (groupRoom !== undefined) {
                this.groups.notifyChanged(groupRoom.groupId);
            }

            this.#scheduleSessions();
            this.alerts.announceApprovals();
        });
        // A browser page's address, title, and loading go to the tabs watching its conversation, as they change.
        this.#unsubscribeBrowsers = this.browsers.subscribe((id, state) => {
            const conversationId = id as unknown as ConversationId;

            if (state.auth !== undefined && !state.auth.failed) {
                this.#signInFromVault(conversationId, state.auth);
            }

            void this.#rooms.get(conversationId)?.then(
                (room) => {
                    for (const client of room.clients) {
                        client.send("browser", this.#browserEvent(conversationId, state));
                    }
                },
                () => {},
            );
        });

        this.#warmClassifiers();
        await this.toolPolicies.restoreToolSelections(this.#agents);

        const existingOm = this.sessionTools.mainBotSession();
        const om = existingOm === undefined ? undefined : this.sessionMeta(existingOm);
        const usesSetup =
            om?.omPlacementRequest !== undefined || om?.bot?.setupPlacement !== undefined;
        const quietUntil =
            hostCutoverUntil === undefined || usesSetup
                ? undefined
                : await cutoverMainBotToHost(this, hostCutoverUntil);

        // The main bot is there from the first open. Its Computer folder is made when it first works.
        if (this.#mainBot) {
            const id = await this.bots.ensureMainBot();

            await applyPendingOmPlacement(this, id);
        }

        // Bots made before their tools existed get them (a no-op for the rest).
        await this.bots.ensureTools();
        await this.toolPolicies.resyncDeclarations();

        // a bot for each agent file, kept up with the files while the server runs.
        if (this.#mainBot) {
            await this.#syncAgentFiles();
            this.#agentFilesTimer = setInterval(() => void this.#syncAgentFiles(), AGENT_FILES_MS);
            this.#agentFilesTimer.unref();
        }

        await this.#restoreBackground(storage, conversations);
        void this.#readHandedFrom();

        if (quietUntil !== undefined) {
            await checkHostCutoverWindow(this, quietUntil);
        }

        await this.sessionCleanup.resume();
        this.schedules.startArchiving();

        // What a previous process had answered but not posted.
        for (const [id, { groupRoom }] of Object.entries(this.#sessions)) {
            if (groupRoom !== undefined) {
                await this.#lateGroupReplies(Number(id) as unknown as ConversationId);
            }
        }

        this.bots.delegations.resumeStops();
        // Work a previous process left unfinished continues now.
        this.harness.resume();
    }

    async #restoreBackground(storage: Storage, conversations: ConversationId[]) {
        await this.desktop.restore();
        await this.titles.recover(storage, conversations);
        await this.teamRouter.reconcileOnStartup();
        this.background.startSweeping();
    }

    /**
     * What this process keeps in memory about every conversation, read back from storage at startup: which are busy,
     * their agents, chat, subagents, and who Pi works for in each. Authors a crash kept out of the authors documents are
     * written back, in one commit. Returns every conversation's id.
     */
    async #recover(storage: Storage): Promise<ConversationId[]> {
        const [sessionsDoc, deletedDoc, groupsDoc, delegationsDoc] = await Promise.all([
            this.harness.snapshot(SessionsDoc, context),
            this.harness.snapshot(DeletedDoc, context),
            this.harness.snapshot(GroupsDoc, context),
            this.harness.snapshot(DelegationsDoc, context),
        ]);

        this.#catalogueCommitted(sessionsDoc, false);
        this.#deletedCommitted(deletedDoc);
        this.#groupsCommitted(groupsDoc);
        this.bots.delegations.committed(delegationsDoc);
        const conversations: ConversationId[] = [];
        const unrecorded = new Map<ConversationId, Missing[]>();
        const RECOVER_BATCH = 16;
        let cursor: Cursor | undefined;

        do {
            const page = await this.harness.commit(
                (tx) => tx.scanConversations({}, 256, cursor),
                context,
            );

            for (const { id } of page.items) {
                conversations.push(id);
            }

            for (let start = 0; start < page.items.length; start += RECOVER_BATCH) {
                const slice = page.items.slice(start, start + RECOVER_BATCH);

                await Promise.all(
                    slice.map(async ({ id }) => {
                        const [
                            live,
                            agent,
                            chat,
                            schedule,
                            authors,
                            subagents,
                            background,
                            turnGrants,
                        ] = await Promise.all([
                            this.harness.snapshot(LiveDoc, id, context),
                            this.harness.snapshot(AgentDoc, id, context),
                            this.harness.snapshot(ChatDoc, id, context),
                            this.harness.snapshot(ScheduleDoc, id, context),
                            this.harness.snapshot(AuthorsDoc, id, context),
                            this.harness.snapshot(SubagentsDoc, id, context),
                            this.harness.snapshot(BackgroundDoc, id, context),
                            this.harness.snapshot(TurnGrantsDoc, id, context),
                        ]);

                        if (live?.run !== undefined) {
                            this.#busy.add(id);
                        }

                        const liveTurnKey =
                            live?.run?.inputs[0] === undefined
                                ? undefined
                                : String(live.run.inputs[0]);

                        await this.toolPolicies.reconcileRecoveredGrants(
                            id,
                            liveTurnKey,
                            turnGrants,
                        );

                        if (agent !== undefined) {
                            this.#agents.set(id, agent as AgentState);
                        }

                        this.#noteChat(id, chat?.messages);
                        const scheduleItems = schedule?.items ?? {};

                        this.spend.noteSchedules(id, scheduleItems);
                        this.#noteRoutineKinds(id, scheduleItems);
                        this.#noteSubagents(id, subagents);
                        this.#noteBackground(id, background);

                        const [, missing] = await Promise.all([
                            this.#sessions[String(id)] !== undefined
                                ? this.#recoverFailure(storage, id, live?.run !== undefined)
                                : Promise.resolve(),
                            this.attribution.recover(storage, id, authors),
                        ]);

                        if (missing.length > 0) {
                            unrecorded.set(id, missing);
                        }
                    }),
                );
            }

            cursor = page.next;
        } while (cursor !== undefined);

        await this.attribution.repair(unrecorded);

        return conversations;
    }

    /**
     * A session's failed run after a restart: its line, and when it failed, so the list shows it as before and a browser
     * that has not seen it yet still finds it in Needs you. The line is written after the run's own commit, so a crash in
     * between can leave it missing or stale: only a session whose newest run input gave up keeps it, and a run still
     * going clears it (pi-pocket e55e001d, b704f214).
     */
    async #recoverFailure(storage: Storage, id: ConversationId, running: boolean): Promise<void> {
        const stored = await this.harness.snapshot(RunFailureDoc, id, context);

        if (stored?.text === undefined) {
            return;
        }

        let record: SubmissionRecord | undefined;
        let cursor: Cursor | undefined;

        if (!running) {
            do {
                const page = await storage.scanSubmissions(
                    { conversationId: id, order: "descending" },
                    64,
                    cursor,
                    context,
                );

                // A queued input, or one withdrawn from the queue, never joined a run; one a run gave up on may have no
                // entry of its own.
                record = page.items.find(
                    (each) =>
                        each.type === "input" &&
                        (each.entry !== undefined ||
                            (each.status === "unanswered" && FAILED_RUN.has(each.reason))),
                );
                cursor = record === undefined ? page.next : undefined;
            } while (cursor !== undefined);
        }

        const lastEndedAt = this.#sessions[String(id)]?.lastEndedAt;
        const superseded =
            lastEndedAt !== undefined && stored.at !== undefined && lastEndedAt > stored.at;

        if (!superseded && record?.status === "unanswered" && FAILED_RUN.has(record.reason)) {
            this.#failed.set(id, stored.text);
            this.#endedAt.set(id, Math.max(stored.at ?? Date.now(), lastEndedAt ?? 0));
        } else {
            this.#storeRunFailure(id, undefined);
        }
    }

    /** Keep or clear a session's failure line, so the next process still knows. A commit listener may not commit. */
    #storeRunFailure(id: ConversationId, failure: { text: string; at: number } | undefined): void {
        setImmediate(() => {
            this.harness
                .commit(async (tx) => {
                    const doc = await tx.doc(RunFailureDoc, id);

                    if (failure === undefined) {
                        delete doc.text;
                        delete doc.at;
                    } else {
                        doc.text = failure.text;
                        doc.at = failure.at;
                    }
                }, context)
                .catch((error: unknown) => this.log(`run failure not kept: ${describe(error)}`));
        });
    }

    #modelRunFailed(conversationId: ConversationId, detail: unknown): void {
        this.providers.runFailed(detail);
        const provider = this.#agents.get(conversationId)?.model?.provider;

        if (provider !== undefined && explicitModelMissing(detail)) {
            this.providers.modelRefresh.refreshEndpoints(provider);
        }
    }

    #submissionCommitted(record: SubmissionRecord) {
        this.attribution.submissionCommitted(record);
        this.schedules.settled(record);
        this.hooks.settled(record);
        this.titles.settled(record);
    }

    /**
     * A cache warm pays its captured person in the same commit as its usage, in either document order. A commit with
     * both documents has paid every usage change in it (the result). Normal spend counts never change UsageDoc. A
     * schedule's task is learned here too: spend finds the routine a run belongs to by it.
     */
    #spendDocumentsCommitted(publication: CommitPublication): boolean {
        let paid = false;

        for (const change of publication.changes) {
            if (change.type !== "document" || change.kind !== "change") {
                continue;
            }

            if (change.record.kind === SpendDoc.definition.kind) {
                this.spend.countedChanged(change.value as { people: Record<string, number> });
                paid = true;
            } else if (
                change.record.kind === ScheduleDoc.definition.kind &&
                change.conversationId !== undefined
            ) {
                const items = (change.value as { items: Record<string, Schedule> }).items;

                this.spend.noteSchedules(change.conversationId, items);
                this.#noteRoutineKinds(change.conversationId, items);
                this.#invalidateRoutineList(change.conversationId);
            }
        }

        return paid;
    }

    #broadcastRoutinesChanged(): void {
        for (const { user, send } of this.#clients) {
            if (user.role === "owner" && user.sessions === undefined) {
                send("routines-changed", {});
            }
        }
    }

    #invalidateRoutineList(id: ConversationId): void {
        const meta = this.#sessions[String(id)];

        if (meta === undefined || meta.routineRun !== undefined) {
            return;
        }

        this.#broadcastRoutinesChanged();
    }

    /** Every commit, as Pi Durable publishes it: what the app keeps in memory follows it, and so do the open views. */
    #committed(publication: CommitPublication): void {
        let sessionsChanged = false;
        // One time for the commit: a failed run's end and its stored failure must agree, or a restart moves the row.
        const now = Date.now();

        // How each run in this commit stopped, read before the live document ends it: both land here, in either order.
        const endedNow = new Map<ConversationId, { failure?: string } | "aborted">();

        for (const change of publication.changes) {
            if (change.type !== "submission" || change.value.status !== "unanswered") {
                continue;
            }

            if (FAILED_RUN.has(change.value.reason)) {
                endedNow.set(change.value.conversationId, {
                    failure: cutWhole(
                        whyUnanswered(change.value.reason, change.value.detail),
                        FAILURE_TEXT,
                    ),
                });
            } else if (change.value.reason === "aborted") {
                endedNow.set(change.value.conversationId, "aborted");
            }
        }

        const alreadyPaid = this.#spendDocumentsCommitted(publication);

        // Usage in a commit is from the work that was going on before it: it is counted before a message the same
        // commit places changes whom Pi works for.
        for (const change of publication.changes) {
            if (
                change.type === "document" &&
                change.record.kind === UsageDoc.definition.kind &&
                change.conversationId !== undefined
            ) {
                this.spend.usageChanged(
                    change.conversationId,
                    change.kind === "change" ? (change.value as UsageState) : null,
                    alreadyPaid,
                );

                // A team's top session with a limit shows the team's spend: it follows a linked session's too.
                for (const top of this.spend.teamsToRefresh(change.conversationId)) {
                    void this.#rooms.get(top)?.then(
                        (room) => room.schedule(),
                        () => {},
                    );
                }
            }
        }

        for (const change of publication.changes) {
            if (change.type === "document") {
                if (this.#documentCommitted(change, endedNow, now)) {
                    sessionsChanged = true;
                }
            } else if (change.type === "submission") {
                this.#submissionCommitted(change.value);

                // A run that failed because its provider's sign-in could not be renewed marks that provider; one that
                // was answered shows its provider works, and a mark it had (signed in again in Pi's terminal app, say)
                // is asked again.
                if (change.value.status === "unanswered" && change.value.reason === "model_error") {
                    this.#modelRunFailed(change.value.conversationId, change.value.detail);
                } else if (change.value.status === "done") {
                    const provider = this.#agents.get(change.value.conversationId)?.model?.provider;

                    if (provider !== undefined) {
                        this.providers.runAnswered(provider);
                    }
                }

                // Its run failed: the commit that settles it ends the run too, so the list hears of both at once.
                if (
                    change.value.status === "unanswered" &&
                    FAILED_RUN.has(change.value.reason) &&
                    this.#sessions[String(change.value.conversationId)] !== undefined &&
                    !this.#failed.has(change.value.conversationId)
                ) {
                    const text = cutWhole(
                        whyUnanswered(change.value.reason, change.value.detail),
                        FAILURE_TEXT,
                    );

                    this.#failed.set(change.value.conversationId, text);
                    this.#storeRunFailure(change.value.conversationId, { text, at: now });
                    sessionsChanged = true;
                }
            }
        }

        if (sessionsChanged) {
            this.#pruneWatches();
            this.#scheduleSessions();
        }
    }

    /**
     * Pi started work in session `id` at `at`: it moves up the list, as a message sent there does, whatever started it
     * (a scheduled message, a subagent's report, a message sent again after a restart). One moved up since `at` (a
     * message through `Commands.submit` moves it too) is left as it is. A commit listener may not commit, so this commits
     * after it.
     */
    #movedUp(
        id: ConversationId,
        at: number,
        options?: { bumpUpdated?: boolean; recordEnded?: boolean },
    ): void {
        const bumpUpdated = options?.bumpUpdated ?? true;
        const recordEnded = options?.recordEnded ?? false;

        setImmediate(() => {
            this.harness
                .commit(async (tx) => {
                    const meta = (await tx.doc(SessionsDoc)).items[String(id)];

                    if (meta === undefined) {
                        return;
                    }

                    if (bumpUpdated && meta.updatedAt < at) {
                        meta.updatedAt = Date.now();
                    }

                    if (recordEnded && (meta.lastEndedAt ?? 0) < at) {
                        meta.lastEndedAt = at;
                    }
                }, context)
                .catch((error: unknown) => this.log(`session not moved up: ${describe(error)}`));
        });
    }

    #applyPublication(publication: CommitPublication) {
        this.#committed(publication);
        this.#showDelegations(publication);
        this.#reapFinishedTurnGrants(publication);
    }

    #reapFinishedTurnGrants(publication: CommitPublication) {
        for (const change of publication.changes) {
            if (
                change.type === "document" &&
                change.kind === "change" &&
                change.record.kind === LiveDoc.definition.kind &&
                change.record.scope.kind === "conversation" &&
                this.toolPolicies.hasActiveTurnGrant(change.record.scope.conversationId)
            ) {
                const liveValue = change.value as { run?: { inputs?: unknown[] } } | null;
                const liveKey =
                    liveValue?.run?.inputs?.[0] === undefined
                        ? undefined
                        : String(liveValue.run.inputs[0]);

                void this.toolPolicies
                    .clearStaleTurnGrant(change.record.scope.conversationId, liveKey)
                    .catch(() => {});
            }
        }
    }

    #showDelegations(publication: CommitPublication) {
        const change = publication.changes.findLast(
            (item) =>
                item.type === "document" && item.record.kind === DelegationsDoc.definition.kind,
        );

        if (change?.type !== "document") {
            return;
        }

        const data =
            change.kind === "change"
                ? (change.value as Parameters<Delegations["committed"]>[0])
                : null;

        this.bots.delegations.committed(data);
        this.#scheduleSessions();
        // Open Group threads show their own receipts.
        this.groups.notifyChanged();

        for (const pending of this.#rooms.values()) {
            void pending.then(
                (room) => room.schedule(),
                () => {},
            );
        }
    }

    #evictEndedScratches(): void {
        for (const client of this.#clients) {
            const id = client.conversationId;

            if (
                id !== undefined &&
                this.sessionMeta(this.rootOf(id))?.scratch?.ended !== undefined
            ) {
                this.#evict(client, "Scratch has ended.");
            }
        }
    }

    #catalogueCommitted(catalogue: SessionsCatalogue | null | undefined, notify = true) {
        const before = this.#sessions;

        this.#sessions = { ...(catalogue?.items ?? {}) };
        this.#workerBots = undefined;

        const changedLink = (entries: typeof before, other: typeof before) =>
            Object.entries(entries).some(
                ([id, meta]) =>
                    meta.linkedFrom !== undefined &&
                    meta.linkedFrom.id !== other[id]?.linkedFrom?.id,
            );

        if (changedLink(before, this.#sessions) || changedLink(this.#sessions, before)) {
            this.linkedSessions.reindex();
            this.spend.reindexCosts();
        }

        if (notify) {
            this.#evictEndedScratches();
            let archiveOrRemoval = false;

            for (const [id, prev] of Object.entries(before)) {
                if (prev.routineRun !== undefined) {
                    continue;
                }

                const next = this.#sessions[id];

                if (next === undefined || chatIsArchived(prev) !== chatIsArchived(next)) {
                    archiveOrRemoval = true;
                    break;
                }
            }

            if (archiveOrRemoval) {
                this.#broadcastRoutinesChanged();
            }
        }

        this.#pendingProfileSessions = new Set(
            Object.values(catalogue?.pendingProfileSessions ?? {}).map(({ id }) => id),
        );
    }

    /**
     * A Group's current rooms: a room left behind (its bot left, it was replaced, or the Group went) keeps its marker but
     * is never listed or opened again. Returns whether the set changed and any removed room IDs for immediate eviction.
     */
    #groupsCommitted(doc: GroupsValue | null | undefined): {
        changed: boolean;
        removed: Set<string>;
    } {
        const next = new Map<string, string>();
        const activeRounds = new Set<string>();

        for (const { name, members, rooms, round, parked } of Object.values(doc?.groups ?? {})) {
            for (const [botId, room] of Object.entries(rooms ?? {})) {
                if (members.includes(botId)) {
                    next.set(String(room), name);
                }
            }

            if (round?.roomId !== undefined) {
                activeRounds.add(String(round.roomId));
            }

            for (const turn of Object.values(parked ?? {})) {
                activeRounds.add(String(turn.roomId));
            }
        }

        const removed = new Set<string>();

        for (const room of this.#groupRooms.keys()) {
            if (!next.has(room)) {
                removed.add(room);
            }
        }

        const changed =
            next.size !== this.#groupRooms.size ||
            [...next].some(([room, name]) => this.#groupRooms.get(room) !== name);

        this.#groupRooms = next;
        this.#activeGroupRoundRooms = activeRounds;

        return { changed, removed };
    }

    #deletedCommitted(deleted: { items: Record<string, RemovedSession> } | null | undefined) {
        this.#deleted = { ...(deleted?.items ?? {}) };
        const nextIds = new Set<number>();

        for (const [key, record] of Object.entries(this.#deleted)) {
            const root = Number(key);

            if (Number.isSafeInteger(root) && root > 0) {
                nextIds.add(root);
            }

            for (const each of record.conversations) {
                nextIds.add(each);
            }
        }

        this.#deletedIds = nextIds;

        if (nextIds.size === 0) {
            return;
        }

        this.abortUploads([...nextIds]);

        for (const client of [...this.#clients]) {
            if (client.conversationId !== undefined && this.isDeleted(client.conversationId)) {
                this.#evict(client, "This session was removed.");
            }

            for (const id of client.peeks ?? []) {
                if (this.isDeleted(id)) {
                    client.peeks?.delete(id);
                    this.#unpeek(client, id);
                }
            }
        }
    }

    async #lateGroupReplies(room: ConversationId): Promise<void> {
        try {
            await this.groups.postLateReplies(room);
        } catch (error) {
            this.log(`a Group bot's late reply was not posted: ${describe(error)}`);
        }
    }

    /** A document changed: the views that show it update. True when the session list changed too. */
    #documentCommitted(
        change: Extract<DocumentCommitChange, { type: "document" }>,
        endedNow: ReadonlyMap<ConversationId, { failure?: string } | "aborted">,
        now: number,
    ): boolean {
        const kind = change.record.kind;
        const id = change.conversationId;
        // A retired document reads as none.
        const value = change.kind === "change" ? change.value : null;
        let sessionsChanged = false;

        if (kind === "pi.live" && id !== undefined) {
            const busy = (value as LiveState | null)?.run !== undefined;

            if (busy !== this.#busy.has(id)) {
                if (busy) {
                    this.#busy.add(id);

                    // A new run starts over: whether it fails is its own to say.
                    if (this.#failed.delete(id)) {
                        this.#storeRunFailure(id, undefined);
                    }

                    if (this.#sessions[String(id)] !== undefined) {
                        this.#movedUp(id, now);
                    }
                } else {
                    this.#busy.delete(id);
                }

                sessionsChanged = true;

                // A Group room's subagent: its Stop in the Group's tasks and lineage follows this, not its record.
                const root = this.rootOf(id);
                const groupRoom = root === id ? undefined : this.sessionMeta(root)?.groupRoom;

                if (groupRoom !== undefined) {
                    this.groups.notifyChanged(groupRoom.groupId);
                }

                // Why the run failed, also when no answer of Pi's says so (its compaction failed): the push says that,
                // not "finished" with the answer before (Pi Pocket a58fde47).
                const ended = busy ? undefined : endedNow.get(id);
                const failure = busy
                    ? undefined
                    : ((ended !== undefined && ended !== "aborted" ? ended.failure : undefined) ??
                      this.#failed.get(id));

                this.alerts.runChanged(id, busy, failure);

                if (!busy) {
                    // It commits, so after this listener.
                    if (this.#sessions[String(id)]?.groupRoom !== undefined) {
                        setImmediate(() => void this.#lateGroupReplies(id));
                    }

                    this.workspace.runEnded(id);
                    this.desktop.runEnded(id);
                }

                if (!busy) {
                    this.spend.runEnded(id);
                    // No request follows the last tool call of a run that ended or was stopped (including bot runs).
                    this.cacheKeeper.runEnded(Number(id));
                    this.nadiCompaction.runEnded(id);

                    if (this.#sessions[String(id)] !== undefined) {
                        this.#noteModelRunEnded(id, now, failure);
                    }

                    // Read once this change is committed: inside its listener, the answer is not there yet.
                    if (this.#sessions[String(id)]?.bot !== undefined) {
                        setTimeout(() => void this.#readLastSaid(String(id)), 0);
                    }

                    // A linked session's lead hears how its run ended. It commits, so after this listener.
                    if (this.#sessions[String(id)]?.linkedFrom !== undefined) {
                        const how = endedNow.get(id);
                        const failure =
                            how === undefined || how === "aborted"
                                ? this.#failed.get(id)
                                : how.failure;
                        const outcome =
                            failure !== undefined
                                ? "failed"
                                : how === "aborted"
                                  ? "aborted"
                                  : "done";

                        setImmediate(() => this.linkedSessions.runEnded(id, outcome, failure));
                    }
                }

                // A parent shows its subagents' busy state.
                for (const pending of this.#rooms.values()) {
                    void pending.then((room) => {
                        if (
                            Object.values(room.subagents).some(
                                (record) => record.conversationId === id,
                            )
                        ) {
                            room.schedule();
                        }
                    });
                }
            }
        } else if (kind === "pi.agent" && id !== undefined) {
            if (value !== null) {
                this.#agents.set(id, value as AgentState);
            }

            const parent = this.#parents.get(id);

            // A subagent's row in its parent's subagents bar shows its model.
            if (parent !== undefined) {
                void this.#rooms.get(parent)?.then(
                    (room) => room.schedule(),
                    () => {},
                );
            }

            sessionsChanged = true;
        } else if (kind === SessionsDoc.definition.kind) {
            this.#catalogueCommitted(value as SessionsCatalogue | null);
            sessionsChanged = true;

            // Views show a session's title, limit, and worktree from here.
            for (const pending of this.#rooms.values()) {
                void pending.then(
                    (room) => room.schedule(),
                    () => {},
                );
            }
        } else if (kind === DeletedDoc.definition.kind) {
            this.#deletedCommitted(value as { items: Record<string, RemovedSession> } | null);
            sessionsChanged = true;
        } else if (kind === BotPoliciesDoc.definition.kind) {
            this.#policiesCommitted(value as BotPolicies | null);
        } else if (kind === FolderFavoritesDoc.definition.kind) {
            this.folderFavorites.committed(value as { users: Record<string, string[]> } | null);
        } else if (kind === MemoryDoc.definition.kind) {
            this.memory.committed();
        } else if (kind === GroupsDoc.definition.kind) {
            this.groups.committed();
            const { changed, removed } = this.#groupsCommitted(value as GroupsValue | null);

            if (changed) {
                sessionsChanged = true;
            }

            if (removed.size > 0) {
                for (const client of [...this.#clients]) {
                    if (
                        client.conversationId !== undefined &&
                        removed.has(String(this.rootOf(client.conversationId)))
                    ) {
                        this.#evict(client, "This Group room is no longer active.");
                    }

                    for (const peekId of [...(client.peeks ?? [])]) {
                        if (removed.has(String(this.rootOf(peekId)))) {
                            client.peeks?.delete(peekId);
                            this.#unpeek(client, peekId);
                        }
                    }
                }
            }
        } else if (kind === BackgroundDoc.definition.kind && id !== undefined) {
            if (
                this.#noteBackground(id, value as { items: Record<string, BackgroundTask> } | null)
            ) {
                sessionsChanged = true;
            }
        } else if (ROOM_DOCS.has(kind) && id !== undefined) {
            if (kind === ChatDoc.definition.kind) {
                if (this.#noteChat(id, (value as { messages?: ChatMessage[] } | null)?.messages)) {
                    sessionsChanged = true;
                }
            } else if (kind === SubagentsDoc.definition.kind) {
                this.#noteSubagents(id, value as SubagentsValue | null);
                // The list counts each session's subagents, and the board lists them.
                sessionsChanged = true;
            }

            void this.#rooms.get(id)?.then(
                (room) => room.setDoc(kind, value as Record<string, unknown> | null),
                () => {},
            );

            if (kind === TurnsDoc.definition.kind) {
                for (const pending of this.#rooms.values()) {
                    void pending.then(
                        (room) => {
                            if (room.id !== id && this.rootOf(room.id) === id) {
                                room.setDoc(kind, value as Record<string, unknown> | null);
                            }
                        },
                        () => {},
                    );
                }
            }
        }

        return sessionsChanged;
    }

    /** The catalogue is filtered per conversation, including ordinary forks and linked sessions. */
    invalidateSkillPickers(): void {
        for (const client of this.#clients) {
            this.#invalidateSkillPicker(client);
        }
    }

    /** Notify connected tabs on this conversation (and its derived chats) to refresh `/skill:`. */
    invalidateSkillPickerFor(id: ConversationId): void {
        for (const client of this.#clients) {
            const current = client.conversationId;

            if (
                current === id ||
                (current !== undefined && this.bots.toolOrigin(current)?.id === id)
            ) {
                this.#invalidateSkillPicker(client);
            }
        }
    }

    #invalidateSkillPicker(client: Client): void {
        const id = client.conversationId;

        if (
            id !== undefined &&
            this.canSee(client.user, id) &&
            this.bots.toolOrigin(id) !== undefined
        ) {
            client.send("skill-policy", { conversationId: id });
        }
    }

    /** How model requests stream here: Pi's timeout and retries. Pi Durable's requests and the main bot's summaries use it. */
    streamSettings(): { timeoutMs: number; maxRetryDelayMs?: number; maxRetries?: number } {
        const read = <T>(get: () => T): T | undefined => {
            try {
                return get();
            } catch {
                return undefined;
            }
        };

        const provider = read(() => this.settings.getProviderRetrySettings());
        const idle = read(() => this.settings.getHttpIdleTimeoutMs()) ?? 300_000;

        return {
            timeoutMs: provider?.timeoutMs ?? (idle === 0 ? 2_147_483_647 : idle),
            ...(provider?.maxRetryDelayMs === undefined
                ? {}
                : { maxRetryDelayMs: provider.maxRetryDelayMs }),
            ...(provider?.maxRetries === undefined ? {} : { maxRetries: provider.maxRetries }),
        };
    }

    /** Effective Pi Durable retry settings: raw user overrides over Nadi's gradual backoff defaults. */
    retrySettings() {
        return resolveRetrySettings(this.settings);
    }

    #installCoreToolHooks(registry: Registry): void {
        registry.install(programExtension(this));
        registry.install(this.toolPolicies.extension());
        registry.install(this.capabilityRequest.extension);
        // Private wrappers only, never a tool group. Reloading Evals cannot remove isolation.
        registry.install({ name: BOT_TRIAL_ISOLATION, wraps: this.#trialStubs.wraps });
        // Bound codemode before the VM starts, and stop loops before any approval can be asked.
        registry.install(
            createCodemodeBudgetExtension(
                () => this.harness,
                (id) =>
                    (this.trialEnvOptions(id)?.runtime?.codemodeTimeoutSeconds ??
                        this.config.limit("codemodeTimeoutSeconds")) * 1000,
            ),
        );
        registry.install(createRepeatGuard(this));
        registry.install(createResourceSignalsExtension(this));
        registry.install(createApprovals(this));
    }

    #installBotExtensions(registry: Registry): void {
        // Install the definitions once. Recall is core; the other tools are selected by bot profiles.
        for (const extension of [
            this.botMail.overseer,
            this.botSettings.extension,
            this.chatSearch.extension,
            this.desktop.extension,
            this.computerMaintenance,
            this.groups.extension,
            this.bots.delegations.extension,
        ]) {
            registry.install(extension);

            for (const tool of extension.tools ?? []) {
                if (
                    (tool as { annotations?: { readOnlyHint?: boolean } }).annotations?.readOnlyHint
                ) {
                    this.#ownReadOnly.add(tool.name);
                }
            }
        }
    }

    readonly toolPolicies = new ToolPolicies(this);
    readonly capabilityRequest = new CapabilityRequest(this);
    readonly computerMaintenance = computerMaintenanceExtension(this, (id) =>
        liveHostDevelopment(this, id),
    );

    registeredTools() {
        return this.#registry?.snapshot().tools() ?? [];
    }

    #compaction: (() => CompactionSettings) | undefined;

    /**
     * What Pi Durable compacts by (`sessions/lifecycle/compaction.ts`): every model Pi knows, so each gets room for its
     * summary when Pi's settings set no reserve, with the owner's limits over Pi's settings.
     */
    #compactionReader(): () => CompactionSettings {
        this.#compaction ??= compactionReader(
            this.settings,
            (line) => this.#log(line),
            () => {
                try {
                    return this.models.getModels();
                } catch {
                    return [];
                }
            },
            Date.now,
            () => this.#compactionLimits(),
        );

        return this.#compaction;
    }

    /** The owner's compaction limits that are not automatic (0). */
    #compactionLimits(): CompactionLimits {
        const limits: Record<string, number> = {};
        const fields = [
            ["reserveTokens", "compactionReserveTokens"],
            ["keepRecentTokens", "compactionKeepRecentTokens"],
            ["backgroundTokens", "compactionBackgroundTokens"],
        ] as const;

        for (const [field, key] of fields) {
            const value = this.config.limit(key);

            if (value > 0) {
                limits[field] = value;
            }
        }

        return limits;
    }

    /** The compaction values sessions on `model` use; the general ones when `model` is unknown. */
    compactionPolicy(model: { readonly provider: string; readonly id: string } | undefined) {
        let settings: CompactionSettings;

        try {
            settings = this.#compactionReader()();
        } catch {
            settings = {};
        }

        return policyFor(settings, model ?? { provider: "", id: "" });
    }

    #harnessSettings(): HarnessSettings {
        const settings = this.settings;
        // Each model's own compaction values from Pi's settings, too (Pi Pocket a0a7f6c).

        const safe = <T>(read: () => T): T | undefined => {
            try {
                return read();
            } catch {
                return undefined;
            }
        };

        const registry = () => this.#registry;
        const stream = () => this.streamSettings();
        const retry = () => this.retrySettings();
        const compaction = () => this.#compactionReader()();

        return {
            // A phase can wait for hours without changing state; repeated process kills must not park it.
            restartLimit: Infinity,
            // Every installed extension, in install order, but bots' own (the session tools, bot mail, their settings):
            // those are for bots' conversations only, which select them by name (`Bots.#toolsOf`).
            get extensions() {
                return registry()
                    ?.snapshot()
                    .installed()
                    .filter((extension) => !isBotOnlyExtension(extension.name));
            },
            get stream() {
                return stream();
            },
            get compaction() {
                return safe(compaction) ?? {};
            },
            get retry() {
                return retry();
            },
            // Every steer that waits goes in at once, so a queue of agents' messages and reports (linked sessions',
            // subagents') costs one turn, not one each. Follow-ups keep Pi's one at a time: a bot answers each
            // teammate's mail, and the owner each queued message, in a turn of its own. Pi's own setting, when the
            // owner set one, still wins.
            get steeringMode() {
                return safe(() => settings.getSettings().steeringMode) ?? "all";
            },
            get followUpMode() {
                return safe(() => settings.getFollowUpMode());
            },
        } as HarnessSettings;
    }

    /** Where a conversation's commands run: an extension's environment that claims its folder, else this machine. */
    envFor(id: ConversationId): ExecutionEnv {
        return this.#envForConversation(id, this.cwdOf(id));
    }

    hasConversationEnv(id: ConversationId): boolean {
        return this.#conversationEnvs.has(id);
    }

    isEvalConversation(id: ConversationId): boolean {
        return this.hasConversationEnv(id) || this.cwdOf(id).startsWith("eval://");
    }

    trialEnvOptions(id: ConversationId): ConversationEnvOptions | undefined {
        return this.#conversationEnvs.get(id)?.options;
    }

    #agentFilesFor(id: ConversationId) {
        if (this.isEvalConversation(id)) {
            return [...(this.trialEnvOptions(id)?.subagentProfiles ?? [])];
        }

        return this.attribution.requesterOf(id) === ownerOf(this)?.id ? this.bots.agentFiles() : [];
    }

    #selfSubagentFor(id: ConversationId) {
        const bot =
            !this.isEvalConversation(id) && this.sessionTools.isBot(id)
                ? this.bots.of(id)
                : undefined;
        const requester = this.attribution.requesterOf(id);

        if (bot === undefined || (requester !== undefined && requester !== ownerOf(this)?.id)) {
            return undefined;
        }

        const bound = bot.file !== undefined && bot.fileClaimReleased !== true;

        return {
            name: bot.name,
            ...(bound ? { fileStem: basename(bot.file!).replace(/\.md$/i, "") } : {}),
            ...(bound ? { instructions: this.bots.boundAgentFile(bot)?.instructions } : {}),
        };
    }

    #registerConversationEnv(id: ConversationId, env: ExecutionEnv, opts?: ConversationEnvOptions) {
        if (this.hasConversationEnv(id)) {
            throw new Error("This conversation already has an isolated environment lease.");
        }

        const lease = { env, options: opts };

        this.#conversationEnvs.set(id, lease);

        return () => {
            if (this.#conversationEnvs.get(id) === lease) {
                this.#releaseConversationEnv(id, env);
            }
        };
    }

    #releaseConversationEnv(id: ConversationId, env: ExecutionEnv): void {
        const lease = this.#conversationEnvs.get(id);

        if (lease?.env !== env) {
            return;
        }

        this.#conversationEnvs.delete(id);
        this.#trialStubs.clear(id);

        for (const child of lease.children ?? []) {
            this.#releaseConversationEnv(child, env);
        }
    }

    #inheritConversationEnv(source: ConversationId, child: ConversationId): boolean {
        const lease = this.#conversationEnvs.get(source);
        const existing = this.#conversationEnvs.get(child);

        if (lease === undefined || existing !== undefined) {
            return lease !== undefined && existing?.env === lease.env;
        }

        (lease.children ??= new Set()).add(child);
        const {
            bot: _bot,
            functionModels: _models,
            memoryCards: _cards,
            history: _history,
            recall: _recall,
            toolView: _view,
            ...minimal
        } = lease.options ?? {};

        this.#conversationEnvs.set(child, { env: lease.env, options: lease.options && minimal });

        return true;
    }

    #envForConversation(
        id: ConversationId | undefined,
        cwd: string | undefined,
        wake = false,
    ): ExecutionEnv {
        const lease = id === undefined ? undefined : this.#conversationEnvs.get(id)?.env;

        if (lease !== undefined) {
            return lease;
        }

        const folder = cwd ?? this.defaultCwd;
        // A folder placed on the Computer first: checked there, never made or imported, under `/nadi` too.
        const base =
            id !== undefined && this.#placement(id, folder) === "computer"
                ? this.computer.existingEnv(folder)
                : id !== undefined && inComputerWorkspaces(folder)
                  ? this.computer.env(folder, {
                        key: String(id),
                        slug: () => this.#workspaceImportSlug(id, folder),
                    })
                  : this.envAt(folder);

        if (id !== undefined && (wake || this.sessionMeta(id)?.program)) {
            return programEnv(this, id, base);
        }

        return withQuietLimit(base, () => this.background.commandQuietMs);
    }

    async #workspaceImportSlug(id: ConversationId, folder: string): Promise<string | undefined> {
        const named = await this.toolPolicies.namedWorkspaceImport(id, folder);

        if (named !== undefined) {
            return named.slug;
        }

        const origin = this.bots.toolOrigin(id);
        const anchor =
            origin &&
            this.#sessions[String(origin.groupAnchor ?? origin.fresh?.anchor ?? origin.id)];

        return origin?.bot && anchor ? computerBotSlug(origin.bot, anchor.cwd) : undefined;
    }

    /** Whether a conversation's folder is on this machine, so features that read it directly (files, git) may. */
    onHost(id: ConversationId): boolean {
        if (this.hasConversationEnv(id)) {
            return false;
        }

        const cwd = this.cwdOf(id);
        const placed = this.#placement(id, cwd);

        return placed === undefined ? !this.claims(cwd) : placed === "host";
    }

    /** The side a task folder was placed on at creation (`SessionMeta.placement`), inherited by its subagents and forks. */
    #placement(id: ConversationId, cwd: string) {
        return sessionPlacement(this.#sessions, this, id, cwd);
    }

    /** Whether an extension's environment runs this folder (it is not a folder of this machine). */
    claims(cwd: string): boolean {
        return cwd.startsWith("eval://") || this.#providerOf(cwd) !== undefined;
    }

    /** Adds an environment: it claims the folders it runs (returning their environment) and leaves the rest. */
    provideEnvironment(provider: EnvironmentProvider): () => void {
        this.#environments.add(provider);

        return () => this.#environments.delete(provider);
    }

    #providerOf(cwd: string): EnvironmentProvider | undefined {
        for (const provider of this.#environments) {
            if (provider.claims(cwd)) {
                return provider;
            }
        }

        return undefined;
    }

    /** Where commands in a folder run: the environment that claims it, else this machine. */
    envAt(cwd: string): ExecutionEnv {
        if (cwd.startsWith("eval://")) {
            return failingEnv(cwd);
        }

        return this.#providerOf(cwd)?.env(cwd) ?? this.#env(cwd);
    }

    #env(cwd: string): NodeExecutionEnv {
        let env = this.#envs.get(cwd);

        if (env === undefined) {
            env = new NodeExecutionEnv({ cwd });
            this.#envs.set(cwd, env);
        }

        return env;
    }

    // ─── Clients ────────────────────────────────────────────────────────────

    notice(
        level: "info" | "warning" | "error",
        message: string,
        conversationId?: ConversationId,
    ): void {
        this.#log(`[${level}] ${message}`);

        for (const client of this.#clients) {
            // Server-wide notices can name other sessions' folders: people invited to one session do not get them.
            const reaches =
                conversationId === undefined
                    ? client.user.sessions === undefined
                    : client.conversationId === conversationId &&
                      this.canOpen(client.user, conversationId);

            if (reaches) {
                client.send("notice", { level, message });
            }
        }
    }

    /** A notice for the owner's tabs alone: about what only they may change. */
    ownerNotice(level: "info" | "warning" | "error", message: string): void {
        this.#log(`[${level}] ${message}`);

        for (const client of this.#clients) {
            if (client.user.role === "owner") {
                client.send("notice", { level, message });
            }
        }
    }

    /** Every open view builds itself again: what it shows from outside its documents changed (a model's sign-in). */
    refreshViews(): void {
        for (const pending of this.#rooms.values()) {
            void pending.then(
                (room) => room.schedule(),
                () => {},
            );
        }
    }

    /** Every connected tab. */
    get clients(): ReadonlySet<Client> {
        return this.#clients;
    }

    /** Tell every browser to reload, after a web file changed. */
    reloadClients(file: string): void {
        this.refreshWebBuild();

        for (const client of this.#clients) {
            client.send("reload", { file });
        }
    }

    /**
     * Add a tab and send its hello first: what reaches it while the hello is made waits, and follows the hello in order,
     * so nothing is lost. False when the tab left meanwhile, or when the server is closing (it then gets what was sent,
     * "closing" among it, and no hello).
     */
    async #joinWithHello(client: Client): Promise<boolean> {
        const send = client.send;
        const early: [event: string, data: unknown][] = [];

        client.send = (event, data) => {
            early.push([event, data]);
        };

        this.#clients.add(client);
        let hello: Awaited<ReturnType<NadiApp["hello"]>> | undefined;

        try {
            hello = await this.#tabHello(client.user);
        } finally {
            client.send = send;
        }

        if (!this.#clients.has(client)) {
            return false;
        }

        if (hello !== undefined) {
            client.send("hello", this.#helloFor(client, hello));
        }

        for (const [event, data] of early) {
            client.send(event, data);
        }

        return hello !== undefined;
    }

    /**
     * Start sending a tab its events, its hello first. The tab may close during the waits here (opening a room, or the
     * guard's status right after a restart, when every browser reconnects at once): `detach` has then run, and the tab
     * must not be added.
     */
    async attach(client: Client): Promise<void> {
        const arriving = !this.#online(client.user.id);

        if (!(await this.#joinWithHello(client))) {
            return;
        }

        this.#sendSessions(client, this.#sessionList(client.user, { browser: true }));

        if (client.user.role === "owner") {
            this.#sendOwnerNoticesOnAttach(client);
        }

        if (arriving) {
            this.#peopleChanged(client.user.id);
        }

        if (client.conversationId === undefined) {
            return;
        }

        await this.#enterRoom(client, client.conversationId, client.focusSeq);
    }

    #connection(user: User, connection: string): Client | undefined {
        for (const client of this.#clients) {
            if (client.user.id === user.id && client.connection === connection) {
                return client;
            }
        }

        return undefined;
    }

    /**
     * Switch a live connection's focused conversation without reconnecting its event stream or re-sending `hello` /
     * `sessions`. Returns `{ ok: false }` when the connection is unknown (or belongs to another user), so the browser
     * falls back to reconnecting. A `seq` at or below one already taken arrived late and is ignored.
     */
    async focus(
        user: User,
        connection: string,
        next: ConversationId | undefined,
        have: Client["have"],
        seq?: number,
    ): Promise<{ ok: boolean; stale?: boolean }> {
        if (this.#closing !== undefined) {
            return { ok: false };
        }

        const client = this.#connection(user, connection);

        if (client === undefined) {
            return { ok: false };
        }

        if (seq !== undefined) {
            if (seq <= (client.focusSeq ?? -Infinity)) {
                return { ok: true, stale: true };
            }

            client.focusSeq = seq;
        } else {
            client.focusSeq = (client.focusSeq ?? 0) + 1;
        }

        const prev = client.conversationId;

        client.conversationId = next;
        client.have = next === undefined ? undefined : have;

        if (prev !== undefined && prev !== next) {
            this.#leaveRoom(client, prev);
        }

        if (next === undefined) {
            return { ok: true };
        }

        this.#unwatch(client, next);
        await this.#enterRoom(client, next, client.focusSeq);

        return { ok: true };
    }

    async #enterRoom(client: Client, id: ConversationId, turn: number | undefined): Promise<void> {
        const isCurrent = () =>
            this.#clients.has(client) && client.conversationId === id && client.focusSeq === turn;

        if (!isCurrent()) {
            return;
        }

        if (!this.canOpen(client.user, id)) {
            client.send("missing", {
                conversationId: id,
                message: "This session is not shared with you.",
            });
            // Keep the tab for app-wide events only: nothing about that conversation reaches it, and it is not "there".
            client.conversationId = undefined;

            return;
        }

        try {
            const room = await this.room(id);

            if (!isCurrent()) {
                this.releaseRoom(room);

                return;
            }

            // The person's access can change while the room opens (`setAccess` evicts only tabs already there): asked
            // again now, as nothing of the session has gone yet (pi-pocket 9e7e5439).
            if (!this.canOpen(client.user, id)) {
                this.releaseRoom(room);
                client.conversationId = undefined;
                client.send("missing", {
                    conversationId: id,
                    message: "This session is no longer shared with you.",
                });

                return;
            }

            room.keepOpen();
            room.clients.add(client);
            room.push(client, true);
            this.workspace.sessionOpened(id);
            this.#markDelegationReviewsSeen(client.user, id);
            this.#invalidateSkillPicker(client);
            client.send("chat", { conversationId: room.id, full: true, messages: room.chat });
            client.send("notes", { conversationId: room.id, ...room.notes });
            // Also while the browser is off: turned on later, the panel has its state at once.
            client.send(
                "browser",
                this.#browserEvent(room.id, this.browsers.state(Number(room.id))),
            );

            for (const other of room.clients) {
                if (other !== client) {
                    room.push(other, false);
                }
            }

            room.pushPresence();
            this.#scheduleSessions();
        } catch (error) {
            if (!isCurrent()) {
                return;
            }

            client.conversationId = undefined;
            client.send("missing", {
                conversationId: id,
                message: describe(error),
            });
        }
    }

    #markDelegationReviewsSeen(user: User, id: ConversationId): void {
        if (this.#closing !== undefined) {
            return;
        }

        void this.bots.delegations.markTargetReviewsSeen(user, id).catch(() => {});
    }

    detach(client: Client): void {
        if (!this.#clients.delete(client)) {
            return;
        }

        for (const id of client.peeks ?? []) {
            this.#unpeek(client, id);
        }

        client.peeks = undefined;

        for (const id of client.watched?.keys() ?? []) {
            this.#unwatch(client, id);
        }

        if (!this.#online(client.user.id)) {
            this.#peopleChanged(client.user.id);
        }

        if (client.conversationId === undefined) {
            return;
        }

        this.#leaveRoom(client, client.conversationId);
    }

    /** Take a tab out of a conversation's room: the others see it go, and the room closes once no tab is left. */
    #leaveRoom(client: Client, id: ConversationId): void {
        void this.#rooms.get(id)?.then(
            (room) => {
                // If the tab already re-entered this room (e.g. rapid A -> B -> A focus switch), do not evict it.
                if (this.#clients.has(client) && client.conversationId === id) {
                    return;
                }

                if (!room.clients.delete(client)) {
                    return;
                }

                if (!room.has(client.user.id)) {
                    room.setTyping(client.user.id, null);
                }

                room.pushPresence();
                room.schedule();
                this.#scheduleSessions();
                this.releaseRoom(room);
            },
            () => {},
        );
    }

    #canWatch(user: User, id: ConversationId): boolean {
        const meta = this.sessionMeta(this.rootOf(id));

        return meta !== undefined && !chatIsArchived(meta) && this.canSee(user, id);
    }

    #unwatch(client: Client, id: ConversationId): void {
        client.watched?.get(id)?.();
        client.watched?.delete(id);
    }

    #pruneWatches(clients: Iterable<Client> = this.#clients): void {
        for (const client of clients) {
            for (const id of client.watched?.keys() ?? []) {
                if (!this.#canWatch(client.user, id)) {
                    this.#unwatch(client, id);
                    client.send("unwatched", { conversationId: id });
                }
            }
        }
    }

    /** Replace a connection's background views atomically, retaining the cursors of unchanged rooms. */
    async setWatch(
        user: User,
        connection: string,
        rooms: { conversationId: ConversationId; have?: Client["have"] }[],
        seq?: number,
    ) {
        // Four panes and a Scratch beside them: the open chat plus four rooms.
        if (rooms.length > 4) {
            throw new HttpError(400, "Watch at most 4 additional rooms");
        }

        const client = this.#connection(user, connection);

        if (client === undefined || this.#closing !== undefined) {
            return { ok: false };
        }

        const turn = seq ?? (client.watchSeq ?? 0) + 1;

        if (turn <= (client.watchSeq ?? -Infinity)) {
            return { ok: true, stale: true };
        }

        client.watchSeq = turn;
        const wanted = new Map(rooms.map(({ conversationId, have }) => [conversationId, have]));

        this.#requireWatchAccess(client.user, wanted);

        return this.#replaceWatches(client, wanted, turn);
    }

    #requireWatchAccess(user: User, wanted: Map<ConversationId, Client["have"]>): void {
        for (const id of wanted.keys()) {
            if (!this.#canWatch(user, id)) {
                throw new HttpError(403, "This session cannot be watched");
            }
        }
    }

    async #replaceWatches(
        client: Client,
        wanted: Map<ConversationId, Client["have"]>,
        turn: number,
    ) {
        const opened = new Map<ConversationId, Room>();

        try {
            // Focus can leave any requested room while another opens, even one already watched.
            for (const id of wanted.keys()) {
                opened.set(id, await this.room(id));
            }

            if (!this.#clients.has(client) || turn !== client.watchSeq) {
                return { ok: true, stale: true };
            }

            this.#requireWatchAccess(client.user, wanted);

            for (const id of client.watched?.keys() ?? []) {
                if (!wanted.has(id)) {
                    this.#unwatch(client, id);
                }
            }

            for (const [id, room] of opened) {
                if (
                    id !== client.conversationId &&
                    !client.watched?.has(id) &&
                    this.#clients.has(client)
                ) {
                    room.watchView(client, wanted.get(id));
                }
            }

            this.#scheduleSessions();

            return { ok: true };
        } finally {
            for (const room of opened.values()) {
                this.releaseRoom(room);
            }
        }
    }

    /**
     * The sessions a connection shows as peek tiles on its screen now, and the subagents its subagents bar shows. Each
     * gets short `peek` updates while it stays there; the rest stop, and their views close as they do when the last tab
     * leaves. Conversations this person may not see are left out. `connection` is the id its `hello` carried. A list
     * numbered `seq` below one already taken arrived late, and is dropped.
     */
    setPeeks(user: User, connection: string, ids: readonly ConversationId[], seq?: number): void {
        // Sessions, and the subagents of sessions: the subagents bar shows what each does now.
        const wanted = new Set(
            ids
                .filter(
                    (id) =>
                        this.#sessions[String(this.rootOf(id))] !== undefined &&
                        this.canOpen(user, id),
                )
                .slice(0, MAX_PEEKS),
        );

        for (const client of this.#clients) {
            if (client.user.id !== user.id || client.connection !== connection) {
                continue;
            }

            if (seq !== undefined) {
                if (seq <= (client.peekSeq ?? -Infinity)) {
                    continue;
                }

                client.peekSeq = seq;
            }

            const had = client.peeks ?? new Set<ConversationId>();

            client.peeks = new Set(wanted);

            for (const id of had) {
                if (!wanted.has(id)) {
                    this.#unpeek(client, id);
                }
            }

            for (const id of wanted) {
                if (!had.has(id)) {
                    void this.#peek(client, id);
                }
            }
        }
    }

    async #peek(client: Client, id: ConversationId): Promise<void> {
        let room: Room;

        try {
            room = await this.room(id);
        } catch {
            // A session that is gone has no tile to show.
            return;
        }

        // The tab left, or scrolled the tile away, while the view opened.
        if (!this.#clients.has(client) || client.peeks?.has(id) !== true) {
            this.releaseRoom(room);

            return;
        }

        // Scrolled away and back while the view opened: the first of the two calls added it already.
        if (room.peekers.has(client)) {
            return;
        }

        room.keepOpen();
        room.peekers.add(client);
        room.pushPeek(client);
    }

    #unpeek(client: Client, id: ConversationId): void {
        void this.#rooms.get(id)?.then(
            (room) => {
                if (room.peekers.delete(client)) {
                    this.releaseRoom(room);
                }
            },
            () => {},
        );
    }

    /** A tab was hidden or shown (or switched active Group): hidden tabs show away and let push notifications through. */
    setVisible(user: User, tab: string, visible: boolean, groupId?: string | null): void {
        const allowGroup = user.role === "owner" && user.sessions === undefined;

        for (const client of this.#clients) {
            if (client.user.id !== user.id || client.id !== tab) {
                continue;
            }

            const visibleChanged = client.visible !== visible;

            client.visible = visible;

            if (groupId === null) {
                client.groupId = undefined;
            } else if (groupId !== undefined && allowGroup) {
                client.groupId = groupId;
            }

            if (!visibleChanged) {
                continue;
            }

            const id = client.conversationId;

            if (id !== undefined) {
                void this.#rooms.get(id)?.then(
                    (room) => room.pushPresence(),
                    () => {},
                );
            }
        }
    }

    #online(userId: string): boolean {
        for (const client of this.#clients) {
            if (client.user.id === userId) {
                return true;
            }
        }

        return false;
    }

    /** Is this person looking at this conversation right now, in a visible tab? */
    watching(userId: string, id: ConversationId): boolean {
        for (const client of this.#clients) {
            if (
                client.user.id === userId &&
                client.conversationId === id &&
                client.visible !== false
            ) {
                return true;
            }
        }

        return false;
    }

    /** Is this owner looking at this Group thread right now, in a visible tab? */
    watchingGroup(userId: string, groupId: string): boolean {
        for (const client of this.#clients) {
            if (
                client.user.id === userId &&
                client.user.role === "owner" &&
                client.user.sessions === undefined &&
                client.groupId === groupId &&
                client.visible !== false
            ) {
                return true;
            }
        }

        return false;
    }

    /** Change someone's name: shown at once on their messages, in the people lists, and on their avatar. */
    rename(user: User, name: string): void {
        this.#profileChanged(user, { name });
    }

    /** change someone's face: shown at once wherever their avatar is, as a bot's is when it is edited. */
    setFace(user: User, face: PersonFace): void {
        this.#profileChanged(user, { face: Object.keys(face).length === 0 ? undefined : face });
    }

    #profileChanged(user: User, change: Pick<User, "name"> | Pick<User, "face">): void {
        this.config.updateUser(user.id, change);
        this.#peopleChanged();

        for (const pending of this.#rooms.values()) {
            void pending.then(
                (room) => room.has(user.id) && room.pushPresence(),
                () => {},
            );
        }
    }

    /** Someone came, went, or changed: remember when they were last here and tell everyone. */
    #peopleChanged(userId?: string): void {
        if (userId !== undefined && this.config.userById(userId) !== undefined) {
            // Only a timestamp: a full disk must not stop the server on every connect and close.
            try {
                this.config.updateUser(userId, { lastSeen: Date.now() });
            } catch (error) {
                this.#log(`last seen not saved: ${describe(error)}`);
            }
        }

        for (const client of this.#clients) {
            client.send("users", this.people(client.user));
        }
    }

    /**
     * The people with access to this server as `viewer` may see them: who is online now, and when the others were last
     * here. People invited to one session see only those who share it, and not which sessions others are limited to.
     */
    people(viewer: User) {
        const scope = viewer.sessions;

        return this.config.users
            .filter(
                (each) =>
                    scope === undefined ||
                    each.sessions === undefined ||
                    each.sessions.some((id) => scope.includes(id)),
            )
            .map((each) => ({
                id: each.id,
                name: each.name,
                role: each.role,
                ...(each.face === undefined ? {} : { face: each.face }),
                online: this.#online(each.id),
                ...(each.lastSeen === undefined ? {} : { lastSeen: each.lastSeen }),
                ...(each.sessions === undefined || scope !== undefined
                    ? {}
                    : { sessions: each.sessions.map(Number) }),
            }));
    }

    // ─── Access ─────────────────────────────────────────────────────────────

    /** A session's conversations: itself and the subagents under it that are known here. */
    conversationsOf(root: ConversationId): ConversationId[] {
        return [
            ...new Set([
                root,
                ...[...this.#agents.keys()].filter((id) => this.rootOf(id) === root),
            ]),
        ];
    }

    /** The conversation that spawned a subagent's; undefined for any other conversation. */
    parentOf(id: ConversationId): ConversationId | undefined {
        return this.#parents.get(id);
    }

    /** The session a conversation belongs to: itself, or the session its subagent chain started from. */
    rootOf(id: ConversationId): ConversationId {
        let current = id;

        for (let depth = 0; depth < 32; depth++) {
            const parent = this.#parents.get(current);

            if (parent === undefined) {
                return current;
            }

            current = parent;
        }

        return current;
    }

    /**
     * Whether `id` or any of its runtime-ownership (`parentOf`) ancestors is tombstoned in `DeletedDoc`.
     * NEVER walks `forkedFrom`, so deleting intermediate fork `B` in `A -> B -> C` never blocks `C`.
     */
    isDeleted(id: ConversationId): boolean {
        if (this.#deletedIds.size === 0) {
            return false;
        }

        let current: ConversationId | undefined = id;

        for (let depth = 0; depth < 32 && current !== undefined; depth++) {
            if (this.#deletedIds.has(Number(current))) {
                return true;
            }

            current = this.#parents.get(current);
        }

        return false;
    }

    requireWritable(
        id: ConversationId,
        sessions: Readonly<Record<string, SessionMeta>> = this.#sessions,
    ) {
        if (sessions[String(this.rootOf(id))]?.worktree?.release) {
            throw new HttpError(409, "This worktree session is read-only.");
        }
    }

    /** Transactional fence for admissions, including schedules and background jobs. */
    async assertNotDeletedInTx(tx: Tx, id: ConversationId): Promise<void> {
        this.requireWritable(id, (await tx.doc(SessionsDoc)).items);

        if (await isDeletedInTx(tx, id)) {
            throw new HttpError(404, "This session was removed.");
        }
    }

    /** Throws 404 if `id` or a runtime-ownership ancestor is tombstoned (checked both in memory and durably). */
    async assertNotDeleted(id: ConversationId): Promise<void> {
        if (this.isDeleted(id)) {
            throw new HttpError(404, "This session was removed.");
        }

        await this.harness.commit((tx) => this.assertNotDeletedInTx(tx, id), context);
    }

    /** Where a session was forked from, walking through `DeletedDoc` tombstones too for upload lineage. */
    forkedFrom(id: ConversationId): { id: number; entryId?: number } | undefined {
        return this.#sessions[String(id)]?.forkedFrom ?? this.#deleted[String(id)]?.forkedFrom;
    }

    /** Tombstone record of a removed session, for lineage and bot-policy traversal across deleted intermediate forks. */
    deletedSession(id: ConversationId): RemovedSession | undefined {
        return this.#deleted[String(id)];
    }

    /** The underlying SQLite database handle and path (read-only stats/estimates while Harness is open). */
    sqliteDatabase(): { db: NodeSqliteDatabase; path: string } | undefined {
        return this.#sqliteDb;
    }

    /** Tracks an active streaming upload so tombstoning the conversation immediately aborts and drains it. */
    registerUpload(id: ConversationId): { controller: AbortController; finish: () => void } {
        if (this.isDeleted(id)) {
            throw new HttpError(404, "This session was removed.");
        }

        const key = Number(id);
        const controller = new AbortController();
        const done = Promise.withResolvers<void>();
        const entry = { controller, finished: done.promise };
        let set = this.#activeUploads.get(key);

        if (set === undefined) {
            set = new Set();
            this.#activeUploads.set(key, set);
        }

        set.add(entry);

        return {
            controller,
            finish: () => {
                set.delete(entry);

                if (set.size === 0) {
                    this.#activeUploads.delete(key);
                }

                done.resolve();
            },
        };
    }

    /** Aborts any active streaming uploads for the given conversation IDs. */
    abortUploads(ids: readonly number[]): void {
        for (const id of ids) {
            const set = this.#activeUploads.get(id);

            if (set === undefined) {
                continue;
            }

            for (const entry of set) {
                if (!entry.controller.signal.aborted) {
                    entry.controller.abort(new HttpError(409, "This session was removed."));
                }
            }
        }
    }

    /** Aborts and waits for any active streaming uploads for the given conversation IDs to unlink and finish. */
    async drainUploads(ids: readonly number[]): Promise<void> {
        this.abortUploads(ids);
        const waiting: Promise<void>[] = [];

        for (const id of ids) {
            const set = this.#activeUploads.get(id);

            if (set !== undefined) {
                for (const entry of set) {
                    waiting.push(entry.finished);
                }
            }
        }

        if (waiting.length > 0) {
            await Promise.allSettled(waiting);
        }
    }

    /**
     * People invited to one session see only that session and its subagents. A bot is the owner's alone: its session
     * tools act as them, so anyone else who could write to it would act as them too.
     */
    canSee(user: User, id: ConversationId, options: SessionVisibility = {}): boolean {
        if (this.isDeleted(id)) {
            return false;
        }

        const root = this.rootOf(id);

        if (!this.#publishedChat(id, root, options)) {
            return false;
        }

        const meta = this.sessionMeta(root);

        if (meta?.scratch !== undefined) {
            return meta.scratch.ended === undefined && isUnscopedOwnerUser(user);
        }

        if (meta?.groupRoom !== undefined) {
            return options.groupRoom === true && isUnscopedOwnerUser(user);
        }

        if (!this.#botSessionVisible(user, root)) {
            return false;
        }

        // The shared computer is the owner's too (its browser holds every bot's logins): someone else works in a
        // session there only when invited to that one session.
        if (user.role !== "owner" && user.sessions === undefined && !this.onHost(root)) {
            return false;
        }

        return user.sessions === undefined || user.sessions.includes(String(root));
    }

    /**
     * What a person's tabs and routes may open: what they `canSee`, and for the unscoped owner a Group's current rooms
     * too. Never asked for bots' tools, which act as the owner: a bot must not read another bot's Group room.
     */
    canOpen(user: User, id: ConversationId): boolean {
        return this.canSee(user, id, this.openVisibility(id));
    }

    /** The visibility a person's own route opens `id` with (`canOpen`); `requireSee` still keeps rooms the owner's. */
    openVisibility(id: ConversationId): SessionVisibility {
        return this.#groupRooms.has(String(this.rootOf(id))) ? { groupRoom: true } : {};
    }

    /** Both first-send reservations and run reservations are internal until publication. */
    #publishedChat(
        id: ConversationId,
        root: ConversationId,
        visibility: SessionVisibility,
    ): boolean {
        return (
            this.#agents.has(id) &&
            !this.#pendingProfileSessions.has(Number(root)) &&
            (visibility.reservedRoutineRun === true || !this.isRoutineRunReserved(root))
        );
    }

    #botSessionVisible(user: User, root: ConversationId): boolean {
        const origin = this.bots.toolOrigin(root);

        if (
            origin?.fresh !== undefined &&
            (origin.bot === undefined || user.role !== "owner" || user.sessions !== undefined)
        ) {
            return false;
        }

        if (user.role !== "owner" && origin?.forked) {
            return false;
        }

        const theirs = this.sessionTools.actsFor(root);

        return theirs === undefined || theirs === user.id;
    }

    isRoutineRunReserved(id: ConversationId): boolean {
        const meta = this.sessionMeta(id);

        return meta !== undefined && isReservedRoutineRun(meta);
    }

    /** Check sharing without using it to resolve identity (canSee itself needs bot identity). */
    isOwnerPrivateSession(
        owner: User,
        id: ConversationId,
        visibility?: { reservedRoutineRun: true },
    ): boolean {
        return (
            this.canSee(owner, id, visibility) &&
            !this.config.hasSessionInvite(String(id), this.now()) &&
            !this.config.hasGuestInvite((scope, role) =>
                this.canSee(
                    { ...owner, id: "", role, sessions: scope === undefined ? undefined : [scope] },
                    id,
                    visibility,
                ),
            ) &&
            !this.config.users.some(
                (user) =>
                    user.id !== owner.id &&
                    (user.sessions?.includes(String(id)) === true ||
                        this.canSee(user, id, visibility)),
            )
        );
    }

    requireSee(user: User, id: ConversationId, options?: SessionVisibility): void {
        if (!this.canSee(user, id, options)) {
            throw new HttpError(404, "This session is not shared with you.");
        }
    }

    /** Viewers read, chat, and react; they never make Pi do anything. */
    requireSteer(user: User): void {
        if (user.role === "viewer") {
            throw new HttpError(
                403,
                "You can view this session but not steer Pi. Ask the owner for steering rights.",
            );
        }
    }

    /** While take turns is on, only the driver sends to Pi or changes its settings. */
    async requireDriver(id: ConversationId, user: User): Promise<void> {
        this.requireSteer(user);
        this.requireWritable(id);
        const turns = await this.harness.snapshot(TurnsDoc, this.rootOf(id), context);

        if (turns?.on !== true || turns.driver === user.id) {
            return;
        }

        const driver = turns.driver === undefined ? undefined : this.config.userById(turns.driver);

        throw new HttpError(
            409,
            driver === undefined
                ? "Take turns is on: take the wheel first."
                : `${driver.name} is driving. Ask to drive first.`,
        );
    }

    #noteChat(id: ConversationId, messages: readonly ChatMessage[] | undefined): boolean {
        const last = messages?.findLast((message) => message.kind !== "event");
        const key = String(id);
        const before = this.#lastChat.get(key);

        if (last === undefined) {
            return this.#lastChat.delete(key);
        }

        if (before?.at === last.at && before.userId === last.userId) {
            return false;
        }

        this.#lastChat.set(key, { at: last.at, userId: last.userId });

        return true;
    }

    #noteSubagents(id: ConversationId, doc: SubagentsValue | null | undefined): void {
        const agents = doc?.agents ?? {};
        let changedParent = false;

        for (const record of Object.values(agents)) {
            if (this.#parents.get(record.conversationId) !== id) {
                this.#parents.set(record.conversationId, id);
                changedParent = true;
            }
        }

        if (changedParent) {
            this.spend.reindexCosts();
        }

        const had = this.#subagents.has(id);

        if (Object.keys(agents).length === 0) {
            this.#subagents.delete(id);
        } else {
            this.#subagents.set(id, { agents: { ...agents }, reporting: reportingOf(doc) });
        }

        // A Group room's subagents show in its Group's tasks and lineage: its open tabs read them again.
        const groupRoom = this.sessionMeta(this.rootOf(id))?.groupRoom;

        if (groupRoom !== undefined && (had || this.#subagents.has(id))) {
            this.groups.notifyChanged(groupRoom.groupId);
        }
    }

    #noteBackground(
        id: ConversationId,
        doc: { items: Record<string, BackgroundTask> } | null | undefined,
    ): boolean {
        const running = Object.values(doc?.items ?? {}).filter(
            (item) => item.status === "running" || item.status === "starting",
        ).length;

        if (running === (this.#background.get(id) ?? 0)) {
            return false;
        }

        const groups = new Set<string>();

        for (const item of Object.values(doc?.items ?? {})) {
            const scope = item.antigravity?.scope;

            if (scope?.kind === "group") {
                groups.add(scope.groupId);
            }
        }

        for (const group of groups) {
            this.groups.notifyChanged(group);
        }

        if (running === 0) {
            this.#background.delete(id);
        } else {
            this.#background.set(id, running);
        }

        return true;
    }

    /** Folder holding one session's background logs and exit files, created with mode 0700 when requested. */
    backgroundFolder(id: ConversationId, create = false): string | undefined {
        if (this.isDeleted(id)) {
            return undefined;
        }

        const meta = this.sessionMeta(id);

        if (meta === undefined || this.parentOf(id) !== undefined) {
            return undefined;
        }

        const name = String(id);

        if (!/^[1-9]\d*$/.test(name)) {
            return undefined;
        }

        const folder = join(this.dataDir, "background", name);

        if (create) {
            mkdirSync(folder, { recursive: true, mode: 0o700 });
        }

        return folder;
    }

    /**
     * Every subagent, by the session it works in (its parent's, or the session its parent's chain started from), as the
     * subagents board shows it: the subagents bar's view, with the session and the call it waits on, if any.
     */
    #subagentsBySession(): Map<string, SubagentEntry[]> {
        const asks = new Map<ConversationId, ApprovalRequest>();

        for (const approval of this.approvals.all()) {
            if (!asks.has(approval.conversationId)) {
                asks.set(approval.conversationId, approval);
            }
        }

        const sessions = new Map<string, SubagentEntry[]>();

        for (const [parent, { agents, reporting }] of this.#subagents) {
            const session = String(this.rootOf(parent));

            if (this.#sessions[session] === undefined) {
                continue;
            }

            const list = sessions.get(session) ?? [];

            for (const [name, record] of Object.entries(agents)) {
                const ask = asks.get(record.conversationId);

                list.push({
                    id: Number(session),
                    ...subagentView(
                        name,
                        record,
                        this.#busy.has(record.conversationId),
                        reporting.has(name),
                        this.subagentModel(record.conversationId),
                    ),
                    ...(ask === undefined
                        ? {}
                        : {
                              waiting: true,
                              approval: { tool: ask.tool, subject: ask.subject.slice(0, 200) },
                          }),
                });
            }

            sessions.set(session, list);
        }

        return sessions;
    }

    /**
     * The built-in tools that only read, as their own definitions mark them (`readOnlyHint`): the modules' and Nadi's
     * own, plus Pi Durable's native read. Do not trust annotations on a wrapped agent tool.
     */
    readOnlyTools(): Set<string> {
        return new Set(["read", ...this.loader.readOnlyBuiltIns(), ...this.#ownReadOnly]);
    }

    /** A session's failed subagents that nobody dealt with, every one, newest first: for Dismiss on its row. */
    failedSubagentsOf(session: ConversationId): { conversationId: number; at: number }[] {
        return failedSubagents(this.#subagentsBySession().get(String(session)) ?? [], Infinity);
    }

    /**
     * Every subagent in the sessions this person can see, for the subagents board, but a session's oldest finished ones
     * past `BOARD_FINISHED`. Archived sessions are left out, unless one of their subagents works or waits there.
     */
    subagents(user?: User): SubagentEntry[] {
        const all: SubagentEntry[] = [];

        for (const [id, list] of this.#subagentsBySession()) {
            const session = Number(id) as unknown as ConversationId;

            if (this.scratch.contains(session)) {
                continue;
            }

            if (
                user === undefined
                    ? this.#sessions[id]?.groupRoom !== undefined && !this.#groupRooms.has(id)
                    : !this.canOpen(user, session)
            ) {
                continue;
            }

            if (chatIsArchived(this.#sessions[id]) && !list.some((entry) => entry.busy)) {
                continue;
            }

            all.push(...forBoard(list));
        }

        return all;
    }

    /**
     * A tab opened or closed the subagents board: while open, it gets every subagent with each session list. A request
     * numbered `seq` below one already taken arrived late, and is dropped.
     */
    setBoard(user: User, connection: string, on: boolean, seq?: number): void {
        for (const client of this.#clients) {
            if (client.user.id !== user.id || client.connection !== connection) {
                continue;
            }

            if (seq !== undefined) {
                if (seq <= (client.boardSeq ?? -Infinity)) {
                    continue;
                }

                client.boardSeq = seq;
            }

            client.board = on;
            client.boardSent = undefined;

            if (on) {
                this.#sendBoard(client, this.subagents(client.user));
            }
        }
    }

    /** Send a tab's board its subagents, unless they are what it last got. */
    #sendBoard(client: Client, entries: SubagentEntry[]): void {
        const json = JSON.stringify(entries);

        if (json !== client.boardSent) {
            client.boardSent = json;
            client.send("subagents", entries);
        }
    }

    /** A conversation's shared view, opened when no tab has it open. Hand it to `releaseRoom` when done with it. */
    async room(id: ConversationId): Promise<Room> {
        let pending = this.#rooms.get(id);

        if (pending === undefined) {
            pending = (async () => {
                const conversation = await this.harness.conversation(id, context);

                if (conversation === undefined) {
                    throw new HttpError(404, `Conversation ${String(id)} does not exist`);
                }

                const room = new Room(this, id);

                await room.open(conversation);
                await room.readConfiguredPreloads();

                return room;
            })();
            this.#rooms.set(id, pending);
            pending.catch(() => this.#rooms.delete(id));
        }

        return pending;
    }

    /** A conversation's shared view if it is open now; undefined otherwise, without opening it. */
    openRoom(id: ConversationId): Promise<Room> | undefined {
        return this.#rooms.get(id);
    }

    /** Close a room shortly after its last tab (or peek tile) left, unless one comes back first. */
    releaseRoom(room: Room): void {
        if (room.clients.size === 0 && room.peekers.size === 0) {
            room.closeLater(() => this.#rooms.delete(room.id));
        }
    }

    /** All signed-in models, with Pi's enabledModels scope marked for the picker. */
    async modelList() {
        // Pi settings are read from JSON; the SDK expects an array of strings.
        const configured = this.settings.getEnabledModels();
        const patterns = Array.isArray(configured)
            ? configured.filter((pattern): pattern is string => typeof pattern === "string")
            : [];
        // The scope asks Pi which models are available, which reads its sign-ins: one that cannot be read leaves the
        // scope out, as in a picker without one, rather than failing `hello` and with it every tab.
        const { scopedModels } =
            patterns.length > 0
                ? await resolveModelScopeWithDiagnostics(patterns, this.models).catch(() => ({
                      scopedModels: [],
                  }))
                : { scopedModels: [] };

        return modelList(this.models, this.signInNeeded, scopedModels);
    }

    async #helloReads(user: User) {
        const reads = [
            this.modelList(),
            this.guardStatus(),
            this.#functionModelSettings(user),
            this.folderFavorites.list(user),
            this.sidebarLayout.hello(user),
            this.userAttention.hello(user),
        ] as const;

        // Keep the tab hello tracked until every sibling read has stopped, even if one fails.
        for (const result of await Promise.allSettled(reads)) {
            if (result.status === "rejected") {
                throw result.reason;
            }
        }

        const [models, guard, settings, favorites, layout, attention] = await Promise.all(reads);

        return [models, guard, settings, favorites, { ...layout, ...attention }] as const;
    }

    async hello(user: User) {
        const favoritesRevision = this.folderFavorites.revision;
        const [models, guard, functionModels, favorites, sidebarLayout] =
            await this.#helloReads(user);
        // A live hello must not replace a favorites update sent while a slower read (e.g. guard) was pending.
        const folderFavorites =
            favoritesRevision === this.folderFavorites.revision
                ? favorites
                : await this.folderFavorites.list(user);

        return {
            user: {
                id: user.id,
                name: user.name,
                role: user.role,
                ...(user.face === undefined ? {} : { face: user.face }),
                ...(user.sessions === undefined ? {} : { sessions: user.sessions.map(Number) }),
            },
            users: this.people(user),
            models,
            guard,
            server: {
                nadiVersion: nadiVersion(),
                supervised: this.supervised,
                startedAt: this.startedAt,
                home: homedir(),
                defaultCwd: this.defaultCwd,
                extensions: this.loader.extensionNames(),
                // The browser modules this person's tabs load (`extension-ui.js`), each with the tools its module
                // installs: the only ones whose calls it may describe (`nadi.toolCall`).
                ui: this.#browserModules(user),
                // The commands this person may run: viewers none, guests the ones for conversations.
                extensionCommands: this.webs
                    .commands()
                    .filter(
                        (command) =>
                            user.role === "owner" ||
                            (user.role === "guest" && command.scope === "conversation"),
                    ),
                // Tells the web app this server has people chat and typing indicators.
                chat: true,
                profileFirstSubmit: true,
                samskaraOptOut: true,
                // Manual refresh reloads shared model configuration and catalogs; only the owner may start it.
                refreshModels: user.role === "owner",
                // Tells the web app this server sends peek tiles (`POST /api/peeks`, `peek` events).
                peeks: true,
                // Tells the web app this server switches a live stream's focused session (`POST /api/focus`).
                focus: true,
                // Sessions tabs keep are good for this run of the server (`have`).
                build: this.build,
                // Live digest of web/, refreshed on web edits and hello so hot updates and restarts stay in sync.
                webBuild: this.refreshWebBuild(),
                // Off keeps sessions in tab memory only; the browser drops its device copy.
                deviceCache:
                    (process.env.NADI_SESSION_CACHE ?? process.env.PI_POCKET_SESSION_CACHE) !==
                    "off",
                // This server's clock: peek tiles compare the browser's looks with when runs ended here.
                now: Date.now(),
                // Collaboration features: 2 adds roles, take turns, reactions, pins, notes, mentions, and push.
                collab: 2,
                reactions: REACTIONS,
                approvalRule: this.config.approvalRule,
                // The model and thinking level new sessions start with, or null for the last one picked.
                defaultModel: this.config.defaultModel ?? null,
                ...functionModels,
                // The theme and colors of browsers that have not chosen their own, or null for the app's own.
                themeDefault: this.config.themeDefault ?? null,
                // The models Pi may start subagents on besides their session's own: the owner's to see and change.
                ...(user.role === "owner"
                    ? {
                          subagentModels: [...this.config.subagentModels],
                          noidCompactAt: this.nadiCompaction.compactAt,
                          uiPrefs: this.config.uiPrefs ?? {},
                      }
                    : {}),
                // This person's bots have the session tools (`session-tools.ts`).
                sessionTools: this.sessionTools.available(user),
            },
            folderFavorites,
            ...sidebarLayout,
            // Every theme folder, for Appearance and for the look this tab uses (`theme.js`).
            themes: this.themes.list(user.role === "owner"),
        };
    }

    #browserModules(user: User) {
        const tools = new Map(
            this.loader
                .list()
                .map((each) => [
                    each.file.replace(/\.ts$/, ""),
                    each.extensions.flatMap((extension) => extension.tools),
                ]),
        );

        return this.webs
            .clients(user)
            .map((each) => ({ ...each, tools: tools.get(each.module) ?? [] }));
    }

    /** A tab's hello: what everyone gets, and the id of its own connection, which its peek lists name. */
    #helloFor(client: Client, hello: Awaited<ReturnType<NadiApp["hello"]>>) {
        return { ...hello, connection: client.connection };
    }

    #scheduleSessions(): void {
        if (this.#closing !== undefined || this.#sessionsTimer !== undefined) {
            return;
        }

        this.#sessionsTimer = setTimeout(() => {
            this.#sessionsTimer = undefined;
            let all: ReturnType<NadiApp["sessions"]> | undefined;
            let board: SubagentEntry[] | undefined;
            let shared: SessionsShared | undefined;
            // Everyone but the owner gets a list of their own: bots are the owner's alone, and scoped people see theirs.
            const lists = new Map<string, ReturnType<NadiApp["sessions"]>>();
            // Each list's JSON, worked out once however many tabs get it.
            const jsons = new Map<ReturnType<NadiApp["sessions"]>, string>();

            for (const client of this.#clients) {
                const user = client.user;
                const whole = isUnscopedOwnerUser(user);

                shared ??= this.#sessionsShared();
                const options = { browser: true, shared };
                let list = whole
                    ? (all ??= this.#sessionList(undefined, options))
                    : lists.get(user.id);

                if (list === undefined) {
                    list = this.#sessionList(user, options);
                    lists.set(user.id, list);
                }

                let json = jsons.get(list);

                if (json === undefined) {
                    json = JSON.stringify(list);
                    jsons.set(list, json);
                }

                this.#sendSessions(client, list, json);

                if (client.board === true) {
                    this.#sendBoard(
                        client,
                        whole ? (board ??= this.subagents()) : this.subagents(user),
                    );
                }
            }

            // A Scratch started, ended, worked or finished: the chat it came from shows it, if a tab has it open.
            const origins = this.scratch.origins();

            for (const origin of new Set([...origins, ...this.#scratchOrigins])) {
                void this.#rooms.get(origin)?.then(
                    (room) => room.schedule(),
                    () => {},
                );
            }

            this.#scratchOrigins = origins;
        }, 400);
    }

    /** Bounded, strictly authorized lineage tree (forks, linked sessions, and owner delegations) for one session. */
    sessionLineage(id: ConversationId, user: User) {
        if (this.sessionMeta(this.rootOf(id))?.scratch !== undefined) {
            throw new HttpError(404, "This session is not shared with you.");
        }

        return getSessionLineage(this, user, id);
    }

    #noteRoutineKinds(homeId: ConversationId, items: Record<string, Schedule>): void {
        const prefix = `${String(homeId)}:`;
        let changed = false;

        for (const key of [...this.#routineInfo.keys()]) {
            if (key.startsWith(prefix) && !Object.hasOwn(items, key.slice(prefix.length))) {
                this.#routineInfo.delete(key);
                changed = true;
            }
        }

        for (const [scheduleId, item] of Object.entries(items)) {
            const key = `${prefix}${scheduleId}`;
            const next = routineMetaOf(item);

            if (!sameRoutineMeta(this.#routineInfo.get(key), next)) {
                this.#routineInfo.set(key, next);
                changed = true;
            }
        }

        if (changed) {
            this.#scheduleSessions();
        }
    }

    async #readRoutineKind(homeId: number, scheduleId: string): Promise<void> {
        if (this.#closing !== undefined) {
            return;
        }

        const key = `${homeId}:${scheduleId}`;

        this.#routineInfo.set(key, this.#routineInfo.get(key));

        try {
            const doc = await this.harness.snapshot(
                ScheduleDoc,
                homeId as unknown as ConversationId,
                context,
            );

            if (this.#closing !== undefined) {
                return;
            }

            const item = doc?.items[scheduleId];
            const next = item === undefined ? undefined : routineMetaOf(item);

            if (!sameRoutineMeta(this.#routineInfo.get(key), next)) {
                this.#routineInfo.set(key, next);
                this.#scheduleSessions();
            }
        } catch {
            // Schedule doc unavailable yet; session stays listed with its routine id.
        }
    }

    /** Whether `id` is an empty per-run routine container home (no own deliveries or turns). */
    isEmptyRoutineHome(id: ConversationId): boolean {
        const meta = this.#sessions[String(id)];

        if (meta?.routine === undefined || meta.routineRun !== undefined) {
            return false;
        }

        const info = this.#routineInfo.get(`${String(id)}:${meta.routine}`);

        return (
            info?.perRun === true &&
            meta.lastEndedAt === undefined &&
            this.#endedAt.get(id) === undefined &&
            !this.#failed.has(id) &&
            !this.#scriptFailed.has(id)
        );
    }

    /**
     * Delegated chats made before the hand-off record kept its source (`DelegationsDoc.chats`): the creating task's
     * conversation, read once. The list only: never spend or Group provenance (`sourceOf`).
     */
    async #readHandedFrom(): Promise<void> {
        const PREFIX = "profile-delegation:";
        let found = false;

        for (const [id, meta] of Object.entries(this.#sessions)) {
            const key = meta.profileSession?.requestKey;
            const task = key?.startsWith(PREFIX) ? /:delegation-(\d+)$/.exec(key)?.[1] : undefined;

            if (
                task === undefined ||
                this.bots.delegations.sourceOf(Number(id) as unknown as ConversationId)
            ) {
                continue;
            }

            try {
                const record = await this.harness.getTask(
                    Number(task) as unknown as TaskId,
                    context,
                );

                if (record !== undefined && Number(record.conversationId) !== Number(id)) {
                    this.#handedFrom.set(id, Number(record.conversationId));
                    found = true;
                }
            } catch {
                // A task gone or unreadable: the chat stays a top row, as before.
            }
        }

        if (found) {
            this.#scheduleSessions();
        }
    }

    /** read what a bot last said (bounded concurrency so cold bot lists don't starve room opens), then tell the lists. */
    async #readLastSaid(id: string): Promise<void> {
        this.#lastSaid.set(id, this.#lastSaid.get(id));

        if (this.#lastSaidQueued.has(id)) {
            return;
        }

        this.#lastSaidQueued.add(id);
        this.#lastSaidQueue.push(id);
        this.#drainLastSaid();
    }

    #drainLastSaid(): void {
        if (this.#closing !== undefined) {
            this.#lastSaidQueue.length = 0;
            this.#lastSaidQueued.clear();

            return;
        }

        const MAX_IN_FLIGHT = 4;

        while (this.#lastSaidInFlight < MAX_IN_FLIGHT && this.#lastSaidQueue.length > 0) {
            const id = this.#lastSaidQueue.shift()!;

            this.#lastSaidQueued.delete(id);
            this.#lastSaidInFlight++;
            void this.transcripts
                .lastSaid(Number(id) as unknown as ConversationId)
                .then(
                    (said) => {
                        if (said !== this.#lastSaid.get(id)) {
                            this.#lastSaid.set(id, said);
                            this.#scheduleSessions();
                        }
                    },
                    () => {
                        // A conversation that cannot be read yet shows its role instead.
                    },
                )
                .finally(() => {
                    this.#lastSaidInFlight--;
                    this.#drainLastSaid();
                });
        }
    }

    /** Send a tab its session list, unless it is what the tab last got: the list is large, and changes come often. */
    #sendSessions(
        client: Client,
        sessions: ReturnType<NadiApp["sessions"]>,
        json = JSON.stringify(sessions),
    ): void {
        if (json !== client.sessionsSent) {
            client.sessionsSent = json;
            client.send("sessions", sessions);
        }
    }

    /**
     * The call each session waits on, by session: the oldest one waiting there or in a subagent of it, as a tile's peek
     * shows its calls, cut short (the list goes to every tab), and how many wait.
     */
    #oldestAsks(includeHost: boolean): Map<string, SessionAsk> {
        const asks = new Map<string, SessionAsk>();

        for (const request of this.approvals.all()) {
            if (request.hostLaunch && !includeHost) {
                continue;
            }

            // The owner sees a linked worker's card once, on its lead's row; the card still runs in the worker.
            const target =
                request.hostLaunch || (includeHost && this.#bubblesToLead(request))
                    ? (request.bubbleTo ?? request.conversationId)
                    : request.conversationId;
            const session = String(this.rootOf(target));
            const kept = asks.get(session);

            if (kept !== undefined && kept.at <= request.createdAt) {
                kept.count++;

                continue;
            }

            asks.set(session, {
                ...approvalView(request, ASK_SUBJECT, ASK_REASON),
                conversationId: Number(request.hostLaunch ? target : request.conversationId),
                at: request.createdAt,
                count: (kept?.count ?? 0) + 1,
            });
        }

        return asks;
    }

    /** A linked `team` worker's card shown in its lead's chat (`origin-escalation.ts`). */
    #bubblesToLead(request: ApprovalRequest): boolean {
        const lead = this.sessionMeta(this.rootOf(request.conversationId))?.linkedFrom?.id;

        return lead !== undefined && Number(request.bubbleTo) === lead;
    }

    /** What every person's session list is built from alike: worked out once for all the lists of one broadcast. */
    #sessionsShared(): SessionsShared {
        const delegations = this.bots.delegations;
        let reviews: SessionsShared["reviews"] | undefined;
        let ownerAsks: Map<string, SessionAsk> | undefined;
        let otherAsks: Map<string, SessionAsk> | undefined;

        return {
            subagents: this.#subagentsBySession(),
            asksFor: (user) =>
                user === undefined || isUnscopedOwnerUser(user)
                    ? (ownerAsks ??= this.#oldestAsks(true))
                    : (otherAsks ??= this.#oldestAsks(false)),
            get reviews() {
                // Only owner-browser lists read this; tabs in the same broadcast share the result.
                return (reviews ??= delegations.reviewsBySource());
            },
        };
    }

    /** The session list, with who is in each session and its newest chat message. Each person sees what they may open. */
    sessions(user?: User) {
        return this.#sessionList(user);
    }

    /**
     * The session list as lineage reads it: the same rows and visibility, but from memory alone. It never starts reading
     * a bot chat's last words or a routine's kind, which would open cold transcripts and schedules.
     */
    lineageSessions(user: User) {
        return this.#sessionList(user, { hydrate: false });
    }

    /**
     * A conversation's subagents as its subagents bar shows them, for a person who may open it; none otherwise. Read
     * from memory only: lineage never opens a room for them.
     */
    subagentChildrenOf(user: User, parent: ConversationId): SubagentRow[] {
        const of = this.#subagents.get(parent);

        if (of === undefined || !this.canOpen(user, parent)) {
            return [];
        }

        return Object.entries(of.agents)
            .filter(([, record]) => this.canOpen(user, record.conversationId))
            .map(([name, record]) => ({
                ...subagentView(
                    name,
                    record,
                    this.#busy.has(record.conversationId),
                    of.reporting.has(name),
                    this.subagentModel(record.conversationId),
                ),
                ...this.subagentIdentity(user, name, record),
            }));
    }

    /** The conversation that spawned a subagent, when this person may open both; undefined otherwise. */
    subagentParentOf(user: User, child: ConversationId): ConversationId | undefined {
        const parent = this.#parents.get(child);

        return parent !== undefined && this.canOpen(user, child) && this.canOpen(user, parent)
            ? parent
            : undefined;
    }

    #sessionList(
        user?: User,
        { browser = false, shared = this.#sessionsShared(), hydrate = true } = {},
    ) {
        const people = new Map<string, Map<string, string>>();
        // A session waits when any call in it does: its oldest is the one the list names.
        const { subagents } = shared;
        const asks = shared.asksFor(user);
        // An absent user in a broadcast represents the cached list for unscoped owner tabs only.
        const botSidebar = browser && isUnscopedOwnerUser(user);

        for (const client of this.#clients) {
            // A pane still shows the same chat when focus moves. Only room presence tracks focus alone.
            for (const id of [client.conversationId, ...(client.watched?.keys() ?? [])]) {
                if (id === undefined) {
                    continue;
                }

                const key = String(id);
                const here = people.get(key) ?? new Map<string, string>();

                here.set(client.user.id, client.user.name);
                people.set(key, here);
            }
        }

        const rows = Object.entries(this.#sessions)
            .filter(([id, meta]) => this.#listed(id, meta, user, botSidebar))
            .map(([id, meta]) => {
                const convId = Number(id) as unknown as ConversationId;
                const model = this.modelIdOf(convId);
                const busy =
                    this.#busy.has(convId) ||
                    (isUnscopedOwnerUser(user) && this.schedules.isScripting(convId));
                const here = [...(people.get(id) ?? new Map<string, string>())].map(
                    ([userId, name]) => ({ id: userId, name }),
                );
                const chat = this.#lastChat.get(id);

                const endedAt = this.#endedAt.get(convId) ?? meta.lastEndedAt;
                const counts = countSubagents(subagents.get(id) ?? []);
                const failure =
                    this.#failed.get(convId) ??
                    (isUnscopedOwnerUser(user) ? this.#scriptFailed.get(convId) : undefined);
                const failedAgents = failedSubagents(subagents.get(id) ?? []);
                const ask = asks.get(id);
                const visible = this.#visibleSessionMeta(id, meta, user, hydrate);

                return {
                    id: Number(id),
                    ...visible,
                    ...(botSidebar && isBotSidebarSession(meta, visible.profileId)
                        ? { botSidebarSession: true as const }
                        : {}),
                    busy,
                    waiting: asks.has(id),
                    ...this.#visibleBackground(user, Number(id) as ConversationId),
                    ...(endedAt === undefined ? {} : { endedAt }),
                    ...(failure === undefined ? {} : { failed: true, failure }),
                    ...(failedAgents.length === 0 ? {} : { failedAgents }),
                    ...(ask === undefined ? {} : { approval: ask }),
                    ...(model === undefined ? {} : { model }),
                    ...(here.length === 0 ? {} : { people: here }),
                    ...(chat === undefined ? {} : { chatAt: chat.at, chatBy: chat.userId }),
                    ...(counts === undefined ? {} : { subagents: counts }),
                };
            })
            .sort((a, b) => b.updatedAt - a.updatedAt);

        // The shared reviews are private even when the rest of the origin row is visible to other users.
        const reviews = botSidebar ? shared.reviews : undefined;

        if (!reviews?.size) {
            return rows;
        }

        return rows.map((row) => {
            const review = reviews.get(String(row.id));

            return review === undefined ? row : { ...row, ...review };
        });
    }

    listedForLinks(user: User, id: number): boolean {
        const meta = this.#sessions[String(id)];

        return meta !== undefined && this.#listed(String(id), meta, user, false);
    }

    /** Group rooms list only in the unscoped owner's own browser lists: never bots' tools, nor anyone else. */
    #listed(id: string, meta: SessionMeta, user: User | undefined, ownerBrowser: boolean): boolean {
        if (meta.scratch !== undefined) {
            return false;
        }

        if (meta.groupRoom !== undefined) {
            return (
                ownerBrowser &&
                this.#groupRooms.has(id) &&
                (user === undefined || this.canOpen(user, Number(id) as ConversationId))
            );
        }

        return (
            !isReservedRoutineRun(meta) &&
            (user === undefined || this.canSee(user, Number(id) as ConversationId))
        );
    }

    #visibleBackground(user: User | undefined, id: ConversationId) {
        if (!isUnscopedOwnerUser(user)) {
            return {};
        }

        const background = this.#background.get(id);

        return background === undefined ? {} : { background };
    }

    #ownerRoutineProjection(
        id: string,
        meta: SessionMeta,
        user: User | undefined,
        hydrate: boolean,
    ) {
        const { routine } = meta;

        if (routine === undefined || !isUnscopedOwnerUser(user)) {
            return {};
        }

        const homeId = meta.routineRun?.home ?? Number(id);
        const key = `${homeId}:${routine}`;

        if (hydrate && !this.#routineInfo.has(key)) {
            void this.#readRoutineKind(homeId, routine);
        }

        const info = this.#routineInfo.get(key);
        const isHome = meta.routineRun === undefined;
        const convId = Number(id) as unknown as ConversationId;
        const emptyHome = isHome && this.isEmptyRoutineHome(convId);
        const heldHome = isHome && info?.held === true;

        return {
            ...ownerRoutineField(routine, info?.kind, user),
            ...(emptyHome ? { routineEmptyHome: true as const } : {}),
            ...(heldHome ? { routineHeld: true as const } : {}),
        };
    }

    #visibleSessionMeta(
        id: string,
        meta: SessionMeta,
        user?: User,
        hydrate = true,
    ): Omit<SessionMeta, "fromPi" | "profileSession" | "chatArchived"> & {
        botRetired?: true;
        profileId?: string;
        said?: string;
        routineKind?: RoutineKind;
        routineEmptyHome?: true;
        routineHeld?: true;
        linkedOrigin?: true;
        worksFor?: ReturnType<Bots["of"]>;
        workerBot?: WorkerBot;
        workerName?: string;
        memory?: WorkerMemory;
        groupName?: string;
        delegatedFrom?: { id: number };
    } {
        // Neither the Pi import source nor the fresh chat's private policy and receipt belong in the list.
        const {
            fromPi: _fromPi,
            profileSession,
            linkedFrom,
            chatArchived: _chatArchived,
            routine: _routine,
            routineQuiet: _routineQuiet,
            ...shown
        } = meta;
        const profileId = profileSession && this.#sessions[String(profileSession.anchor)]?.bot?.id;

        if (hydrate && meta.bot !== undefined && !this.#lastSaid.has(id)) {
            void this.#readLastSaid(id);
        }

        const said = this.#lastSaid.get(id);
        const convId = Number(id) as unknown as ConversationId;
        const groupName = meta.groupRoom === undefined ? undefined : this.#groupRooms.get(id);
        // Who handed this chat its work: owner-only, like the delegations in a session's lineage.
        const source = isUnscopedOwnerUser(user)
            ? (this.bots.delegations.sourceOf(convId) ?? this.#handedFrom.get(id))
            : undefined;
        const identity = {
            ...shown,
            ...this.#ownerRoutineProjection(id, meta, user, hydrate),
            ...sessionArchiveFlags(meta),
            ...(profileId === undefined ? {} : { profileId }),
            ...(said === undefined ? {} : { said }),
            ...(groupName === undefined ? {} : { groupName }),
            ...(source === undefined || this.#sessions[String(source)] === undefined
                ? {}
                : { delegatedFrom: { id: Number(source) } }),
        };

        if (linkedFrom === undefined) {
            return identity;
        }

        // Linking does not share the origin. Approval cards can still say whose rules the session follows.
        const worksFor = meta.bot === undefined ? this.bots.of(convId) : undefined;

        return {
            ...identity,
            ...this.#visibleLink(convId, linkedFrom, user),
            ...(worksFor === undefined ? {} : { worksFor }),
        };
    }

    #visibleLink(child: ConversationId, link: NonNullable<SessionMeta["linkedFrom"]>, user?: User) {
        const { id, role } = link;

        if (!this.#sessions[String(id)] || (user && !this.canSee(user, id as ConversationId))) {
            return { linkedOrigin: true as const };
        }

        if (user && !isUnscopedOwner(this, user)) {
            return { linkedFrom: { id, role } };
        }

        return {
            linkedFrom: link,
            workerName: link.name,
            ...this.#workerIdentity(child, link.agent),
        };
    }

    // Display only. The binding wins over the spawn label, never over approval ownership.
    #workerIdentity(id: ConversationId, agent?: string) {
        const child =
            workerOf(this, id)?.child ?? this.workerBindings().namedChildren?.[String(id)];

        if (!child && !agent) {
            return {};
        }

        // One lookup index per committed catalogue, shared by list, live room and lineage.
        if (!this.#workerBots) {
            this.#workerBots = new Map();

            for (const {
                bot: { id, name },
            } of this.bots.list({ archived: true })) {
                const bot = { id, name };

                this.#workerBots.set(id, bot);
                this.#workerBots.set(`name:${name}`, bot);
            }
        }

        const workerBot = this.#workerBots.get(child?.bot ?? `name:${agent}`);

        return { workerBot, memory: child?.memory };
    }

    subagentIdentity(user: User, workerName: string, record: SubagentRecord) {
        if (!isUnscopedOwner(this, user)) {
            return {};
        }

        const { workerBot, memory } = this.#workerIdentity(record.conversationId, record.agent);
        const agent = workerBot?.name ?? record.agent;

        return {
            agent,
            workerName,
            botId: workerBot?.id,
            botName: agent,
            memory,
            role: record.role,
        };
    }

    /**
     * The model a subagent runs on, for its row in the subagents bar and on the board, and whether it is another model
     * than its parent's; none before its agent is known.
     */
    subagentModel(id: ConversationId): SubagentModel | undefined {
        const agent = this.#agents.get(id);
        const ref = agent?.model;

        if (ref === undefined) {
            return undefined;
        }

        const parent = this.#parents.get(id);
        const theirs = parent === undefined ? undefined : this.#agents.get(parent)?.model;

        return {
            name: this.models.getModel(ref.provider, ref.modelId)?.name ?? ref.modelId,
            ...(agent?.thinkingLevel === undefined ? {} : { thinking: agent.thinkingLevel }),
            ...(theirs !== undefined &&
            (theirs.provider !== ref.provider || theirs.modelId !== ref.modelId)
                ? { other: true as const }
                : {}),
        };
    }

    /** The id of the model a conversation runs on, as the session list gives it. */
    modelIdOf(id: ConversationId): string | undefined {
        return this.#agents.get(id)?.model?.modelId;
    }

    isBusy(id: ConversationId): boolean {
        return this.#busy.has(id);
    }

    /**
     * Why the session's last run failed, while it is idle after it: also a failure that left no failed answer, such as
     * a compaction that could not be written (Pi Pocket be7d9853). Undefined once a run starts again.
     */
    runFailure(id: ConversationId): string | undefined {
        return this.#busy.has(id) ? undefined : this.#failed.get(id);
    }

    /** The conversations with a run going. */
    busyConversations(): ConversationId[] {
        return [...this.#busy];
    }

    /** The catalogue entry of a session; undefined for subagents and other conversations. */
    sessionMeta(id: ConversationId): SessionMeta | undefined {
        return this.#sessions[String(id)];
    }

    /** The committed worker bindings (`worker-context.ts`), read synchronously. */
    workerBindings(): Readonly<WorkerBindings> {
        return this.#workerBindings;
    }

    #policiesCommitted(policies: BotPolicies | null | undefined): void {
        this.#workerBindings = {
            namedChildren: policies?.namedChildren ?? {},
            selfWorkers: policies?.selfWorkers ?? {},
        };
        this.invalidateSkillPickers();
    }

    /** Every session's catalogue entry, by id. */
    sessionCatalogue(): Readonly<Record<string, SessionMeta>> {
        return this.#sessions;
    }

    /** When a session's last run ended (hydrated from persisted `lastEndedAt` across restarts). */
    endedAt(id: ConversationId): number | undefined {
        return this.#endedAt.get(id) ?? this.#sessions[String(id)]?.lastEndedAt;
    }

    /**
     * Project transient owner-only script-only routine activity into session lists without touching
     * model-run `isBusy()` or bumping `updatedAt` before a non-silent outcome is known.
     */
    noteScriptBusyChanged(id: ConversationId, _active: boolean): void {
        const meta = this.#sessions[String(id)];

        if (meta === undefined || chatIsArchived(meta)) {
            return;
        }

        this.#scheduleSessions();
    }

    #noteModelRunEnded(id: ConversationId, at: number, failure: string | undefined): void {
        if (failure === undefined) {
            this.#scriptFailed.delete(id);
        }

        const unread = () => {
            this.#endedAt.set(id, at);
            this.#movedUp(id, at, { bumpUpdated: false, recordEnded: true });
        };

        // A routine run settled quietly ends without an unread mark; whether it did is read once it is stored (SP-06).
        if (this.#sessions[String(id)]?.routineQuiet !== undefined) {
            this.schedules.quietEnded(id, failure, unread);
        } else {
            unread();
        }
    }

    /**
     * Record completion of a non-silent script-only routine so the sidebar shows `finishedUnseen` unread
     * (and owner-only script failure state on error) without mutating model `#failed` or `RunFailureDoc`.
     */
    noteScriptRunFinished(
        id: ConversationId,
        ran: { outcome: "delivered" | "silent" } | { outcome: "failed"; reason: string },
        at: number,
    ): void {
        if (ran.outcome === "silent") {
            return;
        }

        const meta = this.#sessions[String(id)];

        if (meta === undefined || chatIsArchived(meta)) {
            return;
        }

        this.#endedAt.set(id, at);
        this.#movedUp(id, at, { bumpUpdated: true, recordEnded: true });

        // Keep script failure state strictly in the owner-only `#scriptFailed` projection (never touch model RunFailureDoc).
        if (meta.routine !== undefined) {
            if (ran.outcome === "failed") {
                this.#scriptFailed.set(id, ran.reason);
            } else {
                this.#scriptFailed.delete(id);

                if (this.#failed.delete(id)) {
                    this.#storeRunFailure(id, undefined);
                }
            }
        }

        this.#scheduleSessions();
    }

    async conversationTitle(id: ConversationId): Promise<string> {
        const meta = this.#sessions[String(id)];

        if (meta !== undefined) {
            return meta.title ?? "New session";
        }

        return `Conversation ${String(id)}`;
    }

    /** Whether a session's folder is in a git repository on this machine (never one placed on the Computer). */
    #inHostRepository(id: ConversationId, cwd: string): boolean {
        return this.onHost(id) && this.workspace.inRepository(cwd);
    }

    conversationInfo(room: Room) {
        const meta = this.#sessions[String(room.id)];
        const agent = (room.value?.docs["pi.agent"] ?? {}) as AgentState;
        const forkedFrom = meta?.forkedFrom;
        const root = this.rootOf(room.id);
        const subagent = meta === undefined && room.parent !== undefined;
        // A subagent shows what it cost itself: the session's spend and limit are on the session (pi-pocket 56553718).
        const budget = subagent ? undefined : this.#sessions[String(root)]?.budget;

        return {
            id: room.id,
            kind:
                meta === undefined
                    ? room.parent === undefined
                        ? "conversation"
                        : "subagent"
                    : "session",
            title:
                meta?.title ??
                room.subagentName ??
                (meta === undefined ? `Conversation ${String(room.id)}` : "New session"),
            cwd: agent.cwd ?? meta?.cwd ?? this.defaultCwd,
            archived: chatIsArchived(meta),
            ...(room.parent === undefined ? {} : { parent: room.parent }),
            // A subagent's session, at any depth: whose bot it works for, for its approval cards.
            ...(root === room.id ? {} : { root: Number(root) }),
            ...(room.subagentName === undefined ? {} : { subagentName: room.subagentName }),
            // Each browser finds the source's title in its own session list, so only people who can open it get a link.
            ...(forkedFrom === undefined ? {} : { forkedFrom }),
            // The session's spend with its subagents', and its limit, with what counts against it.
            spend: {
                spent: subagent
                    ? this.spend.conversationSpent(room.id)
                    : budget === undefined
                      ? this.spend.sessionSpent(root)
                      : this.spend.budgetSpent(root),
                ...(budget === undefined ? {} : { budget }),
            },
            ...(meta?.worktree === undefined
                ? {}
                : {
                      worktree: {
                          branch: meta.worktree.branch,
                          source: meta.worktree.source,
                          release: meta.worktree.release,
                      },
                  }),
            ...scratchInfo(meta),
            // Whether a fork could get a worktree of its own.
            ...(meta === undefined
                ? {}
                : { inRepository: this.#inHostRepository(room.id, agent.cwd ?? meta.cwd) }),
        };
    }

    /** What a conversation runs with: its model, thinking level, folder, and instructions. */
    async agentState(id: ConversationId): Promise<AgentState | undefined> {
        return (
            this.#agents.get(id) ??
            ((await this.harness.snapshot(AgentDoc, id, context)) as AgentState | undefined)
        );
    }

    /** A conversation's handle; unpublished reservations and tombstoned sessions are refused, and admissions fence inside `tx`. */
    async conversation(
        id: ConversationId,
        onColdResume?: (tx: Tx) => void | Promise<void>,
    ): Promise<Conversation> {
        if (this.isDeleted(id)) {
            throw new HttpError(404, "This session was removed.");
        }

        if (this.#pendingProfileSessions.has(Number(id))) {
            throw new HttpError(404, "This session is not shared with you.");
        }

        const raw = await this.harness.conversation(id, context);

        if (raw === undefined) {
            throw new HttpError(404, `Conversation ${String(id)} does not exist`);
        }

        const app = this;

        const admit = async (tx: Tx, draft: Parameters<Conversation["admit"]>[1]) => {
            await app.assertNotDeletedInTx(tx, id);

            return admitWithColdResume(tx, raw, draft, {
                now: app.now(),
                idleMinutes: app.config.limit("coldResumeIdleMinutes"),
                minTokens: app.config.limit("coldResumeMinTokens"),
                excluded: app.isEvalConversation(id),
                deferred: app.config.deferredTools.includes(CHAT_SEARCH_TOOL),
                onCut: onColdResume,
            });
        };

        return new Proxy(raw, {
            get(target, prop) {
                if (prop === "submit") {
                    return async (draft: Parameters<Conversation["submit"]>[0], ctx: Context) => {
                        const submissionId = await app.harness.commit(
                            (tx) => admit(tx, draft),
                            ctx,
                        );

                        return (await app.harness.submission(submissionId, ctx))!;
                    };
                }

                if (prop === "admit") {
                    return admit;
                }

                const value = Reflect.get(target, prop, target);

                return typeof value === "function" ? value.bind(target) : value;
            },
        });
    }

    /**
     * Why this person may not allow a call, or undefined when they may. With the "others" rule, a guest cannot allow a
     * call their own message led to; the owner always can. Denying is open to anyone who can steer.
     */
    cannotAllow(user: User, request: ApprovalRequest): string | undefined {
        if (user.role === "viewer") {
            return "You can view this session but not steer Pi.";
        }

        // Part of it is not on the card: nobody says yes to what they could not read.
        if (NOT_SHOWN.test(request.subject)) {
            return "This call is too long to show whole: deny it, and ask for it in smaller parts.";
        }

        if (request.ownerOnly && (user.role !== "owner" || user.sessions !== undefined)) {
            return "Only the owner can allow this call.";
        }

        // A question (Pi's `ask`) is answered by the person Pi works for: it asks what they want. With nobody known (a
        // bot's run, say), the owner answers it. Anyone who can steer can decline it.
        if (request.form !== undefined) {
            return (request.requestedBy ?? ownerOf(this)?.id) === user.id
                ? undefined
                : "Only the person Pi works for here can answer this.";
        }

        if (this.config.approvalRule !== "others" || user.role === "owner") {
            return undefined;
        }

        // Not knowing who asked is not knowing that it was someone else.
        if (request.requestedBy === undefined) {
            return "Nobody is known to have asked for this call, so only the owner can allow it.";
        }

        return request.requestedBy === user.id
            ? "Someone else has to allow a call that your message led to."
            : undefined;
    }

    async answerApproval(
        id: string,
        allow: boolean,
        user: User,
        _always = false,
        values?: unknown,
        groupCard?: { nonce?: unknown },
    ): Promise<boolean> {
        this.requireSteer(user);
        const request = this.approvals.all().find((each) => each.id === id);

        if (
            request === undefined ||
            (request.hostLaunch && (user.role !== "owner" || user.sessions !== undefined))
        ) {
            return false;
        }

        const answer = () => this.#resolveApproval(request, allow, user, values);
        let answered: boolean | undefined;

        if (
            this.canSee(user, request.conversationId) ||
            (request.bubbleTo !== undefined &&
                user.role === "owner" &&
                user.sessions === undefined &&
                this.canSee(user, request.bubbleTo))
        ) {
            answered = answer();
        } else if (groupCard !== undefined) {
            // Only the HTTP route opts in. A new Secret box after restart must not accept an old Skip.
            answered = await this.groups.answerCard(request, user, () => {
                if (
                    !allow &&
                    request.secret !== undefined &&
                    groupCard.nonce !== request.secret.nonce
                ) {
                    return false;
                }

                return answer();
            });

            // No live Group card: the owner's own message in the room asked, and its card shows only there.
            if (
                answered === undefined &&
                request.secret === undefined &&
                this.canOpen(user, request.conversationId)
            ) {
                answered = answer();
            }
        }

        if (!answered) {
            return false;
        }

        await this.#recordAnswer(request, allow, user);

        return true;
    }

    #resolveApproval(request: ApprovalRequest, allow: boolean, user: User, values: unknown) {
        const refused = allow ? this.cannotAllow(user, request) : undefined;

        if (refused !== undefined) {
            throw new HttpError(403, refused);
        }

        // A secret is stored on its own route (`answerSecret`): an Allow here would say Stored with nothing stored.
        if (allow && request.secret !== undefined) {
            throw new HttpError(400, "Save a secret on its card.");
        }

        let given: Record<string, string> | undefined;

        // A question's answer is what was chosen, for each question: a plain Allow (from a notification, say) is not one.
        if (allow && request.form !== undefined) {
            try {
                given = checkValues(request.form.fields, values);
            } catch (error) {
                throw new HttpError(400, describe(error));
            }
        } else if (
            allow &&
            request.hostLaunch &&
            request.hostRemember !== undefined &&
            typeof values === "object" &&
            values !== null &&
            (values as { remember?: unknown }).remember === true
        ) {
            given = { remember: "1" };
        }

        return this.approvals.answer(request.id, {
            allow,
            by: user.name,
            ...(given === undefined ? {} : { values: given }),
        });
    }

    /** Who said yes or no to a waiting call, on its card and in the session's activity. */
    async #recordAnswer(request: ApprovalRequest, allow: boolean, user: User): Promise<void> {
        const conversationId = request.conversationId;

        if (request.callId !== undefined) {
            const callId = request.callId;

            await this.harness
                .commit(async (tx) => {
                    (await tx.doc(DecisionsDoc, conversationId)).calls[callId] = {
                        allow,
                        by: user.name,
                        userId: user.id,
                        at: Date.now(),
                        ...(request.form === undefined && request.secret === undefined
                            ? {}
                            : { ask: true as const }),
                    };
                }, context)
                .catch((error: unknown) => this.#log(`decision not recorded: ${describe(error)}`));
        }

        // A question is answered or declined, and named by what it asks.
        const what =
            request.form === undefined && request.secret === undefined
                ? `${allow ? "allowed" : "denied"} the ${request.tool} call: ${request.subject}`
                : `${allow ? "answered" : "declined"}: ${request.reason}`;

        await this.collab.activity(conversationId, user, snippet(what, 160));
    }

    /** A group box offers only its requester. Ordinary boxes offer active bots and Pi. */
    #secretBotChoices(room?: ConversationId): { id: string; name: string }[] {
        const bots = this.bots.list().map(({ bot }) => ({ id: bot.id, name: bot.name }));
        const groupBot = room === undefined ? undefined : this.sessionMeta(room)?.groupRoom?.botId;

        return groupBot === undefined
            ? [...bots, { id: PI_BOT, name: "Pi" }]
            : bots.filter(({ id }) => id === groupBot);
    }

    /** Validate the requester and selected recipients against the live bot roster, not the card's snapshot. */
    #secretRecipients(requester: string, selection: unknown): string[] {
        const known = new Set(this.#secretBotChoices().map((each) => each.id));

        if (!known.has(requester)) {
            throw new HttpError(409, "This bot is retired. Restore it before requesting a secret.");
        }

        const bots = Array.isArray(selection) ? [...new Set(selection)] : [];

        if (bots.length === 0) {
            throw new HttpError(400, "Tick at least one bot that may use it.");
        }

        if (!bots.every((bot) => typeof bot === "string" && known.has(bot))) {
            throw new HttpError(
                400,
                "One of the selected bots was retired or removed; untick it and try again.",
            );
        }

        return bots;
    }

    /**
     * The owner saves a Secret box: `value` goes to the vault, and the card is answered `{allow, by}` with no value.
     * Everything from the pending check to the answer is synchronous, so a Skip, an expiry or a second Save cannot come
     * in between: whichever runs first wins, and the vault is written only while this card still waits.
     */
    answerSecret(
        id: string,
        body: { nonce?: unknown; value?: unknown; bots?: unknown },
        user: User,
    ) {
        this.requireSteer(user);
        const problem = valueProblem(body.value);

        if (problem !== undefined) {
            throw new HttpError(400, problem);
        }

        const request = this.approvals.all().find((each) => each.id === id);

        if (request?.secret === undefined || body.nonce !== request.secret.nonce) {
            throw new HttpError(404, "That Secret box is no longer waiting.");
        }

        const save = (botId?: string) =>
            this.#saveSecret(request, body.value as string, body.bots, user, botId);

        if (this.canSee(user, request.conversationId)) {
            return this.#finishSecret(request, user, save());
        }

        return this.groups.answerCard(request, user, save).then((outcome) => {
            if (outcome === undefined) {
                throw new HttpError(404, "That Secret box is no longer waiting.");
            }

            this.#finishSecret(request, user, outcome);
        });
    }

    #saveSecret(
        request: ApprovalRequest,
        value: string,
        selection: unknown,
        user: User,
        groupBot?: string,
    ) {
        const refused = this.cannotAllow(user, request);

        if (refused !== undefined) {
            throw new HttpError(403, refused);
        }

        const room = request.conversationId;

        if (
            !ownerForkStillPrivate(this, room, user) ||
            (groupBot !== undefined &&
                (ownerOf(this)?.id !== user.id || !isPrivateOwnerChat(this, user, room)))
        ) {
            throw new HttpError(403, "This Secret box requires a private owner bot session.");
        }

        const bots = this.#secretRecipients(request.secret!.bot, selection);

        if (groupBot !== undefined && (bots.length !== 1 || bots[0] !== groupBot)) {
            throw new HttpError(
                400,
                "A group Secret box can only give the secret to the requesting bot.",
            );
        }

        // Secrets turned off: nothing may be stored from a card it left behind. Skip still answers it.
        if (this.#registry?.snapshot().extension("noid-secrets") === undefined) {
            throw new HttpError(409, "Secrets are turned off: skip this box.");
        }

        let outcome: "stored" | "exists" | "env-conflict" | "uncertain";

        try {
            outcome = this.secretVault.create(request.secret!.name, {
                value,
                bots,
                by: "box",
                call: request.id,
            });
        } catch (error) {
            // Fs and vault errors name paths, never the value.
            this.#log(`secret not stored: ${describe(error)}`);

            if (!(error instanceof VaultUncertain)) {
                throw new HttpError(500, "The secret could not be stored. Nothing was saved.");
            }

            // In place, but maybe not on disk: the tool reads the vault and reports what it finds.
            outcome = "uncertain";
        }

        // `exists` too: the tool reads the vault, sees another call's entry, and says so.
        this.approvals.answer(request.id, { allow: true, by: user.name });

        return outcome;
    }

    #finishSecret(
        request: ApprovalRequest,
        user: User,
        outcome: "stored" | "exists" | "env-conflict" | "uncertain",
    ) {
        void this.#recordAnswer(request, true, user).catch((error: unknown) =>
            this.#log(`secret answer not recorded: ${describe(error)}`),
        );

        if (outcome === "uncertain") {
            throw new HttpError(
                500,
                "It may have been stored: ask the bot to run list_secrets before pasting it again.",
            );
        }

        if (outcome === "exists") {
            throw new HttpError(
                409,
                `${request.secret!.name} is already stored: ask the bot to run list_secrets.`,
            );
        }

        if (outcome === "env-conflict") {
            throw new HttpError(409, "That name is already held by a workspace env variable.");
        }
    }

    /** The owner changes what someone may do: their role, or which session they may open. */
    setAccess(owner: User, userId: string, patch: { role?: unknown; sessions?: unknown }): void {
        if (owner.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        const target = this.config.userById(userId);

        if (target === undefined) {
            throw new HttpError(404, "No such person");
        }

        if (target.role === "owner") {
            throw new HttpError(400, "The owner can do everything");
        }

        const change: { role?: "guest" | "viewer"; sessions?: string[] | undefined } = {};

        if (patch.role !== undefined) {
            if (patch.role !== "guest" && patch.role !== "viewer") {
                throw new HttpError(400, "role must be guest or viewer");
            }

            change.role = patch.role;
        }

        if (patch.sessions !== undefined) {
            if (patch.sessions === null) {
                change.sessions = undefined;
            } else if (
                Array.isArray(patch.sessions) &&
                patch.sessions.every((each) => this.#sessions[String(each)] !== undefined)
            ) {
                change.sessions = patch.sessions.map(String);
            } else {
                throw new HttpError(400, "sessions must be null or a list of session ids");
            }
        }

        this.config.updateUser(userId, change);
        const updated = this.config.userById(userId);

        for (const client of [...this.#clients]) {
            if (client.user.id !== userId || updated === undefined) {
                continue;
            }

            this.#pruneWatches([client]);

            if (
                client.conversationId !== undefined &&
                !this.canOpen(updated, client.conversationId)
            ) {
                this.#evict(client, "This session is no longer shared with you.");
            }

            for (const id of client.peeks ?? []) {
                if (!this.canOpen(updated, id)) {
                    client.peeks?.delete(id);
                    this.#unpeek(client, id);
                }
            }
        }

        void this.#refreshUser(userId).catch((error: unknown) => this.#refreshFailed(error));
        this.#peopleChanged();
    }

    removeUser(owner: User, userId: string): void {
        if (owner.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        if (this.config.userById(userId)?.role === "owner") {
            throw new HttpError(400, "The owner cannot be removed");
        }

        this.#forget(userId);
    }

    /**
     * How other devices reach this server, from the launcher. People who signed in through another Cloudflare quick
     * tunnel can never sign in again (its address is gone, and their cookie works only there), so they are removed.
     */
    setReach(access: AccessInfo | undefined): void {
        this.access = access;
        let current: string | undefined;

        try {
            current = access?.url === undefined ? undefined : new URL(access.url).host;
        } catch {}

        for (const user of [...this.config.users]) {
            if (user.role !== "owner" && user.tunnel !== undefined && user.tunnel !== current) {
                this.#forget(user.id);
            }
        }
    }

    #forget(userId: string): void {
        this.config.removeUser(userId);
        this.pushStore?.removeUser(userId);

        // Their open tabs end now; reconnecting fails, so they land on the sign-in screen.
        for (const client of [...this.#clients]) {
            if (client.user.id !== userId) {
                continue;
            }

            client.send("closing", {});
            this.detach(client);
            client.close?.();
        }

        this.#peopleChanged();
    }

    /** Take a tab out of a conversation it may no longer see; it keeps app-wide events. */
    #evict(client: Client, message: string): void {
        const id = client.conversationId;

        if (id === undefined) {
            return;
        }

        client.conversationId = undefined;
        client.send("missing", { conversationId: id, message });
        this.#leaveRoom(client, id);
    }

    /** Someone's rights changed: their tabs get a fresh hello and session list. */
    async #refreshUser(userId: string): Promise<void> {
        const user = this.config.userById(userId);

        if (user === undefined) {
            return;
        }

        for (const client of this.#clients) {
            if (client.user.id !== userId) {
                continue;
            }

            const hello = await this.#tabHello(user);

            if (hello === undefined) {
                return;
            }

            client.send("hello", this.#helloFor(client, hello));
            this.#sendSessions(client, this.#sessionList(user, { browser: true }));

            // An open board too: it must not keep subagents of sessions no longer shared.
            if (client.board === true) {
                client.boardSent = undefined;
                this.#sendBoard(client, this.subagents(user));
            }
        }
    }

    async artifactBody(id: ConversationId, artifact: string, version: number | undefined) {
        const index = await this.harness.snapshot(ArtifactsDoc, id, context);
        const meta = index?.items[artifact] as ArtifactMeta | undefined;

        if (meta === undefined) {
            throw new HttpError(404, "No such artifact");
        }

        const chosen =
            version === undefined
                ? meta.versions.at(-1)
                : meta.versions.find((each) => each.version === version);

        if (chosen === undefined) {
            throw new HttpError(404, "No such version");
        }

        const body = await this.harness.snapshot(
            ArtifactBodyDoc,
            id,
            `${artifact}@${chosen.version}`,
            context,
        );

        if (body === undefined) {
            throw new HttpError(404, "Artifact content is missing");
        }

        return { meta, version: chosen.version, content: body.content };
    }

    /** The folder a conversation works in. */
    /** whether a conversation's browser is the bots' one: a bot's, or a session's on the shared computer. */
    #onComputer(id: number): boolean {
        const conversation = id as unknown as ConversationId;

        const cwd = this.cwdOf(conversation);

        return (
            this.bots.of(conversation) !== undefined ||
            onComputer(cwd) ||
            this.#placement(conversation, cwd) === "computer"
        );
    }

    #computerBotBrowser(id: number): boolean {
        const conversation = id as unknown as ConversationId;

        return (
            this.bots.of(conversation)?.kind === "computer" &&
            !this.hasConversationEnv(conversation) &&
            onComputer(this.cwdOf(conversation))
        );
    }

    /** Ordinary or shared Host sessions keep their own isolated pages. The owner uses this profile via bot panels. */
    #hostBotBrowser(id: number): string | undefined {
        const conversation = id as unknown as ConversationId;
        const bot = this.bots.of(conversation);

        return bot?.kind === "host" && this.onHost(conversation)
            ? hostProfileKey(bot.id)
            : undefined;
    }

    /**
     * A page asks for a sign-in the owner remembered: answer it, at most once in ten minutes for that site and
     * conversation (a refused or busy answer shows the card instead), and only where nobody but the owner sees the
     * page that opens.
     */
    #signInFromVault(id: ConversationId, auth: HttpAuth): void {
        const key = `${id} ${auth.origin} ${auth.scheme} ${auth.realm}`;
        const last = this.#autoSignIns.get(key) ?? 0;
        const owner = ownerOf(this);

        if (
            Date.now() - last < 10 * 60_000 ||
            owner === undefined ||
            !isPrivateOwnerChat(this, owner, id) ||
            // An invite not yet redeemed could open the page to someone else later.
            ![id, this.rootOf(id)].every((each) => this.isOwnerPrivateSession(owner, each))
        ) {
            return;
        }

        let login;

        try {
            login = this.browserLogins.find(auth);
        } catch {
            return; // The vault cannot be read: the card asks instead.
        }

        const page = this.browsers.page(Number(id));

        if (login === undefined || page === undefined) {
            return;
        }

        if (this.#autoSignIns.size >= 200) {
            this.#autoSignIns.clear();
        }

        this.#autoSignIns.set(key, Date.now());
        // Taken: the next request (a new browser) may answer at once. Refused or unknown: the card asks.
        void page.authenticate(login).then(
            (accepted) => accepted && this.#autoSignIns.delete(key),
            () => {},
        );
    }

    cwdOf(id: ConversationId): string {
        return this.#agents.get(id)?.cwd ?? this.#sessions[String(id)]?.cwd ?? this.defaultCwd;
    }

    /** When Pi's settings were last read: Pi's CLI, or a person, can change them while Nadi runs. */
    #settingsReadAt = Date.now();

    /**
     * What says where Pi's skills are, besides a session's folder: Pi's folder and settings, and the home folder. Pi's
     * settings are read again when the copy is older than `SETTINGS_STALE_MS`, in the background: a change (such as
     * `defaultProjectTrust`) counts from the request after.
     */
    #skillSources(): SkillSources {
        if (Date.now() - this.#settingsReadAt >= SETTINGS_STALE_MS) {
            this.#settingsReadAt = Date.now();
            this.settings.reload().catch(() => {
                // Unreadable now: the last good settings stay.
            });
        }

        let settingsPaths: string[] = [];
        let defaultProjectTrust: SkillSources["defaultProjectTrust"] = "ask";

        try {
            settingsPaths = this.settings.getSkillPaths();
            defaultProjectTrust = this.settings.getDefaultProjectTrust();
        } catch {
            // Unreadable settings: the default folders still count, and no project is trusted unasked.
        }

        return {
            agentDir: getAgentDir(),
            home: this.#home,
            settingsPaths,
            defaultProjectTrust,
            builtInDirs: [join(APP_ROOT, "skills")],
        };
    }

    /** Bring the agent files' bots up to date; a failure is told, and the next look tries again. */
    async #syncAgentFiles(): Promise<void> {
        try {
            await this.bots.syncAgentFiles();
        } catch (error) {
            this.#log(`agent files: ${describe(error)}`);
        }
    }

    #sendOwnerNoticesOnAttach(client: Client): void {
        this.bots.deliverAgentFileWarnings();

        if (this.themes.failure !== undefined) {
            client.send("notice", { level: "warning", message: this.themes.failure });
        }
    }

    #extensionNotice(...[level, message, target]: Parameters<NadiHost["notice"]>): void {
        if (target === "owner") {
            this.ownerNotice(level, message);
        } else {
            this.notice(level, message, target);
        }
    }

    async #essentialsSummary(
        id: ConversationId,
        cwd: string,
        target: "host" | "computer",
        ctx: Context,
    ) {
        if (!this.essentials || !(await this.toolPolicies.allows(id, ctx))("bash")) {
            return undefined;
        }

        if (cwd !== this.cwdOf(id) || this.isEvalConversation(id)) {
            return undefined;
        }

        const matches = target === "host" ? this.onHost(id) : onComputer(cwd);

        return matches ? this.essentials.summary(target) : undefined;
    }

    #extensionSkillAccess(): Pick<
        NadiHost,
        | "skills"
        | "selectedSkills"
        | "computerResources"
        | "setPreloadedSkills"
        | "skillFolders"
        | "skillFolderSources"
        | "promptWorkspace"
        | "promptHome"
        | "sharedPromptCache"
        | "essentialsSummary"
        | "bindSelfWorker"
    > &
        WorkerPromptHost {
        return {
            skills: (cwd, folders) => this.skills(cwd, folders),
            selectedSkills: this.toolPolicies.selectedSkills.bind(this.toolPolicies),
            setPreloadedSkills: (id, items) => this.#recordPreloadedSkills(id, items),
            computerResources: (cwd, env, folders, id) =>
                env === undefined
                    ? this.computerResources(cwd, folders, id)
                    : this.#computerSkills.resources(env, cwd, folders),
            skillFolders: (id, ctx) => this.skillFoldersOf(id, ctx),
            skillFolderSources: () => this.#skillFolderSources(),
            promptWorkspace: (id, ctx) => this.workspace.promptWorkspace(id, ctx),
            promptHome: (id, ctx) => this.workspace.promptHome(id, ctx),
            workerWorkspaceSection: (id) => workerWorkspaceSection(this, id),
            bindSelfWorker: (tx, source, child, memory) =>
                bindSelfWorker(this, tx, source, child, memory),
            sharedPromptCache: () => this.config.sharedPromptCache,
            essentialsSummary: this.#essentialsSummary.bind(this),
        };
    }

    /** Absence means no prompt has tried the preload in this process. An empty list means none loaded. */
    readonly #preloaded = new Map<
        ConversationId,
        readonly import("./nadi/skills/warm-trunk.ts").PreloadedSkill[]
    >();

    preloadedSkills(id: ConversationId) {
        return this.#preloaded.get(id);
    }

    #recordPreloadedSkills(
        id: ConversationId,
        items: NonNullable<ReturnType<NadiApp["preloadedSkills"]>>,
    ) {
        if (JSON.stringify(this.#preloaded.get(id)) === JSON.stringify(items)) {
            return;
        }

        this.#preloaded.set(id, items);
        void this.openRoom(id)?.then(
            (room) => room.schedule(),
            () => {},
        );
    }

    resetPreloadedSkills(id: ConversationId): void {
        this.#preloaded.delete(id);
        void this.openRoom(id)
            ?.then((room) => room.refreshConfiguredPreloads())
            .catch(() => {});
    }

    /** Pi's skills for a session working in `cwd`, from the places Pi looks (`skills.ts`), with extra folders. */
    skills(cwd: string, folders?: HostFolders): Skill[] {
        return loadSessionSkills(cwd, {
            ...this.#skillSources(),
            botFolders: folders?.bot,
            globalFolders: folders?.global,
        });
    }

    /** the folders an extra skill folder may not be: Nadi's data, Pi's folder and the home folder. */
    skillFolderPlaces(): FolderPlaces {
        return { home: this.#home, dataDir: this.dataDir, agentDir: getAgentDir() };
    }

    /** Pi's own skill places on this machine, not a project's: a folder at or inside one is already loaded. */
    defaultSkillDirs(): string[] {
        return skillCategoryRoots(this.#home, this.#skillSources())
            .filter(({ project }) => project !== true)
            .map(({ dir }) => dir);
    }

    /**
     * the Computer's mounted binds, workspaces included, for translating skill folders: never a saved draft, which
     * mounts only on Recreate. None when the Computer is missing; this never wakes it.
     */
    async computerSkillBinds(): Promise<Bind[]> {
        const mounts = await this.computer.activeBindMounts().catch(() => []);

        return mounts.map(({ source, target }) => ({ source: realpathOr(source), target }));
    }

    /** extra skill folders, as Computer paths, that the last running-Computer scan could not read. */
    computerSkillsUnreadable(): ReadonlySet<string> {
        return this.#computerSkills.unreadable;
    }

    /** the extra skill folders a conversation loads, as host paths: its bot's own, and the owner's global ones. */
    async skillFoldersOf(id: ConversationId, ctx: Context = context): Promise<HostFolders> {
        const places = this.skillFolderPlaces();
        const bot = await this.toolPolicies.botSkillFolders(id, ctx);

        return {
            bot: usableFolders(bot, places, FOLDER_LIMITS.bot),
            global: usableFolders(this.config.skillFolders.folders, places, FOLDER_LIMITS.global),
        };
    }

    /** the owner's global skill folders and every bot's own, with the bot's name, for Organize's roots. */
    async #skillFolderSources() {
        const places = this.skillFolderPlaces();
        const global = usableFolders(
            this.config.skillFolders.folders,
            places,
            FOLDER_LIMITS.global,
        );
        const bots = this.bots.list().flatMap(({ bot }) => {
            let typed: string[] | undefined;

            try {
                typed =
                    bot.file === undefined
                        ? undefined
                        : this.bots.boundAgentFile(bot)?.skillFolders;
            } catch {
                typed = undefined;
            }

            return usableFolders(typed, places, FOLDER_LIMITS.bot).map((path) => ({
                path,
                source: "bot" as const,
                bot: bot.name,
            }));
        });

        return {
            extras: [...global.map((path) => ({ path, source: "global" as const })), ...bots],
            binds: await this.computerSkillBinds(),
        };
    }

    /**
     * check the global list, or the list of the bot `bot` works for, before it is saved (`checkFolderList`). A
     * Host bot's list may not repeat its project's skill places either.
     */
    checkSkillFolders(value: unknown, bot?: ConversationId): string[] {
        const project =
            bot !== undefined && this.onHost(bot)
                ? skillCategoryRoots(this.cwdOf(bot), this.#skillSources())
                      .filter(({ project }) => project === true)
                      .map(({ dir }) => dir)
                : [];

        return checkFolderList(
            value,
            this.skillFolderPlaces(),
            [...this.defaultSkillDirs(), ...project],
            FOLDER_LIMITS[bot === undefined ? "global" : "bot"],
        );
    }

    /** Skill discovery roots and settings for a session on this machine. */
    skillSources(): SkillSources {
        return this.#skillSources();
    }

    /**
     * Whether Pi trusts the project a conversation works in, and the project skills that wait for it. The owner's: the
     * skills may be in folders above the session's, which someone invited to it cannot see.
     */
    projectTrust(id: ConversationId, user: User): ProjectTrust {
        if (!this.onHost(id)) {
            throw new HttpError(409, "Project trust is for folders on this machine");
        }

        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner decides which projects Pi trusts.");
        }

        return readProjectTrust(this.cwdOf(id), this.#skillSources());
    }

    /** The owner's answer to "trust this project?", saved where Pi's CLI keeps its own, as its `/trust` does. */
    setProjectTrust(id: ConversationId, user: User, choice: TrustChoice): ProjectTrust {
        // Before anything is saved: only the owner may read it, or answer.
        const now = this.projectTrust(id, user);

        if (now.unreadable) {
            throw new HttpError(
                409,
                "Pi's trust store (~/.pi/agent/trust.json) cannot be read, so no answer can be saved. Mend or delete it first.",
            );
        }

        if (choice === "trust-parent" && now.parent === undefined) {
            throw new HttpError(400, "This folder has no folder above it.");
        }

        saveProjectTrust(this.cwdOf(id), getAgentDir(), choice);

        return this.projectTrust(id, user);
    }

    /**
     * The claimed environment and its skill catalogue, never falling back to the host's filesystem. A conversation's
     * folder placed on the Computer comes first: checked there, never made or imported, under `/nadi` too.
     */
    computerResources(cwd: string, folders?: HostFolders, id?: ConversationId) {
        try {
            const env =
                id !== undefined && this.#placement(id, cwd) === "computer"
                    ? this.computer.existingEnv(cwd)
                    : this.#providerOf(cwd)?.env(cwd);

            if (env !== undefined) {
                return this.#computerSkills.resources(env, cwd, folders);
            }
        } catch {
            // Do not report environment internals to people with access to the chat.
        }

        throw new HttpError(503, COMPUTER_SKILLS_UNAVAILABLE);
    }

    promptSources(id: ConversationId, user: User) {
        return this.workspace.promptSources(id, user);
    }

    /** The skills offered to this conversation, without changing explicit-only skills. */
    async skillCatalogue(id: ConversationId, ctx: Context = context) {
        const cwd = this.cwdOf(id);
        const onHost = this.onHost(id);
        const folders = await this.skillFoldersOf(id, ctx);
        const catalogue = onHost
            ? this.skillCommands(id, cwd, folders)
            : (await this.computerResources(cwd, folders, id).skills(ctx)).map(
                  ({ name, description, filePath, baseDir }) => ({
                      name,
                      description,
                      path: filePath,
                      baseDir,
                  }),
              );
        const selected = await this.toolPolicies.selectedSkills(id, ctx);

        if (this.cwdOf(id) !== cwd || this.onHost(id) !== onHost) {
            throw new HttpError(409, "The session moved while loading skills. Try again.");
        }

        return filterSkills(catalogue, selected);
    }

    /** Raw host command candidates; this does not consult a bot's policy. */
    skillCommands(id: ConversationId, cwd = this.cwdOf(id), folders?: HostFolders): SkillCommand[] {
        try {
            return this.skills(cwd, folders).map((skill) => ({
                name: skill.name,
                description: skill.description,
                path: skill.filePath,
                baseDir: skill.baseDir,
            }));
        } catch {
            return [];
        }
    }

    /** Pi's prompt templates, as a conversation in its folder offers them. */
    promptTemplates(id: ConversationId): PromptTemplate[] {
        if (!this.onHost(id)) {
            return loadGlobalPromptTemplates(getAgentDir());
        }

        let paths: string[] = [];

        try {
            paths = this.settings.getPromptTemplatePaths();
        } catch {
            // Unreadable settings: the default folders still count.
        }

        const cwd = this.cwdOf(id);

        // A project told "Don't trust" offers none of its own, as its .pi/skills.
        return loadPromptTemplates(cwd, getAgentDir(), paths, {
            project: !projectDistrusted(cwd, this.#skillSources()),
        });
    }

    // ─── Extensions ─────────────────────────────────────────────────────────

    /** Whether `name` is currently installed in the live extension registry. */
    hasInstalledExtension(name: string): boolean {
        return this.#registry?.snapshot().extension(name) !== undefined;
    }

    /** Whether Lancet Guard's module is on here; Pi's own setting may still turn the guard off. */
    guardOn(): boolean {
        return this.loader.enabled(GUARD_FILE);
    }

    /** Lancet Guard as it applies here: Pi's own setting, unless the guard extension is off in Nadi. */
    async guardStatus(): Promise<GuardStatus> {
        const status = await this.guard.status();

        if (this.guardOn()) {
            return status;
        }

        return {
            available: status.available,
            enabled: false,
            detail: "Lancet Guard is off in Nadi: bash, write, and edit calls run unchecked here.",
        };
    }

    /** The extension modules, as this person may see them: where the server keeps files is for the owner only. */
    async extensions(
        user: User,
    ): Promise<{ modules: ExtensionInfo[]; guard: GuardStatus; dropIns?: string }> {
        const owner = user.role === "owner";
        // A load error can name the server's folders too.
        // Modules' routes are the owner's to know: others see only whose tabs load a browser module.
        const modules = this.loader.list().map(({ path, error, web, ...module }) =>
            owner
                ? {
                      ...module,
                      ...(path === undefined ? {} : { path }),
                      ...(web === undefined ? {} : { web }),
                      ...(error === undefined ? {} : { error }),
                  }
                : {
                      ...module,
                      ...(web?.client === undefined || !mayUse(user, web.client)
                          ? {}
                          : { web: { routes: [], client: web.client } }),
                      ...(error === undefined ? {} : { error: "It failed to load." }),
                  },
        );

        // The guard row shows Pi's own setting, so the owner can tell "off here" from "off everywhere".
        return {
            modules,
            guard: await this.guard.status(),
            ...(owner ? { dropIns: join(this.dataDir, "extensions") } : {}),
        };
    }

    #recoverCamofox(): void {
        try {
            this.camofox.recover();
        } catch (error) {
            this.#log(`Camofox could not recover its previous runtime: ${describe(error)}`);
        }
    }

    camofoxStatus() {
        return this.camofox.status(this.loader.enabled(CAMOFOX_FILE));
    }

    async startCamofoxInstall() {
        await this.#withExtensionChoices(() =>
            this.camofox.start((commit) =>
                this.#withExtensionChoices(() => this.#publishCamofox(commit)),
            ),
        );

        return this.camofoxStatus();
    }

    async #publishCamofox(commit: () => void) {
        if (!this.loader.enabled(CAMOFOX_FILE)) {
            commit();

            return;
        }

        const repairing = () => brokenCamofox("Camofox is being repaired. Try again in a moment.");

        await this.browsers.retireAlternate(repairing);

        try {
            commit();
        } finally {
            await this.reloadExtension(CAMOFOX_FILE);
            this.browsers.clearEngine(repairing);
        }
    }

    async removeCamofoxRuntime(user: User) {
        await this.#withExtensionChoices(() =>
            this.camofox.remove(async () => {
                await this.#setExtensionEnabledSerialized(user, CAMOFOX_FILE, false);
                await this.browsers.retireAlternate();
            }),
        );

        return this.camofoxStatus();
    }

    async setCamofoxSettings(settings: BrowserSettings) {
        return this.#withExtensionChoices(async () => {
            if (this.loader.enabled(CAMOFOX_FILE)) {
                await this.browsers.retireComputer(async () => {
                    await this.computerCamofox.drainIfUnattended();
                    this.camofox.writeSettings(settings);
                });
                await this.reloadExtension(CAMOFOX_FILE);
            } else {
                this.camofox.writeSettings(settings);
            }

            return this.camofox.settings();
        });
    }

    /** Turn an extension module on or off for every session, now and after restarts. */
    async setExtensionEnabled(user: User, file: string, enabled: boolean): Promise<void> {
        return this.#withExtensionChoices(() =>
            this.#setExtensionEnabledSerialized(user, file, enabled),
        );
    }

    async #withExtensionChoices<T>(work: () => T | Promise<T>): Promise<T> {
        const previous = this.#extensionToggleQueue;
        let release!: () => void;

        this.#extensionToggleQueue = new Promise<void>((resolve) => {
            release = resolve;
        });
        await previous;

        try {
            return await work();
        } finally {
            release();
        }
    }

    async #setExtensionEnabledSerialized(
        user: User,
        file: string,
        enabled: boolean,
    ): Promise<void> {
        const list = this.loader.list();
        const module = list.find((each) => each.file === file);

        if (module === undefined) {
            throw new HttpError(404, `There is no extension module ${file}`);
        }

        if (module.required && !enabled) {
            throw new HttpError(400, `${module.title} is required and cannot be turned off`);
        }

        if (module.enabled === enabled) {
            return;
        }

        const peers =
            enabled && module.exclusiveGroup !== undefined
                ? this.loader.activeInExclusiveGroup(module.exclusiveGroup, file)
                : [];
        const peerTitles = peers.map(
            (peer) => list.find((each) => each.file === peer)?.title ?? peer,
        );

        if (peers.length > 0) {
            await this.#swapExclusiveExtension(file, peers, module.title);
        } else {
            await this.#applyExtensionChoice(file, enabled, module.title);
        }

        await this.#afterExtensionToggle(file, enabled);
        this.notice(
            enabled ? "info" : "warning",
            peerTitles.length > 0
                ? `${user.name} turned ${module.title} on (replaced ${peerTitles.join(", ")}).`
                : `${user.name} turned ${module.title} ${enabled ? "on" : "off"}.`,
        );
    }

    async #afterExtensionToggle(file: string, enabled: boolean): Promise<void> {
        if (file === CAMOFOX_FILE) {
            await this.browsers.retireComputer(() => this.computerCamofox.drainIfUnattended());
        }

        if (file === GUARD_FILE && enabled) {
            void this.guard.warm().catch(() => {});
        }

        if (file === BROWSER_FILE && !enabled) {
            await this.browsers.closeAll();
        }

        if (file === SESSION_TOOLS_FILE && !enabled) {
            await this.sessionTools.stopAll();
        }
    }

    async #swapExclusiveExtension(file: string, peers: readonly string[], title: string) {
        const updates: Record<string, boolean> = { [file]: true };

        for (const peer of peers) {
            updates[peer] = false;
        }

        try {
            await this.loader.swapEnable(file, peers, () =>
                this.config.setExtensionsEnabled(updates),
            );
        } catch (error) {
            throw new HttpError(500, `${title} could not be turned on: ${describe(error)}`);
        } finally {
            await this.#refreshClients();
        }
    }

    async #applyExtensionChoice(file: string, enabled: boolean, title: string) {
        this.config.setExtensionEnabled(file, enabled);

        if (file === MCP_FILE) {
            await this.mcp.extensionChoiceChanged(enabled);
        }

        // Restore direct declarations before uninstalling their only scripted route.
        if (file === "codemode.ts" && !enabled) {
            await this.toolPolicies.resyncCodemode();
        }

        try {
            await this.loader.apply(file);
        } catch (error) {
            throw new HttpError(500, `${title} is on but failed to load: ${describe(error)}`);
        } finally {
            if (file === "tool-search.ts" || (file === "codemode.ts" && enabled)) {
                await this.toolPolicies.resyncCodemode();
            }

            await this.#refreshClients();
        }
    }

    async reloadExtension(file: string): Promise<void> {
        const module = this.loader.list().find((each) => each.file === file);

        if (module === undefined) {
            throw new HttpError(404, `There is no extension module ${file}`);
        }

        if (!module.enabled) {
            throw new HttpError(409, `${module.title} is off`);
        }

        try {
            await this.loader.reload(file);
        } catch (error) {
            throw new HttpError(500, `${module.title} failed to load: ${describe(error)}`);
        } finally {
            await this.#refreshClients();
        }
    }

    /**
     * Save several settings at once (`POST /api/settings` with more than one): each is authorized and checked as its own
     * setter does, then all go in one `config.json` write, then their effects run once. The first refusal names its
     * `field` and nothing is saved. `subagentModels` is saved on its own (`setSubagentModels`). Returns the limits page
     * when `limits` was sent, and the owner's `uiPrefs` when they were.
     */
    async updateSettings(user: User, body: Record<string, unknown>) {
        const keys = Object.keys(body);

        for (const key of keys) {
            authorizeSetting(user, key);
        }

        const changes: SettingsChanges = {};

        for (const key of keys) {
            await withField(key, () => this.#checkSetting(changes, key, body[key]));
        }

        this.#checkBatchTogether(changes, body);

        if (changes.titleModel !== undefined && changes.titleModel !== null) {
            await withField("titleModel", () => this.titles.readyForModel(changes.titleModel!));
        }

        // From here on nothing waits until the write: the copy written is the config as it is now.
        await this.#saveSettings(user, changes);

        return {
            ...(changes.limits !== undefined ? this.limits(user) : {}),
            ...(changes.uiPrefs !== undefined ? { uiPrefs: this.config.uiPrefs ?? {} } : {}),
        };
    }

    /** Check one setting of a batch (`updateSettings`) as its setter does, and add it to `changes`. */
    async #checkSetting(changes: SettingsChanges, key: string, value: unknown): Promise<void> {
        if (SETTINGS_FUNCTION_MODEL_KEYS.has(key)) {
            const name = key as keyof FunctionModels;

            changes.functionModels = {
                ...changes.functionModels,
                [name]: await this.#checkFunctionModel(name, value),
            };

            return;
        }

        switch (key) {
            case "approvalRule":
                changes.approvalRule = checkApprovalRule(value);
                break;
            case "defaultModel":
                changes.defaultModel = this.#checkDefaultModel(value);
                break;
            case "titleModel":
                changes.titleModel = checkTitleModel(value);
                break;
            case "noidCompactAt":
                changes.noidCompactAt = checkMainBotCompactAt(value);
                break;

            case "limits": {
                const { [MAIN_BOT_COMPACT_KEY]: mainBot, ...limits } = parseLimitChanges(value);

                changes.limits = limits;

                // As `setLimits`: the main bot's threshold is stored beside `limits`; null puts its default back.
                // Exception to "null deletes": its default (0) is stored, since no key means the legacy 60,000.
                if (mainBot !== undefined) {
                    changes.noidCompactAt = mainBot ?? limitRow(MAIN_BOT_COMPACT_KEY).default;
                }

                break;
            }

            case "uiPrefs":
                changes.uiPrefs = parseUiPrefsPatch(value);
                break;
            case "sharedPromptCache":
                if (typeof value !== "boolean") {
                    throw new HttpError(400, "sharedPromptCache must be true or false.");
                }

                changes.sharedPromptCache = value;
                break;
            case "autoApproveBotCreate":
                changes.autoApproveBotCreate = parseBotCreateApprovalMode(value);
                break;
            case "subagentModels":
                throw new HttpError(400, "Save subagentModels on its own.");
            default:
                throw new HttpError(400, `Unknown setting: ${key}`);
        }
    }

    /** One function model the owner sent, checked as `setFunctionModel` does; undefined clears the owner's value. */
    async #checkFunctionModel(key: keyof FunctionModels, value: unknown) {
        const parsed = parseFunctionModels({ [key]: value }, (message) => {
            throw new HttpError(400, message);
        });

        if (
            key === "classifyModel" &&
            parsed.classifyModel !== undefined &&
            !(await this.refreshClassifierModels()).includes(parsed.classifyModel)
        ) {
            throw new HttpError(400, "classifyModel: choose a classifier model that is listed.");
        }

        if (
            key === "imageModel" &&
            parsed.imageModel !== undefined &&
            !imageModel(this, parsed.imageModel)
        ) {
            throw new HttpError(400, "Choose an available image provider and model.");
        }

        return parsed[key];
    }

    /** Checks across settings of one batch, after each was checked on its own. */
    #checkBatchTogether(changes: SettingsChanges, body: Record<string, unknown>): void {
        const sent = changes.functionModels ?? {};
        const ttsModel = sent.ttsModel as string | undefined;
        // The Read aloud model is checked against the legacy URL as it will be after this save.
        const ttsBaseUrl =
            "ttsBaseUrl" in sent ? sent.ttsBaseUrl : this.config.functionModels.ttsBaseUrl;

        if (ttsModel !== undefined && ttsBaseUrl === undefined && !speechModel(this, ttsModel)) {
            throw new HttpError(
                400,
                "Choose an available Read aloud provider and model.",
                "ttsModel",
            );
        }

        const limits = body.limits as Record<string, unknown> | undefined;

        if ("noidCompactAt" in body && limits !== undefined && MAIN_BOT_COMPACT_KEY in limits) {
            throw new HttpError(
                400,
                `Send noidCompactAt or limits.${MAIN_BOT_COMPACT_KEY}, not both.`,
                "noidCompactAt",
            );
        }
    }

    /** Write a checked batch in one config write, then run each changed setting's effect once, in a fixed order. */
    async #saveSettings(user: User, changes: SettingsChanges): Promise<void> {
        const functionsBefore = this.config.functionModels;
        const ruleBefore = this.config.approvalRule;
        const windowsBefore =
            changes.limits !== undefined && "claudeCodeWindow" in changes.limits
                ? this.#claudeWindows()
                : undefined;

        if (!this.config.setMany(changes)) {
            return;
        }

        const functionsAfter = this.config.functionModels;
        const changed = (key: keyof FunctionModels) =>
            changes.functionModels !== undefined &&
            key in changes.functionModels &&
            functionsBefore[key] !== functionsAfter[key];

        if (changed("classifyModel")) {
            this.classifier.endPause();
        }

        if (changed("ttsBaseUrl") || changed("ttsModel") || changed("ttsSpeed")) {
            closeTtsPlayback(this);
        }

        if (changed("visionMode")) {
            await this.toolPolicies.resyncVision();
        }

        if (
            changes.functionModels?.localClassifierEnabled === true &&
            this.localClassifier.isReady()
        ) {
            void this.localClassifier.warm().catch(() => {});
        }

        if (
            windowsBefore !== undefined &&
            this.#claudeWindows().some((window, index) => window !== windowsBefore[index])
        ) {
            this.#compaction = undefined;
            this.refreshViews();
        }

        await this.#refreshClients();

        if (this.config.approvalRule !== ruleBefore) {
            this.#approvalRuleNotice(user);
        }
    }

    /** Claude Code models' context windows, which the `claudeCodeWindow` limit sets. */
    #claudeWindows(): number[] {
        return this.models
            .getModels()
            .filter((model) => model.provider === CLAUDE_CLI_PROVIDER)
            .map((model) => model.contextWindow);
    }

    #approvalRuleNotice(user: User): void {
        this.notice(
            "info",
            this.config.approvalRule === "others"
                ? `${user.name} made approvals need someone other than who asked.`
                : `${user.name} let anyone who can steer allow risky calls.`,
        );
    }

    /** The owner changes who may allow risky calls. */
    async setApprovalRule(user: User, value: unknown): Promise<void> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        const rule = checkApprovalRule(value);

        if (rule === this.config.approvalRule) {
            return;
        }

        this.config.approvalRule = rule;
        await this.#refreshClients();
        this.#approvalRuleNotice(user);
    }

    /** The owner chooses when the main bot compacts itself: above so many tokens of context once idle, or (0) as sessions. */
    async setMainBotCompactAt(user: User, value: unknown): Promise<void> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        const tokens = checkMainBotCompactAt(value);

        if (tokens === this.nadiCompaction.compactAt) {
            return;
        }

        this.config.noidCompactAt = tokens;
        await this.#refreshClients();
    }

    /** Save owner workflow UI preferences to config.json and push live updates to the owner's connected tabs/devices. */
    async setUiPrefs(user: User, raw: unknown): Promise<UiPrefs> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        const patch = parseUiPrefsPatch(raw);
        const current = this.config.uiPrefs ?? {};
        const changed = Object.entries(patch).some(
            ([key, value]) => current[key as keyof UiPrefs] !== value,
        );

        if (!changed) {
            return { ...current };
        }

        const next = this.config.mergeUiPrefs(patch);

        await this.#refreshClients((each) => each.role === "owner");

        return next;
    }

    /**
     * The owner's limits page (`runtime/limits.ts`): each limit with its value, default, bounds, and whether the owner
     * set it, and where each available model compacts with the values in force.
     */
    limits(user: User) {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        const limits = LIMITS.map((row) => {
            const main = row.key === MAIN_BOT_COMPACT_KEY;
            const value = main ? this.nadiCompaction.compactAt : this.config.limit(row.key);

            return {
                key: row.key,
                group: row.group,
                unit: row.unit,
                label: row.label,
                description: row.description,
                applies: row.applies,
                value,
                default: row.default,
                overridden: main ? value !== row.default : this.config.limitSet(row.key),
                min: row.min,
                max: row.max,
                zero: row.zero ?? null,
            };
        });

        return { limits, compaction: this.#compactionByModel() };
    }

    /** Where each available model compacts, using the same policy as the harness. */
    #compactionByModel() {
        const available = this.models.getAvailableSnapshot();
        const settings = this.#compactionReader()();

        const outputMaxBytes = this.config.limit("toolOutputMaxBytes");

        return available.map((model) => {
            const window = model.contextWindow;
            const modelOutputBytes = toolResultCeilingBytes(window);
            const policy = policyFor(settings, model);
            const blocksAt = window > 0 ? window - policy.reserveTokens : null;
            const compactsAt = blocksAt === null ? null : blocksAt - policy.backgroundTokens;
            const percent = (tokens: number | null) =>
                tokens === null ? null : Math.round((tokens / window) * 100);

            return {
                model: `${model.provider}/${model.id}`,
                name: model.name,
                contextWindow: window,
                ...policy,
                compactsAt,
                compactsAtPercent: percent(compactsAt),
                blocksAt,
                blocksAtPercent: percent(blocksAt),
                toolResultCeilingBytes:
                    modelOutputBytes === null ? null : Math.min(outputMaxBytes, modelOutputBytes),
            };
        });
    }

    /** Change limits, checked whole first (`parseLimitChanges`); `null` puts one back to its default. */
    async setLimits(user: User, body: unknown) {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        const { [MAIN_BOT_COMPACT_KEY]: mainBot, ...changes } = parseLimitChanges(body);

        // The legacy key lives beside `limits`, but the two are committed in the same config write.
        const threshold = mainBot === null ? limitRow(MAIN_BOT_COMPACT_KEY).default : mainBot;
        const beforeWindows = "claudeCodeWindow" in changes ? this.#claudeWindows() : undefined;
        const mainChanged = threshold !== undefined && threshold !== this.nadiCompaction.compactAt;

        if (Object.keys(changes).length > 0 || threshold !== undefined) {
            this.config.setLimits(changes, threshold);
        }

        const windowChanged =
            beforeWindows !== undefined &&
            this.#claudeWindows().some((window, index) => window !== beforeWindows[index]);

        if (windowChanged) {
            this.#compaction = undefined;
            this.refreshViews();
        }

        if (mainChanged || windowChanged) {
            await this.#refreshClients();
        }

        return this.limits(user);
    }

    /** Unrestricted owner-only experimental settings readback (`config.json`). */
    experimentalSettings(user: User): {
        sharedPromptCache: boolean;
        autoApproveBotCreate: import("./runtime/config.ts").BotCreateApprovalMode;
    } {
        if (user.role !== "owner" || user.sessions !== undefined) {
            throw new HttpError(403, "Only the owner can do that");
        }

        return {
            sharedPromptCache: this.config.sharedPromptCache,
            autoApproveBotCreate: this.config.autoApproveBotCreate,
        };
    }

    /** Toggle experimental prompt-cache reuse across chats; takes effect on the next request. */
    setSharedPromptCache(user: User, value: unknown): { sharedPromptCache: boolean } {
        if (user.role !== "owner" || user.sessions !== undefined) {
            throw new HttpError(403, "Only the owner can do that");
        }

        if (typeof value !== "boolean") {
            throw new HttpError(400, "sharedPromptCache must be true or false.");
        }

        return { sharedPromptCache: this.config.setSharedPromptCache(value) };
    }

    /** Configure experimental bot_create auto-approval ("off" | "standard" | "full"). */
    setAutoApproveBotCreate(
        user: User,
        value: unknown,
    ): { autoApproveBotCreate: import("./runtime/config.ts").BotCreateApprovalMode } {
        if (user.role !== "owner" || user.sessions !== undefined) {
            throw new HttpError(403, "Only the owner can do that");
        }

        return { autoApproveBotCreate: this.config.setAutoApproveBotCreate(value) };
    }

    /**
     * The theme and colors browsers start with until their person chooses (`config.themeDefault`): the owner's to set,
     * or `null` for the app's own. Everyone's tabs hear it in `hello`.
     */
    async setThemeDefault(user: User, choice: unknown): Promise<void> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner sets the default theme");
        }

        if (choice === null) {
            this.config.themeDefault = undefined;
        } else {
            const { look, colors } = (choice ?? {}) as { look?: unknown; colors?: unknown };

            if (
                typeof look !== "string" ||
                typeof colors !== "string" ||
                !THEME_ID.test(look) ||
                !THEME_ID.test(colors.replace(/@(dark|light)$/, ""))
            ) {
                throw new HttpError(
                    400,
                    "The default is { look, colors }: a theme's id and colors' id, or null",
                );
            }

            if (!this.themes.list().some((each) => each.id === look && each.usable)) {
                throw new HttpError(404, "No such theme");
            }

            // Colors that are not here (the desktop's, on a machine without Omarchy) would leave new browsers on none.
            if (!(await this.themes.hasColors(colors))) {
                throw new HttpError(404, "No such colors here");
            }

            this.config.themeDefault = { look, colors };
        }

        await this.#refreshClients();
    }

    /**
     * The owner's default after a theme went (removed in Appearance or the gallery, or its folder deleted): a theme that
     * is gone gives way to Pocket, and colors that went with it (its own) to the desktop's; with both gone, no default.
     * Everyone's tabs hear it.
     */
    async #themeDefaultStillHere(): Promise<void> {
        const before = this.config.themeDefault;

        // When the owner's themes could not be read at the start, they are not gone: keep the default for the next start.
        if (before === undefined || this.themes.failure !== undefined) {
            return;
        }

        try {
            const lookGone =
                before.look !== BASE_THEME &&
                !this.themes.list().some((each) => each.id === before.look);
            // The desktop's colors are the app's own default: they never go.
            const colorsGone =
                before.colors !== "desktop" && !(await this.themes.hasColors(before.colors));

            if (!lookGone && !colorsGone) {
                return;
            }

            const look = lookGone ? BASE_THEME : before.look;
            // its own colors are what browsers start with, and are always there.
            const colors = colorsGone ? "noid" : before.colors;

            this.config.themeDefault =
                look === BASE_THEME && colors === "noid" ? undefined : { look, colors };
            await this.#refreshClients();
        } catch (error) {
            this.#log(`The default theme could not be checked: ${describe(error)}`);
        }
    }

    #classifierModels = Promise.resolve<string[]>([]);

    /** Replace the shared picker snapshot; a hello never starts its own credential read. */
    refreshClassifierModels(): Promise<string[]> {
        this.#classifierModels = classifierModelSpecs(this);

        return this.#classifierModels;
    }

    async #functionModelSettings(user: User) {
        if (user.role !== "owner" || user.sessions !== undefined) {
            return {};
        }

        const classifierModels = await this.#classifierModels;
        const settings = this.config.functionModels;

        return {
            titleModel: this.config.titleModel ?? null,
            compactionModel: settings.compactionModel ?? null,
            compactionThinking: settings.compactionThinking ?? null,
            visionModel: settings.visionModel ?? null,
            visionMode: settings.visionMode ?? "describe",
            visionTimeoutSec: settings.visionTimeoutSec ?? VISION_TIMEOUT_SEC.default,
            visionFallback: settings.visionFallback ?? "own",
            classifyModel: settings.classifyModel ?? null,
            imageModel: settings.imageModel ?? null,
            imageProviders: imageProviders(this),
            classifierModels,
            localClassifierEnabled: settings.localClassifierEnabled === true,
            localClassifier: this.localClassifier.status(),
            transcription: {
                ...transcriptionSettings(this),
                suggestedBaseUrl: TRANSCRIPTION_DEFAULTS.suggestedBaseUrl,
            },
            tts: {
                ...ttsSettings(this),
                configured: isTtsConfigured(this),
                providers: speechProviders(this),
                ffmpegAvailable: isFfmpegAvailable(),
            },
        };
    }

    async setFunctionModel(user: User, key: keyof FunctionModels, value: unknown): Promise<void> {
        if (user.role !== "owner" || user.sessions !== undefined) {
            throw new HttpError(403, "Only the owner can do that.");
        }

        const settings: FunctionModels = { [key]: await this.#checkFunctionModel(key, value) };

        if (
            key === "ttsModel" &&
            settings.ttsModel !== undefined &&
            this.config.functionModels.ttsBaseUrl === undefined &&
            !speechModel(this, settings.ttsModel)
        ) {
            throw new HttpError(400, "Choose an available Read aloud provider and model.");
        }

        // Only a changed slot ends a pause: saving the same model again, while troubleshooting, does not.
        if (
            key === "classifyModel" &&
            settings.classifyModel !== this.config.functionModels.classifyModel
        ) {
            this.classifier.endPause();
        }

        this.config.setFunctionModel(key, settings[key]);

        if (key === "ttsBaseUrl" || key === "ttsModel" || key === "ttsSpeed") {
            closeTtsPlayback(this);
        }

        if (key === "visionMode") {
            await this.toolPolicies.resyncVision();
        }

        if (
            key === "localClassifierEnabled" &&
            settings.localClassifierEnabled === true &&
            this.localClassifier.isReady()
        ) {
            void this.localClassifier.warm().catch(() => {});
        }

        await this.#refreshClients();
    }

    /** Status of the optional local Pulse Nano classifier bundle and ONNX runtime. */
    localClassifierStatus(user: User): LocalClassifierStatus {
        if (user.role !== "owner" || user.sessions !== undefined) {
            throw new HttpError(403, "Only the owner can do that.");
        }

        return this.localClassifier.status();
    }

    /**
     * Start the on-demand Pulse Nano setup (installing the local ONNX runtime if missing and downloading
     * + checksum-verifying the pinned bundle). Runs in the background; owner tabs hear updates via `hello`.
     */
    async setupLocalClassifier(user: User): Promise<LocalClassifierStatus> {
        if (user.role !== "owner" || user.sessions !== undefined) {
            throw new HttpError(403, "Only the owner can do that.");
        }

        const current = this.localClassifier.status();

        if (!current.runtimeAvailable) {
            throw new HttpError(400, current.detail);
        }

        if (
            current.state === "downloading" ||
            (current.state === "ready" && current.updateAvailable !== true)
        ) {
            return current;
        }

        const updating = current.state === "ready" && current.updateAvailable === true;
        const refresh = () => this.#refreshInBackground((each) => each.role === "owner");
        const run = this.localClassifier.setupModel(refresh);

        this.ownerNotice(
            "info",
            updating
                ? `${user.name} started updating Pulse Nano to v${current.latestVersion ?? "latest"}.`
                : `${user.name} started the Pulse Nano local classifier setup.`,
        );
        refresh();
        run.then(
            () => {
                this.ownerNotice(
                    "info",
                    updating
                        ? "Pulse Nano local classifier is updated and ready."
                        : "Pulse Nano local classifier is installed and ready.",
                );

                if (this.config.functionModels.localClassifierEnabled === true) {
                    void this.localClassifier.warm().catch(() => {});
                }
            },
            (error: unknown) =>
                this.ownerNotice("warning", `Pulse Nano setup failed: ${describe(error)}`),
        ).finally(refresh);

        return this.localClassifier.status();
    }

    /** Remove the managed Pulse Nano weights and runtime; refuses to remove an external env directory. */
    async removeLocalClassifier(user: User): Promise<LocalClassifierStatus> {
        if (user.role !== "owner" || user.sessions !== undefined) {
            throw new HttpError(403, "Only the owner can do that.");
        }

        if (!this.localClassifier.managedBundle) {
            throw new HttpError(
                400,
                "Pulse Nano is loaded from an external directory (NADI_PULSE_NANO_DIR / PI_POCKET_PULSE_NANO_DIR); unset it instead of removing it here.",
            );
        }

        await this.localClassifier.removeModel();

        if (this.config.functionModels.localClassifierEnabled === true) {
            this.config.setFunctionModel("localClassifierEnabled", undefined);
        }

        await this.#refreshClients();

        return this.localClassifier.status();
    }

    async setTitleModel(user: User, spec: unknown): Promise<void> {
        if (user.role !== "owner" || user.sessions !== undefined) {
            throw new HttpError(403, "Only the owner can do that.");
        }

        await this.titles.setModel(checkTitleModel(spec) ?? undefined);
        await this.#refreshClients();
    }

    /**
     * The owner picks the model and thinking level new sessions start with: a signed-in model, its level kept to one it
     * has. Null leaves it to the last model picked, as before there was a choice.
     */
    async setDefaultModel(user: User, choice: unknown): Promise<void> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        const defaultModel = this.#checkDefaultModel(choice, this.config.defaultModel);

        if (this.config.setMany({ defaultModel })) {
            await this.#refreshClients();
        }
    }

    /** A default model the owner sent, checked: null, or a signed-in model with a thinking level it has. */
    #checkDefaultModel(choice: unknown, before?: DefaultModelChoice): DefaultModelChoice | null {
        if (choice === null) {
            return null;
        }

        const asked = (typeof choice === "object" ? choice : {}) as {
            provider?: unknown;
            modelId?: unknown;
            thinkingLevel?: unknown;
            speed?: unknown;
        };
        const speed = checkedSpeed(asked.speed) ?? before?.speed;

        // The standalone speed patch never revalidates or replaces a now unavailable pin.
        if (before && asked.speed !== undefined && Object.keys(asked).length === 1) {
            return { ...before, speed };
        }

        if (
            typeof asked.provider !== "string" ||
            typeof asked.modelId !== "string" ||
            (asked.thinkingLevel !== undefined && !isThinkingLevel(asked.thinkingLevel))
        ) {
            throw new HttpError(
                400,
                `defaultModel must be null, or { provider, modelId, thinkingLevel? } with thinkingLevel one of ${THINKING_LEVELS.join(", ")}`,
            );
        }

        const model = this.models
            .getAvailableSnapshot()
            .find((each) => each.provider === asked.provider && each.id === asked.modelId);

        if (model === undefined) {
            throw new HttpError(
                400,
                `Model ${asked.provider}/${asked.modelId} is not available: sign in to its provider first.`,
            );
        }

        const thinkingLevel = clampThinkingLevel(
            model,
            (asked.thinkingLevel ?? "off") as ModelThinkingLevel,
        );

        return {
            provider: model.provider,
            modelId: model.id,
            thinkingLevel,
            ...(speed ? { speed } : {}),
        };
    }

    /**
     * Whether a provider's sign-in expired and needs a person to sign in again: the model menu and a session's model chip
     * mark its models, and subagents on another model are refused them (`resolveModel`). A session's own run still tries.
     */
    readonly signInNeeded = (provider: string): boolean =>
        this.providers.needsSignIn(provider) !== undefined;

    /**
     * The owner picks the models Pi may start subagents on besides their session's own (`provider/modelId`, models Pi
     * knows). Empty, the default: none, and `team` offers Pi no choice of model at all. Its guide is rebuilt
     * to match, so it says what Pi may do. This replaces the whole list; the Providers sheet
     * changes one model at a time (`allowSubagentModel`).
     */
    async setSubagentModels(user: User, models: unknown): Promise<void> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        if (
            !Array.isArray(models) ||
            models.length > MAX_SUBAGENT_MODELS ||
            models.some((each) => typeof each !== "string")
        ) {
            throw new HttpError(
                400,
                `subagentModels must be a list of at most ${String(MAX_SUBAGENT_MODELS)} models, each provider/modelId`,
            );
        }

        const chosen: string[] = [];

        for (const spec of models as string[]) {
            const slash = spec.indexOf("/");
            const model =
                slash > 0
                    ? this.models.getModel(spec.slice(0, slash), spec.slice(slash + 1))
                    : undefined;

            if (model === undefined) {
                throw new HttpError(400, `${spec} is not a model Pi knows (provider/modelId).`);
            }

            const key = `${model.provider}/${model.id}`;

            if (!chosen.includes(key)) {
                chosen.push(key);
            }
        }

        await this.#saveSubagentModels(chosen);
    }

    /**
     * The owner allows one model for subagents, or stops allowing it, and keeps the rest as they are now: what the
     * Providers sheet sends, so two quick taps, or two tabs, never undo each other. The list is read and written with no
     * wait between, so changes that come together all count. A model stopped need not be one Pi still knows. Returns the
     * list as it is then.
     */
    async allowSubagentModel(
        user: User,
        model: unknown,
        allowed: unknown,
    ): Promise<readonly string[]> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        if (typeof model !== "string" || typeof allowed !== "boolean") {
            throw new HttpError(400, "Send model (provider/modelId) and allowed (true or false).");
        }

        const current = this.config.subagentModels;
        let chosen = current.filter((each) => each !== model);

        if (allowed) {
            const slash = model.indexOf("/");
            const found =
                slash > 0
                    ? this.models.getModel(model.slice(0, slash), model.slice(slash + 1))
                    : undefined;

            if (found === undefined) {
                throw new HttpError(400, `${model} is not a model Pi knows (provider/modelId).`);
            }

            const key = `${found.provider}/${found.id}`;

            chosen = current.includes(key) ? [...current] : [...current, key];

            if (chosen.length > MAX_SUBAGENT_MODELS) {
                throw new HttpError(
                    400,
                    `At most ${String(MAX_SUBAGENT_MODELS)} models can be allowed for subagents.`,
                );
            }
        }

        await this.#saveSubagentModels(chosen);

        return this.config.subagentModels;
    }

    /**
     * Keep the models for subagents, rebuild the quick-worker module to match, and tell the owner's tabs, the only ones whose
     * hello carries the list.
     */
    async #saveSubagentModels(chosen: readonly string[]): Promise<void> {
        const before = this.config.subagentModels;

        if (JSON.stringify(before) === JSON.stringify(chosen)) {
            return;
        }

        this.config.subagentModels = chosen;

        // The tool offers a model only while some are allowed: rebuilt now, for the next request of every session.
        if (this.loader.enabled(SUBAGENTS_FILE)) {
            try {
                await this.loader.reload(SUBAGENTS_FILE);
            } catch (error) {
                // A module's error can name the server's folders: the owner's to read.
                this.ownerNotice("error", `Subagents failed to reload: ${describe(error)}`);
            }
        }

        await this.#refreshClients((user) => user.role === "owner");
        // What changed: the checklist shows the rest.
        const added = chosen.filter((each) => !before.includes(each));
        const removed = before.filter((each) => !chosen.includes(each));
        const said = [
            ...(added.length === 0 ? [] : [`${added.join(", ")} allowed for subagents`]),
            ...(removed.length === 0
                ? []
                : [`${removed.join(", ")} no longer allowed for subagents`]),
        ];

        if (said.length > 0) {
            this.ownerNotice("info", `${said.join("; ")}.`);
        }
    }

    /** Hellos being made for tabs: `close` waits for them, as each reads the storage it closes. */
    readonly #tabHellos = new Set<Promise<unknown>>();

    /**
     * A hello for a tab, or nothing once the server is closing: none starts then (the tabs hear "closing" instead), and
     * one that finishes after is not sent.
     */
    async #tabHello(user: User): Promise<Awaited<ReturnType<NadiApp["hello"]>> | undefined> {
        if (this.#closing !== undefined) {
            return undefined;
        }

        const making = this.hello(user);

        this.#tabHellos.add(making);

        try {
            const hello = await making;

            return this.#closing === undefined ? hello : undefined;
        } finally {
            this.#tabHellos.delete(making);
        }
    }

    /** A fresh hello nothing awaits failed: the tabs keep the one before, so the log says why. */
    #refreshFailed(error: unknown): void {
        if (this.#closing === undefined) {
            this.#log(`Tabs did not get a fresh hello: ${describe(error)}`);
        }
    }

    /** `#refreshClients` that nothing awaits: should it fail, the tabs keep the hello before, and the log says why. */
    #refreshInBackground(to: (user: User) => boolean): void {
        void this.#refreshClients(to).catch((error: unknown) => this.#refreshFailed(error));
    }

    /** Send clients a fresh hello, every one or those of the people `to` names: what it carries changed. */
    async #refreshClients(to: (user: User) => boolean = () => true): Promise<void> {
        for (const client of this.#clients) {
            if (!to(client.user)) {
                continue;
            }

            const hello = await this.#tabHello(client.user);

            if (hello === undefined) {
                return;
            }

            client.send("hello", this.#helloFor(client, hello));
        }
    }

    #samskaraReplayCheck?: (id: ConversationId) => boolean;

    /** True when Samskara verified `id` in the active turn and no card/budget/reload invalidation occurred. */
    samskaraTurnVerified(id: ConversationId): boolean {
        return this.#samskaraReplayCheck?.(id) === true;
    }

    /** The conversation in a run now whose model requests go under provider session `sessionId`, for the cache keeper. */
    async #conversationOfSession(sessionId: string): Promise<number | undefined> {
        for (const id of [...this.#busy]) {
            const mine = await this.harness
                .snapshot(ProviderDoc, id, context)
                .catch(() => undefined);

            if (mine?.sessionId === sessionId) {
                return Number(id);
            }
        }

        return undefined;
    }

    // ─── Browser ────────────────────────────────────────────────────────────

    /** The browser is on while its extension module is: the owner turns both off together in Extensions. */
    browserOn(): boolean {
        return this.loader.extensionNames().includes(BROWSER_EXTENSION);
    }

    #browserEvent(conversationId: ConversationId, state: BrowserState) {
        return { conversationId: Number(conversationId), ...state };
    }

    #builtInServices() {
        return {
            titles: this.titles,
            schedules: this.schedules,
            goals: this.goals,
            background: this.background,
            ...this.#extensionComputerAccess(),
            sessionTools: this.sessionTools,
            watches: this.watches,
            repoWatches: this.repoWatches,
            memory: workerMemoryGate(this.memory, (id) => workerNativeAccess(this, id, context)),
            gallery: this.gallery,
            sessionCleanup: this.sessionCleanup,
            computerApps: {
                appsSnapshot: (options?: { fresh?: boolean }) =>
                    this.computer.appsSnapshot(options),
                restartApp: (port: number) => this.computer.restartApp(port),
            },
            mcp: this.mcp,
            codemodeSandbox: this.#codemodeSandbox,
            toolCheck: this.toolPolicies.check.bind(this.toolPolicies),
            inspectToolSearch: this.toolPolicies.inspectToolSearch.bind(this.toolPolicies),
            inspectTurnTools: this.toolPolicies.inspectTurnTools.bind(this.toolPolicies),
            recheckToolEffect: this.toolPolicies.atEffect.bind(this.toolPolicies),
            limit: (key: LimitKey) => this.config.limit(key),
        };
    }

    // ─── Shutdown ───────────────────────────────────────────────────────────

    #stopBackgroundWork(): void {
        clearTimeout(this.#sessionsTimer);
        clearInterval(this.#agentFilesTimer);
        this.background.close();
        this.essentials?.close();
    }

    close(forceBrowserStop?: AbortSignal): Promise<void> {
        const force = () => void this.browsers.stopExtension(true);

        this.#closing ??= (async () => {
            // Enforce the caller's deadline even if another subsystem has not finished closing.
            forceBrowserStop?.addEventListener("abort", force, { once: true });

            if (forceBrowserStop?.aborted) {
                force();
            }

            const mcpClosed = this.mcp.close();
            const camofoxClosed = this.camofox.close();

            this.#stopBackgroundWork();
            await this.schedules.stopArchiving();
            this.groups.close();
            this.alerts.close();
            this.themes.close();
            await this.cacheKeeper.close();
            this.spend.close();
            this.#unsubscribeCommits?.();
            this.#unsubscribeApprovals?.();
            this.#unsubscribeBrowsers?.();

            // Modules' cleanups may wait (closing a connection), but not for long: the rest must close too.
            // Hellos already being made finish too: none starts from here on, and each reads the storage closed below.
            const cleaned = Promise.all([
                this.loader?.close(),
                mcpClosed,
                camofoxClosed,
                Promise.allSettled([...this.#tabHellos]),
            ]);

            // After the loader: its last changes could set it again.
            clearTimeout(this.#websTimer);

            for (const client of this.#clients) {
                client.send("closing", {});
            }

            for (const pending of this.#rooms.values()) {
                void pending.then(
                    (room) => room.close(),
                    () => {},
                );
            }

            this.localClassifier.close();
            this.providers.close();
            closeTtsPlayback(this);

            // A timer that holds the process: with nothing else to do, Node would end it here, before the rest closed.
            let limit: NodeJS.Timeout | undefined;

            await Promise.race([
                cleaned,
                new Promise<void>((resolve) => {
                    limit = setTimeout(resolve, CLEANUP_LIMIT_MS);
                }),
            ]);
            clearTimeout(limit);
            let storageClosed = false;

            try {
                // Close writes no outcome: running work resumes when the next process opens the storage.
                if (this.harness !== undefined) {
                    await this.harness.close(context);
                } else {
                    await this.#openingStorage?.close(context);
                }

                // Browser closure may checkpoint logins: start it as soon as the harness has aborted its tools.
                void this.browsers.stopExtension();
                storageClosed = true;
                this.#sqliteDb = undefined;

                for (const env of this.#envs.values()) {
                    await env.cleanup(context);
                }

                // The container keeps running: the next server finds it (or it stops itself when idle).
                this.#stopIdleWatch();
                this.terminals.closeAll();
                stopClaudeCli();
                await this.computerCamofox.close().finally(() => this.computer.close(context));
            } finally {
                // Only after the Harness aborts invocations: closing these first could decide or strand live work.
                await Promise.all([
                    this.#codemodeSandbox.close(),
                    this.browsers.closeAll({ final: true }).catch(() => {}),
                ]);

                if (storageClosed) {
                    this.#releaseLock?.();
                }
            }
        })().finally(() => forceBrowserStop?.removeEventListener("abort", force));

        return this.#closing;
    }

    #extensionComputerAccess(): Pick<
        NadiHost,
        "browsers" | "useComputerTool" | "computerSharedFolder"
    > {
        return {
            browsers: this.browsers,
            computerSharedFolder: () => this.computer.sharedFolderReady(),
            useComputerTool: (work) => this.computer.use("a Codemode tool call", work),
        };
    }

    #computerBrowserUse() {
        return {
            hold: () => this.computer.hold(),
            use: <T>(work: () => Promise<T>) => this.computer.use("the shared browser", work),
        };
    }

    #findHostChrome() {
        if (browserMode() !== "chrome") {
            return undefined;
        }

        const shell = windowsPowerShell();

        if (shell === undefined) {
            this.#log(
                "NADI_BROWSER_MODE=chrome needs Windows (from WSL): bots use the shared computer's browser.",
            );
        }

        return shell;
    }

    #newComputer(overrides?: ComputerOptions): Computer {
        const docker =
            overrides?.docker ?? process.env.NADI_DOCKER ?? process.env.NOID_DOCKER ?? "docker";
        const dockerHost =
            overrides?.dockerHost ??
            process.env.NADI_DOCKER_HOST ??
            process.env.NOID_DOCKER_HOST ??
            "";
        const computer = new Computer({
            idleMs: idleMinutes() * 60_000,
            bindConfig: { home: this.#home, dataDir: this.dataDir, store: this.config },
            packageConfig: this.config,
            log: (message) => this.#log(`computer: ${message}`),
            workspaceNotice: (level, message) => this.ownerNotice(level, message),
            hostBotWorkspaces: () => this.#hostBotWorkspaces(),
            ...overrides,
            docker,
            dockerHost,
        });

        this.#computerEngine = {
            binary: docker,
            hostArgs: Object.freeze(dockerHost ? ["-H", dockerHost] : []),
        };
        computer.desktopLease = () => this.desktop.lease.holder?.name;
        computer.desktopProgramsOpen = () => this.desktop.ownerProgramsOpen;
        computer.refreshDesktopPrograms = (exec) => this.desktop.refreshOwnerPrograms(exec);
        computer.watchedBrowser = () => this.browsers.computerBrowserWatched;

        computer.onEssentialsReady = (target) => void this.essentials?.warmComputer(target);
        computer.onEssentialsInvalidated = () => this.essentials?.invalidate("computer");

        computer.onStop((maintenance) => {
            this.browsers.resetComputerCamofox();

            if (maintenance) {
                this.#computerSkills.clear();
                this.browsers.resetComputer();
            }
        });

        return computer;
    }

    #hostBotWorkspaces(): string[] {
        const roots = new Set<string>();

        for (const meta of Object.values(this.sessionCatalogue())) {
            if (meta.bot?.kind !== "host") {
                continue;
            }

            if (!this.claims(meta.cwd)) {
                roots.add(meta.cwd);
            }

            if (meta.bot.workspacePath !== undefined && !this.claims(meta.bot.workspacePath)) {
                roots.add(meta.bot.workspacePath);
            }
        }

        return [...roots];
    }
}

/**
 * Pi Durable's coding tools, whose `read` shrinks and converts images with Photon, in a worker thread that exits when
 * idle (pi-pocket 0adf63d3). Without Photon's WebAssembly, `read` sends only images that fit the model's limits as
 * they are.
 */
async function codingTools(log: (line: string) => void) {
    try {
        const node = import.meta.resolve("@earendil-works/pi-durable/images/node");

        // Where Pi Durable loads it from, so a missing package shows now and not on the first image.
        createRequire(node).resolve("@silvia-odwyer/photon/photon_rs_bg.wasm");
        // Imported here, not at the top: the module loads Photon as it loads, and without it the server must still
        // start.
        const { createNodePhotonImages } = await import("@earendil-works/pi-durable/images/node");

        return createCodingTools({ images: await createNodePhotonImages() });
    } catch (error) {
        log(`read cannot shrink images, Photon is missing: ${describe(error)}`);

        return CodingTools;
    }
}

export type SessionVisibility = { groupRoom?: true; reservedRoutineRun?: true };

type GroupsValue = {
    groups: Record<string, Pick<Group, "name" | "members" | "rooms" | "round" | "parked">>;
};

/** A run reservation is internal until the scheduler commits its first input. */
/** Settings only the unrestricted owner changes (not one invited to some sessions), as their setters require. */
const UNRESTRICTED_SETTINGS = new Set([
    ...SETTINGS_FUNCTION_MODEL_KEYS,
    "titleModel",
    "sharedPromptCache",
    "autoApproveBotCreate",
]);
/** Settings the owner role changes. */
const OWNER_SETTINGS = new Set([
    "approvalRule",
    "defaultModel",
    "noidCompactAt",
    "limits",
    "uiPrefs",
    "subagentModels",
]);

/** Whether `user` may change setting `key` in a batch (`updateSettings`); unknown keys are refused later, as a 400. */
function authorizeSetting(user: User, key: string): void {
    const owner = user.role === "owner";
    const unrestricted = owner && user.sessions === undefined;

    if ((OWNER_SETTINGS.has(key) && !owner) || (UNRESTRICTED_SETTINGS.has(key) && !unrestricted)) {
        throw new HttpError(403, "Only the owner can do that.", key);
    }
}

/** Run a setting's check; a refusal names the setting as its `field`. */
async function withField<T>(field: string, check: () => T | Promise<T>): Promise<T> {
    try {
        return await check();
    } catch (error) {
        if (error instanceof HttpError && error.field === undefined) {
            throw new HttpError(error.status, error.message, field);
        }

        throw error;
    }
}

function checkApprovalRule(rule: unknown): "anyone" | "others" {
    if (rule !== "anyone" && rule !== "others") {
        throw new HttpError(400, "approvalRule must be anyone or others");
    }

    return rule;
}

/** A title model the owner sent: an exact provider/model ID, or null to turn automatic titles off. */
function checkTitleModel(spec: unknown): string | null {
    if (spec !== null && (typeof spec !== "string" || !/^[^/\s]+\/\S{1,200}$/.test(spec))) {
        throw new HttpError(
            400,
            "Give an exact provider/model ID, or clear it to turn off automatic titles.",
        );
    }

    return spec;
}

function checkMainBotCompactAt(tokens: unknown): number {
    const row = limitRow(MAIN_BOT_COMPACT_KEY);

    if (!isLimitValue(row, tokens)) {
        throw new HttpError(
            400,
            `noidCompactAt must be 0 or a whole number from ${row.min} to ${row.max}`,
        );
    }

    return tokens;
}

function isReservedRoutineRun(meta: SessionMeta): boolean {
    return meta.routineRun !== undefined && meta.routineRun.admitted !== true;
}

type RoutineKind = "recurring" | "oneshot" | "script" | "webhook";
type RoutineMeta = { kind: RoutineKind; perRun: boolean; held: boolean };

function routineKindOf(item: Schedule): RoutineKind {
    if (item.script === true) {
        return "script";
    }

    if (item.program?.trigger !== undefined) {
        return "webhook";
    }

    return item.every !== undefined ? "recurring" : "oneshot";
}

function routineMetaOf(item: Schedule): RoutineMeta {
    return {
        kind: routineKindOf(item),
        perRun: item.perRun !== undefined,
        held: item.programPlan?.hold !== undefined,
    };
}

function sameRoutineMeta(a: RoutineMeta | undefined, b: RoutineMeta | undefined): boolean {
    return a?.kind === b?.kind && a?.perRun === b?.perRun && a?.held === b?.held;
}

export function isUnscopedOwnerUser(user?: User): boolean {
    return user === undefined || (user.role === "owner" && user.sessions === undefined);
}

function ownerRoutineField(
    routine: string | undefined,
    routineKind: RoutineKind | undefined,
    user?: User,
) {
    if (!isUnscopedOwnerUser(user) || routine === undefined) {
        return {};
    }

    return routineKind === undefined ? { routine } : { routine, routineKind };
}
