import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import {
    AgentDoc,
    type AgentState,
    type ConversationId,
    type Cursor,
    Harness,
    LiveDoc,
    type Storage,
    type SubmissionRecord,
} from "@earendil-works/pi-durable";
import type { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import {
    type NodeSqliteDatabase,
    openNodeSqliteDatabase,
} from "@earendil-works/pi-durable/storage/sqlite/node";
import type { Missing } from "../sessions/submissions/attribution.ts";
import {
    ArtifactsDoc,
    AuthorsDoc,
    BackgroundDoc,
    ChatDoc,
    DeletedDoc,
    BotPoliciesDoc,
    RunFailureDoc,
    ScheduleDoc,
    SessionsDoc,
    SubagentsDoc,
    TurnGrantsDoc,
} from "../storage/docs.ts";
import { describe } from "./errors.ts";
import { guardHarnessReentrancy } from "./harness-reentrancy.ts";
import { refuseDuringRestore } from "../../restore-marker.ts";
import { takeLock } from "./lock.ts";
import {
    withEffectCheck,
    withImageModel,
    withNormalizedArguments,
    withOutputLimits,
} from "../extension-runtime/output-limits.ts";
import { DelegationsDoc } from "../nadi/bots/coordination/delegations.ts";
import { automatedWake } from "../triggers/program-access.ts";
import { onComputer } from "../nadi/computer/computer.ts";
import {
    claudeBinary,
    claudeCliProvider,
    stopClaudeCli,
} from "../nadi/function-models/claude-cli.ts";
import {
    applyPendingOmPlacement,
    checkHostCutoverWindow,
    cutoverMainBotToHost,
} from "../nadi/computer/host-cutover.ts";
import { GroupsDoc } from "../nadi/bots/coordination/groups.ts";
import { configureHttp } from "./net.ts";
import { runStartupPurgeIfScheduled } from "../storage/sqlite-purge.ts";
import { closeTtsPlayback } from "../http/tts-route.ts";
import { measureModelStreams } from "./timing.ts";
import {
    installTrialBudget,
    trialSharedPromptCache,
} from "../extensions/nadi-evals/trial-worker.ts";
import { stripCodexOriginator } from "../models/providers/codex-headers.ts";
import { installSharedPromptCache } from "../models/providers/shared-prompt-cache.ts";
import { PushStore } from "../triggers/push.ts";
import { Scratch } from "../sessions/lifecycle/scratch.ts";
import { FAILED_RUN } from "../sessions/runs/subagent-runs.ts";
import type { BrowserThemes } from "./browser-themes.ts";
import type { ClientConnections } from "./client-connections.ts";
import type { ConversationEnv } from "./conversation-env.ts";
import type { SkillsService } from "./skills-service.ts";
import {
    type NadiOpenOptions,
    AGENT_FILES_MS,
    CLEANUP_LIMIT_MS,
    type createSessionViews,
} from "./app-helpers.ts";
import type { ExtensionHostAdapter } from "./extension-host-adapter.ts";
import type { TurnCapability } from "./turn-capability.ts";
import type { NadiApp } from "../app.ts";

const context = BACKGROUND_CONTEXT;

type StartupServices = {
    connections: ClientConnections;
    browserThemes: BrowserThemes;
    env: ConversationEnv;
    extensions: ExtensionHostAdapter;
    skills: SkillsService;
    turns: TurnCapability;
    views: ReturnType<typeof createSessionViews>;
    codemodeSandbox: CodemodeSandbox;
    ready: PromiseWithResolvers<Harness | undefined>;
};

/** Owns the data directory from before the app is constructed until its storage is closed. */
export class StartupRecovery {
    readonly #app: NadiApp;
    readonly #services: StartupServices;
    readonly log: (line: string) => void;
    #stopIdleWatch: () => void = () => {};
    #sqliteDb: { db: NodeSqliteDatabase; path: string } | undefined;
    #agentFilesTimer: NodeJS.Timeout | undefined;
    #unsubscribeCommits: (() => void) | undefined;
    #unsubscribeApprovals: (() => void) | undefined;
    #unsubscribeBrowsers: (() => void) | undefined;
    #releaseLock: (() => void) | undefined;
    #openingStorage: Storage | undefined;
    #closing: Promise<void> | undefined;

    constructor(app: NadiApp, options: NadiOpenOptions, services: StartupServices) {
        this.#app = app;
        this.#services = services;
        this.log = options.log ?? ((line) => console.log(line));
    }

    get closing() {
        return this.#closing !== undefined;
    }

    get sqliteDb() {
        return this.#sqliteDb;
    }

    static async open(options: NadiOpenOptions, create: () => StartupRecovery): Promise<NadiApp> {
        // Own the data directory before ConfigStore reads or writes its startup view.
        refuseDuringRestore(options.dataDir);
        mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
        const releaseLock = takeLock(join(options.dataDir, "harness.lock"));
        let lifecycle: StartupRecovery | undefined;

        try {
            refuseDuringRestore(options.dataDir);
            lifecycle = create();
            lifecycle.#releaseLock = releaseLock;
            await lifecycle.#open(options);
            void lifecycle.#app.essentials?.warmHost();
            lifecycle.#startComputerOnBoot(options.shutdownPending?.() === true);
        } catch (error) {
            if (lifecycle === undefined) {
                releaseLock();
            } else {
                lifecycle.#services.ready.resolve(undefined);
                await lifecycle.close();
            }

            throw error;
        }

        return lifecycle.#app;
    }

    #startComputerOnBoot(shutdownPending: boolean): void {
        if (
            !shutdownPending &&
            this.#closing === undefined &&
            this.#app.config.computerStartOnBoot
        ) {
            void this.#app.computer.start().catch((error: unknown) => {
                this.log(`Computer did not start at boot: ${describe(error)}`);
            });
        }
    }

    async #open(options: NadiOpenOptions): Promise<void> {
        const app = this.#app;

        app.config.migrateBuiltInExtensionChoices();
        app.provideEnvironment({
            claims: onComputer,
            env: (cwd) => app.computer.env(cwd),
        });
        this.#stopIdleWatch = app.computer.watchIdle();

        try {
            app.pushStore = new PushStore(app.dataDir);
        } catch (error) {
            this.log(`Push notifications are off: ${describe(error)}`);
        }

        app.settings = SettingsManager.create(app.defaultCwd);

        try {
            configureHttp(
                app.settings.getHttpIdleTimeoutMs() || 2_147_483_647,
                app.settings.getGlobalSettings().httpProxy,
            );
        } catch (error) {
            this.log(`HTTP setup failed, using Node defaults: ${describe(error)}`);
        }

        await this.#openModels(options.configureModels);
        const storage = await this.#openStorage();

        await this.#openHarness(storage);
        await this.#recoverAndResume(storage, options);
        app.providers.modelRefresh.start();
    }

    async #openModels(configureModels: NadiOpenOptions["configureModels"]) {
        const app = this.#app;

        app.models = await ModelRuntime.create();
        // Innermost: observe the adapter payload as it is sent.
        app.cacheKeeper.installPayloadObserver(app.models);
        app.providers.modelRefresh.watch(app.models);
        configureModels?.(app.models);
        stripCodexOriginator(app.models);
        installSharedPromptCache(app.models, this.#cacheEnabled);

        // Overlap claudeBinary(), modelRefresh.restore(), and extension loading: none depends on the others before #openHarness.
        const claudePromise =
            configureModels === undefined ? claudeBinary() : Promise.resolve(undefined);
        const [, claude] = await Promise.all([
            app.providers.modelRefresh.restore(),
            claudePromise,
            this.#services.extensions.loadExtensions(),
        ]);

        if (claude !== undefined) {
            app.models.registerNativeProvider(
                claudeCliProvider(
                    claude,
                    (line) => this.log(line),
                    undefined,
                    () => app.config.limit("claudeCodeWindow"),
                    () => {
                        this.#services.turns.invalidateCompaction();
                        app.refreshViews();
                        this.#services.connections.refreshInBackground();
                    },
                ).provider,
            );
            this.log(`Claude Code models through ${claude}`);
        }

        measureModelStreams(app.models);
        installTrialBudget(app.models);
        // Outermost: it sees each real request finish, and replays it through the wrappers below.
        app.cacheKeeper.install(app.models);
    }

    async #openStorage(): Promise<Storage> {
        const dbPath = join(this.#app.dataDir, "pocket.sqlite");
        const db = await openNodeSqliteDatabase(dbPath);
        let storage: Storage;

        try {
            await runStartupPurgeIfScheduled(db, dbPath, this.#app.dataDir, this.log, {
                managedStorage: this.#app.managedStorage,
            });
            storage = await SqliteStorage.open(db);
        } catch (error) {
            await db.close().catch(() => undefined);

            throw error;
        }

        this.#sqliteDb = { db, path: dbPath };

        return storage;
    }

    readonly #cacheEnabled = (session?: string) =>
        trialSharedPromptCache(session) ?? this.#app.config.sharedPromptCache;

    async #openHarness(storage: Storage) {
        const app = this.#app;

        this.#openingStorage = storage;
        app.scratch = new Scratch(app, storage);
        app.harness = guardHarnessReentrancy(
            await Harness.open(
                storage,
                {
                    models: app.models,
                    // Tools without output limits of their own get the owner's (`output-limits.ts`).
                    registry: withOutputLimits(
                        withNormalizedArguments(
                            withEffectCheck(
                                withImageModel(
                                    this.#services.extensions.registry!,
                                    () => app.config.functionModels.imageModel !== undefined,
                                ),
                                (tool, api, ctx, args) =>
                                    app.toolPolicies.atEffect(tool, api, ctx, args),
                            ),
                        ),
                        () => ({
                            maxBytes: app.config.limit("toolOutputMaxBytes"),
                            maxLines: app.config.limit("toolOutputMaxLines"),
                        }),
                    ),
                    settings: this.#services.env.harnessSettings(),
                    now: app.now,
                    env: async ({ conversationId, cwd }, ctx) =>
                        this.#services.env.envForConversation(
                            conversationId,
                            cwd,
                            await automatedWake(app, conversationId, ctx),
                        ),
                    conversationCreated: async (tx, conversation) => {
                        // Every conversation gets the app's documents up front, so views can read them from the start.
                        await tx.doc(AuthorsDoc, conversation.id);
                        await tx.doc(ArtifactsDoc, conversation.id);
                        await tx.doc(SubagentsDoc, conversation.id);
                        await app.toolPolicies.initChatSearch(tx, conversation.id);
                    },
                    onReport: (report) => app.notice("warning", describe(report.error)),
                },
                context,
            ),
        );

        this.#openingStorage = undefined;
        await app.mcp.syncExtensions();
    }

    /** The guard's and the local classifier's models load in the background, when they are on. */
    #warmClassifiers(): void {
        if (this.#app.guardOn()) {
            void this.#app.guard.warm().catch(() => {});
        }

        if (
            this.#app.config.functionModels.localClassifierEnabled === true &&
            this.#app.localClassifier.isReady()
        ) {
            void this.#app.localClassifier.warm().catch(() => {});
        }
    }

    #subscribe() {
        const app = this.#app;
        // An observer that throws is detached for good: one commit's error must not stop the app hearing of the rest.
        const commits = app.harness.observeCommits({
            advance: (publication) => {
                try {
                    this.#services.views.publisher.applyPublication(publication);
                } catch (error) {
                    app.notice("warning", describe(error));
                }
            },
            end: () => {},
        });

        this.#unsubscribeCommits = () => commits.detach();
        this.#unsubscribeApprovals = app.approvals.subscribe((id) => {
            void app.openRoom(id)?.then(
                (room) => room.schedule(),
                () => {},
            );
            const root = app.rootOf(id);

            // A subagent's call waits on its session's peek tile too.
            if (root !== id) {
                void app.openRoom(root)?.then(
                    (room) => room.schedulePeek(),
                    () => {},
                );
            }

            // A Group room's subagents too: the Group's lineage shows whether each still works.
            const groupRoom = app.sessionMeta(root)?.groupRoom;

            if (groupRoom !== undefined) {
                app.groups.notifyChanged(groupRoom.groupId);
            }

            this.#services.views.hello.scheduleSessions();
            app.alerts.announceApprovals();
        });
        this.#unsubscribeBrowsers = this.#services.browserThemes.subscribe((id, auth) =>
            this.#services.skills.signInFromVault(id, auth),
        );
    }

    async #recoverAndResume(
        storage: Storage,
        { hostCutoverUntil, mainBot = true }: NadiOpenOptions,
    ) {
        const app = this.#app;
        const { views } = this.#services;
        const conversations = await this.#recover(storage);

        views.projections.policiesCommitted(await app.harness.snapshot(BotPoliciesDoc, context));

        await app.spend.load(conversations);

        this.#subscribe();
        this.#warmClassifiers();
        await app.toolPolicies.restoreToolSelections(views.activity.agents);

        const existingOm = app.sessionTools.mainBotSession();
        const om = existingOm === undefined ? undefined : app.sessionMeta(existingOm);
        const usesSetup =
            om?.omPlacementRequest !== undefined || om?.bot?.setupPlacement !== undefined;
        const quietUntil =
            hostCutoverUntil === undefined || usesSetup
                ? undefined
                : await cutoverMainBotToHost(app, hostCutoverUntil);

        // The main bot is there from the first open. Its Computer folder is made when it first works.
        if (mainBot) {
            const id = await app.bots.ensureMainBot();

            await applyPendingOmPlacement(app, id);
        }

        // Bots made before their tools existed get them (a no-op for the rest).
        await app.bots.ensureTools();
        await app.toolPolicies.resyncDeclarations();

        // a bot for each agent file, kept up with the files while the server runs.
        if (mainBot) {
            await this.#syncAgentFiles();
            this.#agentFilesTimer = setInterval(() => void this.#syncAgentFiles(), AGENT_FILES_MS);
            this.#agentFilesTimer.unref();
        }

        await this.#restoreBackground(storage, conversations);
        void views.projections.readHandedFrom();

        if (quietUntil !== undefined) {
            await checkHostCutoverWindow(app, quietUntil);
        }

        await app.sessionCleanup.resume();
        app.schedules.startArchiving();
        await app.pulses.start();

        // What a previous process had answered but not posted.
        for (const [id, { groupRoom }] of Object.entries(app.sessionCatalogue())) {
            if (groupRoom !== undefined) {
                await views.publisher.lateGroupReplies(Number(id) as unknown as ConversationId);
            }
        }

        app.bots.delegations.resumeStops();
        // Work a previous process left unfinished continues now.
        app.harness.resume();
        // Post-resume work (including the eval queue) can now reconcile and schedule tasks.
        this.#services.ready.resolve(app.harness);
    }

    async #restoreBackground(storage: Storage, conversations: ConversationId[]) {
        await this.#app.desktop.restore();
        await this.#app.titles.recover(storage, conversations);
        await this.#app.teamRouter.reconcileOnStartup();
        this.#app.background.startSweeping();
    }

    /**
     * What this process keeps in memory about every conversation, read back from storage at startup: which are busy,
     * their agents, chat, subagents, and who Pi works for in each. Authors a crash kept out of the authors documents are
     * written back, in one commit. Returns every conversation's id.
     */
    async #recover(storage: Storage): Promise<ConversationId[]> {
        const app = this.#app;
        const { views } = this.#services;
        const [sessionsDoc, deletedDoc, groupsDoc, delegationsDoc] = await Promise.all([
            app.harness.snapshot(SessionsDoc, context),
            app.harness.snapshot(DeletedDoc, context),
            app.harness.snapshot(GroupsDoc, context),
            app.harness.snapshot(DelegationsDoc, context),
        ]);

        views.projections.catalogueCommitted(sessionsDoc, false);
        views.accessUploads.deletedCommitted(deletedDoc);
        views.accessUploads.groupsCommitted(groupsDoc);
        app.bots.delegations.committed(delegationsDoc);
        const conversations: ConversationId[] = [];
        const unrecorded = new Map<ConversationId, Missing[]>();
        const RECOVER_BATCH = 16;
        let cursor: Cursor | undefined;

        do {
            const page = await app.harness.commit(
                (tx) => tx.scanConversations({}, 256, cursor),
                context,
            );

            for (const { id } of page.items) {
                conversations.push(id);
            }

            for (let start = 0; start < page.items.length; start += RECOVER_BATCH) {
                const slice = page.items.slice(start, start + RECOVER_BATCH);

                await Promise.all(
                    slice.map(({ id }) => this.#recoverConversation(storage, id, unrecorded)),
                );
            }

            cursor = page.next;
        } while (cursor !== undefined);

        views.projections.scheduleHomesKnown = true;
        await app.attribution.repair(unrecorded);

        return conversations;
    }

    async #recoverConversation(
        storage: Storage,
        id: ConversationId,
        unrecorded: Map<ConversationId, Missing[]>,
    ) {
        const app = this.#app;
        const { views } = this.#services;
        const [live, agent, chat, schedule, authors, subagents, background, turnGrants] =
            await Promise.all([
                app.harness.snapshot(LiveDoc, id, context),
                app.harness.snapshot(AgentDoc, id, context),
                app.harness.snapshot(ChatDoc, id, context),
                app.harness.snapshot(ScheduleDoc, id, context),
                app.harness.snapshot(AuthorsDoc, id, context),
                app.harness.snapshot(SubagentsDoc, id, context),
                app.harness.snapshot(BackgroundDoc, id, context),
                app.harness.snapshot(TurnGrantsDoc, id, context),
            ]);

        if (live?.run !== undefined) {
            views.activity.restoreBusy(id);
        }

        const liveTurnKey =
            live?.run?.inputs[0] === undefined ? undefined : String(live.run.inputs[0]);

        await app.toolPolicies.reconcileRecoveredGrants(id, liveTurnKey, turnGrants);

        if (agent !== undefined) {
            views.activity.noteAgent(id, agent as AgentState);
        }

        views.activity.noteChat(id, chat?.messages);
        const scheduleItems = schedule?.items ?? {};

        app.spend.noteSchedules(id, scheduleItems);
        views.projections.noteRoutineKinds(id, scheduleItems);
        views.activity.noteSubagents(id, subagents);
        views.activity.noteBackground(id, background);

        const [, missing] = await Promise.all([
            app.sessionMeta(id) !== undefined
                ? this.#recoverFailure(storage, id, live?.run !== undefined)
                : Promise.resolve(),
            app.attribution.recover(storage, id, authors),
        ]);

        if (missing.length > 0) {
            unrecorded.set(id, missing);
        }
    }

    /**
     * A session's failed run after a restart: its line, and when it failed, so the list shows it as before and a browser
     * that has not seen it yet still finds it in Needs you. The line is written after the run's own commit, so a crash in
     * between can leave it missing or stale: only a session whose newest run input gave up keeps it, and a run still
     * going clears it (pi-pocket e55e001d, b704f214).
     */
    async #recoverFailure(storage: Storage, id: ConversationId, running: boolean): Promise<void> {
        const stored = await this.#app.harness.snapshot(RunFailureDoc, id, context);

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

        const lastEndedAt = this.#app.sessionMeta(id)?.lastEndedAt;
        const superseded =
            lastEndedAt !== undefined && stored.at !== undefined && lastEndedAt > stored.at;

        if (!superseded && record?.status === "unanswered" && FAILED_RUN.has(record.reason)) {
            this.#services.views.activity.restoreFailure(
                id,
                stored.text,
                Math.max(stored.at ?? Date.now(), lastEndedAt ?? 0),
            );
        } else {
            this.#services.views.activity.storeRunFailure(id, undefined);
        }
    }

    /** Bring the agent files' bots up to date; a failure is told, and the next look tries again. */
    async #syncAgentFiles(): Promise<void> {
        try {
            await this.#app.bots.syncAgentFiles();
        } catch (error) {
            this.log(`agent files: ${describe(error)}`);
        }
    }

    close(forceBrowserStop?: AbortSignal): Promise<void> {
        this.#closing ??= this.#shutdown(forceBrowserStop);

        return this.#closing;
    }

    async #shutdown(forceBrowserStop?: AbortSignal) {
        const cleanup = new Cleanup();
        const force = () => void cleanup.drain(() => this.#app.browsers.stopExtension(true));

        // Enforce the caller's deadline even if another subsystem has not finished closing.
        forceBrowserStop?.addEventListener("abort", force, { once: true });

        try {
            if (forceBrowserStop?.aborted) {
                force();
            }

            await this.#stopServices(cleanup);
        } finally {
            try {
                await this.#closeStorage(cleanup);
            } finally {
                forceBrowserStop?.removeEventListener("abort", force);
            }
        }

        cleanup.throwIfFailed();
    }

    async #stopServices(cleanup: Cleanup) {
        const app = this.#app;
        const { connections, browserThemes, views } = this.#services;
        const mcpClosed = cleanup.drain(() => app.mcp.close());
        const camofoxClosed = cleanup.drain(() => app.camofox.close());

        cleanup.stop(() => views.hello.stop());
        clearInterval(this.#agentFilesTimer);
        cleanup.stop(() => app.background.close());
        cleanup.stop(() => app.essentials?.close());
        await cleanup.drain(() => app.schedules.stopArchiving());
        cleanup.stop(() => app.groups.close());
        cleanup.stop(() => app.alerts.close());
        cleanup.stop(() => app.pulses.close());
        cleanup.stop(() => app.themes.close());
        await cleanup.drain(() => app.cacheKeeper.close());
        cleanup.stop(() => app.spend.close());
        cleanup.stop(() => this.#unsubscribeCommits?.());
        cleanup.stop(() => this.#unsubscribeApprovals?.());
        cleanup.stop(() => this.#unsubscribeBrowsers?.());

        // Hellos already being made read the storage closed below. Let them finish with the loader.
        const cleaned = Promise.all([
            cleanup.drain(() => app.loader?.close()),
            mcpClosed,
            camofoxClosed,
            cleanup.drain(() => connections.settleHellos()),
        ]);

        // After the loader: its last changes could set it again.
        cleanup.stop(() => browserThemes.cancelWebRefresh());

        for (const client of app.clients) {
            cleanup.stop(() => client.send("closing", {}));
        }

        for (const pending of connections.pendingRooms()) {
            void pending.then(
                (room) => room.close(),
                () => {},
            );
        }

        cleanup.stop(() => app.localClassifier.close());
        cleanup.stop(() => app.providers.close());
        cleanup.stop(() => closeTtsPlayback(app));
        await waitForCleanup(cleaned);
    }

    async #closeStorage(cleanup: Cleanup) {
        const app = this.#app;
        let storageClosed = false;

        try {
            // Close writes no outcome: running work resumes when the next process opens the storage.
            if (app.harness !== undefined) {
                await app.harness.close(context);
            } else {
                await this.#openingStorage?.close(context);
            }

            storageClosed = true;
            // Browser closure may checkpoint logins: start it as soon as the harness has aborted its tools.
            void cleanup.drain(() => app.browsers.stopExtension());
            this.#sqliteDb = undefined;
            await cleanup.drain(() => this.#services.env.cleanup());

            // The container keeps running: the next server finds it (or it stops itself when idle).
            cleanup.stop(this.#stopIdleWatch);
            cleanup.stop(() => app.terminals.closeAll());
            cleanup.stop(stopClaudeCli);
            await cleanup.drain(() => app.computerCamofox.close());
            await cleanup.drain(() => app.computer.close(context));
        } finally {
            // Only after the Harness aborts invocations: closing these first could decide or strand live work.
            await Promise.all([
                cleanup.drain(() => this.#services.codemodeSandbox.close()),
                cleanup.drain(() => app.browsers.closeAll({ final: true }).catch(() => {})),
            ]);

            if (storageClosed) {
                this.#releaseLock?.();
            }
        }
    }
}

/** Continue independent teardown after a failure, then report the first error to the caller. */
class Cleanup {
    readonly #errors: unknown[] = [];

    stop(action: () => void) {
        try {
            action();
        } catch (error) {
            this.#errors.push(error);
        }
    }

    async drain(action: () => Promise<unknown> | undefined) {
        try {
            await action();
        } catch (error) {
            this.#errors.push(error);
        }
    }

    throwIfFailed() {
        if (this.#errors.length > 0) {
            throw this.#errors[0];
        }
    }
}

/** Keep Node alive while extension cleanups finish, but not indefinitely. */
async function waitForCleanup(cleaned: Promise<unknown>) {
    let limit: NodeJS.Timeout | undefined;

    await Promise.race([
        cleaned,
        new Promise<void>((resolve) => {
            limit = setTimeout(resolve, CLEANUP_LIMIT_MS);
        }),
    ]);
    clearTimeout(limit);
}
