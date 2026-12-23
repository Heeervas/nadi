/**
 * Nadi's public extension API: what a module gets on the server (`Host`, `Web`, `CommandContext`), and what its
 * browser module gets in the app (`Nadi`).
 *
 * Import these types with `import type`. Node erases that import, so it has no effect when the module runs. Do not use
 * `import { type … }`: the gallery's check reads it as an import that runs.
 *
 * ```ts
 * import type { Host, Web } from "./_nadi.d.ts";
 * ```
 *
 * `@since` gives the first Pi Pocket release that has a member. `@experimental` marks a member that can change in any
 * release. A member without it is stable. The reference is in `docs/extensions/reference/`. `test/public-types.ts`
 * fails when this file and Nadi's code do not agree.
 */
import type { Context } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { Skill } from "@earendil-works/pi-coding-agent";
import type {
    ConversationId,
    DocumentReader,
    Extension,
    ModelRef,
    Tx,
} from "@earendil-works/pi-durable";
import type {
    ComponentChildren,
    ComponentType,
    Fragment,
    FunctionComponent,
    h,
    VNode,
} from "preact";
import type {
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useReducer,
    useRef,
    useState,
} from "preact/hooks";

// ─── Common ──────────────────────────────────────────────────────────────────

/**
 * A person's role in Nadi.
 * @since 0.14.0
 */
export type Role = "owner" | "guest" | "viewer";

/**
 * A person: who sent a request, ran a command, or uses a tab.
 * @since 0.14.0
 */
export interface Person {
    /**
     * The person's id.
     * @since 0.14.0
     */
    readonly id: string;
    /**
     * The person's name, as the app shows it.
     * @since 0.14.0
     */
    readonly name: string;
    /**
     * The person's role.
     * @since 0.14.0
     */
    readonly role: Role;
}

/**
 * How important a notice is.
 * @since 0.1.0
 */
export type NoticeLevel = "info" | "warning" | "error";

// ─── The module ──────────────────────────────────────────────────────────────

/**
 * A module: one `.ts` file in the drop-in folder (or `src/server/extensions/`) that default-exports a setup function.
 * @since 0.1.0
 */
export interface Module {
    /**
     * Sets up the module. Returns its extensions: one, a list, or nothing when it only adds to the app. It can be async.
     * @since 0.1.0
     */
    default(
        host: Host,
        web: Web,
    ): Extension | readonly Extension[] | void | Promise<Extension | readonly Extension[] | void>;
    /**
     * The version of the extension API that the module needs.
     * @since 0.16.0
     */
    nadiApi?: number;
    /**
     * Compatibility spelling for the required API level.
     * @since 0.14.0
     */
    pocketApi?: number;
    /**
     * Optional named export, e.g. `export const toolGroups = { "research-web": ["my_lookup"] }`.
     * Each tool must be installed by this module's default export. Nadi publishes the membership only
     * while that version is installed; it does not grant any bot access by itself.
     * @since 0.16.0
     */
    toolGroups?: Readonly<Record<string, readonly string[]>>;
    /**
     * Optional named export of tools to omit from this module's automatic plugin group.
     * Only names registered by this module are valid. Explicit picks and `toolGroups` are unchanged.
     * @since 0.16.0
     */
    toolGroupExclude?: readonly string[];
}

// ─── The host ────────────────────────────────────────────────────────────────

/**
 * What the app gives a module: the first argument of its default export. The host stays the same while modules reload.
 * It changes only when the server restarts.
 * @since 0.1.0
 */
export interface Host {
    /**
     * Nadi's data folder.
     * @since 0.1.0
     */
    readonly dataDir: string;
    /**
     * The running server's Nadi package version, not the extension API level.
     * @since 0.16.0
     */
    readonly nadiVersion: string;
    /**
     * Local metadata for an exact provider/modelId, without network or sign-in information.
     * @since 0.16.0
     */
    modelInfo(
        spec: string,
    ): { model: ModelRef; name: string; thinkingLevels: ModelThinkingLevel[] } | undefined;
    /**
     * Pi's own folder, usually `~/.pi/agent`.
     * @since 0.1.0
     */
    readonly agentDir: string;
    /**
     * The extra skill folders in Pi's settings.
     * @since 0.1.0
     */
    skillPaths(): string[];
    /**
     * Pi's skills for a session that works in `cwd`, from all the places where Pi looks.
     * @since 0.12.0
     */
    skills(cwd: string): Skill[];
    /**
     * Finds a model by `provider/modelId` (or a model id alone) that is signed in and whose sign-in works. Throws an
     * error when there is none. The error names no other models.
     * @since 0.1.0
     */
    resolveModel(spec: string): ModelRef;
    /**
     * The models that the owner lets subagents use, as `provider/modelId`. Empty by default.
     * @since 0.13.1
     */
    subagentModels(): readonly string[];
    /**
     * Why Pi cannot use a model now (not known, not signed in, or the sign-in expired), or undefined when it can. With
     * `fresh`, it asks the provider again first.
     * @since 0.13.1
     */
    modelProblem(ref: ModelRef, fresh?: boolean): Promise<string | undefined>;
    /**
     * The id of the person that Pi works for in a session now: the person whose message started its current work.
     * @since 0.3.0
     */
    requesterOf(conversationId: ConversationId): string | undefined;
    /**
     * Reports something to the server log and to the app. With `conversationId` (since 0.13.1), only that session's
     * tabs show it.
     * @since 0.1.0
     */
    notice(level: NoticeLevel, message: string, conversationId?: ConversationId): void;
    /**
     * Why Pi cannot start work in a session when nobody asked for it (a spend limit), or undefined when it can.
     * @since 0.12.0
     */
    heldBack(conversationId: ConversationId): string | undefined;
    /**
     * Calls `listener` when the owner changes a spend limit. Returns a function that stops it.
     * @since 0.12.0
     */
    onLimitsChanged(listener: () => void): () => void;
    /**
     * Sessions that a session starts and sends messages to, as Agent Teams does.
     * @since 0.14.0
     * @experimental
     */
    readonly linkedSessions: LinkedSessions;
    /**
     * Makes text from other places safe for Pi to read.
     * @since 0.14.0
     */
    readonly text: SafeText;
    /**
     * Fetches an address from outside (from Pi, a page, or a person) as `fetch` does, but refuses non-public ranges
     * and current local interface addresses. It checks literal addresses, every DNS answer, and each redirect.
     * Public addresses routed back into the network (NAT reflection or internal public ranges) are not detected.
     * A refusal throws an `Error` with a `code`: `"NADI_NOT_PUBLIC"`, `"NADI_TOO_LARGE"`, or
     * `"NADI_REDIRECTS"`.
     * @since 0.20.0
     * @experimental
     */
    fetchPublic(url: string | URL, init?: PublicFetchInit): Promise<Response>;
    /**
     * The thinking levels, lowest first, with the names that models and sessions use.
     * @since 0.14.0
     */
    readonly thinkingLevels: readonly ModelThinkingLevel[];
}

