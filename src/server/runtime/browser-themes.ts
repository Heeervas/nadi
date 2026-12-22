import { createHash } from "node:crypto";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { Browsers } from "../browser.ts";
import type { BrowserState, HttpAuth } from "../browser/backend.ts";
import { BrowserEngines, type BrowserPersistence } from "../browser/engine.ts";
import { browserMode, hasComputerEngine, hostProfileKey } from "../browser/host-profile.ts";
import { APP_ROOT, type User } from "./config.ts";
import { BrowserDoc } from "../storage/docs.ts";
import { describe } from "./errors.ts";
import { ExtensionWebs, mayUse } from "../extension-runtime/extension-web.ts";
import type { NadiHost, WebAccess } from "../extension-runtime/host.ts";
import { CAMOFOX_FILE } from "../extensions/camofox/installer/install.ts";
import { CamofoxBackend } from "../extensions/camofox/backend.ts";
import { loadSettings as loadCamofoxSettings } from "../extensions/camofox/runtime.ts";
import type { LimitKey } from "./limits.ts";
import { workerNativeAccess } from "../nadi/context/samskara-context.ts";
import { Chromium } from "../browser/cdp.ts";
import { COMPUTER_HOME, onComputer } from "../nadi/computer/computer.ts";
import { workerMemoryGate } from "../nadi/bots/coordination/worker-context.ts";
import { connectHostChrome, windowsPowerShell } from "../nadi/computer/access/host-chrome.ts";
import { Themes } from "../themes.ts";
import type { NadiApp, OpenOptions } from "../app.ts";
import type { ConversationEnv } from "./conversation-env.ts";

const context = BACKGROUND_CONTEXT;

const BROWSER_EXTENSION = "pocket-browser";

export function browserEvent(conversationId: ConversationId, state: BrowserState) {
    return { conversationId: Number(conversationId), ...state };
}

type BrowserHost = {
    env: ConversationEnv;
    closing: () => boolean;
    refreshInBackground: (to: (user: User) => boolean) => void;
    themeDefaultStillHere: () => Promise<void>;
};

export class BrowserThemes {
    readonly #app: NadiApp;
    readonly #host: BrowserHost;

    #websTimer: NodeJS.Timeout | undefined;
    /** Whose tabs the next `hello` for browser modules goes to: those who may use any of these. */
    readonly #websFor = new Set<WebAccess>();
    /** Whether everyone's tabs must hear `hello` again, for a change to the modules' commands. */
    #websAll = false;

    constructor(app: NadiApp, host: BrowserHost) {
        this.#app = app;
        this.#host = host;
    }

