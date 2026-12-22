/**
 * Thin unified dispatcher + durable operation tracker for the `team` tool.
 * Wraps both existing execution engines (`quick` = `subagents.ts`, `session` = `linked-sessions.ts`)
 * without creating a third engine. Delegates pure helpers to `team-ops.ts`, durable session reporting
 * to `team-reporter.ts`, and secondary verbs to `team-actions.ts`.
 */
import { basename } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
    AgentDoc,
    type ConversationId,
    type TaskId,
    type ToolExecutionApi,
    type Tx,
} from "@earendil-works/pi-durable";
import type { NadiApp } from "../../../app.ts";
import type {
    QuickWorkerEngine,
    TeamAction,
    TeamToolApi,
    TeamToolRequest,
} from "../../../extension-runtime/host.ts";
import { HttpError } from "../../../runtime/errors.ts";
import {
    type HelperOrigin,
    LinkedSessionCallsDoc,
    LinkedSessionPeersDoc,
    SubagentsDoc,
    type TeamCallOutcome,
    type TeamEngine,
    TeamWorkDoc,
} from "../../../storage/docs.ts";
import { quoted } from "../../../sessions/runs/fence.ts";
import { callKey } from "../../../sessions/lifecycle/linked-sessions.ts";
import { namedAgentFile } from "./profile-sessions.ts";
import { resolveResourceKey, resolveWorkRole, type WorkRole } from "./work-guard.ts";
import { resolveTaskFolder, type TaskPlacement, workerMemory } from "./worker-context.ts";
import type { BotProfile } from "../bots.ts";
import { createWorktree, discardWorktree, type Worktree } from "../../../work/code/worktrees.ts";
import {
    type EngineSelection,
    formatStartSessionReply,
    matchesSelfBot,
    normalizeTeamArgs,
    quickSlug,
    recordQuickOpInTx,
    type ResolvedTarget,
    selectTeamEngine,
} from "./team-ops.ts";
import {
    defineTeamReportTask,
    deliverSessionOp,
    finalizeSessionOp,
    reconcileTeamOperations,
    recordSessionSendInTx,
    recordSessionStartInTx,
} from "./team-reporter.ts";
import {
    teamAccept,
    type TeamActionDeps,
    teamAsk,
    teamList,
    teamRead,
    teamReply,
    teamStatus,
    teamStop,
} from "./team-actions.ts";

export {
    type EngineSelection,
    type EngineSelectionContext,
    isTeamOperationActive,
    normalizeTeamArgs,
    selectTeamEngine,
} from "./team-ops.ts";

const READ_ONLY_ACTIONS = new Set<TeamAction>(["list", "status", "read"]);
/** What a lead may still do to its own quick worker in another environment (a moved main bot's old Computer ones). */
const MANAGE_ACTIONS = new Set<TeamAction>(["status", "read", "stop"]);
const TRIAL_QUICK_ONLY = "Eval trials run quick workers only: leave out mode, worktree and folder.";
/** What a linked worker whose own profile lacks `team` may do with it: message its team, never start work. */
const PEER_ACTIONS = new Set<TeamAction>(["ask", "reply", "send", "list"]);
const PEER_ONLY =
    "This worker has team only to message its team: ask, reply, send or list. Starting, stopping, reading or accepting work stays with its lead.";

type AgentResolution = {
    self: boolean;
    selfName?: string;
    profile?: ReturnType<NadiApp["bots"]["agentFiles"]>[number];
    selfInstructions?: string;
};

type CommitSessionStartOpts = {
    source: ConversationId;
    api: ToolExecutionApi;
    ctx: Context;
    args: TeamToolRequest;
    prep: Awaited<ReturnType<NadiApp["linkedSessions"]["prepareTeamStart"]>>;
    resolvedAgent: AgentResolution;
    place: { cwd: string; placement?: TaskPlacement; worktree?: Worktree };
    opId: string;
    token: string;
    requestId: string;
    role?: WorkRole;
    resourceKey?: string;
    hasPriorSession: boolean;
    ownerDirect: boolean;
};