/**
 * Makes text from other places safe for Pi to read. Tell Pi in the same place that the text is data.
 * @since 0.14.0
 */
export interface SafeText {
    /**
     * The text as one line in quotes that it cannot close, cut to `max` characters, without invisible characters or
     * tags.
     * @since 0.14.0
     */
    quoted(text: string, max?: number): string;
    /**
     * The text with its lines, but with no closing tag left in it: for text between tags of your own.
     * @since 0.14.0
     */
    defang(text: string): string;
}

/**
 * What `host.fetchPublic` takes besides the address: a part of `fetch`'s own init, and its limits.
 * @since 0.20.0
 * @experimental
 */
export interface PublicFetchInit {
    /** `GET` by default. */
    method?: string;
    headers?: Record<string, string> | [string, string][] | Headers;
    /** Kept as it is, so a 307 or 308 redirect can send it again. */
    body?: string | Uint8Array;
    signal?: AbortSignal;
    /** `"follow"` (default) checks each address it goes to; `"manual"` gives the redirect; `"error"` throws on one. */
    redirect?: "follow" | "manual" | "error";
    /** Redirects to follow at most: 5 by default, 20 at most. */
    maxRedirects?: number;
    /** The body's size at most, decoded, in bytes: 10 MiB by default. A larger body errors when it is read. */
    maxBytes?: number;
    /** The whole request at most, body included, in milliseconds: 30 s by default. */
    timeoutMs?: number;
}

/**
 * Sessions that a session starts and sends messages to. Each call acts as the person that Pi works for in `source`,
 * with that person's checks. A call again with the same `key` acts once, and returns what the first call returned.
 * @since 0.14.0
 * @experimental
 */
export interface LinkedSessions {
    /**
     * Starts a session linked to `source`, in its folder, and sends it `message` as its first message. `model` is
     * `provider/modelId`; `thinking` is any level; one the model lacks becomes its nearest lower one, else its lowest.
     * @since 0.14.0
     * @experimental
     */
    start(
        source: ConversationId,
        request: {
            title?: string;
            message: string;
            model?: string;
            thinking?: string;
            speed?: "normal" | "fast";
        },
        key: string,
    ): Promise<{ session: ConversationId; address: string }>;
    /**
     * Sends `message` to the linked session at the address `to`: at its next pause (since 0.28.0; before, only with
     * `steer: true`), or with `steer: false` after its run. `answers` (since 0.28.0) says whether its final answer comes
     * back to the source by itself, which it does when the source started it; otherwise the message asks it to reply
     * when an answer is needed.
     * @since 0.14.0
     * @experimental
     */
    send(
        source: ConversationId,
        request: { to: string; message: string; steer?: boolean },
        key: string,
    ): Promise<{ answers: boolean }>;
    /**
     * The sessions linked to `source`, at any distance, that the person Pi works for there can see.
     * @since 0.14.0
     * @experimental
     */
    list(source: ConversationId): Promise<LinkedSession[]>;
}

/**
 * A linked session, as `list` gives it to the session that asks.
 * @since 0.14.0
 * @experimental
 */
export interface LinkedSession {
    /**
     * The asking session's address for it. It is never the session's id.
     * @since 0.14.0
     * @experimental
     */
    address: string;
    /**
     * Its title: only when everyone who sees the asking session also sees this one.
     * @since 0.14.0
     * @experimental
     */
    title?: string;
    /**
     * Its folder, with the same condition as `title`.
     * @since 0.14.0
     * @experimental
     */
    cwd?: string;
    /**
     * Whether Pi works in it now, with the same condition as `title`.
     * @since 0.14.0
     * @experimental
     */
    busy?: boolean;
    /**
     * Whether it is archived, with the same condition as `title`.
     * @since 0.14.0
     * @experimental
     */
    archived?: boolean;
}

/**
 * A human-facing linked session that the authenticated person can see.
 * @since 0.16.0
 */
export interface HumanLinkedSession extends LinkedSession {
    /**
     * Its id, for nadi.openConversation. Other metadata keeps LinkedSession's audience rules.
     * @since 0.16.0
     */
    conversationId: ConversationId;
}

/**
 * Linked sessions bound to the authenticated person and source of one route request.
 * @since 0.16.0
 */
export interface HumanLinkedSessions {
    /**
     * Starts once for this key, as the clicking person. Explicit thinking must be one the model takes exactly.
     * @since 0.16.0
     */
    start(
        request: { title?: string; message: string; model?: string; thinking?: ModelThinkingLevel },
        key: string,
    ): Promise<{ session: ConversationId; address: string }>;
    /**
     * Visible linked sessions, with ids for human navigation. Valid only during this request.
     * @since 0.16.0
     */
    list(): Promise<HumanLinkedSession[]>;
}

// ─── web: the module's part of the app ───────────────────────────────────────

/**
 * Who can use a route or a browser module: the owner alone, people who can steer every session, or people who can see
 * every session. People invited to one session never can.
 * @since 0.14.0
 */
export type WebAccess = "owner" | "steer" | "view";

/**
 * The HTTP methods of routes.
 * @since 0.14.0
 */
export type WebMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * A request to a route, as its handler gets it.
 * @since 0.14.0
 */
