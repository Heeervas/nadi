/**
 * The Nadi server core: one durable Harness over one SQLite file, shared by every session, every subagent, and
 * every connected browser. Browsers attach to a conversation's committed view; nothing a browser sees exists only in
 * memory, except who is connected, who is typing, and which tool calls wait for approval.
 *
 * What people ask of Pi lives in `commands.ts`, the people's side of a session in `collab.ts`, push notifications in
 * `alerts.ts`, provider sign-ins in `providers.ts`, and each conversation's shared live view in `room.ts`.
 */
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import {
    getShellConfig,
    type ModelRuntime,
    type SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { ConversationId, Harness, Tx } from "@earendil-works/pi-durable";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import type { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { BrowserEngines } from "./browser/engine.ts";
import type { ExtensionWebs } from "./extension-runtime/extension-web.ts";
import type { FunctionModels } from "./nadi/function-models/function-models.ts";
import type { Themes } from "./themes.ts";
import { Alerts } from "./triggers/alerts.ts";
import { Attention } from "./triggers/attention.ts";
import { BackgroundPulses } from "./triggers/background-pulses.ts";
import { EssentialsMonitor } from "./nadi/essentials.ts";
import { Attribution } from "./sessions/submissions/attribution.ts";
import { BackgroundTasks } from "./sessions/runs/background.ts";
import { Collab } from "./sessions/collab.ts";
import { Commands } from "./sessions/submissions/commands.ts";
import { resolveRetrySettings } from "./models/providers/retry-settings.ts";
import { LinkedSessions } from "./sessions/lifecycle/linked-sessions.ts";
import { TeamRouter } from "./nadi/bots/coordination/team-router.ts";
import { computeWebBuild, WEB } from "./http/assets.ts";
import { ToolPolicies } from "./nadi/tools/tool-policy.ts";
import { CapabilityRequest } from "./nadi/tools/capability-request.ts";
import { ConfigStore, type User } from "./runtime/config.ts";
import type { SessionMeta, SubagentRecord } from "./storage/docs.ts";
import { ExtensionCommands } from "./extension-runtime/extension-commands.ts";
import { FolderFavorites } from "./work/files/folder-favorites.ts";
import { UserAttention } from "./work/files/user-attention.ts";
import { SidebarLayout } from "./work/files/sidebar-layout.ts";
import { Gallery } from "./gallery.ts";
import { Goals } from "./sessions/lifecycle/goals.ts";
import type { ApprovalRequest } from "./extension-runtime/host.ts";
import { LancetGuard } from "./access/lancet.ts";
import { LocalClassifier } from "./local-classifier.ts";
import { CamofoxInstall, type BrowserSettings } from "./extensions/camofox/installer/install.ts";
import { loadSettings as loadCamofoxSettings } from "./extensions/camofox/runtime.ts";
import { ManagedStorage } from "./work/files/managed-storage.ts";
import { Memory } from "./storage/memory.ts";
import { BotMail } from "./nadi/bots/coordination/intercom.ts";
import { BotSettings } from "./nadi/bots/bot-settings.ts";
import { ChatSearch } from "./nadi/context/chat-search.ts";
import { Bots, type PersonFace } from "./nadi/bots/bots.ts";
import { SecretVault } from "./access/secrets.ts";
import { BrowserLogins } from "./access/browser-logins.ts";
import type { Computer } from "./nadi/computer/computer.ts";
import { ComputerCamofox } from "./nadi/computer/computer-camofox.ts";
import { Desktop } from "./nadi/computer/access/desktop.ts";
import { computerMaintenanceExtension } from "./nadi/computer/computer-maintenance.ts";
import { liveHostDevelopment } from "./nadi/computer/host-cutover.ts";
import { Groups } from "./nadi/bots/coordination/groups.ts";
import { Terminals } from "./nadi/computer/access/terminal.ts";
import { PiSessions } from "./sessions/records/pi-sessions.ts";
import { Hooks } from "./triggers/hooks.ts";
import { SessionCleanup } from "./sessions/lifecycle/session-cleanup.ts";
import { SessionTools } from "./sessions/runs/session-tools.ts";
import { NadiCompaction } from "./nadi/context/compaction.ts";
import { createClassifier } from "./nadi/function-models/classify.ts";
import { RepoWatches } from "./work/code/repo-watches.ts";
import { Providers } from "./models/providers/providers.ts";
import type { PushStore } from "./triggers/push.ts";
import type { ExtensionLoader } from "./extension-runtime/reload.ts";
import type { Scratch } from "./sessions/lifecycle/scratch.ts";
import { Titles } from "./sessions/lifecycle/titles.ts";
import type { Client, Room } from "./sessions/room.ts";
import { Schedules } from "./triggers/schedules.ts";
import { Shell } from "./sessions/runs/shell.ts";
import { Spend } from "./models/providers/spend.ts";
import { Transcripts } from "./sessions/records/transcripts.ts";
import { Watches } from "./work/code/watches.ts";
import { Workspace } from "./work/files/workspace.ts";
import { ExtensionLifecycle } from "./runtime/extension-lifecycle.ts";
import { SettingsService } from "./runtime/settings-service.ts";
import { BrowserThemes } from "./runtime/browser-themes.ts";
import { Revisions } from "./runtime/revisions.ts";
import { ClientConnections } from "./runtime/client-connections.ts";
import { ConversationEnv, type EnvironmentProvider } from "./runtime/conversation-env.ts";
import { SkillsService } from "./runtime/skills-service.ts";
import { SubagentModels } from "./runtime/subagent-models.ts";
import { PAUSED_ALL, PauseAll } from "./runtime/pause-all.ts";
import type { SessionVisibility } from "./runtime/access-uploads.ts";
import { ApprovalsSecrets } from "./runtime/approvals-secrets.ts";
import {
    type AccessInfo,
    type NadiOpenOptions,
    createSessionViews,
    createAppApprovals,
    createAppMcp,
    createCacheKeeper,
} from "./runtime/app-helpers.ts";
import { ExtensionHostAdapter } from "./runtime/extension-host-adapter.ts";
import { TurnCapability } from "./runtime/turn-capability.ts";
import { StartupRecovery } from "./runtime/startup-recovery.ts";

export { type SessionVisibility, isUnscopedOwnerUser } from "./runtime/access-uploads.ts";
export {
    type SubagentRow,
    type SubagentEntry,
    type SubagentState,
    subagentState,
} from "./runtime/session-activity.ts";

export { MAX_PEEKS } from "./runtime/client-connections.ts";
export type { EnvironmentProvider } from "./runtime/conversation-env.ts";

export type { AccessInfo, OpenOptions } from "./runtime/app-helpers.ts";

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
    readonly approvals = createAppApprovals(this, (request) =>
        this.#accessUploads.checkGroupCard(request),
    );
    readonly guard: LancetGuard;
    readonly mcp = createAppMcp(this, () => this.#extensions.registry!);
    readonly dataDir: string;
    readonly defaultCwd: string;
    readonly supervised: boolean;
    readonly startedAt = Date.now();
    /**
     * This run of the server, which sessions tabs keep (in memory or on the device) name (`have` in `web/sessions/stream/store.js`).
     * Entry ids start again in another data folder (a throwaway copy on the same address, a restored backup), so after a
     * restart the same ids may be other entries: a tab shows what another run sent it only once their content is checked
     * (`takeKept`). Sixteen hex digits.
     */
    readonly build = randomBytes(8).toString("hex");
    readonly revisions = new Revisions(this.build);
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
    /** Its pause, daily counters and answer cache belong to the app, not to a reloadable module. */
    readonly localClassifier: LocalClassifier;
    readonly classifier: ReturnType<typeof createClassifier>;
    readonly extensionCommands = new ExtensionCommands(this);
    readonly linkedSessions = new LinkedSessions(this);
    readonly teamRouter = new TeamRouter(this);
    readonly collab = new Collab(this);
    readonly alerts = new Alerts(this);
    readonly attention = new Attention(this);
    /** Background pulses of bots with Proactivity on (`background-pulses.ts`). */
    readonly pulses = new BackgroundPulses(this);
    readonly providers = new Providers(this);
    readonly schedules = new Schedules(this);
    readonly goals = new Goals(this);
    readonly background: BackgroundTasks;
    readonly shell = new Shell(this);
    readonly spend = new Spend(this);
    /** Keeps the prompt cache warm while a run waits on a tool call (`cache-keeper.ts`). */
    readonly cacheKeeper = createCacheKeeper(this, (id) => this.#activity.isBusy(id));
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

    /** PowerShell on Windows, when bots use the owner's own Chrome there (NADI_BROWSER_MODE=chrome, from WSL). */
    readonly hostChrome: string | undefined;
    /** What extension modules add to the app: their routes, browser modules, and events (`extension-web.ts`). */
    readonly webs: ExtensionWebs;
    readonly #env = new ConversationEnv(this, {
        registry: () => this.#extensions.registry,
        compaction: () => this.#turns.compactionReader()(),
    });
    readonly #skills = new SkillsService(this, this.#env);
    readonly #connections = new ClientConnections(this, {
        closing: () => this.#lifecycle?.closing ?? false,
        sendSessions: (client, user) => this.#hello.sendSessions(client, user),
        sendBoard: (client, user) => this.#activity.sendBoard(client, this.subagents(user)),
        scheduleSessions: () => this.#hello.scheduleSessions(),
        invalidateSkillPicker: (client) => this.#skills.invalidateSkillPicker(client),
    });
    readonly #browserThemes = new BrowserThemes(this, {
        env: this.#env,
        closing: () => this.#lifecycle?.closing ?? false,
        refreshInBackground: (to) => this.#connections.refreshInBackground(to),
        themeDefaultStillHere: () => this.#ownerSettings.themeDefaultStillHere(),
    });
    readonly #subagentModels = new SubagentModels(this, () =>
        this.#connections.refreshClients((user) => user.role === "owner"),
    );
    /** The owner's Stop all: busy chats stop, routines and webhooks wait until Resume all. */
    readonly pauseAll = new PauseAll(this, () =>
        this.#connections.refreshInBackground((user) => user.role === "owner"),
    );
    readonly #ready = Promise.withResolvers<Harness | undefined>();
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
    readonly #extensionLifecycle = new ExtensionLifecycle(this, {
        registry: () => this.#extensions.registry,
        refreshClients: () => this.#connections.refreshClients(),
        log: (line) => this.log(line),
    });
    readonly #ownerSettings = new SettingsService(this, {
        refreshClients: (to) => this.#connections.refreshClients(to),
        refreshInBackground: (to) => this.#connections.refreshInBackground(to),
        log: (line) => this.log(line),
        compactionSettings: () => this.#turns.compactionReader()(),
        invalidateCompaction: () => this.#turns.invalidateCompaction(),
    });

    readonly #views = createSessionViews(
        this,
        this.#connections,
        this.#ownerSettings,
        () => this.#lifecycle?.closing ?? false,
    );
    readonly #accessUploads = this.#views.accessUploads;
    readonly #activity = this.#views.activity;
    readonly #projections = this.#views.projections;
    readonly #hello = this.#views.hello;
    readonly #decisions = new ApprovalsSecrets(this, {
        connections: this.#connections,
        registry: () => this.#extensions.registry,
    });
    readonly #turns = new TurnCapability(this, this.#codemodeSandbox);
    readonly #extensions: ExtensionHostAdapter = new ExtensionHostAdapter(this, {
        env: this.#env,
        skills: this.#skills,
        decisions: this.#decisions,
        browserThemes: this.#browserThemes,
        ownerSettings: this.#ownerSettings,
        extensionLifecycle: this.#extensionLifecycle,
        turns: this.#turns,
        ready: this.#ready.promise,
        codemodeSandbox: this.#codemodeSandbox,
    });
    readonly #lifecycle: StartupRecovery;
    readonly #home: string;
    /** The clock durable work runs by. */
    readonly now: () => number;

    /** The home folder: its `.agents/` has skills and agent files. */
    get home(): string {
        return this.#home;
    }

    /** Why routines and webhooks wait now: the owner's Stop all; undefined while it is off. */
    get pausedAll(): string | undefined {
        return this.pauseAll.paused ? PAUSED_ALL : undefined;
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
        this.#lifecycle = new StartupRecovery(this, options, {
            connections: this.#connections,
            browserThemes: this.#browserThemes,
            env: this.#env,
            extensions: this.#extensions,
            skills: this.#skills,
            turns: this.#turns,
            views: this.#views,
            codemodeSandbox: this.#codemodeSandbox,
            ready: this.#ready,
        });
        this.secretVault = new SecretVault(options.dataDir, (line) => this.log(line));
        this.browserLogins = new BrowserLogins(this.secretVault);
        this.computer = this.#extensions.newComputer(options.computer);
        this.computerCamofox = new ComputerCamofox(
            this.computer,
            () => loadCamofoxSettings(join(this.dataDir, "camofox")),
            (message) => this.log(message),
            () => this.browsers.resetComputerCamofox(),
        );
        this.computer.beforeStop = (id) => this.computerCamofox.drain(id);
        this.desktop = new Desktop(this);
        this.terminals = new Terminals(this.computer);
        this.hostChrome = this.#browserThemes.findHostChrome();
        this.browsers = this.#browserThemes.newBrowsers(options, this.#extensions.computerEngine);
        this.camofox = new CamofoxInstall(options.dataDir);
        this.themes = this.#browserThemes.newThemes(options.dataDir);
        this.webs = this.#browserThemes.newWebs();
    }

    static open(options: NadiOpenOptions): Promise<NadiApp> {
        return StartupRecovery.open(options, () => new NadiApp(options).#lifecycle);
    }

    /** Write a line to the server log. */
    log(line: string): void {
        this.#lifecycle.log(line);
    }

    close(forceBrowserStop?: AbortSignal): Promise<void> {
        return this.#lifecycle.close(forceBrowserStop);
    }

    /** Effective Pi Durable retry settings: raw user overrides over Nadi's gradual backoff defaults. */
    retrySettings() {
        return resolveRetrySettings(this.settings);
    }

    readonly toolPolicies = new ToolPolicies(this);
    readonly capabilityRequest = new CapabilityRequest(this);
    readonly computerMaintenance = computerMaintenanceExtension(this, (id) =>
        liveHostDevelopment(this, id),
    );

    registeredTools = this.#extensions.registeredTools.bind(this.#extensions);
    testProgram = this.#turns.testProgram.bind(this.#turns);
    turnFacts = this.#turns.turnFacts.bind(this.#turns);
    isDirectOwnerModelTurn = this.#turns.isDirectOwnerModelTurn.bind(this.#turns);
    isVerifiedOwnerWork = this.#turns.isVerifiedOwnerWork.bind(this.#turns);
    authorizeFeedbackTurn = this.#turns.authorizeFeedbackTurn.bind(this.#turns);
    samskaraTurnEligibility = this.#turns.samskaraTurnEligibility.bind(this.#turns);
    hasLiveHostDevelopment = this.#turns.hasLiveHostDevelopment.bind(this.#turns);
    canRunComputerMaintenance = this.#turns.canRunComputerMaintenance.bind(this.#turns);
    hasHostDevelopmentGrant = this.#turns.hasHostDevelopmentGrant.bind(this.#turns);
    canDevelopOnHost = this.#turns.canDevelopOnHost.bind(this.#turns);
    ownerOpenedOmAnchor = this.#turns.ownerOpenedOmAnchor.bind(this.#turns);
    ownerForkAllowsTool = this.#turns.ownerForkAllowsTool.bind(this.#turns);
    isPrivateOwnerAutomationTurn = this.#turns.isPrivateOwnerAutomationTurn.bind(this.#turns);
    isPrivateWorkTurn = this.#turns.isPrivateWorkTurn.bind(this.#turns);
    compactionPolicy = this.#turns.compactionPolicy.bind(this.#turns);
    externalHistoryBotForTurn = this.#extensions.externalHistoryBotForTurn.bind(this.#extensions);
    historyCaller = this.#extensions.historyCaller.bind(this.#extensions);
    streamSettings = this.#extensions.streamSettings.bind(this.#extensions);
    readOnlyTools = this.#extensions.readOnlyTools.bind(this.#extensions);
    samskaraTurnVerified = this.#extensions.samskaraTurnVerified.bind(this.#extensions);

    envFor(id: ConversationId) {
        return this.#env.envFor(id);
    }

    hasConversationEnv(id: ConversationId) {
        return this.#env.hasConversationEnv(id);
    }

    isEvalConversation(id: ConversationId) {
        return this.#env.isEvalConversation(id);
    }

    trialEnvOptions(id: ConversationId) {
        return this.#env.trialEnvOptions(id);
    }

    onHost(id: ConversationId) {
        return this.#env.onHost(id);
    }

    claims(cwd: string) {
        return this.#env.claims(cwd);
    }

    provideEnvironment(provider: EnvironmentProvider) {
        return this.#env.provideEnvironment(provider);
    }

    envAt(cwd: string) {
        return this.#env.envAt(cwd);
    }

    // ─── Clients ────────────────────────────────────────────────────────────

    notice(...args: Parameters<ExtensionHostAdapter["notice"]>) {
        this.#extensions.notice(...args);
    }

    ownerNotice(...args: Parameters<ExtensionHostAdapter["ownerNotice"]>) {
        this.#extensions.ownerNotice(...args);
    }

    get clients(): ReadonlySet<Client> {
        return this.#connections.clients;
    }

    refreshViews() {
        return this.#connections.refreshViews();
    }

    reloadClients(file: string) {
        return this.#connections.reloadClients(file);
    }

    attach(client: Client) {
        return this.#connections.attach(client);
    }

    focus(
        user: User,
        connection: string,
        next: ConversationId | undefined,
        have: Client["have"],
        seq?: number,
    ) {
        return this.#connections.focus(user, connection, next, have, seq);
    }

    detach(client: Client) {
        return this.#connections.detach(client);
    }

    setWatch(
        user: User,
        connection: string,
        rooms: { conversationId: ConversationId; have?: Client["have"] }[],
        seq?: number,
    ) {
        return this.#connections.setWatch(user, connection, rooms, seq);
    }

    setPeeks(user: User, connection: string, ids: readonly ConversationId[], seq?: number) {
        return this.#connections.setPeeks(user, connection, ids, seq);
    }

    setVisible(user: User, tab: string, visible: boolean, groupId?: string | null, active = false) {
        return this.#connections.setVisible(user, tab, visible, groupId, active);
    }

    recentlyActive(userId: string, match: (id: ConversationId) => boolean, withinMs: number) {
        return this.#connections.recentlyActive(userId, match, withinMs);
    }

    looking(userId: string) {
        return this.#connections.looking(userId);
    }

    watching(userId: string, id: ConversationId) {
        return this.#connections.watching(userId, id);
    }

    watchingGroup(userId: string, groupId: string) {
        return this.#connections.watchingGroup(userId, groupId);
    }

    rename(user: User, name: string) {
        return this.#connections.rename(user, name);
    }

    setFace(user: User, face: PersonFace) {
        return this.#connections.setFace(user, face);
    }

    people(viewer: User) {
        return this.#connections.people(viewer);
    }

    // ─── Access ─────────────────────────────────────────────────────────────

    conversationsOf(root: ConversationId) {
        return this.#accessUploads.conversationsOf(root);
    }

    parentOf(id: ConversationId) {
        return this.#activity.parentOf(id);
    }

    rootOf(id: ConversationId) {
        return this.#activity.rootOf(id);
    }

    isDeleted(id: ConversationId) {
        return this.#accessUploads.isDeleted(id);
    }

    requireWritable(id: ConversationId, sessions?: Readonly<Record<string, SessionMeta>>) {
        return this.#accessUploads.requireWritable(id, sessions);
    }

    assertNotDeletedInTx(tx: Tx, id: ConversationId) {
        return this.#accessUploads.assertNotDeletedInTx(tx, id);
    }

    assertNotDeleted(id: ConversationId) {
        return this.#accessUploads.assertNotDeleted(id);
    }

    forkedFrom(id: ConversationId) {
        return this.#accessUploads.forkedFrom(id);
    }

    deletedSession(id: ConversationId) {
        return this.#accessUploads.deletedSession(id);
    }

    /** The underlying SQLite database handle and path (read-only stats/estimates while Harness is open). */
    sqliteDatabase(): { db: NodeSqliteDatabase; path: string } | undefined {
        return this.#lifecycle.sqliteDb;
    }

    registerUpload(id: ConversationId) {
        return this.#accessUploads.registerUpload(id);
    }

    abortUploads(ids: readonly number[]) {
        return this.#accessUploads.abortUploads(ids);
    }

    drainUploads(ids: readonly number[]) {
        return this.#accessUploads.drainUploads(ids);
    }

    canSee(user: User, id: ConversationId, options: SessionVisibility = {}) {
        return this.#accessUploads.canSee(user, id, options);
    }

    canOpen(user: User, id: ConversationId) {
        return this.#accessUploads.canOpen(user, id);
    }

    openVisibility(id: ConversationId) {
        return this.#accessUploads.openVisibility(id);
    }

    isRoutineRunReserved(id: ConversationId) {
        return this.#accessUploads.isRoutineRunReserved(id);
    }

    isOwnerPrivateSession(
        owner: User,
        id: ConversationId,
        visibility?: { reservedRoutineRun: true },
    ) {
        return this.#accessUploads.isOwnerPrivateSession(owner, id, visibility);
    }

    requireSee(user: User, id: ConversationId, options?: SessionVisibility) {
        return this.#accessUploads.requireSee(user, id, options);
    }

    requireSteer(user: User) {
        return this.#accessUploads.requireSteer(user);
    }

    requireDriver(id: ConversationId, user: User) {
        return this.#accessUploads.requireDriver(id, user);
    }

    backgroundFolder(id: ConversationId, create = false) {
        return this.#activity.backgroundFolder(id, create);
    }

    failedSubagentsOf(session: ConversationId) {
        return this.#activity.failedSubagentsOf(session);
    }

    subagents(user?: User) {
        return this.#activity.subagents(user);
    }

    setBoard(user: User, connection: string, on: boolean, seq?: number) {
        return this.#activity.setBoard(user, connection, on, seq);
    }

    room(id: ConversationId) {
        return this.#activity.room(id);
    }

    openRoom(id: ConversationId) {
        return this.#activity.openRoom(id);
    }

    releaseRoom(room: Room) {
        return this.#activity.releaseRoom(room);
    }

    modelList() {
        return this.#hello.modelList();
    }

    hello(user: User) {
        return this.#hello.hello(user);
    }

    sessionLineage(id: ConversationId, user: User) {
        return this.#projections.sessionLineage(id, user);
    }

    isEmptyRoutineHome(id: ConversationId) {
        return this.#projections.isEmptyRoutineHome(id);
    }

    sessions(user?: User) {
        return this.#hello.sessions(user);
    }

    lineageSessions(user: User) {
        return this.#hello.lineageSessions(user);
    }

    subagentChildrenOf(user: User, parent: ConversationId) {
        return this.#activity.subagentChildrenOf(user, parent);
    }

    subagentParentOf(user: User, child: ConversationId) {
        return this.#activity.subagentParentOf(user, child);
    }

    listedForLinks(user: User, id: number) {
        return this.#hello.listedForLinks(user, id);
    }

    subagentIdentity(user: User, workerName: string, record: SubagentRecord) {
        return this.#projections.subagentIdentity(user, workerName, record);
    }

    subagentModel(id: ConversationId) {
        return this.#projections.subagentModel(id);
    }

    modelIdOf(id: ConversationId) {
        return this.#activity.modelIdOf(id);
    }

    isBusy(id: ConversationId) {
        return this.#activity.isBusy(id);
    }

    runFailure(id: ConversationId) {
        return this.#activity.runFailure(id);
    }

    busyConversations() {
        return this.#activity.busyConversations();
    }

    backgroundConversations() {
        return this.#activity.backgroundConversations();
    }

    sessionMeta(id: ConversationId) {
        return this.#projections.sessionMeta(id);
    }

    workerBindings() {
        return this.#projections.workerBindings();
    }

    sessionCatalogue() {
        return this.#projections.sessionCatalogue();
    }

    mayHaveSchedules(id: ConversationId) {
        return this.#projections.mayHaveSchedules(id);
    }

    endedAt(id: ConversationId) {
        return this.#activity.endedAt(id);
    }

    noteScriptBusyChanged(id: ConversationId, _active: boolean) {
        return this.#activity.noteScriptBusyChanged(id, _active);
    }

    noteScriptRunFinished(
        id: ConversationId,
        ran: { outcome: "delivered" | "silent" } | { outcome: "failed"; reason: string },
        at: number,
    ) {
        return this.#activity.noteScriptRunFinished(id, ran, at);
    }

    conversationTitle(id: ConversationId) {
        return this.#activity.conversationTitle(id);
    }

    conversationInfo(room: Room) {
        return this.#activity.conversationInfo(room);
    }

    agentState(id: ConversationId) {
        return this.#activity.agentState(id);
    }

    conversation(id: ConversationId, onColdResume?: (tx: Tx) => void | Promise<void>) {
        return this.#activity.conversation(id, onColdResume);
    }

    cannotAllow(user: User, request: ApprovalRequest) {
        return this.#decisions.cannotAllow(user, request);
    }

    answerApproval(
        id: string,
        allow: boolean,
        user: User,
        _always = false,
        values?: unknown,
        groupCard?: { nonce?: unknown },
    ) {
        return this.#decisions.answerApproval(id, allow, user, _always, values, groupCard);
    }

    answerSecret(
        id: string,
        body: { nonce?: unknown; value?: unknown; bots?: unknown },
        user: User,
    ) {
        return this.#decisions.answerSecret(id, body, user);
    }

    setAccess(owner: User, userId: string, patch: { role?: unknown; sessions?: unknown }) {
        return this.#decisions.setAccess(owner, userId, patch);
    }

    removeUser(owner: User, userId: string) {
        return this.#decisions.removeUser(owner, userId);
    }

    setReach(access: AccessInfo | undefined) {
        return this.#decisions.setReach(access);
    }

    artifactBody(id: ConversationId, artifact: string, version: number | undefined) {
        return this.#decisions.artifactBody(id, artifact, version);
    }

    cwdOf(id: ConversationId) {
        return this.#activity.cwdOf(id);
    }

    // ─── Skills and prompts ─────────────────────────────────────────────────

    invalidateSkillPickers = this.#skills.invalidateSkillPickers.bind(this.#skills);
    invalidateSkillPickerFor = this.#skills.invalidateSkillPickerFor.bind(this.#skills);
    preloadedSkills = this.#skills.preloadedSkills.bind(this.#skills);
    resetPreloadedSkills = this.#skills.resetPreloadedSkills.bind(this.#skills);
    skills = this.#skills.skills.bind(this.#skills);
    skillFolderPlaces = this.#skills.skillFolderPlaces.bind(this.#skills);
    defaultSkillDirs = this.#skills.defaultSkillDirs.bind(this.#skills);
    computerSkillBinds = this.#skills.computerSkillBinds.bind(this.#skills);
    computerSkillsUnreadable = this.#skills.computerSkillsUnreadable.bind(this.#skills);
    skillFoldersOf = this.#skills.skillFoldersOf.bind(this.#skills);
    checkSkillFolders = this.#skills.checkSkillFolders.bind(this.#skills);
    skillSources = this.#skills.skillSources.bind(this.#skills);
    projectTrust = this.#skills.projectTrust.bind(this.#skills);
    setProjectTrust = this.#skills.setProjectTrust.bind(this.#skills);
    computerResources = this.#skills.computerResources.bind(this.#skills);
    promptSources = this.#skills.promptSources.bind(this.#skills);
    skillCatalogue = this.#skills.skillCatalogue.bind(this.#skills);
    skillCommands = this.#skills.skillCommands.bind(this.#skills);
    promptTemplates = this.#skills.promptTemplates.bind(this.#skills);

    // ─── Extensions ─────────────────────────────────────────────────────────

    hasInstalledExtension(name: string) {
        return this.#extensionLifecycle.hasInstalledExtension(name);
    }

    guardOn() {
        return this.#extensionLifecycle.guardOn();
    }

    guardStatus() {
        return this.#extensionLifecycle.guardStatus();
    }

    extensions(user: User) {
        return this.#extensionLifecycle.extensions(user);
    }

    camofoxStatus() {
        return this.#extensionLifecycle.camofoxStatus();
    }

    startCamofoxInstall() {
        return this.#extensionLifecycle.startCamofoxInstall();
    }

    removeCamofoxRuntime(user: User) {
        return this.#extensionLifecycle.removeCamofoxRuntime(user);
    }

    setCamofoxSettings(settings: BrowserSettings) {
        return this.#extensionLifecycle.setCamofoxSettings(settings);
    }

    setExtensionEnabled(user: User, file: string, enabled: boolean) {
        return this.#extensionLifecycle.setExtensionEnabled(user, file, enabled);
    }

    reloadExtension(file: string) {
        return this.#extensionLifecycle.reloadExtension(file);
    }

    // ─── Owner settings ─────────────────────────────────────────────────────

    updateSettings(user: User, body: Record<string, unknown>) {
        return this.#ownerSettings.updateSettings(user, body);
    }

    setApprovalRule(user: User, value: unknown) {
        return this.#ownerSettings.setApprovalRule(user, value);
    }

    setMainBotCompactAt(user: User, value: unknown) {
        return this.#ownerSettings.setMainBotCompactAt(user, value);
    }

    setUiPrefs(user: User, raw: unknown) {
        return this.#ownerSettings.setUiPrefs(user, raw);
    }

    limits(user: User) {
        return this.#ownerSettings.limits(user);
    }

    setLimits(user: User, body: unknown) {
        return this.#ownerSettings.setLimits(user, body);
    }

    experimentalSettings(user: User) {
        return this.#ownerSettings.experimentalSettings(user);
    }

    setSharedPromptCache(user: User, value: unknown) {
        return this.#ownerSettings.setSharedPromptCache(user, value);
    }

    setAutoApproveBotCreate(user: User, value: unknown) {
        return this.#ownerSettings.setAutoApproveBotCreate(user, value);
    }

    setThemeDefault(user: User, choice: unknown) {
        return this.#ownerSettings.setThemeDefault(user, choice);
    }

    refreshClassifierModels() {
        return this.#ownerSettings.models.refreshClassifierModels();
    }

    setFunctionModel(user: User, key: keyof FunctionModels, value: unknown) {
        return this.#ownerSettings.models.setFunctionModel(user, key, value);
    }

    localClassifierStatus(user: User) {
        return this.#ownerSettings.models.localClassifierStatus(user);
    }

    setupLocalClassifier(user: User) {
        return this.#ownerSettings.models.setupLocalClassifier(user);
    }

    removeLocalClassifier(user: User) {
        return this.#ownerSettings.models.removeLocalClassifier(user);
    }

    setTitleModel(user: User, spec: unknown) {
        return this.#ownerSettings.setTitleModel(user, spec);
    }

    setDefaultModel(user: User, choice: unknown) {
        return this.#ownerSettings.models.setDefaultModel(user, choice);
    }

    /**
     * Whether a provider's sign-in expired and needs a person to sign in again: the model menu and a session's model chip
     * mark its models, and subagents on another model are refused them (`resolveModel`). A session's own run still tries.
     */
    readonly signInNeeded = (provider: string): boolean =>
        this.providers.needsSignIn(provider) !== undefined;

    setSubagentModels(user: User, models: unknown) {
        return this.#subagentModels.setSubagentModels(user, models);
    }

    allowSubagentModel(user: User, model: unknown, allowed: unknown) {
        return this.#subagentModels.allowSubagentModel(user, model, allowed);
    }

    // ─── Browser ────────────────────────────────────────────────────────────

    browserOn() {
        return this.#browserThemes.browserOn();
    }
}
