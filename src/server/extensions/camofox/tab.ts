import { join } from "node:path";
import { limitRow } from "../../runtime/limits.ts";
import { setTimeout as sleep } from "node:timers/promises";
import {
    BrowserError,
    type BrowserState,
    type BrowserTab,
    type ComputerDownloads,
    type Frame,
    type HttpAuth,
    type HttpLogin,
    type LogEntry,
    type PageDownload,
    type Purchase,
    type Saved,
    type Target,
} from "../../browser/backend.ts";
import { parseKeys } from "../../browser/keys.ts";
import { clamp, presetOf, type Viewport } from "../../browser/viewport.ts";
import { type CamofoxTransport, CamofoxError } from "./client.ts";
import type { ComputerCamofox } from "../../nadi/computer/computer-camofox.ts";

type Action = { signal?: AbortSignal };
type Load = Action & { wait?: boolean; timeoutMs?: number };
type Shot = Awaited<ReturnType<BrowserTab["screenshot"]>>;
type RecordState = {
    url: string;
    title: string;
    loading: boolean;
    canGoBack: boolean;
    canGoForward: boolean;
    logSeq: number;
    dialogSeq?: number;
    logs: LogEntry[];
    downloads: PageDownload[];
    auth?: HttpAuth;
};

const unreadable: Purchase = {
    site: "",
    reason: "unreadable",
    label: "",
    amount: "",
    amountFrom: "page",
};
const UNKNOWN_ACTIONS: Record<string, string> = {
    click: "the click",
    upload: "the upload",
    type: "typing",
    press: "the key press",
    input: "the panel input",
};

function stateFrom(record: RecordState, viewport: Viewport): BrowserState {
    const preset = presetOf(viewport);

    return {
        available: true,
        open: true,
        url: record.url,
        title: record.title,
        loading: record.loading,
        viewport,
        canGoBack: record.canGoBack,
        canGoForward: record.canGoForward,
        logs: record.logSeq,
        errors: record.logs.filter((log) => log.level === "error").length,
        ...(preset === undefined ? {} : { preset }),
        ...(record.auth === undefined ? {} : { auth: record.auth }),
    };
}

function actionSignal(caller?: AbortSignal, admission?: AbortSignal): AbortSignal | undefined {
    return caller && admission ? AbortSignal.any([caller, admission]) : (caller ?? admission);
}

