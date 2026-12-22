import { awaitWithContext, type Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { section, type Agent, type PromptSection } from "@earendil-works/pi-durable";
import { CODEMODE_TOOL_NAME } from "@earendil-works/pi-durable/codemode";
import type { Skill } from "@earendil-works/pi-coding-agent";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { CodemodeSandbox } from "@earendil-works/pi-codemode";
import type {
    ConversationId,
    DocumentReader,
    EntryRecord,
    Extension,
    ModelRef,
    TaskId,
    ToolExecutionApi,
    ToolExecutionResult,
    Tx,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { AutomationFacade } from "../triggers/automation-tools.ts";
import type { HelperOrigin } from "../storage/docs.ts";
import type { BackgroundTasks } from "../sessions/runs/background.ts";
import type { BrowserEngine } from "../browser/engine.ts";
import type { BrowserBackend } from "../browser/backend.ts";
import type { ExtensionBinaryResponse } from "./extension-web.ts";
import type { TrialToolView } from "../extensions/nadi-evals/trial-runtime.ts";
import type { AgentFile } from "../nadi/agent-files/agent-files.ts";
import type { BotProfile } from "../nadi/bots/bots.ts";
import type { FunctionModels } from "../nadi/function-models/function-models.ts";
import type { ComputerAppsBridge } from "../nadi/computer/computer.ts";
import type { SecretVault } from "../access/secrets.ts";
import type { McpManager } from "../nadi/mcp/manager.ts";
import type { Gallery } from "../gallery.ts";
import type { Role, User } from "../runtime/config.ts";
import type { LimitKey } from "../runtime/limits.ts";
import type { Goals } from "../sessions/lifecycle/goals.ts";
import { cutWhole } from "../sessions/records/cut.ts";
import { visible } from "../sessions/runs/fence.ts";
import type { LancetGuard } from "../access/lancet.ts";
import type { Memory } from "../storage/memory.ts";
import type { SessionCleanup } from "../sessions/lifecycle/session-cleanup.ts";
import type { SessionTools } from "../sessions/runs/session-tools.ts";
import type { Schedules } from "../triggers/schedules.ts";
import type { RepoWatches } from "../work/code/repo-watches.ts";
import type { Watches } from "../work/code/watches.ts";
import type { FetchPublic } from "../access/public-fetch.ts";

/** Tools offered directly, or eagerly callable through codemode (excluding deferred tools). */
export function exposedTools(
    agent: Pick<Agent, "tools" | "callable">,
): readonly { name: string }[] {
    if (!agent.tools.some(({ name }) => name === CODEMODE_TOOL_NAME)) {
        return agent.tools;
    }

    const direct = new Set(agent.tools.map(({ name }) => name));
    const callable = agent.callable.filter(
        (tool) => tool.deferred !== true && !direct.has(tool.name),
    );

    return callable.length === 0 ? agent.tools : [...agent.tools, ...callable];
}

/** Whether `tool` is offered directly, or eagerly callable through codemode (not deferred). */
export function hasExposedTool(agent: Pick<Agent, "tools" | "callable">, tool: string): boolean {
    return exposedTools(agent).some(({ name }) => name === tool);
}

/** Render a tool's guide when the model can call it directly or eagerly through codemode. */
export function toolSection(key: string, tool: string, render: PromptSection["render"]) {
    return section(key, (input, context) =>
        hasExposedTool(input.agent, tool) ? render(input, context) : undefined,
    );
}

/** A session linked to another, as `host.linkedSessions.list` gives it to the session that asks. */
export interface LinkedSession {
    /** What the asking session calls it: an address of its own, never the session's id. */
    address: string;
    /** Only when everyone who sees the asking session sees this one too. */
    title?: string;
    cwd?: string;
    busy?: boolean;
    archived?: boolean;
}

/**
 * Sessions that a session starts and messages (`linked-sessions.ts`). Each acts as the person Pi works for in `source`,
 * with their checks; a call made again with the same `key` acts once, and returns what the first did.
 */
export interface LinkedSessionsApi {
    /**
     * Start a session linked to `source`, in its folder, with a copy of its agent settings but not its history, and send
     * it `message` as its first message. `model` is `provider/modelId`; `thinking` any level; one the model lacks becomes its nearest lower one, else its lowest.
     */
    start(
        source: ConversationId,
        request: LinkedStartRequest,
        key: string,
    ): Promise<{ session: ConversationId; address: string }>;
    /**
     * Send `message` to the linked session at address `to`: at its next pause, or with `steer: false` after its run.
     * `answers` says whether its final answer comes back to the source by itself (the source started it); otherwise the
     * message asks it to reply when an answer is needed.
     */
    send(
        source: ConversationId,
        request: { to: string; message: string; steer?: boolean },
        key: string,
    ): Promise<{ answers: boolean }>;
    /** The sessions linked to `source`, at any distance, that the person Pi works for there sees. */
    list(source: ConversationId): Promise<LinkedSession[]>;
}

export type LinkedStartRequest = {
    title?: string;
    message: string;
    model?: string;
    thinking?: string;
    speed?: import("../models/providers/request-speed.ts").RequestSpeed;
};

export type TeamAction =
    "start" | "send" | "ask" | "reply" | "list" | "status" | "stop" | "read" | "accept";

export type TeamToolRequest = {
    action: TeamAction;
    agent?: string;
    folder?: string;
    memory?: "read" | "none" | "write";
    worktree?: boolean;
    mode?: "quick" | "session";
    title?: string;
    name?: string;
    message?: string;
    model?: string;
    thinking?: ModelThinkingLevel;
    speed?: import("../models/providers/request-speed.ts").RequestSpeed;
    to?: string;
    id?: string;
    steer?: boolean;
    role?: import("../nadi/bots/coordination/work-guard.ts").WorkRole;
    resourceKey?: string;
    replace?: boolean;
    tools?: string[];
    includeAgentsMd?: boolean;
};

export type QuickDispatchCommitInfo = {
    name: string;
    conversationId: ConversationId;
    reporter: TaskId;
    origin?: HelperOrigin;
    ownerDirect?: boolean;
    requestedBy?: string;
    result: string;
};

export type QuickStartArgs = {
    name: string;
    message: string;
    agent?: string;
    memory?: "read" | "none" | "write";
    model?: string;
    thinking?: ModelThinkingLevel;
    speed?: import("../models/providers/request-speed.ts").RequestSpeed;
    tools?: string[];
    includeAgentsMd?: boolean;
    resourceKey?: string;
    role?: import("../nadi/bots/coordination/work-guard.ts").WorkRole;
    replace?: boolean;
    onCommit?: (tx: Tx, info: QuickDispatchCommitInfo) => Promise<void>;
};

export type QuickSendArgs = {
    name: string;
    message: string;
    followUp?: boolean;
    onCommit?: (tx: Tx, info: QuickDispatchCommitInfo) => Promise<void>;
};

/** Internal adapter registered by `extensions/subagents.ts` so `team-router.ts` dispatches to the real quick engine. */
export interface QuickWorkerEngine {
    start(
        args: QuickStartArgs,
        api: ToolExecutionApi,
        context: Context,
    ): Promise<{ name: string; conversationId: ConversationId; reporter: TaskId; text: string }>;
    send(
        args: QuickSendArgs,
        api: ToolExecutionApi,
        context: Context,
    ): Promise<{ name: string; conversationId: ConversationId; reporter: TaskId; text: string }>;
    status(name: string | undefined, api: ToolExecutionApi, context: Context): Promise<string>;
    read(name: string, api: ToolExecutionApi, context: Context): Promise<string>;
}

/** Unified `team` router facade (`nadi/bots/coordination/team-router.ts`). Optional across hot reload. */
export interface TeamToolApi {
    execute(
        args: unknown,
        api: ToolExecutionApi,
        context: Context,
    ): Promise<{ text: string; details?: Record<string, JsonValue> }>;
}

/** Human-facing linked sessions, bound to the signed-in person and source of one route request. */
export interface HumanLinkedSession extends LinkedSession {
    conversationId: ConversationId;
}

export interface HumanLinkedSessions {
    start(
        request: { title?: string; message: string; model?: string; thinking?: ModelThinkingLevel },
        key: string,
    ): Promise<{ session: ConversationId; address: string }>;
    list(): Promise<HumanLinkedSession[]>;
}

export type AntigravityTurn = {
    ownerId?: string;
    legacyReceipts?: string[];
    execution: ConversationId;
    botId?: string;
    /** Stable owner-bound agent file slug, not the bot-editable display name. */
    profileId?: string;
    scope?: import("../storage/docs.ts").AntigravityScope;
    mainRoot?: NonNullable<import("../nadi/tools/turn-origin.ts").TurnFacts["mainRoot"]>;
    approvalRoute?: { chat: ConversationId; bot: string };
};

export type TrialBotProfile = Pick<BotProfile, "id" | "name" | "role" | "kind" | "main">;
export type TrialFunctionModels = Pick<
    FunctionModels,
    "visionModel" | "visionMode" | "classifyModel" | "compactionModel" | "compactionThinking"
>;

export type TrialRuntimeSettings =
    import("../extensions/nadi-evals/trial-runtime.ts").TrialRuntimeSettings;
export type ConversationEnvOptions = {
    runtime?: TrialRuntimeSettings;
    toolView?: TrialToolView;
    bot?: TrialBotProfile;
    memoryCards?: readonly string[];
    history?: import("../extensions/nadi-evals/trial-stubs.ts").TrialStubContext["history"];
    recall?: import("../extensions/nadi-evals/trial-recall.ts").TrialRecall;
    functionModels?: TrialFunctionModels;
    subagentProfiles?: readonly ReturnType<NadiHost["agentFiles"]>[number][];
    subagentModels?: readonly string[];
    visionModel?: string;
    classifyModel?: string;
    admitClassifier?: (
        contextWindow: number,
        context: import("@earendil-works/pi-ai").ClassifierContext,
        signal: AbortSignal,
    ) => Promise<ClassifierReservation> | ClassifierReservation;
};

type ClassifierReservation =
    | { signal: AbortSignal; settle: (usage?: import("@earendil-works/pi-ai").Usage) => void }
    | undefined;

export interface ApprovalRequest {
    id: string;
    conversationId: ConversationId;
    taskId: TaskId;
    /** The model's tool call id, to show the decision on the call's card afterwards. */
    callId?: string;
    tool: string;
    subject: string;
    reason: string;
    score?: number;
    createdAt: number;
    /** Who Pi was working for when the call asked: set by `Approvals`, not by the asker. */
    requestedBy?: string;
    /** Optional parent/group conversation where this card also surfaces (e.g. delegated JIT capability requests). */
    bubbleTo?: ConversationId;
    /** Only the owner may allow this call, regardless of approvalRule. */
    ownerOnly?: true;
    /** An owner-only Host launch, shown whole on the inline card; previews must open it. */
    hostLaunch?: true;
    /** Opt-in remember target for a private Host launch card (never Groups). */
    hostRemember?: HostRemember;
    /** A question for the person Pi works for (Pi's `ask` tool): the card shows its fields, not Allow and Deny. */
    form?: AskForm;
    /**
     * a Secret box (`request_secret`): the owner pastes a value that goes to the vault on its own route, never in
     * the answer. `nonce` is new on every display, so a card shown before cannot store under this one.
     */
    secret?: SecretAsk;
}

/** Canonical launch folder and the exact standing access the card offers. */
export type HostRemember =
    | { folder: string; bot: string; mode: "direct" | "delegated" }
    | { folder: string; addFolder: boolean; botId?: string };

/** What a Secret box shows: the name it stores under, how to get the value, and the bots the owner may tick. */
export type SecretAsk = {
    name: string;
    guide?: string;
    nonce: string;
    /** The bot that asked (`pi`: no bot), ticked at first. */
    bot: string;
    bots: { id: string; name: string }[];
};

/** the owner's secret vault, for the `secrets` module (`extensions/secrets.ts`). */
export interface SecretsHost {
    /** Whether this call may use the vault: the owner's private turn, not a subagent's. */
    allowed(conversationId: ConversationId, taskId: TaskId): Promise<boolean>;
    readonly vault: Pick<
        SecretVault,
        "read" | "list" | "summaries" | "saveSecret" | "deleteEntry" | "setEnv" | "listEnv"
    >;
    /** The current BW1 workspace, without a fallback to any other directory. */
    workspaceOf(conversationId: ConversationId): string | undefined;
    /** The owner's live allow-list for automatic workspace environment variables. */
    botEnvNames(): readonly string[];
    /** Update the owner's allow-list for automatic workspace environment variables. */
    setBotEnvNames(value: unknown): string[];
    /** Recipients for a Secret box: only its bot in a group room; elsewhere the active bots and Pi. */
    botChoices(conversationId?: ConversationId): { id: string; name: string }[];
    /** All known bots including retired ones, then Pi, for Settings inspection. */
    allBots(): { id: string; name: string; retired?: boolean }[];
    /** True only for an unscoped owner user (never guests, viewers, or session-scoped users). */
    isOwner(userId: string): boolean;
}

/**
 * A waiting request as the session list and peek tiles carry it: what they show and act on, its texts cut to `subject`
 * and `reason` characters, and whether it is a question (`form`), which they open rather than allow.
 */
export function approvalView(request: ApprovalRequest, subject: number, reason: number) {
    return {
        id: request.id,
        conversationId: request.conversationId,
        tool: request.tool,
        subject: request.hostLaunch
            ? "Review this Host launch in its session."
            : cutWhole(request.subject, subject),
        reason: request.hostLaunch
            ? "Antigravity needs owner approval."
            : cutWhole(request.reason, reason),
        ...(request.requestedBy === undefined ? {} : { requestedBy: request.requestedBy }),
        ...(request.ownerOnly === true ? { ownerOnly: true as const } : {}),
        // A Secret box is opened too, never allowed from a tile or a notification; its nonce stays on its card.
        ...(request.form === undefined && request.secret === undefined && !request.hostLaunch
            ? {}
            : { form: true as const }),
        ...(request.secret === undefined ? {} : { secret: true as const }),
    };
}

/** An answer to pick on an ask's card (`AskField.choices`): a button with its label, and a line under it. */
export interface AskChoice {
    /** Up to 60 characters, one line: the value when it is chosen. */
    label: string;
    /** Up to 160 characters, one line. */
    description?: string;
}

/** One question on an ask's card. */
export interface AskField {
    /** The value's key in the answer: letters, digits, and _, starting with a letter. */
    name: string;
    /** The question: one line of up to 300 characters. */
    label: string;
    /** A short tag over the question, such as "Database": up to 12 characters. */
    header?: string;
    /** 2 to 4 answers to pick, with different labels, shown as buttons; the value is the label chosen. */
    choices: AskChoice[];
    /** One or more can be chosen, and the value is their labels, one per line. */
    multiple?: boolean;
    /** The person can type an answer of their own instead, which is then the value. */
    other?: boolean;
    /** What the `other` line shows while empty. */
    placeholder?: string;
}

/** What an ask's card shows: a title, maybe words under it, its questions, and the button that sends. */
export type AskForm = { title: string; text?: string; fields: AskField[]; submit: string };

/** The answer to an approval; an ask's also carries what the person chose, for the tool that asked. */
export type ApprovalAnswer = { allow: boolean; by: string; values?: Record<string, string> };

/**
 * Tool calls waiting for a human. In memory on purpose: the guard hook runs before a call's intent is stored, so after
 * a restart the hook runs again and asks again, unless its memo already holds the answer.
 */
export class Approvals {
    readonly #pending = new Map<
        string,
        { request: ApprovalRequest; resolve: (answer: ApprovalAnswer) => void }
    >();
    readonly #listeners = new Set<(conversationId: ConversationId) => void>();
    readonly #requesterOf: (conversationId: ConversationId) => string | undefined;
    readonly #beforeRequest?: (request: ApprovalRequest) => void;

    /** `requesterOf`: who Pi works for; `beforeRequest` may refuse an undisplayable card before it waits. */
    constructor(
        requesterOf: (conversationId: ConversationId) => string | undefined,
        beforeRequest?: (request: ApprovalRequest) => void,
    ) {
        this.#requesterOf = requesterOf;
        this.#beforeRequest = beforeRequest;
    }

    request(asked: ApprovalRequest, context: Context): Promise<ApprovalAnswer> {
        this.#beforeRequest?.(asked);
        // Who asked is fixed now: someone writing to Pi while the call waits does not become its requester.
        const { requestedBy: _ignored, ...asIs } = asked;
        // The card shows what the owner says yes to: nothing in it may be invisible, or redraw it as something else.
        const rest = { ...asIs, subject: visible(asIs.subject) };
        const requestedBy = this.#requesterOf(asked.conversationId);
        const request: ApprovalRequest =
            requestedBy === undefined ? rest : { ...rest, requestedBy };
        const existing = this.#pending.get(request.id);

        if (existing !== undefined) {
            existing.resolve({ allow: false, by: "superseded" });
        }

        const answered = new Promise<ApprovalAnswer>((resolve) => {
            this.#pending.set(request.id, { request, resolve });
        });

        this.#emitRequest(request);

        return awaitWithContext(answered, context).finally(() => {
            if (this.#pending.get(request.id)?.request === request) {
                this.#pending.delete(request.id);
                this.#emitRequest(request);
            }
        });
    }

    answer(id: string, answer: ApprovalAnswer): boolean {
        const pending = this.#pending.get(id);

        if (pending === undefined) {
            return false;
        }

        this.#pending.delete(id);
        pending.resolve(answer);
        this.#emitRequest(pending.request);

        return true;
    }

    forConversation(conversationId: ConversationId): ApprovalRequest[] {
        return [...this.#pending.values()]
            .map((pending) => pending.request)
            .filter(
                (request) =>
                    request.conversationId === conversationId ||
                    request.bubbleTo === conversationId,
            );
    }

    all(): ApprovalRequest[] {
        return [...this.#pending.values()].map((pending) => pending.request);
    }

    subscribe(listener: (conversationId: ConversationId) => void): () => void {
        this.#listeners.add(listener);

        return () => this.#listeners.delete(listener);
    }

    #emitRequest(request: ApprovalRequest): void {
        this.#emit(request.conversationId);

        if (request.bubbleTo !== undefined && request.bubbleTo !== request.conversationId) {
            this.#emit(request.bubbleTo);
        }
    }

    #emit(conversationId: ConversationId): void {
        for (const listener of this.#listeners) {
            listener(conversationId);
        }
    }
}

/** What a command gives back: a notice for the person who ran it alone, or a card of plain text for everyone here. */
export type CommandResult =
    | { type: "toast"; level: "info" | "warning" | "error"; message: string }
    | { type: "card"; output: string };

/** Who ran a command and where, with the durable task that runs it: read and change documents through it. */
export interface CommandContext {
    readonly user: Readonly<Pick<User, "id" | "name" | "role">>;
    readonly conversationId: ConversationId;
    readonly cwd: string;
    readonly signal: AbortSignal;
    readonly snapshot: DocumentReader["snapshot"];
    readonly context: Context;
    /** Change documents in one commit; answers what `change` returns. */
    commit<T>(change: (tx: Tx) => T | Promise<T>): Promise<T>;
}

/**
 * A command people run from the message box (`web.command(name, command)`), without asking Pi. `scope` says who may run
 * it: `"conversation"`, whoever may drive the session; `"global"`, the owner alone. Either way it runs in the session it
 * was typed in, and its card goes there.
 */
export interface ExtensionCommand {
    description: string;
    args?: string;
    scope: "conversation" | "global";
    handler(args: string, context: CommandContext): CommandResult | Promise<CommandResult>;
}

/** What browsers know about a command: no handler, and no file. The id changes with each version of its module. */
export type CommandInfo = Omit<ExtensionCommand, "handler"> & { id: string; name: string };

export type IsolatedCompletion = {
    conversationId: ConversationId;
    payerId: string;
    model: string;
    thinking?: ModelThinkingLevel;
    systemPrompt?: string;
    prompt: string;
    maxOutputTokens: number;
    signal: AbortSignal;
};

export type IsolatedCompletionResult = {
    text: string;
    stopReason: string;
    toolCallsRejected?: true;
    errorMessage?: string;
    usage: { input: number; output: number; cacheRead: number; cacheWrite: number } | null;
};

/** What the app gives its extensions. Extensions are reloaded on edit; the host is not. */
export interface NadiHost {
    readonly titles: Pick<import("../sessions/lifecycle/titles.ts").Titles, "name" | "task">;
    readonly guard: LancetGuard;
    readonly mcp: Pick<McpManager, "list" | "save" | "remove" | "connect">;
    /** Internal to Codemode. Its lifetime belongs to the app, not the module. */
    readonly codemodeSandbox: CodemodeSandbox;
    /** Internal to Tool Search. */
    readonly deferredTools: readonly string[];
    /** The owner's value of a model-facing limit (`runtime/limits.ts`), read at use. Internal to Codemode and Tool Search. */
    limit?(key: LimitKey): number;
    readonly approvals: Approvals;
    readonly agentDir: string;
    readonly dataDir: string;
    /** The running server's Nadi package version, not the extension API level. */
    readonly nadiVersion: string;
    /** Local metadata for an exact provider/modelId; no sign-in check or network request. */
    modelInfo(
        spec: string,
    ): { model: ModelRef; name: string; thinkingLevels: ModelThinkingLevel[] } | undefined;
    /** Pi's configured extra skill paths, from its settings. */
    skillPaths(): string[];
    /** Pi's skills for a session working in `cwd`, from the places Pi looks (`skills.ts`), with extra folders. */
    skills(cwd: string, folders?: import("../nadi/skills/skill-folders.ts").HostFolders): Skill[];
    /** every extra skill folder (the owner's global ones and each bot's) and the Computer's binds, for Organize. */
    skillFolderSources(): Promise<import("../nadi/skills/skill-organize.ts").FolderSources>;
    /** the extra skill folders a conversation loads (its bot's and the owner's), as host paths. */
    skillFolders(
        id: ConversationId,
        context: Context,
    ): Promise<import("../nadi/skills/skill-folders.ts").HostFolders>;
    selectedSkills(
        id: ConversationId,
        context: Context,
        kind: "preload",
    ): Promise<readonly string[] | undefined>;
    selectedSkills(
        id: ConversationId,
        context: Context,
    ): Promise<import("../nadi/skills/skills.ts").SkillList>;
    /** The actual preload included in the latest prompt, or [] when none was included. */
    setPreloadedSkills(
        id: ConversationId,
        items: readonly import("../nadi/skills/warm-trunk.ts").PreloadedSkill[],
    ): void;
    /**
     * a claimed computer folder's skills, optionally in the environment already captured for a prompt. `id`: the
     * conversation, so a folder placed on the Computer is read where it was placed, never made or imported.
     */
    computerResources(
        cwd: string,
        env?: ExecutionEnv,
        folders?: import("../nadi/skills/skill-folders.ts").HostFolders,
        id?: ConversationId,
    ): import("../nadi/skills/computer-skills.ts").ComputerResources;
    /**
     * Agent files (`nadi/agent-files/agent-files.ts`) a subagent in `conversationId` may take: frozen trial profiles for
     * evals, else the owner's bots (none for non-owner sessions).
     */
    agentFiles(
        conversationId: ConversationId,
    ): (import("../nadi/tools/policy-types.ts").NamedToolSelection & {
        name: string;
        description: string;
        instructions: string;
    })[];
    /** Caller bot identity & fallback instructions for `team` self-delegation. Optional across hot reload. */
    selfSubagent?(
        conversationId: ConversationId,
    ): { name: string; fileStem?: string; instructions?: string } | undefined;
    /** Internal, paid raster images. Not exposed to drop-in modules. */
    makeImage: (
        request: import("../nadi/images/images.ts").ImageRequest,
        api: ToolExecutionApi,
        ctx: Context,
    ) => Promise<ToolExecutionResult>;
    /** Live tool restriction for built-in search and nested callers. */
    toolsAllowed(id: ConversationId, context: Context): Promise<(name: string) => boolean>;
    /** Live task-aware tool check. Optional across hot reload. */
    toolCheck?(
        id: ConversationId,
        name: string,
        ctx: Context,
        taskId?: TaskId,
    ): Promise<{ block?: string } | undefined>;
    /** Repeat the live tool-policy check after waiting. Optional across hot reload. */
    recheckToolEffect?(tool: string, api: ToolExecutionApi, context: Context): Promise<void>;
    /** Optional across hot reload: live search eligibility and text-only capability notes. */
    inspectToolSearch?(
        id: ConversationId,
        taskId: TaskId,
        query: string,
        agent: Agent,
        allowed: (tool: string) => boolean,
        context: Context,
    ): Promise<{ canLoad(name: string): boolean; notes(missed: boolean): string[] }>;
    /** Optional across hot reload: turn-aware upfront tool eligibility and withheld tool list. */
    inspectTurnTools?(
        id: ConversationId,
        taskId: TaskId | undefined,
        phase: "tool" | "generation",
        candidates: readonly string[],
        context: Context,
    ): Promise<{ allowed(name: string): boolean; withheld: string[] }>;
    /**
     * Bind a child spawned as its caller's own profile as a worker, with the `memory` asked for
     * (`worker-context.ts`). Optional: an older server leaves self children unbound.
     */
    bindSelfWorker?(
        tx: Tx,
        source: ConversationId,
        child: ConversationId,
        memory?: "read" | "none" | "write",
    ): Promise<void>;
    /**
     * Narrow a child inside the same commit that creates it. A subagent worker (`worker`) keeps `request_capability`:
     * what it lacks it asks the owner for, for its task only (`origin-escalation.ts`).
     */
    deriveTools(
        tx: Tx,
        source: ConversationId,
        child: ConversationId,
        named?: import("../nadi/tools/policy-types.ts").NamedToolSelection,
        omit?: readonly string[],
        worker?: boolean,
    ): Promise<void>;
    /**
     * `provider/modelId` (or a bare model id) to a signed-in model whose sign-in has not expired, or an error that says
     * it is not available. The error names no other models: models are a person's to choose.
     */
    resolveModel(spec: string): ModelRef;
    /** Lease a conversation's command and file environment; returns a lease-specific release. */
    registerConversationEnv(
        id: ConversationId,
        env: ExecutionEnv,
        options?: ConversationEnvOptions,
    ): () => void;
    /** Whether `id` holds an active isolated environment lease. Optional across hot reload. */
    hasConversationEnv?(id: ConversationId): boolean;
    /** Share `source`'s active isolated environment lease with `child`; false when absent. */
    inheritConversationEnv?(source: ConversationId, child: ConversationId): boolean;
    /** Configured engine and image, without starting or changing the shared computer. */
    computerDocker(): {
        binary: string;
        hostArgs: readonly string[];
        /** Legacy configured ref; only currentImage is authoritative when supplied. */
        image: string;
        /** Read-only canonical image ID on this engine; does not wake Computer. */
        currentImage?: () => Promise<string | undefined>;
    };
    /** Full owner agent files. The calling extension must enforce owner access. */
    ownerAgentFiles(): AgentFile[];
    /** Owner function-model slots available to freeze in eval previews. */
    ownerFunctionModels(): TrialFunctionModels;
    captureTrialRuntime(primary: string, slots: TrialFunctionModels): TrialRuntimeSettings;
    installedDeferredTools(): string[];
    trialProfile: import("../nadi/tools/tool-policy.ts").ToolPolicies["trialProfile"];
    trialHidden(tools: string[], names: string[], extensions: string[]): string[];
    trialMedia(
        slots: TrialFunctionModels,
        includeClassifier: boolean,
    ): Promise<{ vision: boolean; classifier: boolean }>;
    trialToolView?(id: ConversationId): TrialToolView | undefined;
    trialRuntime?(id: ConversationId): TrialRuntimeSettings | undefined;
    trialBotContext?(conversationId: ConversationId): TrialBotProfile | undefined;
    trialVisionHook?(): NonNullable<Extension["hooks"]>[number];
    /** An owner agent file's local tools, groups expanded and exclusions removed; undefined when it selects none. */
    ownerAgentFileTools?(file: AgentFile): string[] | undefined;
    /** EV1b only: admit the effective Host workspace before resolving its normal model defaults. */
    ownerGuardedAgentFileModel?(
        file: AgentFile,
        admitWorkspace: (cwd: string) => Promise<void>,
    ): Promise<import("../nadi/bots/profile-model.ts").ProfileModel>;
    hasExtension(name: string): boolean;
    readonly mcpEval: McpManager["eval"];
    /** Committed document reads after startup recovery; undefined when startup was closed. */
    whenReady(): Promise<DocumentReader | undefined>;
    /** Internal: background eval transitions after whenReady, outside a web or tool task. */
    evalCommit: WebRequest["commit"];
    isPausedAll(): boolean;
    onResumeAll(listener: () => void): () => void;
    /** Attribute an app-authored submission to its payer. */
    requestFor(userId: string, key: string): string;
    /** Whether a Host vision tool call belongs to a private, live owner turn. */
    canReadVisionOnHost(id: ConversationId, taskId: TaskId): Promise<boolean>;
    /** Whether a live call is the owner's private automation turn, not a Group's hand-off: Host vision may read anywhere. */
    isPrivateOwnerAutomationTurn(id: ConversationId, taskId: TaskId): Promise<boolean>;
    /**
     * one question about one image, answered by the owner's vision model (Settings → Function models), within its
     * vision timeout and fallback. Charged to the conversation and capped per image; a refusal or failure comes back with a
     * fixed reason, never the provider's error text. The caller checks who may read the image first.
     */
    analyzeImage(
        conversationId: ConversationId,
        image: import("@earendil-works/pi-ai").ImageContent,
        question: string,
        signal?: AbortSignal,
    ): Promise<import("../models/functions/tool-vision.ts").VisionAnswer>;
    /**
     * the bytes of an upload this conversation received, by its unique file name (the Computer copy keeps it), or
     * undefined when the conversation has no such upload. Proves an attachment without reading message text.
     */
    conversationUpload(
        conversationId: ConversationId,
        name: string,
    ): Promise<Uint8Array | undefined>;
    /** This conversation and its fork ancestors, nearest first, for attachment reads. */
    uploadLineage?(conversationId: ConversationId): readonly ConversationId[];
    /**
     * typed questions about a JSON state, answered by the owner's classifier model (Settings → Function models).
     * Every failure is `pending` with a fixed reason; there is no fallback model, and the answer is never a permission.
     */
    classify(
        request: import("../nadi/function-models/classify.ts").ClassifyRequest,
        signal?: AbortSignal,
        conversationId?: ConversationId,
    ): Promise<import("../nadi/function-models/classify.ts").ClassifyResult>;
    /**
     * speech to text through the owner's transcription service (Settings), with no other provider behind it. A
     * failure throws a `TranscriptionError` whose message is safe to show; `test` reports it instead of throwing.
     */
    readonly transcription: {
        transcribe(
            bytes: Uint8Array,
            mime: string,
            options: { model?: string; language?: string },
            signal?: AbortSignal,
        ): Promise<import("../nadi/function-models/transcription.ts").Transcript>;
        test(
            options: { model?: string },
            signal?: AbortSignal,
        ): ReturnType<typeof import("../nadi/function-models/transcription.ts").testTranscription>;
    };
    /** One stateless, tool-free request, charged to the supplied payer and subject to the live spend limits. */
    completeIsolated(request: IsolatedCompletion): Promise<IsolatedCompletionResult>;
    /** Why an exact `provider/modelId` cannot run an isolated cap-enforced completion, or undefined when it can. */
    isolatedModelProblem(spec: string): string | undefined;
    /** Whether this exact live tool task is answering one direct, unscoped human owner input in a private bot session. */
    isDirectOwnerTurn(conversationId: ConversationId, taskId: TaskId): Promise<boolean>;
    /**
     * Whether this exact live tool task is a direct model call (never Codemode nested) in a private Host or Computer
     * session answering direct unscoped owner input or an owner-initiated in-session wake (background batch or subagent
     * completion), never a routine/schedule, delegation, bot-mail, webhook, or watch/relay wake.
     */
    isDirectOwnerModelTurn(conversationId: ConversationId, taskId: TaskId): Promise<boolean>;
    /**
     * Whether this live call may do `op` with a tool whose operations depend on who the turn works for, and why not.
     * Antigravity also receives its private execution route, and the room or hand-off whose runs it may see.
     */
    turnCapability(
        id: ConversationId,
        taskId: TaskId,
        tool: string,
        op: string,
    ): Promise<{ allowed: boolean; reason?: string; antigravity?: AntigravityTurn }>;
    /** Check both spend accounts and the owner input’s cap; reserve one idempotent debit unless checkOnly. */
    antigravityBudget?(
        turn: AntigravityTurn,
        key: string,
        maxRuns: number,
        checkOnly?: boolean,
    ): Promise<void>;
    /** Whether the owner's own message, or a verified hand-off from it, is all this live call works on. */
    isVerifiedOwnerWork(id: ConversationId, taskId: TaskId): Promise<boolean>;
    /** The hand-off or Group turn a chat's live run works for: a subagent it starts now belongs to that. */
    admitDelegatedWake?: import("../nadi/bots/coordination/delegations.ts").Delegations["admitDelegatedWake"];
    /** Shared authorized soft-guard check for concurrent `(resourceKey, role)` delegations and subagents. */
    checkWorkConflict?: import("../nadi/bots/coordination/delegations.ts").Delegations["checkWorkConflict"];
    helperOrigin?(
        tx: Tx,
        conversationId: ConversationId,
        task: TaskId,
    ): Promise<HelperOrigin | undefined>;
    /**
     * What to do now with a report for that work: `send` it (`send-final` when the Group's soft follow-up cap is
     * reached), `wait` until its Group room is idle, or drop it, as the owner `stopped` the work, its Group's readers
     * changed, or its automatic follow-up cap was reached (`held`).
     */
    helperRoute?(
        tx: Tx,
        conversationId: ConversationId,
        origin: HelperOrigin,
    ): Promise<"send" | "send-final" | "wait" | "held" | "stopped">;
    /** Private owner input to the live tool round, including a model-issued Codemode parent. */
    authorizeFeedbackTurn(id: ConversationId, taskId: TaskId): Promise<boolean>;
    readonly externalHistory: {
        botForTurn(id: ConversationId, taskId: TaskId): Promise<string | undefined>;
        settings(): import("../nadi/external-history/types.ts").HistorySettings;
        grants(botId: string): import("../nadi/external-history/types.ts").HistoryGrant[];
        grant(
            botId: string,
            entries: unknown,
        ): import("../nadi/external-history/types.ts").HistoryGrant[];
    };
    readonly samskara: {
        injectionAllowed(id: ConversationId): boolean;
        target(
            id: ConversationId,
            taskId: TaskId,
        ): Promise<import("../nadi/context/samskara-context.ts").SamskaraTarget | undefined>;
        previewTarget(
            id: ConversationId,
        ): Promise<import("../nadi/context/samskara-context.ts").SamskaraPreviewResolution>;
        toolAccess(
            id: ConversationId,
            taskId: TaskId,
            toolName: string,
        ): Promise<import("../nadi/context/samskara-context.ts").SamskaraToolAccess>;
        ownerEnv(): { home: string; agentsHome: string; globalDir: string };
        budgetTokens(): number;
        setBudgetTokens(tokens: unknown): number;
        cardTokenLimit(): number;
        setCardTokenLimit(tokens: unknown): number;
        cutoffView?(
            id: ConversationId,
            taskId: TaskId,
            context: Context,
        ): Promise<import("../nadi/context/samskara-snapshot.ts").SamskaraCutoffView | undefined>;
        parentSnapshot?(
            id: ConversationId,
            context: Context,
        ): Promise<import("../storage/docs.ts").SamskaraPersistedSnapshot | undefined>;
        saveSnapshot?(
            id: ConversationId,
            snapshot: import("../storage/docs.ts").SamskaraPersistedSnapshot | undefined,
            context: Context,
        ): Promise<void>;
        registerReplayCheck?(check: (id: ConversationId) => boolean): () => void;
        log(line: string): void;
    };
    /** Bounded transcript entries written in this session, never inherited from a fork ancestor. */
    recentConversationEntries(
        id: ConversationId,
        limit: number,
        context: Context,
    ): Promise<EntryRecord[]>;
    /**
     * The unscoped owner id when this live tool task is answering a direct owner message, an owner-owned tracked
     * delegation brief, or a requested-result wake for an owner-owned delegation; undefined otherwise.
     */
    ownerEvalActor(conversationId: ConversationId, taskId: TaskId): Promise<string | undefined>;
    /** The main bot's original session, or the owner's first session if there is no main bot. */
    ownerDefaultConversationId(): ConversationId | undefined;
    /** Extra subagent models (provider/modelId): frozen eval lease or owner config (default empty). */
    subagentModels(conversationId?: ConversationId): readonly string[];
    /**
     * Why Pi may not use a model now, in words for Pi to pass on (not known here, its provider not signed in, or its
     * sign-in expired), or undefined when it may. `fresh` asks the provider's sign-in again first.
     */
    modelProblem(ref: ModelRef, fresh?: boolean): Promise<string | undefined>;
    /**
     * Fetch for an address from outside (a model, a page, a person): it reaches only public internet addresses, checked
     * where each connection is made and at each redirect (`public-fetch.ts`).
     *
     * @experimental In 0.20: it can change in a minor release (docs/extensions/policies/api-stability.md).
     */
    readonly fetchPublic: FetchPublic;
    /** Who Pi works for in a conversation now: whose message led to its current work. */
    requesterOf(conversationId: ConversationId): string | undefined;
    /** Internal: whether this conversation currently works for the owner. */
    requesterIsOwner?(conversationId: ConversationId): boolean;
    /** Report to connected clients: scoped to the given conversation or to the owner when requested. */
    notice(
        level: "info" | "warning" | "error",
        message: string,
        target?: ConversationId | "owner",
    ): void;
    /** Session or payer spend limit blocking unsolicited work (e.g. subagent reports), else undefined. */
    heldBack(conversationId: ConversationId): string | undefined;
    /** Call `listener` whenever the owner changes a spend limit; returns how to stop. */
    onLimitsChanged(listener: () => void): () => void;
    /** whether a conversation's folder is on this machine (no environment claims it). */
    onHost(conversationId: ConversationId): boolean;
    /** the conversation's current folder, for checking the environment captured by prompt preparation. */
    cwdOf(conversationId: ConversationId): string;
    /** The bot's workspace candidate for project context; the resolver checks it contains cwd. */
    promptWorkspace?(conversationId: ConversationId, context: Context): Promise<string | undefined>;
    /** The bot's own workspace, when this chat was started for it in another project folder: its context loads too. */
    promptHome?(conversationId: ConversationId, context: Context): Promise<string | undefined>;
    /** Whether experimental shared prompt-cache shaping is enabled in Settings (`config.json`). */
    sharedPromptCache?(): boolean;
    /** Internal sanitized runtime-tools summary for `prompt.ts` (hidden from drop-ins, never probes). */
    essentialsSummary?(
        conversationId: ConversationId,
        cwd: string,
        target: "host" | "computer",
        context: Context,
    ): Promise<string | undefined> | string | undefined;
    /** the bot a conversation works for (a subagent's is its session's), if it is one. */
    botOf(conversationId: ConversationId): BotProfile | undefined;
    /** Whether a conversation is, or works for, a linked session: it may use a bot's tools, but never is that bot. */
    isLinkedSession?(conversationId: ConversationId): boolean;
    /** Whether a conversation is a subagent's: it works for another agent, and nobody reads its chat. */
    isSubagent(conversationId: ConversationId): boolean;
    /**
     * Where a call's owner card goes and for whom (`nadi/tools/origin-escalation.ts`): display only, never authority.
     * Absent on a server started before it existed.
     */
    escalationRoute?(
        conversationId: ConversationId,
    ): Promise<import("../nadi/tools/origin-escalation.ts").EscalationRoute | undefined>;
    /** the secret vault. Absent on a server started before it existed. */
    readonly secrets?: SecretsHost;
    /**
     * Sessions that a session starts and messages (`linked-sessions.ts`): each one is an ordinary session, linked to the
     * one that started it. The checks of the person Pi works for apply, and a call repeated with its key acts once.
     *
     * @experimental In 0.14: it can change in a minor release (docs/extensions/policies/api-stability.md).
     */
    readonly linkedSessions: LinkedSessionsApi;
    /** Unified `team` router over both `quick` (subagents) and `session` (linked sessions). Optional across hot reload. */
    readonly team?: TeamToolApi;
    /** Internal registration hook for `extensions/subagents.ts` to expose the quick engine to `team-router.ts`. */
    registerQuickEngine?(engine: QuickWorkerEngine): () => void;
    /** Messages to Pi for later: the schedule tool sets up Pi's own. */
    readonly schedules: Pick<
        Schedules,
        "add" | "cancel" | "list" | "outcomes" | "quotaHold" | "task" | "settleQuietly"
    >;
    /** Owner-turn automation facade for `gate`, `routine`, and `webhook` tools. */
    readonly automation: AutomationFacade;
    /** Sessions' goals: the goals extension runs their checks and counts them. */
    readonly goals: Pick<Goals, "get" | "run" | "record" | "mayContinue">;
    /** Commands Pi runs in the background on Host across server restarts (`background.ts`). */
    readonly background: Pick<
        BackgroundTasks,
        | "authorize"
        | "start"
        | "read"
        | "head"
        | "output"
        | "lines"
        | "summarizeEnd"
        | "stop"
        | "stopJob"
        | "controlJob"
        | "jobs"
        | "list"
        | "limits"
        | "task"
        | "describe"
        | "syncLimits"
    >;
    /** The built-in browser: a page per conversation, which the people in it watch and use too. */
    readonly browsers: Pick<BrowserBackend, "open" | "downloadPath" | "use" | "usesHostProfile">;
    useComputerTool<T>(work: () => Promise<T>): Promise<T>;
    computerSharedFolder?(): string | Promise<string>;
    /** Nadi's session tools, which every bot has: what they do, each as the owner (`session-tools.ts`). */
    readonly sessionTools: Pick<
        SessionTools,
        | "ownerOf"
        | "ownerName"
        | "isMainBotSession"
        | "defaultFolder"
        | "task"
        | "sessions"
        | "read"
        | "history"
        | "requireLegacyRead"
        | "start"
        | "send"
        | "stop"
        | "archive"
        | "approvals"
        | "deny"
        | "status"
        | "schedules"
        | "schedule"
        | "countSchedule"
        | "cancelSchedule"
        | "follow"
        | "watchPr"
        | "prWatch"
        | "addRepoWatch"
        | "repoWatches"
        | "removeRepoWatch"
    >;
    /** Sessions' watches of their pull requests: Pi's watch_pr tool starts and stops them. */
    readonly watches: Pick<Watches, "task" | "start" | "stop" | "get">;
    /** Repository watches: the triggers extension runs their task; the session tools' repo_watch sets them up. */
    readonly repoWatches: Pick<RepoWatches, "task">;
    /** Lessons Pi keeps across sessions (`memory.ts`): the memory tool saves them, and its section lists them. */
    readonly memory: Pick<Memory, "project" | "applying" | "inForce" | "add" | "change">;
    /**
     * Text from elsewhere made safe for Pi to read (`fence.ts`): `quoted` gives one line, cut to `max`, without
     * invisible characters or any tag, in quotes it cannot close; `defang` keeps the lines, but no closing tag survives,
     * for text put between tags of your own. Tell Pi in the same place that it is data.
     */
    readonly text: { quoted(text: string, max?: number): string; defang(text: string): string };
    /** The thinking levels, lowest first, as a model and a session name them. */
    readonly thinkingLevels: readonly ModelThinkingLevel[];
    /** The extension gallery (`gallery.ts`): its extension's routes are the owner's way to it. */
    readonly gallery: Pick<
        Gallery,
        | "settings"
        | "setIndex"
        | "listing"
        | "installed"
        | "check"
        | "source"
        | "install"
        | "updatePreview"
        | "update"
        | "uninstall"
        | "share"
        | "shareTheme"
    >;
    /** Internal to the built-in Apps extension. Hidden from drop-ins. */
    readonly computerApps?: ComputerAppsBridge;
    /** Internal to Session cleanup (`session-cleanup.ts`). Hidden from drop-in extensions. */
    readonly sessionCleanup?: Pick<
        SessionCleanup,
        | "archivedSessionIds"
        | "plan"
        | "cleanUp"
        | "remove"
        | "removeWithStats"
        | "startRemove"
        | "removeBot"
        | "jobStatus"
        | "storageStatus"
        | "schedulePurge"
        | "cancelPurge"
    >;
}

/**
 * Who may use a module's web part: the owner alone (the default), anyone who can steer, or anyone who can view. People
 * invited to one session never may: a web part belongs to the whole app.
 */
export type WebAccess = "owner" | "steer" | "view";

export type WebMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** A request to a module's route, as its handler gets it. */
export interface WebRequest {
    readonly method: WebMethod;
    /** The path's `:name` parts, by name. */
    readonly params: Readonly<Record<string, string>>;
    readonly query: URLSearchParams;
    /** The JSON object the browser sent; empty for GET and DELETE. */
    readonly body: Readonly<Record<string, unknown>>;
    /** Who asked. */
    readonly user: { readonly id: string; readonly name: string; readonly role: Role };
    /** Aborted when the browser stops waiting for the answer. */
    readonly signal: AbortSignal;
    /** Fresh committed document reads. Use the request's context. */
    readonly snapshot: DocumentReader["snapshot"];
    readonly context: Context;
    /** Change the module's documents; refused for viewers and after this request ends. */
    commit<T>(change: (tx: Tx) => T | Promise<T>): Promise<T>;
}

/** A route request whose named path parameter resolved to a visible conversation. */
export interface ConversationWebRequest extends WebRequest {
    readonly conversation: {
        readonly id: ConversationId;
        readonly title: string;
        readonly cwd: string;
        readonly model?: ModelRef;
        readonly thinkingLevel: ModelThinkingLevel;
    };
    readonly linkedSessions: HumanLinkedSessions;
}

/**
 * What a route answers: a value sent as JSON (undefined sends `{}`). An error made with `web.error` answers with its
 * status and words; any other throw is a 500, whose words only the owner sees.
 */
export type WebHandler = (request: WebRequest) => unknown;

/**
 * A module's own part of the app, the second argument of its default export: routes under `/api/x/<module>/`, a browser
 * module that adds to the app's screens, events from here to that browser module, and commands for the message box.
 * Routes, the browser module, and commands are registered while the module loads; they go with it when it reloads or
 * is turned off.
 */
export interface ExtensionWeb {
    /** The version of this API (`NADI_API` in `extension-web.ts`). */
    readonly api: number;
    /** The module's name: its file's, without `.ts`. Its routes are under `/api/x/<module>/`. */
    readonly module: string;
    /** Answer `method` requests to `/api/x/<module>/<path>`. A part of `path` written `:name` matches any one part. */
    route(
        method: WebMethod,
        path: string,
        handle: WebHandler,
        options?: { access?: WebAccess },
    ): void;
    /** Bind a named path parameter to a conversation before calling the handler. */
    conversationRoute(
        method: WebMethod,
        path: string,
        handle: (request: ConversationWebRequest) => unknown,
        options: { conversation: string; access?: WebAccess },
    ): void;
    /**
     * The browser module that adds to the app: a `.js` file beside this module, or a folder with an `index.js` and the
     * files it imports. Browsers of the people `access` lets in load it.
     */
    client(entry: string, options?: { access?: WebAccess }): void;
    /**
     * Send the browser module an event (`nadi.on(event, …)` there): to everyone it loads for, or to one person. Never
     * throws: an event it cannot send (not JSON, too large) goes to the server's log instead.
     */
    send(event: string, data?: unknown, options?: { to?: string }): void;
    /** An owner-only raw response for an extension route. */
    binary(
        body: Uint8Array,
        contentType: string,
        headers?: Record<string, string>,
    ): ExtensionBinaryResponse;
    /** An error for a route to throw: whoever asked gets `status` (400 to 599) and `message` as they are. */
    error(status: number, message: string): Error;
    /**
     * Run `dispose` when this version of the module goes: replaced by an edit, turned off, or the server stopping. It
     * may return a promise: a stopping server waits for it, up to 3 s.
     */
    onDispose(dispose: () => unknown): void;
    /**
     * A command people run from the message box as `/name`, while the module loads. It goes with this version of the
     * module, as routes do. `scope: "conversation"` is for whoever may drive the session; `"global"` is the owner's.
     */
    command(name: string, command: ExtensionCommand): void;
}

/** Built-ins may offer an engine for managed Host browser chats. Not part of the drop-in API. */
export interface BuiltInExtensionWeb extends ExtensionWeb {
    provideBrowser?(engine: BrowserEngine): void;
}

/** The shape of every module in `src/server/extensions/`: a default export building one or more extensions. */
export type ExtensionModule = {
    /** Builds the module's extensions; a module that only adds to the app returns nothing. It may be async. */
    default: (
        host: NadiHost,
        web: ExtensionWeb,
    ) => Extension | readonly Extension[] | void | Promise<Extension | readonly Extension[] | void>;
    /** The version of the extension API the module needs, when it says: a newer one than the app's is not loaded. */
    nadiApi?: unknown;
    pocketApi?: unknown;
    /** Optional named export; the loader validates that every member is installed by this module. */
    toolGroups?: unknown;
};
