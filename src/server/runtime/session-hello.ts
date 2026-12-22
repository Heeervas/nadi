import { homedir } from "node:os";
import { resolveModelScopeWithDiagnostics } from "@earendil-works/pi-coding-agent";
import type { ConversationId } from "@earendil-works/pi-durable";
import { REACTIONS } from "../sessions/collab.ts";
import type { User } from "./config.ts";
import type { SessionMeta } from "../storage/docs.ts";
import { type ApprovalRequest, approvalView } from "../extension-runtime/host.ts";
import type { Delegations } from "../nadi/bots/coordination/delegations.ts";
import { hasIndependentBotProvenance } from "../nadi/bots/owner.ts";
import { modelList } from "../models/providers/models.ts";
import { desktopTheme } from "./omarchy.ts";
import { nadiVersion } from "./versions.ts";
import { canSync } from "../work/files/sidebar-layout.ts";
import type { Client } from "../sessions/room.ts";
import type { SettingsService } from "./settings-service.ts";
import type { NadiApp } from "../app.ts";
import { type AccessUploads, isUnscopedOwnerUser, isReservedRoutineRun } from "./access-uploads.ts";
import {
    type SessionActivity,
    type SubagentEntry,
    subagentState,
    type SubagentState,
    failedSubagents,
} from "./session-activity.ts";
import type { SessionProjections } from "./session-projections.ts";

/** How much of a waiting call the session list carries (a tile's peek has more): enough to tell calls apart. */
const ASK_SUBJECT = 200;
const ASK_REASON = 200;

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

// A delegation-created profile session has the same bot identity as an owner-started one.
// Its request key stays private; only the owner’s Bots sidebar needs to distinguish them.
function isBotSidebarSession(meta: SessionMeta, profileId: string | undefined): boolean {
    return (meta.bot !== undefined || profileId !== undefined) && hasIndependentBotProvenance(meta);
}

/** What every session list is built from alike (`NadiApp.sessions`). */
type SessionsShared = {
    subagents: Map<string, SubagentEntry[]>;
    asksFor(user?: User): Map<string, SessionAsk>;
    reviews: ReturnType<Delegations["reviewsBySource"]>;
};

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

type SessionHelloHost = {
    activity: SessionActivity;
    access: AccessUploads;
    projections: SessionProjections;
    settings: SettingsService;
    closing: () => boolean;
};

export class SessionHello {
    readonly #app: NadiApp;
    readonly #host: SessionHelloHost;
    #scratchOrigins: ConversationId[] = [];
    #sessionsTimer: NodeJS.Timeout | undefined;

    constructor(app: NadiApp, host: SessionHelloHost) {
        this.#app = app;
        this.#host = host;
    }

    stop() {
        clearTimeout(this.#sessionsTimer);
    }

    sendSessions(client: Client, user: User) {
        this.#sendSessions(client, this.#sessionList(user, { browser: true }));
    }

    /** All signed-in models, with Pi's enabledModels scope marked for the picker. */
    async modelList() {
        // Pi settings are read from JSON; the SDK expects an array of strings.
        const configured = this.#app.settings.getEnabledModels();
        const patterns = Array.isArray(configured)
            ? configured.filter((pattern): pattern is string => typeof pattern === "string")
            : [];
        // The scope asks Pi which models are available, which reads its sign-ins: one that cannot be read leaves the
        // scope out, as in a picker without one, rather than failing `hello` and with it every tab.
        const { scopedModels } =
            patterns.length > 0
                ? await resolveModelScopeWithDiagnostics(patterns, this.#app.models).catch(() => ({
                      scopedModels: [],
                  }))
                : { scopedModels: [] };

        return modelList(this.#app.models, this.#app.signInNeeded, scopedModels);
    }