function inferWorkerRole(
    explicit: WorkRole | undefined,
    agentName: string | undefined,
    hasWorktreeOrKey: boolean,
): WorkRole | undefined {
    const resolved = resolveWorkRole(explicit, agentName, true);

    if (resolved !== undefined) {
        return resolved;
    }

    const lower = agentName?.trim().toLowerCase();

    if (lower === "scout" || lower === "researcher" || lower === "reviewer") {
        return "review";
    }

    return hasWorktreeOrKey ? "build" : undefined;
}

export class TeamRouter implements TeamToolApi {
    readonly #app: NadiApp;
    #quick: QuickWorkerEngine | undefined;
    readonly reportTask: ReturnType<typeof defineTeamReportTask>;

    constructor(app: NadiApp) {
        this.#app = app;
        this.reportTask = defineTeamReportTask(app);
    }

    registerQuickEngine(engine: QuickWorkerEngine): () => void {
        this.#quick = engine;

        return () => {
            if (this.#quick === engine) {
                this.#quick = undefined;
            }
        };
    }

    /** Reconcile any interrupted `admitting` or reporter-less `session` operations after restart. */
    reconcileOnStartup(): Promise<void> {
        return reconcileTeamOperations(this.#app, this.reportTask);
    }

    #actionDeps(): TeamActionDeps {
        return {
            app: this.#app,
            quick: () => this.#quick,
            engineCaps: (source, ctx) => this.#engineCaps(source, ctx),
            authorizeEngine: (engine, action, api, ctx, worker) =>
                this.#authorizeEngine(engine, action, api, ctx, worker),
            resolveTarget: (source, rawHandle, ctx, options) =>
                this.#resolveTarget(source, rawHandle, ctx, options),
        };
    }

    async execute(
        rawArgs: unknown,
        api: ToolExecutionApi,
        ctx: Context,
    ): Promise<{ text: string; details?: Record<string, JsonValue> }> {
        const args = normalizeTeamArgs(rawArgs);
        const deps = this.#actionDeps();

        // A trial has no linked workers, and never reads live bot policy.
        if (
            !PEER_ACTIONS.has(args.action) &&
            !this.#isTrial(api.conversationId) &&
            (await this.#app.toolPolicies.teamPeerOnly(api.conversationId, ctx))
        ) {
            throw new HttpError(403, PEER_ONLY);
        }

        switch (args.action) {
            case "list":
                return { text: await teamList(deps, api, ctx) };
            case "status":
                return { text: await teamStatus(deps, args, api, ctx) };
            case "read":
                return { text: await teamRead(deps, args, api, ctx) };
            case "start":
                return this.#start(args, api, ctx);
            case "send":
                return this.#send(args, api, ctx);
            case "ask":
                return teamAsk(deps, args, api, ctx);
            case "reply":
                return teamReply(deps, args, api, ctx);
            case "stop":
                return teamStop(deps, args, api, ctx);
            case "accept":
                return teamAccept(deps, args, api, ctx);
            default:
                throw new HttpError(400, `Unknown team action: ${String(args.action)}`);
        }
    }

    /** `team` runs both engines. An eval trial runs quick workers only. */
    async #engineCaps(source: ConversationId, ctx: Context) {
        const allowed = (await this.#app.toolPolicies.allows(source, ctx))("team");

        return { canQuick: allowed, canSession: allowed && !this.#isTrial(source) };
    }

    #isTrial(source: ConversationId): boolean {
        return this.#app.isEvalConversation(source);
    }

    #isMovedHost(source: ConversationId): boolean {
        const bot = this.#app.bots.toolOrigin(source)?.bot;

        return bot?.main === true && bot.kind === "host" && bot.setupPlacement !== undefined;
    }

