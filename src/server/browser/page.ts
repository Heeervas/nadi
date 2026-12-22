/**
 * One conversation's page in the built-in browser: its events, screencast frames, console, and navigation, and what Pi
 * and people do to it.
 */
import {
    BrowserError,
    type BrowserState,
    type BrowserTab,
    type Frame,
    type HttpLogin,
    type LogEntry,
    type PageDownload,
    type Purchase,
    type Saved,
    type SnapshotOptions,
    type Target,
} from "./backend.ts";
import type { Connection, Json } from "./cdp.ts";
import { KEYS, keyEvents, parseKeys } from "./keys.ts";
import {
    DESCRIBE_FUNCTION,
    FILE_INPUT_SCRIPT,
    LOCATE_SCRIPT,
    PURCHASE_SCRIPT,
    KEPT_VALUE_SCRIPT,
    SELECT_ALL_SCRIPT,
    SELECT_OPTION_SCRIPT,
    snapshotScript,
} from "./page-scripts.ts";
import { limitRow } from "../runtime/limits.ts";
import { detectCodeRow, focusCodeBeforeSubmit, typeCode } from "./code-fields.ts";
import { clamp, presetOf, type Viewport } from "./viewport.ts";
import { cutWhole } from "../sessions/records/cut.ts";
import { FETCH_SIGN_IN, PageSignIn } from "./http-auth.ts";
import { keptValueNote, type KeptValue } from "./observation.ts";
import { withoutUserinfo } from "./urls.ts";

const MAX_LOGS = 300;
/** Frame numbers, for every page: a page opened again goes on from where the last one was. */
let frameCount = 0;
/** At most one screencast frame per this many milliseconds. */
const FRAME_GAP_MS = 40;
/** Frames stop this long after the last viewer asked for one. */
const WATCH_MS = 15_000;
const FRAME_WAIT_MS = 25_000;
/**
 * Across sites, a navigation moves the page to a new process, and for a moment Chromium refuses commands without running
 * them. These ones are sent again then, for up to `SWAP_WAIT_MS` (the last try still gets the command's own timeout):
 * reloading, stopping, and starting the Browser panel's frames act on whatever document is there (a start refused then
 * left the panel without frames until it asked again). Others are not: a script, a selection, or a place to click meant
 * for the old document must not act on the new one, and a navigation sent again could overtake a newer one.
 */
const RETRY_WHILE_SWAPPING = new Set(["Page.reload", "Page.stopLoading", "Page.startScreencast"]);
const SWAP_WAIT_MS = 3000;

/**
 * The longest side of a screenshot's image, in pixels. Models refuse larger images once a conversation holds many of
 * them, and that refusal breaks every turn after it; they shrink anything past about 1600 pixels themselves anyway.
 */
export const SHOT_MAX = 2000;

/** The scale that brings an image of `width` × `height` pixels within `SHOT_MAX`. */
const fit = (width: number, height: number) => Math.min(1, SHOT_MAX / Math.max(width, height, 1));

/** A console argument as text: strings as they are, other values as DevTools would show them in one line. */
function formatArg(arg: Json): string {
    if (arg === undefined || arg === null) {
        return "";
    }

    if (arg.type === "string") {
        return String(arg.value);
    }

    if (arg.type === "undefined") {
        return "undefined";
    }

    if (arg.unserializableValue !== undefined) {
        return String(arg.unserializableValue);
    }

    if (Object.hasOwn(arg, "value")) {
        return JSON.stringify(arg.value);
    }

    const preview = arg.preview;

    if (preview !== undefined && Array.isArray(preview.properties)) {
        const items = preview.properties.map((property: Json) =>
            preview.subtype === "array" ? property.value : `${property.name}: ${property.value}`,
        );
        const body = `${items.join(", ")}${preview.overflow ? ", …" : ""}`;

        return preview.subtype === "array"
            ? `[${body}]`
            : `${arg.className && arg.className !== "Object" ? `${arg.className} ` : ""}{${body}}`;
    }

    return String(arg.description ?? arg.className ?? arg.type);
}

export const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** What the browser says when the document being read was replaced, and how often and how long a purchase check reads the new one. */
const DOCUMENT_GONE = /navigated or closed|context was destroyed|Cannot find context/;
const DOCUMENT_GONE_TRIES = 5;
const DOCUMENT_GONE_WAIT_MS = 200;

/** What a click or typing found, unless it is a disabled control: Pi hears that, not that it worked (rakazo b2983880a). */
function enabled<T extends { label: string; disabled?: boolean }>(found: T): T {
    if (found.disabled === true) {
        throw new BrowserError(
            `${found.label} is disabled, so nothing happened. Pick another control from a new snapshot.`,
            { rejected: true },
        );
    }

    return found;
}

function aborted(signal: AbortSignal | undefined): void {
    if (signal?.aborted) {
        throw new BrowserError("Stopped.");
    }
}

/** A page script's result, or its exception as an error. */
function evaluated(response: Json, rejected = false): Json {
    if (response.exceptionDetails !== undefined) {
        const details = response.exceptionDetails;
        const message =
            details.exception?.description ??
            details.exception?.value ??
            details.text ??
            "The script failed";

        throw new BrowserError(String(message).split("\n    at ")[0] ?? "The script failed", {
            rejected,
        });
    }

    return response.result?.value;
}

export interface BrowserTimings {
    /** Pause before concluding a click or keypress did not start a navigation. */
    settleMs?: number;
    /** Pause after a load event for initial client fetches. */
    navigateMs?: number;
    /** Poll interval for `waitFor({ selector | text })`. */
    waitForPollMs?: number;
}

const DEFAULT_SETTLE_MS = 150;
const DEFAULT_NAVIGATE_MS = 300;
const DEFAULT_WAIT_FOR_POLL_MS = 200;