export interface WebRequest {
    /**
     * The request's method.
     * @since 0.14.0
     */
    readonly method: WebMethod;
    /**
     * The values of the path's `:name` parts, by name.
     * @since 0.14.0
     */
    readonly params: Readonly<Record<string, string>>;
    /**
     * The query string.
     * @since 0.14.0
     */
    readonly query: URLSearchParams;
    /**
     * The JSON object that the browser sent. It is empty for GET and DELETE.
     * @since 0.14.0
     */
    readonly body: Readonly<Record<string, unknown>>;
    /**
     * The person who sent the request.
     * @since 0.14.0
     */
    readonly user: Person;
    /**
     * Aborts when the browser stops waiting for the answer.
     * @since 0.14.0
     */
    readonly signal: AbortSignal;
    /**
     * Fresh committed document reads; use this request's context.
     * @since 0.16.0
     */
    readonly snapshot: DocumentReader["snapshot"];
    /**
     * Request-scoped context, cancelled on disconnect or handler return.
     * @since 0.16.0
     */
    readonly context: Context;
    /**
     * Changes the module's documents atomically. Refused for viewers and after this request ends.
     * @since 0.16.0
     */
    commit<T>(change: (tx: Tx) => T | Promise<T>): Promise<T>;
}

/**
 * A request whose named path parameter resolved to an authorized conversation.
 * @since 0.16.0
 */
export interface ConversationWebRequest extends WebRequest {
    /**
     * Authoritative source settings for this request; omitted model means none is selected.
     * @since 0.16.0
     */
    readonly conversation: {
        readonly id: ConversationId;
        readonly title: string;
        readonly cwd: string;
        readonly model?: ModelRef;
        readonly thinkingLevel: ModelThinkingLevel;
    };
    /**
     * Starts and lists linked sessions as the authenticated person, never the source's last requester.
     * @since 0.16.0
     */
    readonly linkedSessions: HumanLinkedSessions;
}

/**
 * Answers a route's requests as JSON (`undefined` as `{}`), or as bytes with `web.binary`.
 * @since 0.14.0
 */
export type WebHandler = (request: WebRequest) => unknown;

/** An owner-only raw response created by `Web.binary`. @since 0.16.0 */
export interface ExtensionBinaryResponse {
    readonly body: Uint8Array;
    readonly contentType: string;
    readonly headers: Readonly<Record<string, string>>;
}

/**
 * What a module adds to the app: the second argument of its default export. Register routes, the browser module, and
 * commands while the module loads. They go when this version of the module goes.
 * @since 0.14.0
 */
export interface Web {
    /**
     * The version of the extension API.
     * @since 0.14.0
     */
    readonly api: number;
    /**
     * The module's name: its file's name without `.ts`.
     * @since 0.14.0
     */
    readonly module: string;
    /**
     * Adds a route at `/api/x/<module>/<path>`. A part of `path` written `:name` matches any one part.
     * @since 0.14.0
     */
    route(
        method: WebMethod,
        path: string,
        handle: WebHandler,
        options?: { access?: WebAccess },
    ): void;
    /**
     * Binds the path parameter named by options.conversation to a visible source before calling the handler.
     * GET requires seeing; all other methods also require steering and the turn.
     * @since 0.16.0
     */
    conversationRoute(
        method: WebMethod,
        path: string,
        handle: (request: ConversationWebRequest) => unknown,
        options: { conversation: string; access?: WebAccess },
    ): void;
    /**
     * Sets the browser module: a `.js` file beside the module, or a folder with an `index.js`.
     * @since 0.14.0
     */
    client(entry: string, options?: { access?: WebAccess }): void;
    /**
     * Adds the command `/name` to the message box.
     * @since 0.14.0
     */
    command(name: string, command: Command): void;
    /**
     * Sends an event to the browser module: to everyone it loads for, or to the person `to`. It never throws.
     * @since 0.14.0
     */
    send(event: string, data?: unknown, options?: { to?: string }): void;
    /**
     * Send raw bytes from an owner-only route. A Node Buffer is also a Uint8Array.
     * @since 0.16.0
     */
    binary(
        body: Uint8Array,
        contentType: string,
        headers?: Record<string, string>,
    ): ExtensionBinaryResponse;
    /**
     * Makes an error for a route or command to throw. The person who asked gets `status` and `message` as they are.
     * @since 0.14.0
     */
    error(status: number, message: string): Error;
    /**
     * Runs `dispose` when this version of the module goes. It can return a promise.
     * @since 0.14.0
     */
    onDispose(dispose: () => unknown): void;
}

// ─── Commands ────────────────────────────────────────────────────────────────

/**
 * A command that people run from the message box, without asking Pi.
 * @since 0.14.0
 */
export interface Command {
    /**
     * What the command does, for the message box's suggestions.
     * @since 0.14.0
     */
    description: string;
    /**
     * A hint for the arguments, in words, such as `"[zone]"`.
     * @since 0.14.0
     */
    args?: string;
    /**
     * Who can run it: `"conversation"`, a person who can steer the session; `"global"`, the owner alone.
     * @since 0.14.0
     */
    scope: "conversation" | "global";
    /**
     * Runs the command. `args` is all the text after the name.
     * @since 0.14.0
     */
    handler(args: string, context: CommandContext): CommandResult | Promise<CommandResult>;
}

/**
 * Who ran a command and where, with the durable task that runs it.
 * @since 0.14.0
 */
export interface CommandContext {
    /**
     * The person who ran the command.
     * @since 0.14.0
     */
    readonly user: Person;
    /**
     * The session where the person ran it.
     * @since 0.14.0
     */
    readonly conversationId: ConversationId;
    /**
     * The session's folder.
     * @since 0.14.0
     */
    readonly cwd: string;
    /**
     * Aborts when a person stops the command.
     * @since 0.14.0
     */
    readonly signal: AbortSignal;
    /**
     * Reads a document: `ctx.snapshot(Doc, ctx.conversationId, ctx.context)`.
     * @since 0.14.0
     */
    readonly snapshot: DocumentReader["snapshot"];
    /**
     * The task's context, for `snapshot` and other calls to Pi Durable.
     * @since 0.14.0
     */
    readonly context: Context;
    /**
     * Changes documents in one commit, and returns what `change` returns.
     * @since 0.14.0
     */
    commit<T>(change: (tx: Tx) => T | Promise<T>): Promise<T>;
}