    async #helloReads(user: User) {
        const reads = [
            this.#app.modelList(),
            this.#app.guardStatus(),
            this.#host.settings.models.functionModelSettings(user),
            this.#app.folderFavorites.list(user),
            this.#app.sidebarLayout.hello(user),
            this.#app.userAttention.hello(user),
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

    /** What this person's tabs fetch after a hello, each as a stamp (`Revisions`), read before what a fetch would find. */
    async #revisions(user: User) {
        const { revisions } = this.#app;
        // Whether a Group waits for someone comes from the calls waiting, which no commit tells of.
        const waiting = this.#app.approvals.all().map((request) => request.id);
        const groups = isUnscopedOwnerUser(user)
            ? { groups: revisions.stamp("groups", "", waiting.join()) }
            : {};
        const uiState = canSync(user) ? { uiState: revisions.stamp("uiState", user.id) } : {};
        const desktop = await desktopTheme().catch(() => null);

        return { ...groups, ...uiState, themes: revisions.stamp("themes", "", desktop?.stamp) };
    }

    async hello(user: User) {
        const favoritesRevision = this.#app.folderFavorites.revision;
        const revs = await this.#revisions(user);
        const [models, guard, functionModels, favorites, sidebarLayout] =
            await this.#helloReads(user);
        // A live hello must not replace a favorites update sent while a slower read (e.g. guard) was pending.
        const folderFavorites =
            favoritesRevision === this.#app.folderFavorites.revision
                ? favorites
                : await this.#app.folderFavorites.list(user);

        return {
            user: {
                id: user.id,
                name: user.name,
                role: user.role,
                ...(user.face === undefined ? {} : { face: user.face }),
                ...(user.sessions === undefined ? {} : { sessions: user.sessions.map(Number) }),
            },
            users: this.#app.people(user),
            models,
            guard,
            server: {
                nadiVersion: nadiVersion(),
                supervised: this.#app.supervised,
                startedAt: this.#app.startedAt,
                home: homedir(),
                defaultCwd: this.#app.defaultCwd,
                extensions: this.#app.loader.extensionNames(),
                // The browser modules this person's tabs load (`extension-ui.js`), each with the tools its module
                // installs: the only ones whose calls it may describe (`nadi.toolCall`).
                ui: this.#browserModules(user),
                // The commands this person may run: viewers none, guests the ones for conversations.
                extensionCommands: this.#app.webs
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
                build: this.#app.build,
                // The newest `PROTOCOL` (`store.js`) this server speaks: from 7, updates leave unchanged instructions out.
                protocol: 7,
                // Live digest of web/, refreshed on web edits and hello so hot updates and restarts stay in sync.
                webBuild: this.#app.refreshWebBuild(),
                // Off keeps sessions in tab memory only; the browser drops its device copy.
                deviceCache:
                    (process.env.NADI_SESSION_CACHE ?? process.env.PI_POCKET_SESSION_CACHE) !==
                    "off",
                // This server's clock: peek tiles compare the browser's looks with when runs ended here.
                now: Date.now(),
                // Collaboration features: 2 adds roles, take turns, reactions, pins, notes, mentions, and push.
                collab: 2,
                reactions: REACTIONS,
                approvalRule: this.#app.config.approvalRule,
                // The model and thinking level new sessions start with, or null for the last one picked.
                defaultModel: this.#app.config.defaultModel ?? null,
                ...functionModels,
                // The theme and colors of browsers that have not chosen their own, or null for the app's own.
                themeDefault: this.#app.config.themeDefault ?? null,
                // The models Pi may start subagents on besides their session's own: the owner's to see and change.
                ...(user.role === "owner"
                    ? {
                          subagentModels: [...this.#app.config.subagentModels],
                          noidCompactAt: this.#app.nadiCompaction.compactAt,
                          uiPrefs: this.#app.config.uiPrefs ?? {},
                          pausedAll: this.#app.pauseAll.paused,
                      }
                    : {}),
                // This person's bots have the session tools (`session-tools.ts`).
                sessionTools: this.#app.sessionTools.available(user),
            },
            folderFavorites,
            ...sidebarLayout,
            // Every theme folder, for Appearance and for the look this tab uses (`theme.js`).
            themes: this.#app.themes.list(user.role === "owner"),
            revs,
        };
    }

    #browserModules(user: User) {
        const tools = new Map(
            this.#app.loader
                .list()
                .map((each) => [
                    each.file.replace(/\.ts$/, ""),
                    each.extensions.flatMap((extension) => extension.tools),
                ]),
        );

        return this.#app.webs
            .clients(user)
            .map((each) => ({ ...each, tools: tools.get(each.module) ?? [] }));
    }

