import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
    type ConversationId,
    createRegistry,
    defineExtension,
    type Harness,
    type Registry,
    type TaskId,
} from "@earendil-works/pi-durable";
import type { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { gateNoticeHook } from "../triggers/gate-notices.ts";
import { createAutomationFacade } from "../triggers/automation-tools.ts";
import { resolveEscalation } from "../nadi/tools/origin-escalation.ts";
import { APP_ROOT } from "./config.ts";
import { describe, HttpError } from "./errors.ts";
import { defang, quoted } from "../sessions/runs/fence.ts";
import type { NadiHost } from "../extension-runtime/host.ts";
import { toolOutputHistoryHook } from "../extension-runtime/tool-output-history.ts";
import { createApprovals } from "../nadi/tools/approvals.ts";
import { delegationContextHook } from "../nadi/bots/coordination/delegations.ts";
import {
    ownerSamskaraEnv,
    readParentSamskaraSnapshot,
    resolveSamskaraCutoffView,
    resolveSamskaraPreviewTarget,
    resolveSamskaraTarget,
    resolveSamskaraToolAccess,
    samskaraInjectionAllowed,
    saveSamskaraSnapshot,
} from "../nadi/context/samskara-context.ts";
import { createRepeatGuard } from "../nadi/tools/repeat-guard.ts";
import { createResourceSignalsExtension } from "../nadi/tools/resource-signals.ts";
import { createCodemodeBudgetExtension } from "../nadi/tools/codemode-budget.ts";
import { programExtension } from "../triggers/routine-program.ts";
import { createReadOnlySearchTools } from "../nadi/tools/search-tools.ts";
import { PI_BOT } from "../access/secrets.ts";
import { Computer, type ComputerOptions } from "../nadi/computer/computer.ts";
import { canonicalHostBotWorkspace } from "../nadi/bots/bot-workspaces.ts";
import { COMPUTER_MAINTENANCE_TOOL } from "../nadi/computer/computer-maintenance.ts";
import { botGrants, grantSourcesVerified } from "../nadi/external-history/connectors/registry.ts";
import { modelInfo, resolveModel, THINKING_LEVELS } from "../models/providers/models.ts";
import { requestSpeedHook } from "../models/providers/request-speed.ts";
import { nadiVersion } from "./versions.ts";
import { createPublicFetch } from "../access/public-fetch.ts";
import { toolVisionHook } from "../models/functions/tool-vision.ts";
import { BOT_TRIAL_ISOLATION } from "../extensions/nadi-evals/trial-policy.ts";
import { ExtensionLoader, linkTypes, prepareDropInFolder } from "../extension-runtime/reload.ts";
import type { ExtensionLifecycle } from "./extension-lifecycle.ts";
import type { SettingsService } from "./settings-service.ts";
import type { BrowserThemes } from "./browser-themes.ts";
import type { ConversationEnv } from "./conversation-env.ts";
import type { SkillsService } from "./skills-service.ts";
import type { ApprovalsSecrets } from "./approvals-secrets.ts";
import { codingTools, idleMinutes, liveDatabaseGuardHook } from "./app-helpers.ts";
import type { TurnCapability } from "./turn-capability.ts";
import type { NadiApp } from "../app.ts";

const context = BACKGROUND_CONTEXT;

type ExtensionServices = {
    env: ConversationEnv;
    skills: SkillsService;
    decisions: ApprovalsSecrets;
    browserThemes: BrowserThemes;
    ownerSettings: SettingsService;
    extensionLifecycle: ExtensionLifecycle;
    turns: TurnCapability;
    ready: Promise<Harness | undefined>;
    codemodeSandbox: CodemodeSandbox;
};

/** App-lifetime services exposed to reloadable extensions. */
export class ExtensionHostAdapter {
    readonly #app: NadiApp;
    readonly #services: ExtensionServices;
    registry: Registry | undefined;
    computerEngine!: { binary: string; hostArgs: readonly string[] };
    /** Nadi's own bot tools that their definitions mark read-only (`readOnlyTools`). */
    readonly #ownReadOnly = new Set<string>();

    constructor(app: NadiApp, services: ExtensionServices) {
        this.#app = app;
        this.#services = services;
    }

    registeredTools() {
        return this.registry?.snapshot().tools() ?? [];
    }

    async loadExtensions() {
        const registry = createRegistry();

        // Eval trials select coding-tools explicitly, without the other core hooks.
        const coding = await codingTools((line) => this.#app.log(line));
        const searchTools = createReadOnlySearchTools();

        registry.install({
            ...coding,
            tools: [...(coding.tools ?? []), ...searchTools],
            hooks: [...(coding.hooks ?? []), toolOutputHistoryHook(this.#app)],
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
                    delegationContextHook(this.#app),
                    gateNoticeHook(this.#app),
                    toolVisionHook(this.#app),
                    liveDatabaseGuardHook(this.#app),
                    requestSpeedHook(),
                ],
                tasks: [
                    this.#app.commands.resendTask,
                    this.#app.shell.task,
                    this.#app.background.task,
                    this.#app.commands.followTask,
                    this.#app.extensionCommands.task,
                    this.#app.teamRouter.reportTask,
                    this.#app.attention.task,
                ],
            }),
        );
        this.registry = registry;
        await this.#loadExtensionFiles(registry, this.#extensionHost());
    }

    #delegationHost() {
        const service = this.#app.bots.delegations;

        return {
            helperOrigin: service.helperOrigin.bind(service),
            helperRoute: service.helperRoute.bind(service),
            admitDelegatedWake: service.admitDelegatedWake.bind(service),
            checkWorkConflict: service.checkWorkConflict.bind(service),
            team: this.#app.teamRouter,
            registerQuickEngine: (
                engine: import("../extension-runtime/host.ts").QuickWorkerEngine,
            ) => this.#app.teamRouter.registerQuickEngine(engine),
        };
    }

    #extensionHost(): NadiHost {
        return {
            guard: this.#app.guard,
            evalCommit: (change) => this.#app.harness.commit(change, context),
            isPausedAll: () => this.#app.pauseAll.paused,
            onResumeAll: (listener) => this.#app.pauseAll.onResumeAll(listener),
            approvals: this.#app.approvals,
            agentDir: getAgentDir(),
            dataDir: this.#app.dataDir,
            nadiVersion: nadiVersion(),
            modelInfo: (spec) => modelInfo(this.#app.models, spec),
            skillPaths: () => {
                try {
                    return this.#app.settings.getSkillPaths();
                } catch {
                    return [];
                }
            },
            ...this.#services.skills.extensionSkillAccess(),
            ...this.#services.env.isolatedEnvironments(
                this.computerEngine,
                () => this.#services.ready,
            ),
            agentFiles: (id) => this.#services.env.agentFilesFor(id),
            resolveModel: (spec) => resolveModel(this.#app.models, spec, this.#app.signInNeeded),
            completeIsolated: (request) => this.#services.turns.completeIsolated(request),
            ...this.#services.turns.modelToolHost(),
            canReadVisionOnHost: (id, taskId) =>
                this.#app.toolPolicies.canReadVisionOnTurn(id, taskId, "tool"),
            isolatedModelProblem: (spec) => this.#services.turns.isolatedModelProblem(spec),
            isDirectOwnerTurn: (id, taskId) => this.#services.turns.isDirectOwnerTurn(id, taskId),
            isDirectOwnerModelTurn: (id, taskId) => this.#app.isDirectOwnerModelTurn(id, taskId),
            turnCapability: (id, taskId, tool, op) =>
                this.#services.turns.turnCapability(id, taskId, tool, op),
            antigravityBudget: this.#services.turns.antigravityBudget.bind(this.#services.turns),
            isVerifiedOwnerWork: (id, taskId) => this.#app.isVerifiedOwnerWork(id, taskId),
            ...this.#delegationHost(),
            authorizeFeedbackTurn: (id, taskId) => this.#app.authorizeFeedbackTurn(id, taskId),
            automation: createAutomationFacade(this.#app),
            externalHistory: this.#extensionExternalHistory(),
            samskara: this.#extensionSamskara(),
            recentConversationEntries: async (id, limit, ctx) => {
                const page = await (
                    await this.#app.conversation(id)
                ).entries({}, Math.min(limit, 250), undefined, ctx);

                return page.items.filter((entry) => entry.conversationId === id);
            },
            ownerEvalActor: (id, taskId) => this.#services.turns.ownerEvalActor(id, taskId),
            ownerDefaultConversationId: () => this.#services.turns.ownerDefaultConversationId(),
            ...this.#workerHost(),
            deferredTools: this.#app.config.deferredTools.filter(
                (name) => name !== COMPUTER_MAINTENANCE_TOOL,
            ),
            fetchPublic: createPublicFetch(),
            notice: (level, message, target) => this.#extensionNotice(level, message, target),
            onHost: (conversationId) => this.#app.onHost(conversationId),
            cwdOf: (conversationId) => this.#app.cwdOf(conversationId),
            botOf: (conversationId) => this.#app.bots.of(conversationId),
            isLinkedSession: (conversationId) =>
                this.#app.sessionMeta(this.#app.rootOf(conversationId))?.linkedFrom !== undefined,
            isSubagent: (conversationId) => this.#app.parentOf(conversationId) !== undefined,
            secrets: this.#extensionSecrets(),
            toolsAllowed: (id, ctx) => this.#app.toolPolicies.allows(id, ctx),
            deriveTools: (tx, source, child, named, omit, worker) =>
                this.#app.toolPolicies.derive(tx, source, child, named, omit, worker),
            linkedSessions: this.#app.linkedSessions,
            // These services belong to the app, not to the reloadable modules that use them.
            ...this.#services.browserThemes.builtInServices(this.#services.codemodeSandbox),
            text: Object.freeze({ quoted, defang }),
            thinkingLevels: THINKING_LEVELS,
        };
    }

    #extensionSecrets(): NadiHost["secrets"] {
        return {
            allowed: async (id, taskId) =>
                this.#app.parentOf(id) === undefined &&
                (await this.#app.isPrivateOwnerAutomationTurn(id, taskId)),
            vault: this.#app.secretVault,
            workspaceOf: (id) => canonicalHostBotWorkspace(this.#app, id),
            botEnvNames: () => this.#app.config.botEnvNames,
            setBotEnvNames: (value) => this.#app.config.setBotEnvNames(value),
            botChoices: (id) => this.#services.decisions.secretBotChoices(id),
            allBots: () => {
                const active = new Set(this.#app.bots.list().map(({ bot }) => bot.id));

                return [
                    ...this.#app.bots.list({ archived: true }).map(({ bot }) => ({
                        id: bot.id,
                        name: bot.name,
                        ...(active.has(bot.id) ? {} : { retired: true }),
                    })),
                    { id: PI_BOT, name: "Pi" },
                ];
            },
            isOwner: (userId) => {
                const user = this.#app.config.userById(userId);

                return user?.role === "owner" && user.sessions === undefined;
            },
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
        const requesterOf = (id: ConversationId) => this.#app.attribution.requesterOf(id);

        return {
            subagentModels: (id) =>
                id !== undefined && this.#app.isEvalConversation(id)
                    ? [...(this.#app.trialEnvOptions(id)?.subagentModels ?? [])]
                    : this.#app.config.subagentModels,
            selfSubagent: (id) => this.#services.env.selfSubagentFor(id),
            modelProblem: (ref, fresh) => this.#app.providers.problem(ref, fresh),
            requesterOf,
            requesterIsOwner: (id) => {
                const requester = requesterOf(id);

                return (
                    requester !== undefined &&
                    this.#app.config.userById(requester)?.role === "owner"
                );
            },
            heldBack: (id) => this.#app.spend.heldBack(id),
            onLimitsChanged: (listener) => this.#app.spend.onLimitsChanged(listener),
            escalationRoute: (id) => resolveEscalation(this.#app, id),
        };
    }

    #extensionSamskara(): NadiHost["samskara"] {
        return {
            target: (id, taskId) => resolveSamskaraTarget(this.#app, id, taskId),
            injectionAllowed: (id) => samskaraInjectionAllowed(this.#app, id),
            previewTarget: (id) => resolveSamskaraPreviewTarget(this.#app, id),
            toolAccess: (id, taskId, toolName) =>
                resolveSamskaraToolAccess(this.#app, id, taskId, toolName),
            ownerEnv: () => ownerSamskaraEnv(this.#app),
            budgetTokens: () => this.#app.config.samskaraBudgetTokens,
            setBudgetTokens: (tokens) => this.#app.config.setSamskaraBudgetTokens(tokens),
            cardTokenLimit: () => this.#app.config.samskaraCardTokenLimit,
            setCardTokenLimit: (tokens) => this.#app.config.setSamskaraCardTokenLimit(tokens),
            cutoffView: (id, taskId, ctx) => resolveSamskaraCutoffView(this.#app, id, taskId, ctx),
            parentSnapshot: (id, ctx) => readParentSamskaraSnapshot(this.#app, id, ctx),
            saveSnapshot: (id, snapshot, ctx) => saveSamskaraSnapshot(this.#app, id, snapshot, ctx),
            registerReplayCheck: (check) => {
                this.#samskaraReplayCheck = check;

                return () => {
                    if (this.#samskaraReplayCheck === check) {
                        this.#samskaraReplayCheck = undefined;
                    }
                };
            },
            log: (line) => this.#app.log(line),
        };
    }

    #extensionExternalHistory(): NadiHost["externalHistory"] {
        const requireBot = (botId: string) => {
            if (!this.#app.bots.list({ archived: true }).some(({ bot }) => bot.id === botId)) {
                throw new HttpError(404, "Unknown bot");
            }
        };

        return {
            botForTurn: (id, taskId) => this.#app.externalHistoryBotForTurn(id, taskId),
            settings: () => this.#app.config.externalHistory,
            grants: (botId) => {
                requireBot(botId);

                return botGrants(this.#app.config.externalHistory, botId);
            },
            grant: (botId, entries) => {
                requireBot(botId);

                return grantSourcesVerified(this.#app.config, botId, entries);
            },
        };
    }

    async externalHistoryBotForTurn(
        id: ConversationId,
        taskId: TaskId,
        phase: "tool" | "generation" = "tool",
    ): Promise<string | undefined> {
        if (
            this.#app.rootOf(id) !== id ||
            !(await this.#app.isPrivateOwnerAutomationTurn(id, taskId, phase))
        ) {
            return undefined;
        }

        return this.#ownBotChat(id);
    }

    /**
     * The bot whose own chat `id` is, when this call runs in a turn the owner wrote there in private (or in the bot's
     * own active background pulse / warm follow-up on a private unshared chat) and the bot has Session history now:
     * who may read other chats' history (`session_read` history modes).
     */
    async historyCaller(id: ConversationId, taskId: TaskId): Promise<string | undefined> {
        const facts =
            this.#app.rootOf(id) === id ? await this.#app.turnFacts(id, taskId) : undefined;
        const ownPulse =
            facts?.automation === true &&
            (await this.#app.pulses.isActivePulseTurn(id, facts.requestIds));

        if (
            facts?.automation !== true ||
            (!ownPulse && (facts.origin !== "direct-owner" || !facts.written)) ||
            this.#app.sessionMeta(id)?.program !== undefined ||
            this.#app.isEvalConversation(id) ||
            !this.#app.toolPolicies.historyRoot(id) ||
            !(await this.#app.toolPolicies.historyGrants(id, context)).history
        ) {
            return undefined;
        }

        return this.#ownBotChat(id);
    }

    #ownBotChat(id: ConversationId): string | undefined {
        const meta = this.#app.sessionMeta(id);

        if (
            !meta ||
            (meta.forkedFrom && meta.forkedFrom.ownerBot === undefined) ||
            meta.linkedFrom ||
            meta.botStartedFrom ||
            meta.fromPi ||
            this.#app.config.hasSessionInvite(String(id), this.#app.now())
        ) {
            return undefined;
        }

        return this.#app.bots.of(id)?.id;
    }

    async #loadExtensionFiles(registry: Registry, host: NadiHost) {
        const dropIn = join(this.#app.dataDir, "extensions");

        try {
            prepareDropInFolder(dropIn, join(APP_ROOT, "node_modules"));
        } catch (error) {
            this.#app.log(`Drop-in extensions cannot import Nadi's packages: ${describe(error)}`);
        }

        try {
            linkTypes(dropIn, join(APP_ROOT, "types", "nadi.d.ts"));
        } catch (error) {
            this.#app.log(`Could not prepare the drop-in API types: ${describe(error)}`);
        }

        this.#app.loader = new ExtensionLoader(
            registry,
            host,
            { builtIn: join(APP_ROOT, "src", "server", "extensions"), dropIn },
            (file) => this.#app.config.extensionChoice(file),
            // What a module's load says can name the server's folders, or quote a provider: the owner's to read.
            {
                webs: this.#app.webs,
                notify: (level, message) => this.#app.ownerNotice(level, message),
                persistChoices: (updates) => this.#app.config.setExtensionsEnabled(updates),
            },
        );
        await this.#app.themes.load().catch((error: unknown) => {
            this.#app.log(`Themes could not be read: ${describe(error)}`);
        });
        // A gallery update the server stopped in the middle of goes back first, so no extension loads half of one, and
        // a theme it had out of its folder is back before the owner's default is checked.
        await this.#app.gallery.recover().catch((error: unknown) => {
            this.#app.log(`The extension gallery could not check its updates: ${describe(error)}`);
        });
        await this.#services.ownerSettings.themeDefaultStillHere();
        this.#services.extensionLifecycle.recoverCamofox();
        await this.#app.loader.loadAll();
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

        const provider = read(() => this.#app.settings.getProviderRetrySettings());
        const idle = read(() => this.#app.settings.getHttpIdleTimeoutMs()) ?? 300_000;

        return {
            timeoutMs: provider?.timeoutMs ?? (idle === 0 ? 2_147_483_647 : idle),
            ...(provider?.maxRetryDelayMs === undefined
                ? {}
                : { maxRetryDelayMs: provider.maxRetryDelayMs }),
            ...(provider?.maxRetries === undefined ? {} : { maxRetries: provider.maxRetries }),
        };
    }

    #installCoreToolHooks(registry: Registry): void {
        registry.install(programExtension(this.#app));
        registry.install(this.#app.toolPolicies.extension());
        registry.install(this.#app.capabilityRequest.extension);
        // Private wrappers only, never a tool group. Reloading Evals cannot remove isolation.
        registry.install({ name: BOT_TRIAL_ISOLATION, wraps: this.#services.env.trialWraps });
        // Bound codemode before the VM starts, and stop loops before any approval can be asked.
        registry.install(
            createCodemodeBudgetExtension(
                () => this.#app.harness,
                (id) =>
                    (this.#app.trialEnvOptions(id)?.runtime?.codemodeTimeoutSeconds ??
                        this.#app.config.limit("codemodeTimeoutSeconds")) * 1000,
            ),
        );
        registry.install(createRepeatGuard(this.#app));
        registry.install(createResourceSignalsExtension(this.#app));
        registry.install(createApprovals(this.#app));
    }

    #installBotExtensions(registry: Registry): void {
        // Install the definitions once. Recall is core; the other tools are selected by bot profiles.
        for (const extension of [
            this.#app.botMail.overseer,
            this.#app.botSettings.extension,
            this.#app.chatSearch.extension,
            this.#app.desktop.extension,
            this.#app.computerMaintenance,
            this.#app.groups.extension,
            this.#app.bots.delegations.extension,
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

    notice(
        level: "info" | "warning" | "error",
        message: string,
        conversationId?: ConversationId,
    ): void {
        this.#app.log(`[${level}] ${message}`);

        for (const client of this.#app.clients) {
            // Server-wide notices can name other sessions' folders: people invited to one session do not get them.
            const reaches =
                conversationId === undefined
                    ? client.user.sessions === undefined
                    : client.conversationId === conversationId &&
                      this.#app.canOpen(client.user, conversationId);

            if (reaches) {
                client.send("notice", { level, message });
            }
        }
    }

    /** A notice for the owner's tabs alone: about what only they may change. */
    ownerNotice(level: "info" | "warning" | "error", message: string): void {
        this.#app.log(`[${level}] ${message}`);

        for (const client of this.#app.clients) {
            if (client.user.role === "owner") {
                client.send("notice", { level, message });
            }
        }
    }

    /**
     * The built-in tools that only read, as their own definitions mark them (`readOnlyHint`): the modules' and Nadi's
     * own, plus Pi Durable's native read. Do not trust annotations on a wrapped agent tool.
     */
    readOnlyTools(): Set<string> {
        return new Set(["read", ...this.#app.loader.readOnlyBuiltIns(), ...this.#ownReadOnly]);
    }

    #extensionNotice(...[level, message, target]: Parameters<NadiHost["notice"]>): void {
        if (target === "owner") {
            this.#app.ownerNotice(level, message);
        } else {
            this.#app.notice(level, message, target);
        }
    }

    #samskaraReplayCheck?: (id: ConversationId) => boolean;

    /** True when Samskara verified `id` in the active turn and no card/budget/reload invalidation occurred. */
    samskaraTurnVerified(id: ConversationId): boolean {
        return this.#samskaraReplayCheck?.(id) === true;
    }

    newComputer(overrides?: ComputerOptions): Computer {
        const docker =
            overrides?.docker ?? process.env.NADI_DOCKER ?? process.env.NOID_DOCKER ?? "docker";
        const dockerHost =
            overrides?.dockerHost ??
            process.env.NADI_DOCKER_HOST ??
            process.env.NOID_DOCKER_HOST ??
            "";
        const computer = new Computer({
            idleMs: idleMinutes() * 60_000,
            bindConfig: {
                home: this.#app.home,
                dataDir: this.#app.dataDir,
                store: this.#app.config,
            },
            packageConfig: this.#app.config,
            log: (message) => this.#app.log(`computer: ${message}`),
            workspaceNotice: (level, message) => this.#app.ownerNotice(level, message),
            hostBotWorkspaces: () => this.#hostBotWorkspaces(),
            ...overrides,
            docker,
            dockerHost,
        });

        this.computerEngine = {
            binary: docker,
            hostArgs: Object.freeze(dockerHost ? ["-H", dockerHost] : []),
        };
        computer.desktopLease = () => this.#app.desktop.lease.holder?.name;
        computer.desktopProgramsOpen = () => this.#app.desktop.ownerProgramsOpen;
        computer.refreshDesktopPrograms = (exec) => this.#app.desktop.refreshOwnerPrograms(exec);
        computer.watchedBrowser = () => this.#app.browsers.computerBrowserWatched;

        computer.onEssentialsReady = (target) => void this.#app.essentials?.warmComputer(target);
        computer.onEssentialsInvalidated = () => this.#app.essentials?.invalidate("computer");

        computer.onStop((maintenance) => {
            this.#app.browsers.resetComputerCamofox();

            if (maintenance) {
                this.#services.skills.clearComputerSkills();
                this.#app.browsers.resetComputer();
            }
        });

        return computer;
    }

    #hostBotWorkspaces(): string[] {
        const roots = new Set<string>();

        for (const meta of Object.values(this.#app.sessionCatalogue())) {
            if (meta.bot?.kind !== "host") {
                continue;
            }

            if (!this.#app.claims(meta.cwd)) {
                roots.add(meta.cwd);
            }

            if (meta.bot.workspacePath !== undefined && !this.#app.claims(meta.bot.workspacePath)) {
                roots.add(meta.bot.workspacePath);
            }
        }

        return [...roots];
    }
}