/**
 * What a command returns: a notice for the person who ran it, or a card of plain text in the session.
 * @since 0.14.0
 */
export type CommandResult =
    { type: "toast"; level: NoticeLevel; message: string } | { type: "card"; output: string };

// ─── nadi: the browser module's API ────────────────────────────────────────

/**
 * A browser module: the `.js` file that the app loads in the tabs of the people it is for.
 * @since 0.14.0
 */
export interface BrowserModule {
    /**
     * Sets up the browser module. A function that it returns runs when this version goes.
     * @since 0.14.0
     */
    default(nadi: Nadi): void | (() => void) | Promise<void | (() => void)>;
    /**
     * The version of the extension API that the browser module needs.
     * @since 0.16.0
     */
    nadiApi?: number;
    /**
     * Compatibility spelling for the required API level.
     * @since 0.14.0
     */
    pocketApi?: number;
}

/**
 * What a rail button, menu row, or launcher action does when a person uses it: exactly one of these.
 * @since 0.14.0
 */
export type Action =
    | { page: string; sheet?: never; run?: never }
    | { sheet: string; page?: never; run?: never }
    | { run: () => unknown; page?: never; sheet?: never };

/**
 * A button on the rail.
 * @since 0.14.0
 */
export type RailSpec = Action & {
    /**
     * The button's id in the module.
     * @since 0.14.0
     */
    id: string;
    /**
     * The button's label.
     * @since 0.14.0
     */
    title: string;
    /**
     * The name of one of the app's icons.
     * @since 0.14.0
     */
    icon?: string;
    /**
     * An icon of your own: a stroked path in a 24 × 24 box.
     * @since 0.14.0
     */
    iconPath?: string;
    /**
     * A short count or word on the button.
     * @since 0.14.0
     */
    badge?: number | string | null | false;
};

/**
 * A row in the menu's App group.
 * @since 0.14.0
 */
export type MenuSpec = Action & {
    /**
     * The row's id in the module.
     * @since 0.14.0
     */
    id: string;
    /**
     * The row's label.
     * @since 0.14.0
     */
    label: string;
    /**
     * A short hint on the right of the row.
     * @since 0.14.0
     */
    hint?: string;
};

/**
 * An action in the launcher.
 * @since 0.14.0
 */
export type LauncherSpec = Action & {
    /**
     * The action's id in the module.
     * @since 0.14.0
     */
    id: string;
    /**
     * The action's label.
     * @since 0.14.0
     */
    label: string;
    /**
     * A line under the label. By default, the module's title.
     * @since 0.14.0
     */
    detail?: string;
    /**
     * The name of one of the app's icons.
     * @since 0.14.0
     */
    icon?: string;
    /**
     * An icon of your own: a stroked path in a 24 × 24 box.
     * @since 0.14.0
     */
    iconPath?: string;
    /**
     * More words that find the action when a person types them.
     * @since 0.14.0
     */
    keywords?: string[];
};

/** Optional identifiers carried in the page URL and browser history. No content or secrets. */
type PageParams = { runId?: string; focusCase?: string | number; tab?: string };

/**
 * What the component of a page or sheet gets.
 * @since 0.14.0
 */
export interface PageProps {
    /**
     * The API of the module's version that added the page or sheet.
     * @since 0.16.0
     */
    nadi: Nadi;
    /** @deprecated Use `nadi`; this alias is supported for one transition. */
    pocket: Nadi;
    /**
     * Closes this page or sheet while it shows. Later, it closes nothing.
     * @since 0.14.0
     */
    close(): void;
    /** Safe navigation parameters passed to `openPage(id, params)`, when any. */
    params?: PageParams;
}

/**
 * What a sheet's component gets: the props that `openSheet` gave, and `nadi` and `close`.
 * @since 0.14.0
 */
export type SheetProps<P extends object = object> = P & PageProps;

/**
 * A page in the place of the session.
 * @since 0.14.0
 */
export interface PageSpec {
    /**
     * The page's id in the module.
     * @since 0.14.0
     */
    id: string;
    /**
     * The page's title.
     * @since 0.14.0
     */
    title: string;
    /**
     * What the page shows.
     * @since 0.14.0
     */
    component: ComponentType<PageProps>;
    /**
     * With `false`, Esc does not close the page.
     * @since 0.14.0
     */
    escape?: boolean;
    /**
     * With `false`, no swipe on the page goes back.
     * @since 0.14.0
     */
    swipe?: boolean;
}

/**
 * The bot a section in Edit bot → Extensions is for.
 * @since 0.16.0
 */
export interface BotSectionBot {
    id: string;
    name: string;
    /** The bot's agent file, when it has one. */
    file?: string;
    kind?: string;
    /** The main bot. */
    main: boolean;
}

/**
 * What a bot section's component gets: the bot, and `onSave`, to hand the sheet an async function that saves the
 * section's edits through the module's own routes (or `null` when nothing is left to save).
 * @since 0.16.0
 */
export interface BotSectionProps extends PageProps {
    bot: BotSectionBot;
    onSave(save: (() => Promise<unknown>) | null): void;
}

/**
 * A section of its own in Edit bot → Extensions, for the owner. The sheet's Save runs every section's save with its
 * own, keeps the sheet open if any fails, and says it saved only when all did.
 * @since 0.16.0
 */
export interface BotSectionSpec {
    /** The section's id in the module. */
    id: string;
    /** The section's head. */
    title: string;
    /** What the section shows. */
    component: ComponentType<BotSectionProps>;
}

/**
 * One tab of a Settings page of an extension.
 * @since 0.30.0
 */
export interface SettingsTab {
    /** The tab's id in the page. */
    id: string;
    /** The tab's name. */
    label: string;
    /** A short explanation, behind the page head's (i). */
    info?: string;
    /** What the tab shows. */
    component: ComponentType<PageProps>;
}

/**
 * A page of Settings itself, drawn in place beside the app's own pages, with either one component or tabs.
 * @since 0.30.0
 */