    scheduleSessions(): void {
        if (this.#host.closing() || this.#sessionsTimer !== undefined) {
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

            for (const client of this.#app.clients) {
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
                    this.#host.activity.sendBoard(
                        client,
                        whole ? (board ??= this.#app.subagents()) : this.#app.subagents(user),
                    );
                }
            }

            // A Scratch started, ended, worked or finished: the chat it came from shows it, if a tab has it open.
            const origins = this.#app.scratch.origins();

            for (const origin of new Set([...origins, ...this.#scratchOrigins])) {
                void this.#app.openRoom(origin)?.then(
                    (room) => room.schedule(),
                    () => {},
                );
            }

            this.#scratchOrigins = origins;
        }, 400);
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

        for (const request of this.#app.approvals.all()) {
            if (request.hostLaunch && !includeHost) {
                continue;
            }

            // The owner sees a linked worker's card once, on its lead's row; the card still runs in the worker.
            const target =
                request.hostLaunch || (includeHost && this.#bubblesToLead(request))
                    ? (request.bubbleTo ?? request.conversationId)
                    : request.conversationId;
            const session = String(this.#app.rootOf(target));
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
        const lead = this.#app.sessionMeta(this.#app.rootOf(request.conversationId))?.linkedFrom
            ?.id;

        return lead !== undefined && Number(request.bubbleTo) === lead;
    }

    /** What every person's session list is built from alike: worked out once for all the lists of one broadcast. */
    #sessionsShared(): SessionsShared {
        const delegations = this.#app.bots.delegations;
        let reviews: SessionsShared["reviews"] | undefined;
        let ownerAsks: Map<string, SessionAsk> | undefined;
        let otherAsks: Map<string, SessionAsk> | undefined;

        return {
            subagents: this.#host.activity.subagentsBySession(),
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

        for (const client of this.#app.clients) {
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

        const rows = Object.entries(this.#app.sessionCatalogue())
            .filter(([id, meta]) => this.#listed(id, meta, user, botSidebar))
            .map(([id, meta]) => {
                const convId = Number(id) as unknown as ConversationId;
                const model = this.#app.modelIdOf(convId);
                const busy =
                    this.#app.isBusy(convId) ||
                    (isUnscopedOwnerUser(user) && this.#app.schedules.isScripting(convId));
                const here = [...(people.get(id) ?? new Map<string, string>())].map(
                    ([userId, name]) => ({ id: userId, name }),
                );
                const chat = this.#host.activity.lastChat(id);

                const endedAt = this.#app.endedAt(convId);
                const counts = countSubagents(subagents.get(id) ?? []);
                const failure =
                    this.#host.activity.failure(convId) ??
                    (isUnscopedOwnerUser(user)
                        ? this.#host.activity.scriptFailure(convId)
                        : undefined);
                const failedAgents = failedSubagents(subagents.get(id) ?? []);
                const ask = asks.get(id);
                const visible = this.#host.projections.visibleSessionMeta(id, meta, user, hydrate);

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
                    ...(browser && this.#app.attribution.wroteLast(convId)
                        ? { wroteLast: true as const }
                        : {}),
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
        const meta = this.#app.sessionCatalogue()[String(id)];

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
                this.#host.access.groupRooms.has(id) &&
                (user === undefined || this.#app.canOpen(user, Number(id) as ConversationId))
            );
        }

        return (
            !isReservedRoutineRun(meta) &&
            (user === undefined || this.#app.canSee(user, Number(id) as ConversationId))
        );
    }

    #visibleBackground(user: User | undefined, id: ConversationId) {
        if (!isUnscopedOwnerUser(user)) {
            return {};
        }

        const background = this.#host.activity.backgroundCount(id);

        return background === undefined ? {} : { background };
    }
}