/** One conversation's page. Everything it knows comes from the browser's events; nothing here is stored. */
export class BrowserPage implements BrowserTab {
    readonly hostDownloadPath: string | undefined;
    readonly conversationId: number;
    readonly #connection: Connection;
    readonly #session: string;
    readonly #target: string;
    readonly #context: string;
    readonly #shared: boolean;
    readonly #settleMs: number;
    readonly #navigateMs: number;
    readonly #waitForPollMs: number;
    readonly #baseAgent: string;
    readonly #ownAgent: boolean;
    readonly #native: boolean;
    readonly #changed: () => void;
    readonly #saved: (saved: Saved) => void;
    #frameId = "";
    #url = "about:blank";
    #title = "";
    #loading = false;
    #starts = 0;
    #stops = 0;
    #lastSettled = true;
    readonly #stopWaiters = new Set<() => void>();
    #viewport: Viewport;
    #canGoBack = false;
    #canGoForward = false;
    #logs: LogEntry[] = [];
    #logSeq = 0;
    #dialogSeq = 0;
    #downloads: PageDownload[] = [];
    #downloadSeq = 0;
    readonly #downloadWaiters = new Set<() => void>();
    #errors = 0;
    #crashed = false;
    #closed = false;
    #frame: Frame | undefined;
    readonly #frameWaiters = new Set<() => void>();
    #watchers = 0;
    #watchedAt = 0;
    #casting = false;
    #castTimer: NodeJS.Timeout | undefined;
    #historyTimer: NodeJS.Timeout | undefined;
    #saveTimer: NodeJS.Timeout | undefined;
    /** Last time Pi or a person used this page; idle pages close. */
    usedAt = Date.now();
    /** the last download Pi's calls told of (`downloadSeq`): the ones after it are the next call's to tell. */
    downloadsTold = 0;
    readonly #popups = new Map<string, NodeJS.Timeout>();
    /** Tabs already sent here or closed, until the browser says they are gone: their later updates change nothing. */
    readonly #handled = new Set<string>();
    readonly #signIn: PageSignIn | undefined;
    /** The top document's loader: which navigation the page on screen came from. */
    #loaderId = "";

    constructor(options: {
        conversationId: number;
        connection: Connection;
        session: string;
        target: string;
        context: string;
        userAgent: string;
        /** `userAgent` is the browser's own, so a desktop page needs no override (one would empty its client hints). */
        ownAgent?: boolean;
        /**
         * a tab in a window people see (the computer's desktop browser): at desktop size it is the window's own,
         * as a size set here would leave the page cut off or shrunk in that window.
         */
        native?: boolean;
        viewport: Viewport;
        changed: () => void;
        saved: (saved: Saved) => void;
        /**
         * the page is a window in a browser context other conversations' windows share (the shared computer's
         * one browser, logins and all), so only windows it opened itself are its popups.
         */
        shared?: boolean;
        /** Its pages answer HTTP sign-ins from the Browser panel (Nadi's own browser, the computer's). */
        httpAuth?: boolean;
        hostDownloadPath?: string;
        timings?: BrowserTimings;
    }) {
        this.conversationId = options.conversationId;
        this.#connection = options.connection;
        this.#session = options.session;
        this.#target = options.target;
        this.#context = options.context;
        this.#shared = options.shared === true;
        this.#settleMs = options.timings?.settleMs ?? DEFAULT_SETTLE_MS;
        this.#navigateMs = options.timings?.navigateMs ?? DEFAULT_NAVIGATE_MS;
        this.#waitForPollMs = options.timings?.waitForPollMs ?? DEFAULT_WAIT_FOR_POLL_MS;
        this.hostDownloadPath = options.hostDownloadPath;
        this.#baseAgent = options.userAgent;
        this.#ownAgent = options.ownAgent === true;
        this.#native = options.native === true;
        this.#viewport = options.viewport;
        this.#changed = options.changed;
        this.#saved = options.saved;
        this.#signIn = options.httpAuth
            ? new PageSignIn({
                  send: (method, params) => this.#send(method, params),
                  mainFrame: () => this.#frameId,
                  changed: () => this.#changed(),
              })
            : undefined;
        this.#connection.listen(this.#session, (method, params) => this.#event(method, params));
    }

    get targetId(): string {
        return this.#target;
    }

    /** whether the page is a window in a shared browser context (closed by itself, not with its context). */
    get shared(): boolean {
        return this.#shared;
    }

    get contextId(): string {
        return this.#context;
    }

    get closed(): boolean {
        return this.#closed || this.#connection.closed;
    }

    get url(): string {
        return this.#url;
    }

    get title(): string {
        return this.#title;
    }

    get viewport(): Viewport {
        return { ...this.#viewport };
    }
    get lastSettled(): boolean {
        return this.#lastSettled;
    }

    /** Send a command to the page; a reload or stop again while a navigation swaps its document (`RETRY_WHILE_SWAPPING`). */
    async #send(
        method: string,
        params: Record<string, unknown> = {},
        timeoutMs?: number,
    ): Promise<Json> {
        const started = Date.now();

        for (;;) {
            if (this.#closed) {
                throw new BrowserError("This page is closed.");
            }

            try {
                return await this.#connection.send(method, params, this.#session, timeoutMs);
            } catch (error) {
                if (
                    !(error instanceof BrowserError) ||
                    error.message !== "Not attached to an active page" ||
                    !RETRY_WHILE_SWAPPING.has(method) ||
                    Date.now() - started > SWAP_WAIT_MS
                ) {
                    throw error;
                }

                await wait(25);
            }
        }
    }