export interface SettingsPageSpec {
    /** The page's id in the module. */
    id: string;
    /** The page's name, in Settings' list and head. */
    label: string;
    /** The name of one of the app's icons. */
    icon?: string;
    /** A group of Settings, by its title. Without one, or when Settings has no such group, From extensions. */
    group?: string;
    /** A line under the page's name. */
    about?: string;
    /** A short explanation, behind the page head's (i). */
    info?: string;
    /** What the page shows. Give this or `tabs`. */
    component?: ComponentType<PageProps>;
    /** One segmented row of tabs on top of the page; the tab is kept in the route. Give this or `component`. */
    tabs?: SettingsTab[];
}

/**
 * Props given to a memory engine panel registered with `nadi.memoryPanel`.
 * @since 0.29.0
 */
export interface MemoryPanelProps extends PageProps {
    /** Whether the panel is rendered in Settings → Memory or the conversation ⋯ → Memory sheet. */
    mode: "settings" | "conversation";
    /** The conversation being inspected, or null when no conversation is open. */
    conversationId: number | null;
}

/**
 * A memory engine panel shown in Settings → Memory and the conversation ⋯ → Memory sheet.
 * When one memory engine is active it renders directly; when two or more are active the app shows tabs.
 * @since 0.29.0
 */
export interface MemoryPanelSpec {
    /** The panel's id in the module. */
    id: string;
    /** The panel's tab/sheet label. */
    label: string;
    /** Optional short description shown when a mode has no custom renderer. */
    summary?: string;
    /** Renderer for the conversation ⋯ → Memory sheet. */
    renderConversation?: ComponentType<MemoryPanelProps>;
    /** Renderer for the Settings → Memory page. */
    renderSettings?: ComponentType<MemoryPanelProps>;
}

/**
 * Props given to a chat's or bot's cards registered with `nadi.sessionCards`.
 * @since 0.31.0
 * @experimental
 */
export type SessionCardsProps = PageProps &
    (
        | {
              /** The chat whose Session shelf shows the cards. */
              conversationId: number;
              botId?: undefined;
          }
        | {
              /** Null when rendered inside a bot's Home shelf. */
              conversationId: null;
              /** The bot whose Home shelf shows the cards. */
              botId: string;
          }
    );

/**
 * A chat's cards, drawn in its Session shelf's Cards tab (for the owner). The first module's to add one shows.
 * @since 0.31.0
 * @experimental
 */
export interface SessionCardsSpec {
    /** Its id in the module. */
    id: string;
    /** What it is called. */
    label: string;
    /** What the Cards tab shows. */
    component: ComponentType<SessionCardsProps>;
}

/**
 * A sheet, as the app's own sheets.
 * @since 0.14.0
 */
export interface SheetSpec<P extends object = object> {
    /**
     * The sheet's id in the module.
     * @since 0.14.0
     */
    id: string;
    /**
     * The sheet's title.
     * @since 0.14.0
     */
    title: string;
    /**
     * What the sheet shows.
     * @since 0.14.0
     */
    component: ComponentType<SheetProps<P>>;
    /**
     * With `true`, the sheet is wider.
     * @since 0.14.0
     */
    wide?: boolean;
}

/**
 * How a group of tool calls counts a call: "messaged 2 sessions".
 * @since 0.14.0
 */
export interface CallSummary {
    /**
     * The verb: `"messaged"`.
     * @since 0.14.0
     */
    verb: string;
    /**
     * The noun that the calls count: `"session"`.
     * @since 0.14.0
     */
    noun?: string;
    /**
     * The argument whose values the calls count by: `"to"`.
     * @since 0.14.0
     */
    by?: string;
}

/**
 * A code fence renderer for one or more languages.
 * @since 0.28.0
 * @experimental
 */
export interface FenceSpec {
    /** The registration's id in the module. */
    id: string;
    /** Code fence languages that this component draws. Matching ignores case. */
    langs: string[];
    /** What the app renders for matching code fences. */
    component: ComponentType<FenceProps>;
}

/**
 * Sets an inline or display math renderer.
 * @since 0.28.0
 * @experimental
 */
export interface MathInlineSpec {
    /** The registration's id in the module. */
    id: string;
    /** Mounts math into a code element, with its source and whether it is display math. */
    mount(element: HTMLElement, source: string, display: boolean): void;
}

/**
 * How the calls of one of the module's tools show in transcripts and peek tiles. Each function gets a copy of the
 * call's arguments.
 * @since 0.14.0
 */
export interface ToolCallSpec<A = Record<string, unknown>> {
    /**
     * The tool's name, as Pi calls it. It must be a tool of the module's own extensions.
     * @since 0.14.0
     */
    tool: string;
    /**
     * The name of one of the app's icons, for peek tiles.
     * @since 0.14.0
     */
    icon?: string;
    /**
     * An icon of your own, for peek tiles: a stroked path in a 24 × 24 box.
     * @since 0.14.0
     */
    iconPath?: string;
    /**
     * The words of the call's line: `"start session"`.
     * @since 0.14.0
     */
    label: (args: A) => string;
    /**
     * What the call acts on.
     * @since 0.14.0
     */
    subject?: (args: A) => string;
    /**
     * How a group of calls counts this call.
     * @since 0.14.0
     */
    summary?: (args: A) => CallSummary;
}

/**
 * A card drawn under a call of one of the module's tools, outside the folded group of calls.
 * @since 0.30.0
 * @experimental
 */
export interface ToolCardSpec<A = Record<string, unknown>> {
    /**
     * The tool's name, as Pi calls it. It must be a tool of the module's own extensions.
     * @since 0.30.0
     */
    tool: string;
    /**
     * Draws the card for a call that ended well, from copies of its arguments and result; null draws none.
     * @since 0.30.0
     */
    render: (props: ToolCardProps<A>) => ComponentChildren;
}

/**
 * What a tool card's `render` gets.
 * @since 0.30.0
 * @experimental
 */