export class CamofoxTab implements BrowserTab {
    readonly shared = true;
    readonly hostDownloadPath?: string;
    readonly computerDownloads?: ComputerDownloads;
    readonly #client: CamofoxTransport;
    readonly #path: string;
    readonly #workspace: () => string;
    readonly #update: (saved?: Saved) => void;
    readonly #key: string;
    readonly #group: string;
    #record: RecordState = {
        url: "about:blank",
        title: "",
        loading: false,
        canGoBack: false,
        canGoForward: false,
        logSeq: 0,
        logs: [],
        downloads: [],
    };
    #viewport: Viewport;
    #dialogSeq = 0;
    #closed = false;
    readonly #admission?: AbortSignal;
    #frame: Promise<Shot> | undefined;
    #frameSeq = 0;
    downloadsTold = 0;

    constructor(
        options: {
            client: CamofoxTransport;
            key: string;
            tab: string;
            group: string;
            viewport: Viewport;
            workspace: () => string;
            update: (saved?: Saved) => void;
        } & (
            | { folder: string; computer?: never }
            | { computer: ComputerCamofox; conversation: number; admission: AbortSignal }
        ),
    ) {
        if (!/^[\w-]+$/.test(options.tab)) {
            throw new BrowserError("Camofox did not return a valid tab ID.");
        }

        this.#client = options.client;
        this.#path = `/nadi/${encodeURIComponent(options.key)}/${options.tab}`;
        this.#key = options.key;
        this.#group = options.group;
        this.#viewport = options.viewport;
        this.#workspace = options.workspace;
        this.#update = options.update;

        if (options.computer) {
            this.#admission = options.admission;
            const workspace = () => ({
                workspace: options.workspace(),
                conversation: options.conversation,
            });
            const computer = options.computer;

            this.computerDownloads = {
                folder: () => this.#action("download-folder", workspace()),
                save: (guid, folder, name) =>
                    this.#action("save-download", { ...workspace(), guid, folder, name }),
                hold: () => computer.hold(),
            };
        } else {
            this.hostDownloadPath = join(options.folder, "downloads", options.tab);
        }
    }

    get url() {
        return this.#record.url;
    }
    get title() {
        return this.#record.title;
    }
    get logSeq() {
        return this.#record.logSeq;
    }
    get dialogSeq() {
        return this.#dialogSeq;
    }
    get viewport() {
        return this.#viewport;
    }
    get closed() {
        return this.#closed || this.#admission?.aborted === true;
    }

    state(): BrowserState {
        return stateFrom({ ...this.#record, logs: this.logs() }, this.#viewport);
    }

    ended(): void {
        this.#closed = true;
        this.#update();
    }

    async close(): Promise<void> {
        if (this.#closed) {
            return;
        }

        if (this.computerDownloads) {
            // Don't discard a tab on a refused checkpoint. Retry while the original profile is still live.
            await this.#client.call(`/nadi/flush/${encodeURIComponent(this.#key)}`, {
                timeoutMs: 20_000,
            });
            await this.#client.call(
                `/tabs/group/${encodeURIComponent(this.#group)}?userId=${encodeURIComponent(this.#key)}`,
                { method: "DELETE" },
            );
            this.ended();

            return;
        }

        try {
            await this.#action("checkpoint");
        } finally {
            this.ended();
            await this.#client.call(
                `/tabs/group/${encodeURIComponent(this.#group)}?userId=${encodeURIComponent(this.#key)}`,
                { method: "DELETE" },
            );
        }
    }

    #accept(record: RecordState): void {
        const previous = this.#record;

        if (record.logSeq < previous.logSeq) {
            return; // A frame or status read completed out of order.
        }

        this.#record = record;
        const logDialog = record.logs.reduce(
            (max, entry) => (entry.level === "dialog" && entry.seq > max ? entry.seq : max),
            0,
        );

        this.#dialogSeq = Math.max(this.#dialogSeq, record.dialogSeq ?? 0, logDialog);

        if (record.url !== previous.url) {
            this.#update({ url: record.url });
        } else if (
            record.title !== previous.title ||
            record.loading !== previous.loading ||
            record.logSeq !== previous.logSeq ||
            record.canGoBack !== previous.canGoBack ||
            record.canGoForward !== previous.canGoForward ||
            JSON.stringify(record.auth) !== JSON.stringify(previous.auth)
        ) {
            this.#update();
        }
    }

    async #action<T>(name: string, body: object = {}, options: Load = {}): Promise<T> {
        if (this.closed) {
            throw new BrowserError("Camofox closed this chat's browser page.");
        }

        const uncertain = UNKNOWN_ACTIONS[name];
        const signal = actionSignal(options.signal, this.#admission);

        try {
            const reply = await this.#client.call<{
                result: T;
                state?: RecordState;
                ack?: boolean;
            }>(`${this.#path}/${name}`, {
                body,
                ...(signal === undefined ? {} : { signal }),
                ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
                ...(uncertain === undefined ? {} : { uncertain }),
            });

            this.#admission?.throwIfAborted();

            if (reply.ack !== true && reply.state !== undefined) {
                this.#accept(reply.state);
            }

            return reply.result;
        } catch (error) {
            if (error instanceof CamofoxError && error.status === 404) {
                this.ended();
            }

            throw error;
        }
    }

    async setViewport(viewport: Viewport, options: Action = {}): Promise<void> {
        await this.#action("resize", viewport, options);
        this.#viewport = viewport;
        this.#update({ viewport });
    }

    async frame(after: number, signal?: AbortSignal): Promise<Frame | undefined> {
        // Multiple viewers share a capture, but one disconnect must not abort it for everyone else.
        try {
            await sleep(60, undefined, { signal });
            this.#frame ??= this.#action<Shot>("frame", {}, { timeoutMs: 3500 }).finally(() => {
                this.#frame = undefined;
            });
            const shot = await this.#frame;

            if (signal?.aborted || this.closed) {
                return undefined;
            }

            const previous =
                Number.isSafeInteger(after) && after < Number.MAX_SAFE_INTEGER ? after : 0;
            const seq = (this.#frameSeq = Math.max(this.#frameSeq, previous) + 1);

            return {
                seq,
                width: shot.width,
                height: shot.height,
                data: Buffer.from(shot.data, "base64"),
            };
        } catch {
            return undefined;
        }
    }

    input(events: readonly unknown[]): Promise<void> {
        return this.#action("input", { events });
    }
    stop(): Promise<void> {
        return this.#action("stop");
    }

    navigate(url: string, options: Load = {}): ReturnType<BrowserTab["navigate"]> {
        const timeoutMs = clamp(options.timeoutMs ?? 30_000, 100, 60_000);

        return this.#action(
            "navigate",
            { url, timeoutMs, wait: options.wait },
            { ...options, timeoutMs: timeoutMs + 3000 },
        );
    }

    go(delta: -1 | 1, options: Load = {}): Promise<boolean> {
        return this.#action("go", { delta, wait: options.wait }, options);
    }
    reload(options: Load = {}): Promise<void> {
        return this.#action("reload", { wait: options.wait }, { ...options, timeoutMs: 33_000 });
    }
    authenticate(login: HttpLogin | undefined): Promise<boolean> {
        const auth = this.#record.auth;

        if (auth === undefined) {
            return Promise.resolve(false);
        }

        const { origin, realm, scheme } = auth;

        return this.#action("signin", { origin, realm, scheme, ...login }, { timeoutMs: 33_000 });
    }
    snapshot(
        maxChars = limitRow("browserSnapshotChars").default,
        options: { timeoutMs?: number; signal?: AbortSignal } = {},
    ): ReturnType<BrowserTab["snapshot"]> {
        return this.#action("snapshot", { maxChars }, options);
    }
    async refreshState(options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<void> {
        await this.#action("status", {}, options);
    }
    screenshot(options: { fullPage?: boolean } = {}): Promise<Shot> {
        return this.#action("screenshot", options);
    }

    async purchase(
        target: Target | undefined,
        key?: "enter" | "space",
    ): Promise<Purchase | undefined> {
        try {
            const result = await this.#action<{
                site: string;
                purchase: Omit<Purchase, "site"> | null;
            }>("purchase", { target, key });

            if (typeof result.site !== "string") {
                return unreadable;
            }

            if (result.purchase === null) {
                return undefined;
            }

            const purchase = result.purchase;

            if (
                !purchase ||
                !["card_form", "final_step", "payment_page"].includes(purchase.reason) ||
                typeof purchase.label !== "string" ||
                typeof purchase.amount !== "string"
            ) {
                return unreadable;
            }

            return { ...purchase, site: result.site };
        } catch {
            return unreadable;
        }
    }

    click(target: Target, options: Action = {}): ReturnType<BrowserTab["click"]> {
        return this.#action("click", { target }, options);
    }
    type(
        target: Target | undefined,
        text: string,
        options: Action & { append?: boolean; submit?: boolean } = {},
    ): ReturnType<BrowserTab["type"]> {
        const { append, submit } = options;

        return this.#action("type", { target, text, append, submit }, options);
    }

    press(combo: string, options: Action = {}): Promise<void> {
        // Validate locally, with the same parser as the tool's payment gate and the actual dispatcher.
        parseKeys(combo);

        return this.#action("press", { combo }, options);
    }

    hover(target: Target): Promise<string> {
        return this.#action("hover", { target });
    }
    select(target: Target, value: string): Promise<string> {
        return this.#action("select", { target, value });
    }
    upload(target: Target, paths: readonly string[]): Promise<string> {
        return this.#action("upload", { target, paths, workspace: this.#workspace() });
    }
    scroll(target: Target | undefined, dy?: number): Promise<string> {
        return this.#action("scroll", { target, dy });
    }

    async waitFor(
        options: Action & { text?: string; selector?: string; ms?: number; timeoutMs?: number },
    ): Promise<boolean> {
        const { signal, selector, text } = options;

        if (selector === undefined && text === undefined) {
            await sleep(clamp(options.ms ?? 1000, 0, 30_000), undefined, { signal });

            return true;
        }

        const until = Date.now() + clamp(options.timeoutMs ?? 10_000, 0, 60_000);

        do {
            if (await this.#action("visible", { selector, text }, options)) {
                return true;
            }

            await sleep(150, undefined, { signal });
        } while (Date.now() < until);

        return false;
    }

    evaluate(script: string, options: { timeoutMs?: number } = {}): Promise<string> {
        return this.#action("evaluate", { script }, options);
    }
    logs(after = 0): LogEntry[] {
        return this.#record.logs.filter((entry) => entry.seq > after);
    }
    async clearLogs(): Promise<void> {
        await this.#action("clear");
    }

    downloads(after = 0): PageDownload[] {
        // Only accept opaque IDs, not paths from the HTTP response, even though it is a local child.
        return this.#record.downloads
            .filter((item) => item.seq > after && /^[\da-f-]{36}$/i.test(item.guid))
            .map(({ seq, guid, name, state, received, total }) => ({
                seq,
                guid,
                name,
                state,
                received,
                total,
            }));
    }

    async downloadChange(ms: number, signal?: AbortSignal): Promise<void> {
        await sleep(Math.min(250, ms), undefined, { signal });
        await this.#action("status", {}, signal === undefined ? {} : { signal });
    }

    cancelDownload(guid: string): Promise<void> {
        return this.#action<void>("cancel", { guid }).catch(() => {});
    }
}