    async init(): Promise<void> {
        await Promise.all([
            this.#send("Page.enable"),
            this.#send("Runtime.enable"),
            this.#send("Log.enable"),
            // Without it the page still works: sites that ask for a sign-in show their refusal.
            ...(this.#signIn === undefined
                ? []
                : [this.#send("Fetch.enable", FETCH_SIGN_IN).catch(() => {})]),
        ]);
        const tree = await this.#send("Page.getFrameTree");

        this.#frameId = String(tree.frameTree?.frame?.id ?? "");
        await this.#applyViewport();
    }

    state(available: boolean): BrowserState {
        return {
            available,
            open: !this.closed,
            url: this.#url,
            title: this.#title,
            loading: this.#loading,
            viewport: { ...this.#viewport },
            ...(presetOf(this.#viewport) === undefined ? {} : { preset: presetOf(this.#viewport) }),
            canGoBack: this.#canGoBack,
            canGoForward: this.#canGoForward,
            errors: this.#errors,
            logs: this.#logSeq,
            ...(this.#crashed ? { problem: "The page crashed. Reload it." } : {}),
            ...(this.#signIn?.auth === undefined ? {} : { auth: this.#signIn.auth }),
        };
    }

    // ─── Events ─────────────────────────────────────────────────────────────

    #event(method: string, params: Json): void {
        if (method.startsWith("Fetch.")) {
            this.#signIn?.event(method, params);

            return;
        }

        switch (method) {
            case "Page.downloadWillBegin":
                this.#beginDownload(params);

                return;
            case "Page.downloadProgress":
                this.downloadEvent(params);

                return;

            case "Page.frameNavigated": {
                const frame = params.frame;

                if (frame === undefined || frame.parentId !== undefined) {
                    return;
                }

                this.#frameId = frame.id;
                this.#loaderId = String(frame.loaderId ?? "");
                // A page that failed to load shows Chromium's error page; the address is still the one asked for.
                this.#url = withoutUserinfo(
                    String(frame.unreachableUrl ?? `${frame.url}${frame.urlFragment ?? ""}`),
                );
                this.#errors = 0;
                this.#crashed = false;
                this.#signIn?.navigated(String(frame.url));
                this.#log("nav", this.#url);
                this.#navigated();

                return;
            }

            case "Page.navigatedWithinDocument":
                if (params.frameId !== this.#frameId) {
                    return;
                }

                this.#url = withoutUserinfo(String(params.url));
                this.#navigated();

                return;
            case "Page.frameStartedLoading":
                if (params.frameId !== this.#frameId) {
                    return;
                }

                this.#starts++;

                if (this.#loading) {
                    return;
                }

                this.#loading = true;
                this.#changed();

                return;
            case "Page.frameStoppedLoading":
                if (params.frameId !== this.#frameId) {
                    return;
                }

                this.#loading = false;
                this.#stops++;

                for (const wake of this.#stopWaiters) {
                    wake();
                }

                this.#stopWaiters.clear();
                this.#changed();

                return;

            case "Page.javascriptDialogOpening": {
                // Nobody can answer a dialog in a headless page, and it would stop the page: accept it, and say so.
                this.#log("dialog", `${params.type}: ${params.message}`);
                void this.#send("Page.handleJavaScriptDialog", {
                    accept: true,
                    ...(params.type === "prompt"
                        ? { promptText: String(params.defaultPrompt ?? "") }
                        : {}),
                }).catch(() => {});

                return;
            }

            case "Page.screencastFrame":
                this.#onFrame(params);

                return;

            case "Runtime.consoleAPICalled": {
                const level =
                    params.type === "warning"
                        ? "warn"
                        : params.type === "assert"
                          ? "error"
                          : String(params.type);

                if (level === "clear") {
                    return;
                }

                const frame = params.stackTrace?.callFrames?.[0];

                this.#log(
                    level,
                    (params.args ?? []).map(formatArg).join(" "),
                    frame === undefined ? undefined : `${frame.url}:${frame.lineNumber + 1}`,
                );

                return;
            }

            case "Runtime.exceptionThrown": {
                const details = params.exceptionDetails ?? {};
                const text =
                    String(
                        details.exception?.description ?? details.text ?? "Uncaught error",
                    ).split("\n    at ")[0] ?? "";

                this.#log(
                    "error",
                    text.startsWith("Uncaught") ? text : `Uncaught ${text}`,
                    details.url ? `${details.url}:${(details.lineNumber ?? 0) + 1}` : undefined,
                );

                return;
            }

            case "Log.entryAdded": {
                const entry = params.entry ?? {};

                // The browser asks every site for an icon by itself; most dev servers have none. Not the page's error.
                if (
                    entry.source === "network" &&
                    /\/favicon\.ico([?#]|$)/.test(String(entry.url ?? ""))
                ) {
                    return;
                }

                const level =
                    entry.level === "warning"
                        ? "warn"
                        : entry.level === "verbose"
                          ? "debug"
                          : String(entry.level ?? "info");

                this.#log(
                    level,
                    String(entry.text ?? ""),
                    entry.url ? String(entry.url) : undefined,
                );

                return;
            }

            case "Inspector.targetCrashed":
                this.#crashed = true;
                this.#loading = false;
                this.#changed();

                return;
        }
    }

    /** The browser's own events about this page's target, and popups it opened. */
    targetEvent(method: string, info: Json): void {
        if (info?.targetId === this.#target) {
            if (method === "Target.targetInfoChanged") {
                const title = String(info.title ?? "");
                // Until a page has a title, Chromium reports its address as one.
                const next =
                    title === info.url || title === this.#url.replace(/^https?:\/\//, "")
                        ? ""
                        : title;

                if (next !== this.#title) {
                    this.#title = next;
                    this.#changed();
                }
            }

            return;
        }

        const id = String(info?.targetId);

        // The browser says only which tab is gone.
        if (method === "Target.targetDestroyed") {
            clearTimeout(this.#popups.get(id));
            this.#popups.delete(id);
            this.#handled.delete(id);

            return;
        }

        if (info?.type !== "page" || info.browserContextId !== this.#context) {
            return;
        }

        // Pages the browser prerenders on a site's hint are its guesses, not tabs; and only this page's tabs come here.
        // In a shared context another conversation's new window has no opener either: only this page's own count.
        if (
            (info.subtype ?? "") !== "" ||
            (info.openerId !== undefined && info.openerId !== this.#target) ||
            (this.#shared && info.openerId !== this.#target) ||
            this.#handled.has(id)
        ) {
            return;
        }

        // One page per conversation: a popup or new tab opens here instead, once it has an address.
        const url = String(info.url ?? "");

        if (method === "Target.targetCreated" || method === "Target.targetInfoChanged") {
            if (!this.#popups.has(id)) {
                const timer = setTimeout(() => this.#closePopup(id), 5000);

                timer.unref();
                this.#popups.set(id, timer);
            }

            if (url !== "" && url !== "about:blank") {
                this.#closePopup(id);
                // Opened from here, the address would skip the browser's own rules (a web page may not open a file): only
                // web addresses follow, and files from a page that is a file itself.
                const web =
                    /^https?:/i.test(url) || (/^file:/i.test(url) && /^file:/i.test(this.#url));

                if (web) {
                    void this.navigate(url, { wait: false }).catch(() => {});
                } else {
                    this.#log("warn", `A new tab for ${url} was not opened.`);
                }
            }
        }
    }

    #closePopup(targetId: string): void {
        clearTimeout(this.#popups.get(targetId));
        this.#popups.delete(targetId);
        this.#handled.add(targetId);
        void this.#connection.send("Target.closeTarget", { targetId }).catch(() => {});
    }

    #log(level: string, text: string, source?: string): void {
        const entry: LogEntry = {
            seq: ++this.#logSeq,
            at: Date.now(),
            level,
            text: text.length > 2000 ? `${cutWhole(text, 1999)}…` : text,
            ...(source === undefined || source === "" ? {} : { source }),
        };

        this.#logs.push(entry);

        if (this.#logs.length > MAX_LOGS) {
            this.#logs.splice(0, this.#logs.length - MAX_LOGS);
        }

        if (level === "error") {
            this.#errors++;
        } else if (level === "dialog") {
            this.#dialogSeq = entry.seq;
        }

        this.#changed();
    }

    #navigated(): void {
        this.#changed();
        clearTimeout(this.#historyTimer);
        this.#historyTimer = setTimeout(() => void this.#refreshHistory(), 50);
        this.#historyTimer.unref();
        clearTimeout(this.#saveTimer);
        this.#saveTimer = setTimeout(() => this.#save(), 1000);
        this.#saveTimer.unref();
    }

    #save(): void {
        if (this.#closed) {
            return;
        }

        const url = this.#url;

        this.#saved({
            ...(url === "about:blank" || url.startsWith("chrome-error:") ? {} : { url }),
            viewport: { ...this.#viewport },
        });
    }

    async #refreshHistory(): Promise<void> {
        try {
            const history = await this.#send("Page.getNavigationHistory");
            const back = history.currentIndex > 0;
            const forward = history.currentIndex < history.entries.length - 1;
            const entry = history.entries[history.currentIndex];
            // A page without a title has its address as one.
            const title =
                entry === undefined || entry.title === entry.url ? "" : String(entry.title ?? "");

            if (
                back !== this.#canGoBack ||
                forward !== this.#canGoForward ||
                title !== this.#title
            ) {
                this.#canGoBack = back;
                this.#canGoForward = forward;
                this.#title = title;
                this.#changed();
            }
        } catch {
            // Closed meanwhile.
        }
    }

    // ─── Frames for the Browser panel ─────────────────────────────────────

    #onFrame(params: Json): void {
        const meta = params.metadata ?? {};

        this.#frame = {
            seq: ++frameCount,
            data: Buffer.from(String(params.data ?? ""), "base64"),
            width: Math.round(meta.deviceWidth ?? this.#viewport.width),
            height: Math.round(meta.deviceHeight ?? this.#viewport.height),
        };

        for (const wake of this.#frameWaiters) {
            wake();
        }

        this.#frameWaiters.clear();
        // The next frame comes after this one is acknowledged: acknowledging a little later caps the frame rate.
        const timer = setTimeout(() => {
            if (this.#casting) {
                void this.#send("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(
                    () => {},
                );
            }
        }, FRAME_GAP_MS);

        timer.unref();
    }

    async #startCast(): Promise<void> {
        if (this.#casting || this.closed) {
            return;
        }

        this.#casting = true;
        const scale = Math.min(this.#viewport.scale, 2);

        try {
            await this.#send("Page.startScreencast", {
                format: "jpeg",
                quality: 65,
                maxWidth: Math.round(this.#viewport.width * scale),
                maxHeight: Math.round(this.#viewport.height * scale),
            });
        } catch {
            this.#casting = false;

            return;
        }

        clearInterval(this.#castTimer);
        this.#castTimer = setInterval(() => {
            if (this.#watchers === 0 && Date.now() - this.#watchedAt > WATCH_MS) {
                void this.#stopCast();
            }
        }, 5000);
        this.#castTimer.unref();
    }

    async #stopCast(): Promise<void> {
        clearInterval(this.#castTimer);
        this.#castTimer = undefined;

        if (!this.#casting) {
            return;
        }

        this.#casting = false;
        await this.#send("Page.stopScreencast").catch(() => {});
    }

    get watched(): boolean {
        return this.#watchers > 0 || Date.now() - this.#watchedAt <= WATCH_MS;
    }

    /** The newest frame after `after`, waiting for one up to 25 seconds; undefined if none came. */
    async frame(after: number, signal?: AbortSignal): Promise<Frame | undefined> {
        // A number from before a restart: this tab has none of these frames.
        if (after > frameCount) {
            after = 0;
        }

        this.#watchedAt = Date.now();
        this.usedAt = Date.now();
        this.#watchers++;

        try {
            await this.#startCast();

            if (this.#frame !== undefined && this.#frame.seq > after) {
                return this.#frame;
            }

            if (this.closed) {
                return undefined;
            }

            await new Promise<void>((done) => {
                const finish = () => {
                    clearTimeout(timer);
                    signal?.removeEventListener("abort", finish);
                    this.#frameWaiters.delete(finish);
                    done();
                };

                const timer = setTimeout(finish, FRAME_WAIT_MS);

                signal?.addEventListener("abort", finish, { once: true });
                this.#frameWaiters.add(finish);
            });

            return this.#frame !== undefined && this.#frame.seq > after ? this.#frame : undefined;
        } finally {
            this.#watchers--;
            this.#watchedAt = Date.now();
        }
    }

    /**
     * Taps, drags, scrolls, and keys from the Browser panel, in order: `click`, `mouse` (down, up, or move), `wheel`, `key`,
     * and `text`, at CSS pixels of the viewport. They come from browsers, so each is checked as it is read.
     */
    async input(events: readonly unknown[]): Promise<void> {
        this.usedAt = Date.now();
        const { width, height } = this.#viewport;
        const point = (raw: Record<string, unknown>) => ({
            x: clamp(Number(raw.x) || 0, 0, width),
            y: clamp(Number(raw.y) || 0, 0, height),
        });
        const button = (raw: unknown) => (raw === "right" || raw === "middle" ? raw : "left");

        for (const item of events) {
            if (typeof item !== "object" || item === null) {
                continue;
            }

            const event = item as Record<string, unknown>;

            switch (event.type) {
                case "click":
                    await this.#click(
                        point(event),
                        button(event.button),
                        clamp(Number(event.count) || 1, 1, 3),
                    );
                    break;

                case "mouse": {
                    const at = point(event);
                    const pressed = button(event.button);
                    const type =
                        event.action === "down"
                            ? "mousePressed"
                            : event.action === "up"
                              ? "mouseReleased"
                              : "mouseMoved";
                    const count = clamp(Number(event.count) || 1, 1, 3);

                    await this.#send("Input.dispatchMouseEvent", {
                        type,
                        ...at,
                        button: type === "mouseMoved" && event.pressed !== true ? "none" : pressed,
                        buttons: event.pressed === true || type === "mousePressed" ? 1 : 0,
                        clickCount: type === "mouseMoved" ? 0 : count,
                    });
                    break;
                }

                case "wheel":
                    await this.#send("Input.dispatchMouseEvent", {
                        type: "mouseWheel",
                        ...point(event),
                        deltaX: clamp(Number(event.dx) || 0, -5000, 5000),
                        deltaY: clamp(Number(event.dy) || 0, -5000, 5000),
                    });
                    break;

                case "key": {
                    const key = String(event.key ?? "");

                    if (
                        key === "" ||
                        key === "Unidentified" ||
                        key === "Dead" ||
                        key === "Process"
                    ) {
                        break;
                    }

                    if (key.length !== 1 && KEYS[key] === undefined) {
                        break;
                    }

                    await this.#key(key, clamp(Number(event.modifiers) || 0, 0, 15));
                    break;
                }

                case "text": {
                    const text = String(event.text ?? "").slice(0, 10_000);

                    if (text !== "") {
                        await this.#send("Input.insertText", { text });
                    }

                    break;
                }
            }
        }
    }

    async #click(at: { x: number; y: number }, button: string, count: number): Promise<void> {
        await this.#send("Input.dispatchMouseEvent", { type: "mouseMoved", ...at, button: "none" });

        for (let index = 1; index <= count; index++) {
            await this.#send("Input.dispatchMouseEvent", {
                type: "mousePressed",
                ...at,
                button,
                buttons: 1,
                clickCount: index,
            });
            await this.#send("Input.dispatchMouseEvent", {
                type: "mouseReleased",
                ...at,
                button,
                buttons: 0,
                clickCount: index,
            });
        }
    }

    async #key(key: string, modifiers: number): Promise<void> {
        const { down, up } = keyEvents(key, modifiers);

        await this.#send("Input.dispatchKeyEvent", down);
        await this.#send("Input.dispatchKeyEvent", up);
    }

    // ─── Navigation ───────────────────────────────────────────────────────────

    #mark(): { starts: number; stops: number } {
        this.#lastSettled = true;

        return { starts: this.#starts, stops: this.#stops };
    }

    async #settle(
        mark: { starts: number; stops: number },
        timeoutMs: number,
        signal?: AbortSignal,
        started = false,
    ): Promise<boolean> {
        if (!started) {
            await wait(this.#settleMs);

            if (this.#starts === mark.starts) {
                return true;
            }
        }

        if (this.#stops > mark.stops && !this.#loading) {
            return true;
        }

        return new Promise((done) => {
            const finish = (ok: boolean) => {
                clearTimeout(timer);
                signal?.removeEventListener("abort", stop);
                this.#stopWaiters.delete(wake);
                this.#lastSettled = ok;
                done(ok);
            };

            const wake = () => finish(true);
            const stop = () => finish(false);
            const timer = setTimeout(stop, timeoutMs);

            signal?.addEventListener("abort", stop, { once: true });
            this.#stopWaiters.add(wake);
        });
    }

    /**
     * Open an address. With `wait`, until it has loaded (or `timeoutMs` passed); without, only as long as it takes to
     * hear whether it failed at once (nothing answers there), at most a few seconds. The result says how it went.
     */
    async navigate(
        url: string,
        options: { wait?: boolean; timeoutMs?: number; signal?: AbortSignal } = {},
    ): Promise<{ error?: string; status?: number; slow?: boolean; download?: boolean }> {
        this.usedAt = Date.now();
        const mark = this.#mark();
        const downloads = this.#downloadSeq;
        const budget = options.wait === false ? 3000 : (options.timeoutMs ?? 30_000);
        // The browser answers once the page starts to arrive: a server that never responds keeps it waiting, while the
        // navigation goes on.
        const answer = this.#send("Page.navigate", { url }, 120_000);

        answer.catch(() => {});
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise<undefined>((done) => {
            timer = setTimeout(() => done(undefined), budget);
        });
        const result = await Promise.race([answer, late]).finally(() => clearTimeout(timer));

        if (result === undefined) {
            return options.wait === false ? {} : { slow: true };
        }

        // The address is a file: the browser downloads it and the page stays. Its download begins a moment later.
        if (result.isDownload === true) {
            const until = Date.now() + 5000;

            while (this.#downloadSeq === downloads && Date.now() < until && !this.#closed) {
                await this.downloadChange(until - Date.now(), options.signal);
                aborted(options.signal);
            }

            return { download: true };
        }

        if (result.errorText) {
            return { error: String(result.errorText) };
        }

        if (options.wait === false || result.loaderId === undefined) {
            return {};
        }

        const loaded = await this.#settle(mark, options.timeoutMs ?? 30_000, options.signal, true);

        aborted(options.signal);
        // Apps fetch their data after the load event; give them a moment.
        await wait(this.#navigateMs);
        const status = await this.#send("Runtime.evaluate", {
            expression: `performance.getEntriesByType("navigation")[0]?.responseStatus ?? 0`,
            returnByValue: true,
        }).then(evaluated, () => 0);

        return {
            ...(typeof status === "number" && status > 0 ? { status } : {}),
            ...(loaded ? {} : { slow: true }),
        };
    }

    async go(
        delta: -1 | 1,
        options: { wait?: boolean; signal?: AbortSignal } = {},
    ): Promise<boolean> {
        this.usedAt = Date.now();
        const history = await this.#send("Page.getNavigationHistory");
        const entry = history.entries?.[history.currentIndex + delta];

        if (entry === undefined) {
            return false;
        }

        const mark = this.#mark();

        await this.#send("Page.navigateToHistoryEntry", { entryId: entry.id });

        if (options.wait !== false) {
            await this.#settle(mark, 30_000, options.signal);
        }

        return true;
    }

    async reload(options: { wait?: boolean; signal?: AbortSignal } = {}): Promise<void> {
        this.usedAt = Date.now();
        this.#crashed = false;
        const mark = this.#mark();

        await this.#send("Page.reload", { ignoreCache: false });

        if (options.wait !== false) {
            await this.#settle(mark, 30_000, options.signal, true);
        }
    }

    async stop(): Promise<void> {
        await this.#send("Page.stopLoading");
    }

    async authenticate(login: HttpLogin | undefined): Promise<boolean> {
        this.usedAt = Date.now();
        const url = this.#signIn?.answer(login);

        if (url === undefined) {
            return false;
        }

        // Load the refused address again: only this load's own answer says whether the site took the sign-in.
        const mark = this.#mark();
        const sent = await this.#send("Page.navigate", { url }, 60_000);

        if (sent.errorText || sent.loaderId === undefined) {
            return false;
        }

        await this.#settle(mark, 30_000, undefined, true);
        const status = await this.#send("Runtime.evaluate", {
            expression: `performance.getEntriesByType("navigation")[0]?.responseStatus ?? 0`,
            returnByValue: true,
        }).then(evaluated, () => 0);

        return (
            this.#loaderId === sent.loaderId &&
            this.#signIn?.auth === undefined &&
            typeof status === "number" &&
            status > 0 &&
            status !== 401
        );
    }

    async #applyViewport(): Promise<void> {
        const viewport = this.#viewport;
        const agent = viewport.mobile
            ? `Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${/Chrome\/([\d.]+)/.exec(this.#baseAgent)?.[1] ?? "130.0.0.0"} Mobile Safari/537.36`
            : this.#ownAgent
              ? ""
              : this.#baseAgent;

        await Promise.all([
            this.#native && !viewport.mobile
                ? this.#send("Emulation.clearDeviceMetricsOverride")
                : this.#send("Emulation.setDeviceMetricsOverride", {
                      width: viewport.width,
                      height: viewport.height,
                      deviceScaleFactor: viewport.scale,
                      mobile: viewport.mobile,
                  }),
            this.#send("Emulation.setTouchEmulationEnabled", {
                enabled: viewport.mobile,
                maxTouchPoints: viewport.mobile ? 5 : 1,
            }),
            // An empty agent clears an earlier (mobile) override; any override without metadata empties
            // navigator.userAgentData and the Sec-CH-UA headers, which sites such as X read as a bot.
            this.#baseAgent === ""
                ? Promise.resolve()
                : this.#send("Emulation.setUserAgentOverride", { userAgent: agent }),
        ]);
    }

    async setViewport(viewport: Viewport): Promise<void> {
        this.usedAt = Date.now();
        this.#viewport = { ...viewport };
        await this.#applyViewport();

        if (this.#casting) {
            await this.#stopCast();
            await this.#startCast();
        }

        this.#changed();
        this.#save();
    }

    // ─── What Pi does ─────────────────────────────────────────────────────────

    async #evaluate(expression: string, timeoutMs = 15_000, rejected = false): Promise<Json> {
        return evaluated(
            await this.#send(
                "Runtime.evaluate",
                { expression, returnByValue: true, awaitPromise: true, userGesture: true },
                timeoutMs,
            ),
            rejected,
        );
    }

    /** Where a target is on screen, scrolled into view. */
    async locate(target: Target): Promise<{
        x: number;
        y: number;
        label: string;
        covered?: string;
        editable?: boolean;
        disabled?: boolean;
    }> {
        if (typeof target.x === "number" && typeof target.y === "number") {
            return {
                x: target.x,
                y: target.y,
                label: `the point ${Math.round(target.x)},${Math.round(target.y)}`,
            };
        }

        if (
            target.ref === undefined &&
            target.selector === undefined &&
            target.label === undefined
        ) {
            throw new BrowserError(
                "Say what to act on: a ref from the snapshot, a selector, a label, or x and y.",
                { rejected: true },
            );
        }

        return await this.#evaluate(`(${LOCATE_SCRIPT})(${JSON.stringify(target)})`, 15_000, true);
    }

    /**
     * What a click on `target`, or with `key` that key on `target` or on what has focus, would buy; none when nothing
     * is there to press or it buys nothing. Nothing is pressed. A page that does not answer may pay, so it counts.
     *
     * A click is judged where it lands (rakazo's `at_point`): the target is scrolled into view as `click` does, and what
     * is at its middle decides, since a control drawn over it gets the click.
     */
    async purchase(
        target: Target | undefined,
        key?: "enter" | "space",
    ): Promise<Purchase | undefined> {
        let found: Json;
        let at = target;

        if (
            key === undefined &&
            target !== undefined &&
            !(typeof target.x === "number" && typeof target.y === "number")
        ) {
            try {
                const { x, y } = await this.locate(target);

                at = { x, y };
            } catch {
                // Not found, or the page did not answer: the target itself is judged. The script finds nothing there
                // to buy, or does not answer either and counts as one that may pay.
            }
        }

        for (let tries = DOCUMENT_GONE_TRIES; ; tries--) {
            try {
                found = await this.#evaluate(
                    `(${PURCHASE_SCRIPT})(${JSON.stringify(at ?? null)}, ${JSON.stringify(key ?? false)})`,
                    5_000,
                );
                break;
            } catch (error) {
                // The page replaced its document while it was read, as a login's redirect does: read the new one
                // (rakazo 800a8e0f3). One that keeps doing it, or does not answer, may pay, so it counts.
                if (tries <= 1 || !DOCUMENT_GONE.test(String(error))) {
                    return {
                        site: "",
                        reason: "unreadable",
                        label: "",
                        amount: "",
                        amountFrom: "page",
                    };
                }

                await wait(DOCUMENT_GONE_WAIT_MS);
            }
        }

        const { site, purchase } = (found ?? {}) as {
            site?: unknown;
            purchase?: Partial<Purchase>;
        };

        if (purchase === null || purchase === undefined || typeof purchase !== "object") {
            return undefined;
        }

        return {
            site: typeof site === "string" ? site : "",
            reason: purchase.reason ?? "payment_page",
            label: String(purchase.label ?? ""),
            amount: String(purchase.amount ?? ""),
            amountFrom: purchase.amountFrom === "button" ? "button" : "page",
        };
    }

    async click(
        target: Target,
        options: { count?: number; signal?: AbortSignal } = {},
    ): Promise<{ label: string; covered?: string; navigated: boolean }> {
        this.usedAt = Date.now();
        const found = enabled(await this.locate(target));
        const url = this.#url;
        const mark = this.#mark();

        await this.#click({ x: found.x, y: found.y }, "left", options.count ?? 1);
        await this.#settle(mark, 10_000, options.signal);

        return {
            label: found.label,
            ...(found.covered === undefined ? {} : { covered: found.covered }),
            navigated: this.#url !== url,
        };
    }

    async hover(target: Target): Promise<string> {
        this.usedAt = Date.now();
        const found = await this.locate(target);

        await this.#send("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: found.x,
            y: found.y,
            button: "none",
        });
        await wait(150);

        return found.label;
    }

    async #pageNavigated(url: string, loader: string): Promise<boolean> {
        if (this.#url !== url || this.#loaderId !== loader || this.#loading) {
            return true;
        }

        const href = await this.#evaluate("location.href").catch(() => null);

        if (href === null) {
            return this.#url !== url || this.#loaderId !== loader || this.#loading;
        }

        return (
            withoutUserinfo(String(href)) !== url ||
            this.#url !== url ||
            this.#loaderId !== loader ||
            this.#loading
        );
    }

    async #selectFieldText(text: string): Promise<void> {
        const field = await this.#evaluate(SELECT_ALL_SCRIPT);

        if (field === "keys") {
            await this.#key("a", 2);
        }

        if ((field === "selected" || field === "keys") && text === "") {
            await this.#key("Backspace", 0);
        }
    }

    async type(
        target: Target | undefined,
        text: string,
        options: { append?: boolean; submit?: boolean; signal?: AbortSignal } = {},
    ): Promise<{ label: string; pageSubmitted: boolean; note?: string; interrupted?: string }> {
        this.usedAt = Date.now();
        const startUrl = this.#url;
        const startLoader = this.#loaderId;
        const startMark = this.#mark();
        let label = "the focused element";
        let clicked = false;

        if (target && (target.ref ?? target.selector ?? target.label ?? target.x) !== undefined) {
            const found = enabled(await this.locate(target));

            await this.#click({ x: found.x, y: found.y }, "left", 1);
            label = found.label;
            clicked = true;

            if (await this.#pageNavigated(startUrl, startLoader)) {
                await this.#settle(startMark, 10_000, options.signal);

                return {
                    label,
                    pageSubmitted: false,
                    interrupted: "clicking the target navigated the page before typing",
                };
            }
        }

        const evaluate = (expression: string) => this.#evaluate(expression);
        const row = await detectCodeRow(evaluate, text, clicked);

        if (clicked && (await this.#pageNavigated(startUrl, startLoader))) {
            await this.#settle(startMark, 10_000, options.signal);

            return {
                label,
                pageSubmitted: false,
                interrupted: "clicking the target navigated the page before typing",
            };
        }

        if (options.append !== true && !row.box) {
            await this.#selectFieldText(text);
        }

        const mark = this.#mark();
        let submitted = false;
        let note: string | undefined;

        if (row.box) {
            submitted = await typeCode(
                {
                    evaluate,
                    press: (key) => this.#key(key, 0),
                    navigated: () => this.#starts !== mark.starts,
                    checkStopped: () => aborted(options.signal),
                },
                text,
                label,
                row,
                options.append !== true,
                options.submit === true,
            );
        } else if (text !== "") {
            await this.#send("Input.insertText", { text });

            if (options.append !== true) {
                const kept = (await this.#evaluate(KEPT_VALUE_SCRIPT).catch(
                    () => null,
                )) as KeptValue | null;

                note = kept === null ? undefined : keptValueNote(kept, label, text);
            }
        }

        if (submitted) {
            await this.#settle(mark, 10_000, options.signal);
        } else if (options.submit === true) {
            if (await this.#pageNavigated(startUrl, startLoader)) {
                await this.#settle(startMark, 10_000, options.signal);

                return {
                    label,
                    pageSubmitted: false,
                    ...(note === undefined ? {} : { note }),
                    interrupted: "typing navigated the page before submitting",
                };
            }

            const before = this.#mark();

            if (row.box) {
                await focusCodeBeforeSubmit(evaluate, row);
            }

            await this.#key("Enter", 0);
            await this.#settle(before, 10_000, options.signal);
        }

        return { label, pageSubmitted: submitted, ...(note === undefined ? {} : { note }) };
    }

    async press(combo: string, options: { signal?: AbortSignal } = {}): Promise<void> {
        this.usedAt = Date.now();
        const { key, modifiers } = parseKeys(combo);
        const mark = this.#mark();

        await this.#key(key, modifiers);
        await this.#settle(mark, 10_000, options.signal);
    }

    async select(target: Target, value: string): Promise<string> {
        this.usedAt = Date.now();

        return String(
            await this.#evaluate(
                `(${SELECT_OPTION_SCRIPT})(${JSON.stringify(target)}, ${JSON.stringify(value)})`,
                15_000,
                true,
            ),
        );
    }

    /**
     * Attach files to a file upload, as the browser does with files a person chose: no file chooser opens (on the shared
     * desktop one would block the window for everyone). `paths` are as this browser's machine sees them, checked by the
     * caller. Returns the names the field now holds.
     */
    async upload(target: Target, paths: readonly string[]): Promise<string> {
        this.usedAt = Date.now();
        const found = await this.#send(
            "Runtime.evaluate",
            { expression: `(${FILE_INPUT_SCRIPT})(${JSON.stringify(target)})`, userGesture: true },
            15_000,
        );

        evaluated(found, true);
        const objectId = found.result?.objectId as string | undefined;

        if (objectId === undefined) {
            throw new BrowserError("No file upload there: take a new snapshot.", {
                rejected: true,
            });
        }

        try {
            await this.#send("DOM.setFileInputFiles", { files: [...paths], objectId });
            const names = await this.#send("Runtime.callFunctionOn", {
                objectId,
                functionDeclaration:
                    "function () { return [...(this.files ?? [])].map((file) => file.name).join(', '); }",
                returnByValue: true,
            });

            return String(evaluated(names) ?? "");
        } finally {
            void this.#send("Runtime.releaseObject", { objectId }).catch(() => {});
        }
    }

    /** Scroll a target into view, or the page by `dy` pixels (a screen down by default). */
    async scroll(target: Target | undefined, dy?: number): Promise<string> {
        this.usedAt = Date.now();

        if (target !== undefined && (target.ref ?? target.selector ?? target.label) !== undefined) {
            return (await this.locate(target)).label;
        }

        const amount = dy ?? Math.round(this.#viewport.height * 0.8);

        await this.#send("Input.dispatchMouseEvent", {
            type: "mouseWheel",
            x: this.#viewport.width / 2,
            y: this.#viewport.height / 2,
            deltaX: 0,
            deltaY: amount,
        });
        await wait(250);

        return `${amount >= 0 ? "down" : "up"} ${Math.abs(amount)}px`;
    }

    async snapshot(maxChars = limitRow("browserSnapshotChars").default, options?: SnapshotOptions) {
        options?.signal?.throwIfAborted();
        this.usedAt = Date.now();

        return (await this.#evaluate(
            snapshotScript(maxChars),
            options?.timeoutMs ?? 20_000,
        )) as Awaited<ReturnType<BrowserTab["snapshot"]>> & { controls: number };
    }

    /**
     * A JPEG of the viewport, or of the whole page (up to 8000 CSS pixels tall). The size it reports is in CSS pixels;
     * the image itself is at most `SHOT_MAX` pixels on its longer side, `scale` image pixels to a CSS pixel (1 unless
     * that made it smaller).
     */
    async screenshot(
        options: { fullPage?: boolean } = {},
    ): Promise<{ data: string; width: number; height: number; scale: number }> {
        this.usedAt = Date.now();
        const scale = 1 / this.#viewport.scale;

        if (options.fullPage === true) {
            const metrics = await this.#send("Page.getLayoutMetrics");
            const size = metrics.cssContentSize ?? metrics.contentSize;
            const width = Math.ceil(size.width);
            const height = Math.min(Math.ceil(size.height), 8000);
            const shot = await this.#send(
                "Page.captureScreenshot",
                {
                    format: "jpeg",
                    quality: 80,
                    captureBeyondViewport: true,
                    clip: { x: 0, y: 0, width, height, scale: scale * fit(width, height) },
                },
                60_000,
            );

            return { data: String(shot.data), width, height, scale: fit(width, height) };
        }

        const metrics = await this.#send("Page.getLayoutMetrics");
        const view = metrics.cssVisualViewport ?? {
            pageX: 0,
            pageY: 0,
            clientWidth: this.#viewport.width,
            clientHeight: this.#viewport.height,
            scale: 1,
        };
        const zoom = view.scale ?? 1;
        const shot = await this.#send(
            "Page.captureScreenshot",
            {
                format: "jpeg",
                quality: 80,
                clip: {
                    x: view.pageX,
                    y: view.pageY,
                    width: view.clientWidth,
                    height: view.clientHeight,
                    scale: scale * zoom * fit(view.clientWidth, view.clientHeight),
                },
            },
            60_000,
        );

        return {
            data: String(shot.data),
            width: this.#viewport.width,
            height: this.#viewport.height,
            scale: fit(view.clientWidth, view.clientHeight),
        };
    }

    /** Run JavaScript in the page: an expression or statements (top-level await works), or a body that uses `return`. */
    async evaluate(script: string, options: { timeoutMs?: number } = {}): Promise<string> {
        this.usedAt = Date.now();
        const run = (expression: string, replMode: boolean) =>
            this.#send(
                "Runtime.evaluate",
                {
                    expression,
                    replMode,
                    awaitPromise: true,
                    userGesture: true,
                    objectGroup: "nadi",
                    generatePreview: false,
                    timeout: options.timeoutMs ?? 30_000,
                },
                (options.timeoutMs ?? 30_000) + 5000,
            );
        // REPL mode, as in DevTools' console: top-level await works and names can be declared again. A body that returns
        // its result is not a script there; it runs as a function, outside REPL mode, which would not await its promise.
        let response = await run(script, true);

        if (
            /Illegal return statement/.test(
                String(response.exceptionDetails?.exception?.description ?? ""),
            )
        ) {
            response = await run(`(async () => {\n${script}\n})()`, false);
        }

        try {
            if (response.exceptionDetails !== undefined) {
                evaluated(response);
            }

            const result = response.result ?? {};

            if (result.type === "undefined") {
                return "undefined";
            }

            if (result.objectId === undefined) {
                if (result.unserializableValue !== undefined) {
                    return String(result.unserializableValue);
                }

                return typeof result.value === "string"
                    ? result.value
                    : JSON.stringify(result.value);
            }

            const described = await this.#send("Runtime.callFunctionOn", {
                objectId: result.objectId,
                functionDeclaration: DESCRIBE_FUNCTION,
                returnByValue: true,
            });

            return String(described.result?.value ?? result.description ?? "");
        } finally {
            void this.#send("Runtime.releaseObjectGroup", { objectGroup: "nadi" }).catch(() => {});
        }
    }

    /** Wait for text or an element to show up, or a number of milliseconds. */
    async waitFor(options: {
        text?: string;
        selector?: string;
        ms?: number;
        timeoutMs?: number;
        signal?: AbortSignal;
    }): Promise<boolean> {
        this.usedAt = Date.now();

        if (options.text === undefined && options.selector === undefined) {
            await wait(clamp(options.ms ?? 1000, 0, 30_000));

            return true;
        }

        const check =
            options.selector !== undefined
                ? `(() => { const el = document.querySelector(${JSON.stringify(options.selector)}); return !!el && el.getClientRects().length > 0; })()`
                : `(document.body?.innerText ?? "").toLowerCase().includes(${JSON.stringify(options.text!.toLowerCase())})`;
        const until = Date.now() + clamp(options.timeoutMs ?? 10_000, 0, 60_000);

        while (true) {
            aborted(options.signal);

            if ((await this.#evaluate(check).catch(() => false)) === true) {
                return true;
            }

            if (Date.now() >= until) {
                return false;
            }

            await wait(this.#waitForPollMs);
        }
    }

    /** Console lines after `after` (all of them by default). */
    logs(after = 0): LogEntry[] {
        return this.#logs.filter((entry) => entry.seq > after);
    }

    get logSeq(): number {
        return this.#logSeq;
    }
    get dialogSeq(): number {
        return this.#dialogSeq;
    }

    /** The browser-level event identifies a popup by its main frame, whose ID is its target ID. */
    popupDownload(params: Json): boolean {
        const known = this.#popups.has(params.frameId) || this.#handled.has(params.frameId);

        if (!known || !this.#shared || this.closed) {
            return false;
        }

        this.#beginDownload(params);

        return true;
    }

    #beginDownload(params: Json): void {
        const guid = String(params.guid);

        if (this.#downloads.some((download) => download.guid === guid)) {
            return;
        }

        this.#downloads = [
            ...this.#downloads.slice(-49),
            {
                seq: ++this.#downloadSeq,
                guid,
                name: String(params.suggestedFilename ?? ""),
                state: "inProgress",
                received: 0,
                total: 0,
            },
        ];
        this.#downloadChanged();
    }

    /**
     * how a download of this page goes, from its page's events or the browser's (`Browser.downloadProgress`, which
     * also says where the file went). A download of another page changes nothing. Whether the download is this page's.
     */
    downloadEvent(params: Json): boolean {
        const download = this.#downloads.find((each) => each.guid === params.guid);

        if (download === undefined) {
            return false;
        }

        if (params.state === "completed" || params.state === "canceled") {
            download.state = params.state;
        }

        download.received = Number(params.receivedBytes ?? download.received);
        download.total = Number(params.totalBytes ?? download.total);

        if (typeof params.filePath === "string" && params.filePath !== "") {
            download.path = params.filePath;
        }

        this.#downloadChanged();

        return true;
    }

    #downloadChanged(): void {
        for (const wake of this.#downloadWaiters) {
            wake();
        }

        this.#downloadWaiters.clear();
    }

    /** the downloads that began after `after`, as they stand now. */
    downloads(after = 0): PageDownload[] {
        return this.#downloads
            .filter((download) => download.seq > after)
            .map((each) => ({ ...each }));
    }

    /** wait for the next change in this page's downloads, or `ms`, whichever comes first. */
    downloadChange(ms: number, signal?: AbortSignal): Promise<void> {
        return new Promise((done) => {
            const finish = () => {
                clearTimeout(timer);
                signal?.removeEventListener("abort", finish);
                this.#downloadWaiters.delete(finish);
                done();
            };

            const timer = setTimeout(finish, Math.max(0, ms));

            signal?.addEventListener("abort", finish, { once: true });
            this.#downloadWaiters.add(finish);
        });
    }

    /** stop a download; the browser deletes what it wrote. */
    async cancelDownload(guid: string): Promise<void> {
        await this.#connection
            .send("Browser.cancelDownload", { guid, browserContextId: this.#context })
            .catch(() => {});
    }

    clearLogs(): void {
        this.#logs = [];
        this.#errors = 0;
        // Counted as a change, so the panel fetches the (empty) console again.
        this.#logSeq++;
        this.#changed();
    }

    close(): void {
        if (this.#closed) {
            return;
        }

        this.#closed = true;
        this.#casting = false;
        clearInterval(this.#castTimer);
        clearTimeout(this.#historyTimer);
        clearTimeout(this.#saveTimer);

        for (const timer of this.#popups.values()) {
            clearTimeout(timer);
        }

        for (const wake of this.#frameWaiters) {
            wake();
        }

        for (const wake of this.#stopWaiters) {
            wake();
        }

        this.#downloadChanged();
        this.#connection.unlisten(this.#session);
        this.#changed();
    }
}