export interface ToolCardProps<A = Record<string, unknown>> {
    /**
     * The tool's name.
     * @since 0.30.0
     */
    tool: string;
    /**
     * The call: its id and arguments.
     * @since 0.30.0
     */
    call: { id: string; args: A };
    /**
     * The call's result: its text and the tool's details.
     * @since 0.30.0
     */
    result: { text: string; details?: unknown };
    /**
     * The conversation the transcript shows.
     * @since 0.30.0
     */
    conversationId: number;
}

/**
 * What `rail`, `menu`, `launcher`, `page`, `sheet`, `fence`, and `mathInline` return.
 * @since 0.14.0
 */
export interface Added<S> {
    /**
     * Changes some of its fields.
     * @since 0.14.0
     */
    update(patch: Partial<S>): void;
    /**
     * Removes it.
     * @since 0.14.0
     */
    remove(): void;
}

/**
 * The props of `nadi.Icon`.
 * @since 0.14.0
 */
export interface IconProps {
    /**
     * The name of one of the app's icons.
     * @since 0.14.0
     */
    name?: string;
    /**
     * An icon of your own: a stroked path in a 24 × 24 box.
     * @since 0.14.0
     */
    path?: string;
    /**
     * Its width and height, in pixels.
     * @since 0.14.0
     */
    size?: number;
}

/**
 * The props of `nadi.Loader` and `nadi.Spinner`.
 * @since 0.14.0
 */
export interface LoaderProps {
    /**
     * What is loading, in words.
     * @since 0.14.0
     */
    label?: string;
}

/**
 * The props of `nadi.Markdown`.
 * @since 0.14.0
 */
export interface MarkdownProps {
    /**
     * The Markdown to show.
     * @since 0.14.0
     */
    text: string;
}

/**
 * The props of a `nadi.fence` component.
 * @since 0.28.0
 * @experimental
 */
export interface FenceProps {
    /** The code text from the fence. */
    source: string;
    /** The language label from the fence. */
    lang: string;
    /** Whether the Markdown is still streaming. */
    streaming: boolean;
}

/**
 * One choice in `nadi.ChipSet`.
 * @since 0.16.0
 */
export interface ChipSetItem {
    /**
     * What `onChange` names it by.
     * @since 0.16.0
     */
    key: string;
    /**
     * Its words; the key when missing.
     * @since 0.16.0
     */
    label?: string;
    /**
     * Whether it is picked.
     * @since 0.16.0
     */
    on: boolean;
    /**
     * `"warn"` to draw attention; `"dim"` for one that cannot work here, which All leaves out.
     * @since 0.16.0
     */
    tone?: "warn" | "dim";
    /**
     * A short word after the label.
     * @since 0.16.0
     */
    note?: string;
    /**
     * More on hover.
     * @since 0.16.0
     */
    title?: string;
    /**
     * With `true`, nobody can change it, All and None included.
     * @since 0.16.0
     */
    disabled?: boolean;
}

/**
 * The props of `nadi.ChipSet`.
 * @since 0.16.0
 */
export interface ChipSetProps {
    /**
     * The set's name, shown above it.
     * @since 0.16.0
     */
    title: string;
    /**
     * A short explanation behind an (i) button.
     * @since 0.16.0
     */
    info?: ComponentChildren;
    /**
     * The choices.
     * @since 0.16.0
     */
    items: ChipSetItem[];
    /**
     * Runs with the keys a person turned on or off together.
     * @since 0.16.0
     */
    onChange: (keys: string[], on: boolean) => void;
    /**
     * With `true`, the whole set is read-only.
     * @since 0.16.0
     */
    disabled?: boolean;
    /**
     * Shows a filter from this many choices (12).
     * @since 0.16.0
     */
    filterAt?: number;
    /**
     * What to show when there are no choices.
     * @since 0.16.0
     */
    empty?: ComponentChildren;
}

/**
 * The props of `nadi.InfoTip`.
 * @since 0.16.0
 */
export interface InfoTipProps {
    /**
     * What it explains: its button is "About <label>".
     * @since 0.16.0
     */
    label: string;
    /**
     * The explanation.
     * @since 0.16.0
     */
    children: ComponentChildren;
}

/**
 * The props of `nadi.SwitchLine`.
 * @since 0.16.0
 */
export interface SwitchLineProps {
    /**
     * The visible label on the left of the switch.
     * @since 0.16.0
     */
    label: string;
    /**
     * Optional short explanation behind an `(i)` `InfoTip`.
     * @since 0.16.0
     */
    info?: ComponentChildren;
    /**
     * Whether the switch is on.
     * @since 0.16.0
     */
    on: boolean;
    /**
     * Runs with the next boolean value when toggled.
     * @since 0.16.0
     */
    onChange: (on: boolean) => void;
    /**
     * Whether the switch is disabled.
     * @since 0.16.0
     */
    disabled?: boolean;
}

/**
 * The props of `nadi.ChipPick`.
 * @since 0.16.0
 */
export interface ChipPickProps {
    /**
     * The chip label.
     * @since 0.16.0
     */
    label: string;
    /**
     * Optional `data-key` attribute.
     * @since 0.16.0
     */
    dataKey?: string;
    /**
     * Whether the chip is selected.
     * @since 0.16.0
     */
    on: boolean;
    /**
     * Runs with the next boolean value when toggled.
     * @since 0.16.0
     */
    onToggle: (on: boolean) => void;
    /**
     * Whether the chip is disabled.
     * @since 0.16.0
     */
    disabled?: boolean;
    /**
     * Optional hover title.
     * @since 0.16.0
     */
    title?: string;
    /**
     * Optional semantic tone (`"warn"` or `"dim"`).
     * @since 0.16.0
     */
    tone?: "warn" | "dim";
    /**
     * Optional trailing inline content.
     * @since 0.16.0
     */
    children?: ComponentChildren;
}

/**
 * One tab item for `nadi.Tabs`.
 * @since 0.16.0
 */
export interface TabItem {
    /**
     * Stable tab identifier.
     * @since 0.16.0
     */
    id: string;
    /**
     * Visible tab label.
     * @since 0.16.0
     */
    label: string;
    /**
     * Optional numeric badge shown next to the label.
     * @since 0.16.0
     */
    count?: number;
}

/**
 * The props of `nadi.Tabs`.
 * @since 0.16.0
 */
