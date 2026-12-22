/** The browser as the tool and panel see it. No engine process, protocol, or target IDs. */
import type { Viewport, ViewportPreset } from "./viewport.ts";

export class BrowserError extends Error {
    readonly rejected?: boolean;

    constructor(message: string, options?: { rejected?: boolean }) {
        super(message);

        if (options?.rejected) {
            this.rejected = true;
        }
    }
}

export const isPreDispatchError = (error: unknown): boolean =>
    error instanceof BrowserError && error.rejected === true;

export type BrowserState = {
    /** A browser to run was found on this machine. */
    available: boolean;
    /** The conversation's page is open. */
    open: boolean;
    url: string;
    title: string;
    loading: boolean;
    viewport: Viewport;
    preset?: ViewportPreset;
    canGoBack: boolean;
    canGoForward: boolean;
    /** Console errors since the page last loaded. */
    errors: number;
    /** How many console lines there are, to know when to fetch them again. */
    logs: number;
    /** Why the page could not open, or that it crashed. */
    problem?: string;
    /** The site asks for an HTTP sign-in (Basic or Digest) before it shows the page. */
    auth?: HttpAuth;
};

/**
 * A top-level page's HTTP sign-in request. `realm` is the site's own words, untrusted. `failed`: the last answer was
 * refused, so nothing answers it again on its own.
 */
export type HttpAuth = {
    origin: string;
    realm: string;
    scheme: "basic" | "digest";
    failed: boolean;
};
export type HttpLogin = { username: string; password: string };

/** The schemes a sign-in card answers; others (NTLM, Negotiate) stay with the site. */
export function authScheme(scheme: unknown): HttpAuth["scheme"] | undefined {
    const name = String(scheme ?? "").toLowerCase();

    return name === "basic" || name === "digest" ? name : undefined;
}

export type LogEntry = { seq: number; at: number; level: string; text: string; source?: string };

export type Frame = { seq: number; data: Buffer; width: number; height: number };

/** Where Pi points: a ref from the last snapshot, a CSS selector, visible text, or a point. */
export type Target = { ref?: string; selector?: string; label?: string; x?: number; y?: number };

export type Saved = { url?: string; viewport?: Viewport };

/**
 * A press that would complete a purchase (`PURCHASE_SCRIPT`): the top page's host, why it counts, and the page's own
 * words for the control and the amount, as the owner's card shows them. `unreadable`: the page did not answer, so the
 * press may pay.
 */
export type Purchase = {
    site: string;
    reason: "card_form" | "final_step" | "payment_page" | "unreadable";
    label: string;
    amount: string;
    amountFrom: "button" | "page";
};

/** a file the page downloads, as the browser tells of it, numbered in the order the downloads began. */
export type PageDownload = {
    seq: number;
    /** Opaque download ID, passed back to the same engine for cancellation. */
    guid: string;
    /** The name the site gave it. */
    name: string;
    state: "inProgress" | "completed" | "canceled";
    received: number;
    total: number;
    /** Where the browser saved it, once it says. */
    path?: string;
};

export type OpenOptions = {
    /** The size of a page that has no saved size. */
    viewport?: Viewport;
    /** Open the saved address again (default), or (false) start blank. */
    restore?: boolean;
    /** Wait for the saved address to load (default), or (false) only start loading it. */
    wait?: boolean;
};

export interface BrowserBackend {
    state(id: number): BrowserState;
    page(id: number): BrowserTab | undefined;
    open(id: number, options?: OpenOptions): Promise<BrowserTab>;
    use<T>(id: number, work: () => Promise<T>): Promise<T>;
    /** Where the Computer's shared browser saves downloads, if enabled. */
    readonly downloadPath: string | undefined;
    /** Whether the owner and this conversation use the persistent browser on the Host. */
    usesHostProfile?(id: number): boolean;
}

type ActionOptions = { signal?: AbortSignal };
type LoadOptions = ActionOptions & { wait?: boolean };
export type SnapshotOptions = ActionOptions & { timeoutMs?: number };

/** Placement stays in the Computer process; the server only sees names and sizes. */
export type ComputerDownloads = {
    folder(): Promise<string>;
    save(guid: string, folder: string, name: string): Promise<{ name: string; size: number }>;
    hold(): () => void;
};

export interface BrowserTab {
    /** The tab shares its sign-in state with other conversations. */
    readonly shared: boolean;
    /** When set, downloads are staged on the Host rather than on the Computer. */
    readonly hostDownloadPath?: string | undefined;
    readonly computerDownloads?: ComputerDownloads | undefined;
    readonly closed: boolean;
    readonly url: string;
    readonly title: string;
    readonly viewport: Viewport;
    readonly logSeq: number;
    /** Monotonic highest dialog log sequence, unaffected by clearing console logs. */
    readonly dialogSeq?: number;
    /** False when the last input action's post-input settle wait timed out. */
    readonly lastSettled?: boolean;
    /** Refresh cached tab state (URL, title, logs) from the live backend before input. */
    refreshState?(options?: SnapshotOptions): Promise<void>;
    frame(after: number, signal?: AbortSignal): Promise<Frame | undefined>;
    input(events: readonly unknown[]): Promise<void>;
    stop(): Promise<void>;
    setViewport(viewport: Viewport): Promise<void>;
    logs(after?: number): LogEntry[];
    clearLogs(): void | Promise<void>;
    navigate(
        url: string,
        options?: LoadOptions & { timeoutMs?: number },
    ): Promise<{
        error?: string;
        status?: number;
        slow?: boolean;
        download?: boolean;
    }>;
    go(delta: -1 | 1, options?: LoadOptions): Promise<boolean>;
    reload(options?: LoadOptions): Promise<void>;
    /** Answer the page's sign-in and load it again: whether the site took it. No login dismisses the request. */
    authenticate(login: HttpLogin | undefined): Promise<boolean>;
    snapshot(
        maxChars?: number,
        options?: SnapshotOptions,
    ): Promise<{
        lines: string;
        truncated: boolean;
        scrollY: number;
        scrollHeight: number;
        innerHeight: number;
    }>;
    screenshot(options?: { fullPage?: boolean }): Promise<{
        data: string;
        width: number;
        height: number;
        scale: number;
    }>;
    purchase(target: Target | undefined, key?: "enter" | "space"): Promise<Purchase | undefined>;
    click(
        target: Target,
        options?: ActionOptions,
    ): Promise<{
        label: string;
        covered?: string;
        navigated: boolean;
    }>;
    type(
        target: Target | undefined,
        text: string,
        options?: ActionOptions & {
            append?: boolean;
            submit?: boolean;
        },
    ): Promise<{ label: string; pageSubmitted: boolean; note?: string; interrupted?: string }>;
    press(combo: string, options?: ActionOptions): Promise<void>;
    hover(target: Target): Promise<string>;
    select(target: Target, value: string): Promise<string>;
    upload(target: Target, paths: readonly string[]): Promise<string>;
    scroll(target: Target | undefined, dy?: number): Promise<string>;
    waitFor(
        options: ActionOptions & {
            text?: string;
            selector?: string;
            ms?: number;
            timeoutMs?: number;
        },
    ): Promise<boolean>;
    evaluate(script: string, options?: { timeoutMs?: number }): Promise<string>;
    downloadsTold: number;
    downloads(after?: number): PageDownload[];
    downloadChange(ms: number, signal?: AbortSignal): Promise<void>;
    cancelDownload(guid: string): Promise<void>;
}