    async #authorizeEngine(
        engine: TeamEngine,
        action: TeamAction,
        api: ToolExecutionApi,
        ctx: Context,
        worker?: ConversationId,
    ): Promise<void> {
        const app = this.#app;
        const source = api.conversationId;
        const { canQuick, canSession } = await this.#engineCaps(source, ctx);
        const allowed = engine === "quick" ? canQuick : canSession;

        if (!allowed) {
            throw new HttpError(
                403,
                engine === "quick"
                    ? "This session is not authorized for quick workers (team tool is not enabled)."
                    : this.#isTrial(source)
                      ? TRIAL_QUICK_ONLY
                      : "This session is not authorized for linked session workers (team tool is not enabled).",
            );
        }

        if (engine === "quick") {
            if (action === "start" && app.parentOf(source) !== undefined) {
                throw new HttpError(403, "Subagents cannot spawn nested subagents.");
            }

            if (
                worker !== undefined &&
                !MANAGE_ACTIONS.has(action) &&
                app.onHost(source) !== app.onHost(worker)
            ) {
                throw new HttpError(403, "Cannot target a quick worker in another environment.");
            }
        }

        // Stopping its own quick worker is always the lead's, as the older subagent tool allowed. A trial's quick
        // workers run in its lease (the engine checks it), never on Host.
        if (
            !READ_ONLY_ACTIONS.has(action) &&
            !(engine === "quick" && action === "stop") &&
            !this.#isTrial(source)
        ) {
            await this.#authorizeHostMutating(source, api.taskId, engine, action);
        }
    }

    async #authorizeHostMutating(
        source: ConversationId,
        taskId: TaskId,
        engine: TeamEngine,
        action: TeamAction,
    ): Promise<void> {
        const app = this.#app;

        if (this.#isMovedHost(source)) {
            if (!(await app.canDevelopOnHost(source, taskId))) {
                throw new HttpError(
                    403,
                    "This Host tool needs an eligible private owner turn in Om's configured Host workspace.",
                );
            }

            return;
        }

        if (
            app.onHost(source) &&
            app.bots.of(source) !== undefined &&
            (engine === "quick" || action === "start") &&
            !(await app.isPrivateWorkTurn(source, taskId))
        ) {
            throw new HttpError(
                403,
                engine === "quick"
                    ? "Host bot subagents require a private owner turn."
                    : "Host bot linked sessions require a private owner turn.",
            );
        }
    }

    #resolveAgentProfile(source: ConversationId, agentName: string | undefined): AgentResolution {
        if (agentName === undefined) {
            return { self: false };
        }

        const wanted = agentName.trim().toLowerCase();
        const originBot = this.#app.bots.of(source);

        if (matchesSelfBot(originBot, wanted)) {
            const bound = originBot!.file !== undefined && originBot!.fileClaimReleased !== true;

            return {
                self: true,
                selfName: originBot!.name,
                selfInstructions: bound
                    ? this.#app.bots.boundAgentFile(originBot!)?.instructions
                    : undefined,
            };
        }

        const exact = namedAgentFile(this.#app.bots, wanted);

        if (exact !== undefined) {
            return { self: false, profile: exact };
        }

        const stems = this.#app.bots
            .agentFiles()
            .filter((each) => basename(each.path).replace(/\.md$/i, "").toLowerCase() === wanted);

        if (stems.length === 1) {
            return { self: false, profile: stems[0] };
        }

        if (stems.length > 1) {
            throw new HttpError(
                400,
                `Agent stem "${agentName}" is ambiguous: ${stems.map((e) => e.name).join(", ")}.`,
            );
        }

        throw new HttpError(
            400,
            wanted === "self"
                ? 'agent: "self" is only available in a bot session.'
                : `No agent profile named ${agentName}.`,
        );
    }

    async #resolveFolderPlacement(
        source: ConversationId,
        folder: string | undefined,
        ctx: Context,
    ): Promise<TaskPlacement | undefined> {
        if (folder === undefined) {
            return undefined;
        }

        const app = this.#app;
        const origin = app.bots.toolOrigin(source);
        const bot =
            origin?.bot ??
            ({
                kind: app.onHost(source) ? "host" : "computer",
                name: "this session",
            } as BotProfile);
        const anchorCwd = origin ? app.cwdOf(origin.id) : app.cwdOf(source);

        return resolveTaskFolder(app, bot, anchorCwd, folder, ctx);
    }

    async #start(
        args: TeamToolRequest,
        api: ToolExecutionApi,
        ctx: Context,
    ): Promise<{ text: string; details?: Record<string, JsonValue> }> {
        if (!args.message?.trim()) {
            throw new HttpError(400, "start needs a message.");
        }

        const source = api.conversationId;
        const key = `${api.taskId}:${api.callId}`;
        const token = callKey(source, key);
        const [teamDoc, legacyCalls] = await Promise.all([
            this.#app.harness.snapshot(TeamWorkDoc, source, ctx),
            this.#app.harness.snapshot(LinkedSessionCallsDoc, source, ctx),
        ]);
        const prior = teamDoc?.calls[token];

        if (prior?.result !== undefined) {
            return {
                text: prior.result,
                ...(prior.worker !== undefined
                    ? {
                          details: {
                              action: "start",
                              engine: prior.engine,
                              worker: prior.worker,
                              ...(prior.handle === undefined ? {} : { handle: prior.handle }),
                          },
                      }
                    : {}),
            };
        }

        this.#refuseTrialSessionStart(source, args, prior);
        const legacy = legacyCalls?.items[token];
        // A linked session cannot start sessions: its own quick workers are what `team start` gives it.
        const caps = {
            ...(await this.#engineCaps(source, ctx)),
            ...(this.#app.sessionMeta(source)?.linkedFrom === undefined
                ? {}
                : { canSession: false }),
        };
        const selected: EngineSelection =
            prior !== undefined
                ? { engine: prior.engine, promotedWorktree: false }
                : legacy !== undefined
                  ? { engine: "session", promotedWorktree: false }
                  : selectTeamEngine(args, { ...caps, sourceCwd: this.#app.cwdOf(source) });

        await this.#authorizeEngine(selected.engine, "start", api, ctx);

        if (selected.engine === "quick") {
            return this.#startQuick(args, api, ctx, token, prior);
        }

        return this.#startSession({
            args,
            api,
            ctx,
            key,
            token,
            prior,
            promotedWorktree: selected.promotedWorktree,
        });
    }

    async #startQuick(
        args: TeamToolRequest,
        api: ToolExecutionApi,
        ctx: Context,
        token: string,
        prior: TeamCallOutcome | undefined,
    ): Promise<{ text: string; details?: Record<string, JsonValue> }> {
        const quick = this.#quick;

        if (quick === undefined) {
            throw new HttpError(503, "Quick worker engine (subagents) is not loaded.");
        }

        const source = api.conversationId;
        const existingAgents = (await api.snapshot(SubagentsDoc, source, ctx))?.agents ?? {};
        const name = prior?.handle ?? quickSlug(args, token, existingAgents);
        const opId = prior?.operationId ?? `op:${token.slice(0, 24)}`;
        // A trial's bot is no live bot: its quick workers never read one.
        const botSelf = !this.#isTrial(source) && this.#app.bots.of(source) !== undefined;
        const agent = args.agent ?? (botSelf && args.memory !== undefined ? "self" : undefined);
        const result = await quick.start(
            {
                name,
                message: args.message!,
                agent,
                memory: args.memory,
                model: args.model,
                thinking: args.thinking,
                speed: args.speed,
                tools: args.tools,
                includeAgentsMd: args.includeAgentsMd,
                resourceKey: args.resourceKey,
                role: args.role,
                replace: args.replace,
                onCommit: async (tx, info) => {
                    recordQuickOpInTx(await tx.doc(TeamWorkDoc, source), {
                        action: "start",
                        opId,
                        token,
                        info,
                        now: this.#app.now(),
                        role: args.role,
                        resourceKey: args.resourceKey,
                    });
                },
            },
            api,
            ctx,
        );

        return {
            text: result.text,
            details: {
                action: "start",
                engine: "quick",
                handle: result.name,
                worker: result.conversationId,
            },
        };
    }

    async #prepareSessionPlacement(
        source: ConversationId,
        args: TeamToolRequest,
        baseCwd: string,
        title: string,
        hasPriorSession: boolean,
        ctx: Context,
    ): Promise<{ cwd: string; placement?: TaskPlacement; worktree?: Worktree }> {
        if (hasPriorSession) {
            return { cwd: baseCwd };
        }

        const placed = await this.#resolveFolderPlacement(source, args.folder, ctx);
        const targetCwd = placed?.folder ?? baseCwd;

        if (args.worktree !== true) {
            return { cwd: targetCwd, placement: placed };
        }

        // Workers start from committed HEAD: the lead's in-progress edits are not theirs to build on or accept.
        const made = await createWorktree(this.#app, targetCwd, title, { clean: true });

        return {
            cwd: made.cwd,
            worktree: made.worktree,
            placement: {
                env: made.worktree.environment === "computer" ? "computer" : "host",
                folder: made.cwd,
            },
        };
    }

    async #checkSessionConflictInTx(
        tx: Tx,
        opts: {
            source: ConversationId;
            hasPriorSession: boolean;
            replace?: boolean;
            resourceKey?: string;
            role?: WorkRole;
            origin?: HelperOrigin;
        },
    ): Promise<void> {
        if (
            opts.hasPriorSession ||
            opts.replace === true ||
            opts.resourceKey === undefined ||
            opts.role === undefined
        ) {
            return;
        }

        const conflict = await this.#app.bots.delegations.checkWorkConflict(tx, {
            callerChat: opts.source,
            resourceKey: opts.resourceKey,
            role: opts.role,
            ...(opts.origin?.group ? { groupId: opts.origin.group.groupId } : {}),
            ...(opts.origin?.delegation ? { callerDelegation: opts.origin.delegation } : {}),
        });

        if (conflict !== undefined) {
            throw new HttpError(409, conflict);
        }
    }

    async #commitSessionStart(
        opts: CommitSessionStartOpts,
    ): Promise<{ session: ConversationId; address: string }> {
        const app = this.#app;
        const { source, args, prep, resolvedAgent, place, opId, token, requestId } = opts;

        return app.harness.commit(async (tx) => {
            const origin = await app.bots.delegations.helperOrigin(tx, source, opts.api.taskId);

            await this.#checkSessionConflictInTx(tx, {
                source,
                hasPriorSession: opts.hasPriorSession,
                replace: args.replace,
                resourceKey: opts.resourceKey,
                role: opts.role,
                origin,
            });
            const named =
                resolvedAgent.profile === undefined
                    ? undefined
                    : {
                          ...resolvedAgent.profile,
                          requestedTools: args.tools,
                          includeAgentsMd: args.includeAgentsMd !== false,
                          memory: args.memory,
                      };
            const selfInstructions = resolvedAgent.self
                ? (await tx.doc(AgentDoc, source)).instructions || resolvedAgent.selfInstructions
                : undefined;
            const selfWorker =
                resolvedAgent.self || (args.agent === undefined && args.memory !== undefined)
                    ? { memory: args.memory }
                    : undefined;
            const made = await app.linkedSessions.createLinkedSessionInTx(tx, {
                source,
                user: prep.user,
                inherited: prep.agent,
                settings: {
                    cwd: place.cwd,
                    model: prep.model,
                    thinkingLevel: prep.thinking,
                    speed: prep.speed,
                },
                title: prep.title,
                agent: resolvedAgent.profile?.name ?? resolvedAgent.selfName,
                name: args.name,
                token,
                now: app.now(),
                role: opts.role,
                worktree: place.worktree,
                placement: place.placement,
                named,
                selfInstructions,
                selfWorker,
            });

            await recordSessionStartInTx(app, tx, {
                source,
                made,
                opId,
                token,
                requestId,
                userId: prep.user.id,
                origin,
                ownerDirect: opts.ownerDirect,
                role: opts.role,
                resourceKey: opts.resourceKey,
            });

            return made;
        }, opts.ctx);
    }

    async #commitSessionOrDiscard(
        opts: CommitSessionStartOpts,
    ): Promise<{ session: ConversationId; address: string }> {
        try {
            return await this.#commitSessionStart(opts);
        } catch (error) {
            if (opts.place.worktree !== undefined) {
                await discardWorktree(this.#app, opts.place.worktree).catch(() => undefined);
            }

            throw error;
        }
    }

    async #deliverStartAndFinalize(opts: {
        source: ConversationId;
        session: ConversationId;
        address: string;
        user: Awaited<ReturnType<NadiApp["linkedSessions"]["prepareTeamStart"]>>["user"];
        message: string;
        token: string;
        opId: string;
        promotedWorktree: boolean;
        worktree?: Worktree;
        ctx: Context;
    }): Promise<{ text: string; details: Record<string, JsonValue> }> {
        const delivered = await deliverSessionOp(this.#app, {
            source: opts.source,
            target: opts.session,
            user: opts.user,
            message: opts.message,
            steer: false,
            token: opts.token,
            opId: opts.opId,
            ctx: opts.ctx,
        });
        const text = formatStartSessionReply(
            this.#app,
            opts.session,
            opts.address,
            opts.promotedWorktree,
            opts.worktree,
        );

        await finalizeSessionOp(this.#app, this.reportTask, {
            source: opts.source,
            worker: opts.session,
            opId: opts.opId,
            token: opts.token,
            userId: opts.user.id,
            delivered,
            text,
            ctx: opts.ctx,
        });

        return {
            text,
            details: {
                action: "start",
                engine: "session",
                handle: opts.address,
                worker: opts.session,
            },
        };
    }

    /** A new eval trial start that asks for a session (mode, worktree or folder) is refused. */
    #refuseTrialSessionStart(
        source: ConversationId,
        args: TeamToolRequest,
        prior: TeamCallOutcome | undefined,
    ): void {
        const wantsSession =
            args.mode === "session" || args.worktree === true || args.folder !== undefined;

        if (prior === undefined && wantsSession && this.#isTrial(source)) {
            throw new HttpError(403, TRIAL_QUICK_ONLY);
        }
    }

    /** Only a named agent's session narrows to `tools`: refuse, never drop, a ceiling it cannot keep. */
    #refuseUnnarrowedTools(
        source: ConversationId,
        args: TeamToolRequest,
        prior: TeamCallOutcome | undefined,
    ): void {
        if (
            prior === undefined &&
            args.tools !== undefined &&
            this.#resolveAgentProfile(source, args.agent).profile === undefined
        ) {
            throw new HttpError(
                400,
                'tools narrows quick workers and named agents only: a session worker of yours (or "self") has your tools. Leave tools out, or pass mode: "quick".',
            );
        }
    }

    async #startSession(opts: {
        args: TeamToolRequest;
        api: ToolExecutionApi;
        ctx: Context;
        key: string;
        token: string;
        prior: TeamCallOutcome | undefined;
        promotedWorktree: boolean;
    }): Promise<{ text: string; details?: Record<string, JsonValue> }> {
        const { args, api, ctx, key, token, prior, promotedWorktree } = opts;
        const app = this.#app;
        const source = api.conversationId;

        this.#refuseUnnarrowedTools(source, args, prior);
        const prep = await app.linkedSessions.prepareTeamStart(
            source,
            {
                title: args.title,
                message: args.message!,
                model: args.model,
                thinking: args.thinking,
                speed: args.speed,
            },
            key,
            prior?.by,
        );
        const hasPriorSession =
            prior?.worker !== undefined || prep.previous?.conversationId !== undefined;
        const resolvedAgent = hasPriorSession
            ? { self: false as const }
            : this.#resolveAgentProfile(source, args.agent);

        if (!hasPriorSession && args.memory !== undefined) {
            workerMemory(args.memory, resolvedAgent.self);
        }

        const opId = prior?.operationId ?? `op:${token.slice(0, 24)}`;
        const { requestId } = await app.linkedSessions.teamRequestId(source, prep.user, token);
        const place = await this.#prepareSessionPlacement(
            source,
            args,
            prep.agent.cwd ?? app.cwdOf(source),
            prep.title,
            hasPriorSession,
            ctx,
        );
        const resourceKey = resolveResourceKey(args.resourceKey, place.cwd);
        const role = inferWorkerRole(
            args.role,
            resolvedAgent.profile?.name ?? args.agent,
            args.worktree === true || resourceKey !== undefined,
        );
        const made = await this.#commitSessionOrDiscard({
            source,
            api,
            ctx,
            args,
            prep,
            resolvedAgent,
            place,
            opId,
            token,
            requestId,
            role,
            resourceKey,
            hasPriorSession,
            ownerDirect: await app.isDirectOwnerModelTurn(source, api.taskId),
        });

        return this.#deliverStartAndFinalize({
            source,
            session: made.session,
            address: made.address,
            user: prep.user,
            message: args.message!,
            token,
            opId,
            promotedWorktree,
            worktree: place.worktree,
            ctx,
        });
    }

    async #resolveTarget(
        source: ConversationId,
        rawHandle: string | undefined,
        ctx: Context,
        options?: { by?: string; requireSteer?: boolean },
    ): Promise<ResolvedTarget> {
        if (!rawHandle?.trim()) {
            throw new HttpError(400, "Specify a worker address or name in `to` (or `id`).");
        }

        const handle = rawHandle.trim();
        const [peersDoc, subDoc, teamDoc] = await Promise.all([
            this.#app.harness.snapshot(LinkedSessionPeersDoc, source, ctx),
            this.#app.harness.snapshot(SubagentsDoc, source, ctx),
            this.#app.harness.snapshot(TeamWorkDoc, source, ctx),
        ]);

        if (peersDoc && Object.hasOwn(peersDoc.peers, handle)) {
            const { target } = await this.#app.linkedSessions.resolvePeer(source, handle, options);

            return { engine: "session", handle, worker: target };
        }

        if (subDoc && Object.hasOwn(subDoc.agents, handle)) {
            return { engine: "quick", handle, worker: subDoc.agents[handle]!.conversationId };
        }

        const op = teamDoc?.operations[handle];

        if (op?.worker !== undefined) {
            if (op.engine === "session") {
                const { target } = await this.#app.linkedSessions.resolvePeer(
                    source,
                    op.handle,
                    options,
                );

                return { engine: "session", handle: op.handle, worker: target };
            }

            return { engine: "quick", handle: op.handle, worker: op.worker };
        }

        return this.#resolveFamilyPeer(source, handle, ctx, options);
    }

    async #siblingAddress(
        source: ConversationId,
        lead: ConversationId,
        handle: string,
        team: { address: string; title?: string }[],
        ctx: Context,
    ): Promise<string | undefined> {
        const peers = (await this.#app.harness.snapshot(LinkedSessionPeersDoc, lead, ctx))?.peers;
        const viaLead =
            peers !== undefined && Object.hasOwn(peers, handle) ? peers[handle] : undefined;

        if (viaLead !== undefined && viaLead !== Number(source)) {
            return this.#app.linkedSessions.addressOf(source, viaLead as unknown as ConversationId);
        }

        const titled = team.filter(
            (each) => each.title?.trim().toLowerCase() === handle.toLowerCase(),
        );

        return titled.length === 1 ? titled[0]!.address : undefined;
    }

    /**
     * A sibling (a linked worker's) by its unique title, or by its lead's address for it (copied from a brief), resolved to the caller's
     * own address. Otherwise the error names the caller's team, as `list` would, so it need not guess again.
     */
    async #resolveFamilyPeer(
        source: ConversationId,
        handle: string,
        ctx: Context,
        options?: { by?: string; requireSteer?: boolean },
    ): Promise<ResolvedTarget> {
        const app = this.#app;
        const team = await app.linkedSessions.list(source);
        const lead = app.sessionMeta(source)?.linkedFrom?.id as ConversationId | undefined;
        // Only a worker resolves this way: a lead's handles are its own, and titles can change under it.
        const address =
            lead === undefined
                ? undefined
                : await this.#siblingAddress(source, lead, handle, team, ctx);

        if (address !== undefined) {
            const { target } = await app.linkedSessions.resolvePeer(source, address, options);

            return { engine: "session", handle: address, worker: target };
        }

        const known = team
            .slice(0, 8)
            .map((each) =>
                each.title === undefined
                    ? each.address
                    : `${each.address} ${quoted(each.title, 60)}`,
            );

        throw new HttpError(
            404,
            `No team worker named or addressed ${quoted(handle, 80)}.${known.length === 0 ? ' Use action: "list" to see active workers.' : ` Your team here: ${known.join(", ")}.`}`,
        );
    }

    async #resolveSendTarget(
        source: ConversationId,
        args: TeamToolRequest,
        token: string,
        prior: TeamCallOutcome | undefined,
        ctx: Context,
    ): Promise<ResolvedTarget> {
        if (prior?.worker !== undefined && prior.handle !== undefined) {
            return { engine: prior.engine, handle: prior.handle, worker: prior.worker };
        }

        const legacy = (await this.#app.harness.snapshot(LinkedSessionCallsDoc, source, ctx))
            ?.items[token];

        if (legacy?.conversationId !== undefined) {
            return {
                engine: "session",
                handle: args.to ?? args.id ?? "",
                worker: legacy.conversationId as unknown as ConversationId,
            };
        }

        return this.#resolveTarget(source, args.to ?? args.id, ctx, { by: prior?.by });
    }

    async #send(
        args: TeamToolRequest,
        api: ToolExecutionApi,
        ctx: Context,
    ): Promise<{ text: string; details?: Record<string, JsonValue> }> {
        if (!args.message?.trim()) {
            throw new HttpError(400, "send needs a message.");
        }

        const source = api.conversationId;
        const token = callKey(source, `${api.taskId}:${api.callId}`);
        const prior = (await this.#app.harness.snapshot(TeamWorkDoc, source, ctx))?.calls[token];

        if (prior?.result !== undefined) {
            return { text: prior.result };
        }

        const resolved = await this.#resolveSendTarget(source, args, token, prior, ctx);

        await this.#authorizeEngine(resolved.engine, "send", api, ctx, resolved.worker);

        if (resolved.engine === "quick") {
            return this.#sendQuick(resolved, args, api, ctx, token, prior);
        }

        return this.#sendSession(resolved, args, api, ctx, token, prior);
    }

    async #sendQuick(
        target: ResolvedTarget,
        args: TeamToolRequest,
        api: ToolExecutionApi,
        ctx: Context,
        token: string,
        prior: TeamCallOutcome | undefined,
    ): Promise<{ text: string; details?: Record<string, JsonValue> }> {
        const quick = this.#quick;

        if (quick === undefined) {
            throw new HttpError(503, "Quick worker engine (subagents) is not loaded.");
        }

        const source = api.conversationId;
        const opId = prior?.operationId ?? `op:${token.slice(0, 24)}`;
        const result = await quick.send(
            {
                name: target.handle,
                message: args.message!,
                followUp: args.steer === false,
                onCommit: async (tx, info) => {
                    recordQuickOpInTx(await tx.doc(TeamWorkDoc, source), {
                        action: "send",
                        opId,
                        token,
                        info,
                        now: this.#app.now(),
                    });
                },
            },
            api,
            ctx,
        );

        return {
            text: result.text,
            details: {
                action: "send",
                engine: "quick",
                handle: target.handle,
                worker: target.worker,
            },
        };
    }

    async #sendSession(
        target: ResolvedTarget,
        args: TeamToolRequest,
        api: ToolExecutionApi,
        ctx: Context,
        token: string,
        prior: TeamCallOutcome | undefined,
    ): Promise<{ text: string; details?: Record<string, JsonValue> }> {
        const app = this.#app;
        const source = api.conversationId;
        const { user } = await app.linkedSessions.resolvePeer(source, target.handle, {
            by: prior?.by,
        });
        const leads = app.linkedSessions.leads(source, target.worker);
        const opId = prior?.operationId ?? `op:${token.slice(0, 24)}`;
        const { requestId } = await app.linkedSessions.teamRequestId(source, user, token);
        const ownerDirect = leads ? await app.isDirectOwnerModelTurn(source, api.taskId) : false;

        await app.harness.commit(
            (tx) =>
                recordSessionSendInTx(app, tx, {
                    source,
                    taskId: api.taskId,
                    worker: target.worker,
                    handle: target.handle,
                    opId,
                    token,
                    requestId,
                    userId: user.id,
                    leads,
                    ownerDirect,
                }),
            ctx,
        );

        const delivered = await deliverSessionOp(app, {
            source,
            target: target.worker,
            user,
            message: args.message!,
            steer: args.steer !== false,
            token,
            opId: leads ? opId : undefined,
            ctx,
        });
        const text = leads
            ? `Message taken by ${target.handle}. Its answer comes by itself when its run ends: do not poll.`
            : `Message taken by ${target.handle}. It did not start from you, so its answer comes only if it sends one: the message asks it to, when you asked for one. Do not poll.`;

        await finalizeSessionOp(this.#app, this.reportTask, {
            source,
            worker: target.worker,
            opId: leads ? opId : undefined,
            token,
            userId: user.id,
            delivered,
            text,
            ctx,
        });

        return {
            text,
            details: {
                action: "send",
                engine: "session",
                handle: target.handle,
                worker: target.worker,
            },
        };
    }
}