export interface TabsProps {
    /**
     * Accessible name for the tab list.
     * @since 0.16.0
     */
    label: string;
    /**
     * Prefix used for tab and panel ids (`tabPanelId(prefix)`).
     * @since 0.16.0
     */
    prefix: string;
    /**
     * Ordered tabs to render.
     * @since 0.16.0
     */
    tabs: readonly TabItem[];
    /**
     * Currently active tab id.
     * @since 0.16.0
     */
    current: string;
    /**
     * Called with the selected tab id.
     * @since 0.16.0
     */
    onPick: (id: string) => void;
}

/**
 * The props of `nadi.SubSheet`.
 * @since 0.16.0
 */
export interface SubSheetProps {
    /**
     * Dialog title shown in the header.
     * @since 0.16.0
     */
    title: string;
    /**
     * Optional monospace subtitle under the title.
     * @since 0.16.0
     */
    subtitle?: string;
    /**
     * Wider desktop popup variant.
     * @since 0.16.0
     */
    wide?: boolean;
    /**
     * Optional extra CSS class on the dialog element.
     * @since 0.16.0
     */
    sheetClass?: string;
    /**
     * Optional toolbar rendered between the header and body.
     * @since 0.16.0
     */
    toolbar?: ComponentChildren;
    /**
     * Optional trailing header actions before Close.
     * @since 0.16.0
     */
    headActions?: ComponentChildren;
    /**
     * Optional sticky footer rendered below the scrollable body.
     * @since 0.16.0
     */
    footer?: ComponentChildren;
    /**
     * Optional element ref to focus on open (desktop).
     * @since 0.16.0
     */
    focusRef?: { current: HTMLElement | null };
    /**
     * Optional element ref to restore focus to on close.
     * @since 0.16.0
     */
    returnFocusTo?: { current: HTMLElement | null };
    /**
     * Called when the user closes the stacked dialog.
     * @since 0.16.0
     */
    onClose: () => void;
    /**
     * Scrollable dialog body.
     * @since 0.16.0
     */
    children?: ComponentChildren;
}

/**
 * The props of `nadi.PromptActions`.
 * @since 0.16.0
 */
export interface PromptActionsProps {
    /**
     * Optional surface filter (for example `"memory"`) matching prompt frontmatter `surface`/`surfaces`.
     * @since 0.16.0
     */
    surface?: string;
    /**
     * Optional template variables interpolated into `${key:-default}` placeholders.
     * @since 0.16.0
     */
    vars?: Record<string, string | number | undefined>;
    /**
     * Optional fallback target bot slug or name when a prompt omits `bot` frontmatter.
     * @since 0.16.0
     */
    defaultBot?: string;
    /**
     * Dialog heading (defaults to `"Prompts"`).
     * @since 0.16.0
     */
    title?: string;
    /**
     * Called when the picker closes or launches a session draft.
     * @since 0.16.0
     */
    onClose: () => void;
}

/**
 * The props of `nadi.Switch`.
 * @since 0.14.0
 */
export interface SwitchProps {
    /**
     * Whether it is on.
     * @since 0.14.0
     */
    on: boolean;
    /**
     * Its name, for screen readers.
     * @since 0.14.0
     */
    label: string;
    /**
     * Runs when a person turns it.
     * @since 0.14.0
     */
    onChange: () => void;
    /**
     * Whether it cannot be turned now.
     * @since 0.14.0
     */
    disabled?: boolean;
}