    cancelWebRefresh(): void {
        clearTimeout(this.#websTimer);
    }

    newWebs() {
        return new ExtensionWebs({
            browserEngineChanged: (engine) => this.#app.browsers.setEngine(engine),
            changed: (access) => this.#websChanged(access),
            deliver: (part, access, event, data, to) => {
                for (const client of this.#app.clients) {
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
            log: (line) => this.#app.log(line),
            // Something about a module only the owner can mend: their tabs, as what it says can name the server's folders.
            warn: (message) => this.#app.ownerNotice("warning", message),
        });
    }

    newBrowsers(
        options: OpenOptions,
        engine: { binary: string; hostArgs: readonly string[] },
    ): BrowserEngines {
        const mode = browserMode();
        const hostBrowser =
            mode === "host" ||
            (mode !== "computer" &&
                this.#app.hostChrome === undefined &&
                !hasComputerEngine(engine.binary, engine.hostArgs));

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
                this.#app.hostChrome === undefined
                    ? {
                          claims: (id) => this.#onComputer(id),
                          launch: async () =>
                              Chromium.over(
                                  await this.#app.computer.connectBrowser(),
                                  "the computer's browser",
                              ),
                          ...this.#computerBrowserUse(),
                          downloadPath: `${COMPUTER_HOME}/shared/downloads`,
                          signIns: true,
                          downloadFiles: () => this.#app.computer.env(COMPUTER_HOME),
                          tabs: true,
                      }
                    : {
                          claims: (id) => this.#onComputer(id),
                          launch: async () =>
                              Chromium.over(
                                  connectHostChrome(this.#app.hostChrome!),
                                  "Chrome",
                                  false,
                              ),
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
            computer: this.#app.computerCamofox,
            workspace: (id) => this.#app.cwdOf(id as unknown as ConversationId),
            profile: (id) => {
                const bot = this.#app.bots.of(id as unknown as ConversationId);
                const settings = loadCamofoxSettings(join(this.#app.dataDir, "camofox"));

                return bot && settings.isolateBots.includes(bot.id)
                    ? `bot-${createHash("sha256").update(bot.id).digest("hex")}`
                    : "computer";
            },
        });

        return {
            engine,
            eligible: (id: number) => this.#computerBotBrowser(id),
            enabled: () => this.#app.loader?.enabled(CAMOFOX_FILE) === true,
            available: () => this.#app.computer.camofoxAvailable,
            prepare: () => this.#app.computer.resolveCamofoxImage(),
            reset: () => engine.reset(),
        };
    }

    #browserPersistence(): BrowserPersistence {
        return {
            log: (line) => this.#app.log(line),
            load: async (id) =>
                (await this.#app.harness.snapshot(
                    BrowserDoc,
                    id as unknown as ConversationId,
                    context,
                )) ?? undefined,
            save: (id, saved) => {
                void this.#app.harness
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
                        this.#app.log(`browser page not saved: ${describe(error)}`),
                    );
            },
        };
    }

    newThemes(dataDir: string) {
        return new Themes({
            builtIn: join(APP_ROOT, "web", "themes"),
            dataDir,
            notify: (message) => this.#app.ownerNotice("warning", message),
            // Everyone's tabs: a theme anyone may have chosen changed, or one came or went.
            changed: () => {
                const lists = {
                    owner: this.#app.themes.list(true),
                    others: this.#app.themes.list(false),
                };

                for (const client of this.#app.clients) {
                    client.send(
                        "themes",
                        client.user.role === "owner" ? lists.owner : lists.others,
                    );
                }

                void this.#host.themeDefaultStillHere();
            },
            log: (line) => this.#app.log(line),
        });
    }

    /**
     * Browser modules came, went, or changed: the tabs of the people they are for hear which to load, once for changes
     * that come together.
     */
    #websChanged(access: readonly WebAccess[] | "all"): void {
        if (this.#host.closing() || this.#app.clients.size === 0) {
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
            this.#host.refreshInBackground(
                (user) => all || changed.some((each) => mayUse(user, each)),
            );
        }, 50);
    }

    /** whether a conversation's browser is the bots' one: a bot's, or a session's on the shared computer. */
    #onComputer(id: number): boolean {
        const conversation = id as unknown as ConversationId;

        const cwd = this.#app.cwdOf(conversation);

        return (
            this.#app.bots.of(conversation) !== undefined ||
            onComputer(cwd) ||
            this.#host.env.placement(conversation, cwd) === "computer"
        );
    }

    #computerBotBrowser(id: number): boolean {
        const conversation = id as unknown as ConversationId;

        return (
            this.#app.bots.of(conversation)?.kind === "computer" &&
            !this.#app.hasConversationEnv(conversation) &&
            onComputer(this.#app.cwdOf(conversation))
        );
    }

    /** Ordinary or shared Host sessions keep their own isolated pages. The owner uses this profile via bot panels. */
    #hostBotBrowser(id: number): string | undefined {
        const conversation = id as unknown as ConversationId;
        const bot = this.#app.bots.of(conversation);

        return bot?.kind === "host" && this.#app.onHost(conversation)
            ? hostProfileKey(bot.id)
            : undefined;
    }

    /** The browser is on while its extension module is: the owner turns both off together in Extensions. */
    browserOn(): boolean {
        return this.#app.loader.extensionNames().includes(BROWSER_EXTENSION);
    }

    builtInServices(codemodeSandbox: CodemodeSandbox) {
        return {
            titles: this.#app.titles,
            schedules: this.#app.schedules,
            goals: this.#app.goals,
            background: this.#app.background,
            ...this.#extensionComputerAccess(),
            sessionTools: this.#app.sessionTools,
            watches: this.#app.watches,
            repoWatches: this.#app.repoWatches,
            memory: workerMemoryGate(this.#app.memory, (id) =>
                workerNativeAccess(this.#app, id, context),
            ),
            gallery: this.#app.gallery,
            sessionCleanup: this.#app.sessionCleanup,
            computerApps: {
                appsSnapshot: (options?: { fresh?: boolean }) =>
                    this.#app.computer.appsSnapshot(options),
                restartApp: (port: number) => this.#app.computer.restartApp(port),
                startApps: () => this.#app.computer.startApps(),
            },
            mcp: this.#app.mcp,
            codemodeSandbox,
            toolCheck: this.#app.toolPolicies.check.bind(this.#app.toolPolicies),
            inspectToolSearch: this.#app.toolPolicies.inspectToolSearch.bind(
                this.#app.toolPolicies,
            ),
            inspectTurnTools: this.#app.toolPolicies.inspectTurnTools.bind(this.#app.toolPolicies),
            recheckToolEffect: this.#app.toolPolicies.atEffect.bind(this.#app.toolPolicies),
            limit: (key: LimitKey) => this.#app.config.limit(key),
        };
    }

    #extensionComputerAccess(): Pick<
        NadiHost,
        "browsers" | "useComputerTool" | "computerSharedFolder"
    > {
        return {
            browsers: this.#app.browsers,
            computerSharedFolder: () => this.#app.computer.sharedFolderReady(),
            useComputerTool: (work) => this.#app.computer.use("a Codemode tool call", work),
        };
    }

    #computerBrowserUse() {
        return {
            hold: () => this.#app.computer.hold(),
            use: <T>(work: () => Promise<T>) => this.#app.computer.use("the shared browser", work),
        };
    }

    findHostChrome() {
        if (browserMode() !== "chrome") {
            return undefined;
        }

        const shell = windowsPowerShell();

        if (shell === undefined) {
            this.#app.log(
                "NADI_BROWSER_MODE=chrome needs Windows (from WSL): bots use the shared computer's browser.",
            );
        }

        return shell;
    }

    // A browser page's address, title, and loading go to the tabs watching its conversation, as they change.
    subscribe(signIn: (id: ConversationId, auth: HttpAuth) => void) {
        return this.#app.browsers.subscribe((id, state) => {
            const conversationId = id as unknown as ConversationId;

            if (state.auth !== undefined && !state.auth.failed) {
                signIn(conversationId, state.auth);
            }

            void this.#app.openRoom(conversationId)?.then(
                (room) => {
                    for (const client of room.clients) {
                        client.send("browser", browserEvent(conversationId, state));
                    }
                },
                () => {},
            );
        });
    }
}