/** The API object passed as the first argument to a browser module. */
export interface Nadi {
    /**
     * The version of the extension API.
     * @since 0.14.0
     */
    readonly version: number;
    /**
     * The connected server's package version, if the server advertises it.
     * @since 0.16.0
     */
    readonly nadiVersion: string | undefined;
    /**
     * The module's name.
     * @since 0.14.0
     */
    readonly module: string;
    /**
     * The module's title.
     * @since 0.14.0
     */
    readonly title: string;
    /**
     * The app's Preact `h`.
     * @since 0.14.0
     */
    readonly h: typeof h;
    /**
     * The app's htm, bound to its Preact.
     * @since 0.14.0
     */
    html(strings: TemplateStringsArray, ...values: unknown[]): VNode | VNode[];
    /**
     * The app's Preact `Fragment`.
     * @since 0.14.0
     */
    readonly Fragment: typeof Fragment;
    /**
     * Preact's `useState`.
     * @since 0.14.0
     */
    readonly useState: typeof useState;
    /**
     * Preact's `useEffect`.
     * @since 0.14.0
     */
    readonly useEffect: typeof useEffect;
    /**
     * Preact's `useLayoutEffect`.
     * @since 0.14.0
     */
    readonly useLayoutEffect: typeof useLayoutEffect;
    /**
     * Preact's `useRef`.
     * @since 0.14.0
     */
    readonly useRef: typeof useRef;
    /**
     * Preact's `useMemo`.
     * @since 0.14.0
     */
    readonly useMemo: typeof useMemo;
    /**
     * Preact's `useCallback`.
     * @since 0.14.0
     */
    readonly useCallback: typeof useCallback;
    /**
     * Preact's `useReducer`.
     * @since 0.14.0
     */
    readonly useReducer: typeof useReducer;
    /**
     * One of the app's icons, or an icon of your own.
     * @since 0.14.0
     */
    readonly Icon: FunctionComponent<IconProps>;
    /**
     * The app's spinner.
     * @since 0.14.0
     */
    readonly Spinner: FunctionComponent<LoaderProps>;
    /**
     * The app's spinner with a line of text.
     * @since 0.14.0
     */
    readonly Loader: FunctionComponent<LoaderProps>;
    /**
     * Markdown, cleaned as the app cleans Pi's replies.
     * @since 0.14.0
     */
    readonly Markdown: FunctionComponent<MarkdownProps>;
    /**
     * The app's on and off switch.
     * @since 0.14.0
     */
    readonly Switch: FunctionComponent<SwitchProps>;
    /**
     * One on/off row with its label on the left, optional `(i)` `InfoTip`, and switch on the right.
     * @since 0.16.0
     */
    readonly SwitchLine: FunctionComponent<SwitchLineProps>;
    /**
     * One selectable pill chip with `aria-pressed` and check mark when picked.
     * @since 0.16.0
     */
    readonly ChipPick: FunctionComponent<ChipPickProps>;
    /**
     * A set of choices as chips, with a count, All and None, and a filter when it is long.
     * @since 0.16.0
     */
    readonly ChipSet: FunctionComponent<ChipSetProps>;
    /**
     * An (i) button that shows a short explanation on hover or tap.
     * @since 0.16.0
     */
    readonly InfoTip: FunctionComponent<InfoTipProps>;
    /**
     * Accessible sheet tabs with arrow-key navigation.
     * @since 0.16.0
     */
    readonly Tabs: FunctionComponent<TabsProps>;
    /**
     * Returns the panel id paired with `nadi.Tabs` for a given prefix.
     * @since 0.16.0
     */
    tabPanelId(prefix: string): string;
    /**
     * A stacked dialog rendered above an open sheet or Settings.
     * @since 0.16.0
     */
    readonly SubSheet: FunctionComponent<SubSheetProps>;
    /**
     * Owner-only predefined-prompt picker that opens a fresh session and prefills the composer draft.
     * @since 0.16.0
     */
    readonly PromptActions: FunctionComponent<PromptActionsProps>;
    /**
     * The person who uses this tab, or null before sign-in.
     * @since 0.14.0
     */
    me(): Person | null;
    /**
     * The id of the session that this tab shows, a number as in its address (`/s/12`), or null.
     * @since 0.14.0
     */
    conversationId(): number | null;
    /**
     * Opens a conversation through normal navigation. The server still checks access.
     * @since 0.16.0
     */
    openConversation(id: number | string): void;
    /**
     * Opens a conversation with `text` added to its own message box, after any draft there, for the person to send or
     * not. Text that would run as a command (`/`, `!`) goes in quoted. Never sends. Throws for an invalid id or for
     * text that is empty or longer than 4,000 characters.
     * @since 0.32.0
     * @experimental
     */
    prefillComposer(id: number | string, text: string): void;
    /**
     * Opens an artifact's viewer: its conversation, its id and, optionally, a version (else the latest). The server
     * still checks access. Returns false, opening nothing, for a reference that is not valid.
     * @since 0.30.0
     */
    openArtifact(target: { conversationId: number; id: string; version?: number }): boolean;
    /**
     * Calls one of the module's routes: a GET without `body`, a POST with it.
     * @since 0.14.0
     */
    api<T = unknown>(
        path: string,
        body?: object,
        options?: { method?: WebMethod; signal?: AbortSignal },
    ): Promise<T>;
    /**
     * Listens for an event that the module sends. Returns a function that stops it.
     * @since 0.14.0
     */
    on<T = unknown>(event: string, run: (data: T) => void): () => void;
    /**
     * Shows a notice, as the app's own.
     * @since 0.14.0
     */
    notify(level: NoticeLevel, message: string): void;
    /**
     * Adds a button on the rail.
     * @since 0.14.0
     */
    rail(spec: RailSpec): Added<RailSpec>;
    /**
     * Adds a row in the menu.
     * @since 0.14.0
     */
    menu(spec: MenuSpec): Added<MenuSpec>;
    /**
     * Adds an action in the launcher.
     * @since 0.14.0
     */
    launcher(spec: LauncherSpec): Added<LauncherSpec>;
    /**
     * Adds a page.
     * @since 0.14.0
     */
    page(spec: PageSpec): Added<PageSpec>;
    /**
     * Adds a sheet.
     * @since 0.14.0
     */
    sheet<P extends object = object>(spec: SheetSpec<P>): Added<SheetSpec<P>>;
    /**
     * Adds a section to Edit bot → Extensions, for the owner.
     * @since 0.16.0
     */
    botSection(spec: BotSectionSpec): Added<BotSectionSpec>;
    /**
     * Adds a page to Settings, drawn in place, with an optional row of tabs.
     * @since 0.30.0
     */
    settingsPage(spec: SettingsPageSpec): Added<SettingsPageSpec>;
    /**
     * Registers a memory engine panel shown in Settings → Memory and the conversation ⋯ → Memory sheet.
     * @since 0.29.0
     */
    memoryPanel(spec: MemoryPanelSpec): Added<MemoryPanelSpec>;
    /**
     * Draws a chat's cards in its Session shelf's Cards tab.
     * @since 0.31.0
     * @experimental
     */
    sessionCards(spec: SessionCardsSpec): Added<SessionCardsSpec>;
    /**
     * Draws matching code fences with a Preact component.
     * @since 0.28.0
     * @experimental
     */
    fence(spec: FenceSpec): Added<FenceSpec>;
    /**
     * Sets the inline and display math renderer.
     * @since 0.28.0
     * @experimental
     */
    mathInline(spec: MathInlineSpec): Added<MathInlineSpec>;
    /**
     * Sets how the calls of one of the module's tools show.
     * @since 0.14.0
     */
    toolCall<A = Record<string, unknown>>(spec: ToolCallSpec<A>): { remove(): void };
    /**
     * Draws a card under each call of one of the module's tools, outside the folded group of calls.
     * @since 0.30.0
     * @experimental
     */
    toolCard<A = Record<string, unknown>>(spec: ToolCardSpec<A>): { remove(): void };
    /**
     * Opens one of the module's pages, optionally with safe navigation parameters (`params`).
     * @since 0.14.0
     */
    openPage(id: string, params?: PageParams): void;
    /**
     * Closes the module's page that shows.
     * @since 0.14.0
     */
    closePage(): void;
    /**
     * Opens one of the module's sheets. Its component gets `props`.
     * @since 0.14.0
     */
    openSheet(id: string, props?: object): void;
    /**
     * Closes the module's sheet that shows.
     * @since 0.14.0
     */
    closeSheet(): void;
    /**
     * Loads a stylesheet from the browser module's folder.
     * @since 0.14.0
     */
    style(path: string): void;
    /**
     * Runs `dispose` when this version of the browser module goes.
     * @since 0.14.0
     */
    onDispose(dispose: () => void): void;
}
