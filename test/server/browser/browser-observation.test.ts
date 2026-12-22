import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type {
    ConversationId,
    ToolExecutionApi,
    ToolExecutionResult,
} from "@earendil-works/pi-durable";
import {
    BrowserError,
    type BrowserTab,
    type LogEntry,
    type Purchase,
    type SnapshotOptions,
} from "../../../src/server/browser/backend.ts";
import { executeBrowserAction } from "../../../src/server/browser/action-handlers.ts";
import type { Viewport } from "../../../src/server/browser/viewport.ts";
import createBrowser from "../../../src/server/extensions/browser.ts";
import {
    CamofoxError,
    callError,
    type CamofoxTransport,
} from "../../../src/server/extensions/camofox/client.ts";
import { CamofoxTab } from "../../../src/server/extensions/camofox/tab.ts";

const PLUGIN_URL = new URL("../../../src/server/extensions/camofox/plugin.mjs", import.meta.url)
    .href;
const CONTROLS_URL = new URL("../../../src/server/extensions/camofox/controls.mjs", import.meta.url)
    .href;
const VP_DESKTOP: Viewport = { width: 1280, height: 800, scale: 1, mobile: false };
const SNAP = (lines = "[e1] button") => ({
    lines,
    truncated: false,
    scrollY: 0,
    scrollHeight: 400,
    innerHeight: 400,
});

type FakeTabHandle = BrowserTab & {
    url: string;
    closed: boolean;
    lastSettled: boolean;
    viewport: Viewport;
    calls: string[];
    snapshotCalls: { maxChars?: number; options?: SnapshotOptions }[];
};

function makeTab(overrides: Partial<BrowserTab> & { url?: string } = {}): FakeTabHandle {
    const calls: string[] = [];
    const snapshotCalls: { maxChars?: number; options?: SnapshotOptions }[] = [];
    const tab: FakeTabHandle = {
        shared: false,
        closed: false,
        url: overrides.url ?? "https://example.test/form",
        title: "Form",
        viewport: { ...VP_DESKTOP },
        logSeq: 0,
        lastSettled: true,
        downloadsTold: 0,
        calls,
        snapshotCalls,
        refreshState: async () => void calls.push("refreshState"),
        frame: async () => undefined,
        input: async () => {},
        stop: async () => {},
        setViewport: async (vp) => void (tab.viewport = vp),
        logs: () => [],
        clearLogs: () => {},
        navigate: async (url) => ((tab.url = url), { status: 200 }),
        go: async () => true,
        reload: async () => {},
        authenticate: async () => true,
        snapshot: async (maxChars, options) => (
            snapshotCalls.push({ maxChars, options }),
            SNAP(`[e1] @ ${tab.url}`)
        ),
        screenshot: async () => ({
            data: Buffer.from("jpg").toString("base64"),
            width: tab.viewport.width,
            height: tab.viewport.height,
            scale: 1,
        }),
        purchase: async () => undefined,
        click: async () => (calls.push("click"), { label: 'button "Save"', navigated: false }),
        type: async () => (calls.push("type"), { label: 'input "Email"', pageSubmitted: false }),
        press: async () => void calls.push("press"),
        hover: async () => "btn",
        select: async (_t, value) => (calls.push("select"), value),
        upload: async () => (calls.push("upload"), "doc.pdf"),
        scroll: async () => "down 400px",
        waitFor: async () => true,
        evaluate: async () => "1",
        downloads: () => [],
        downloadChange: async () => {},
        cancelDownload: async () => {},
        ...overrides,
    };

    return tab;
}

let nextChat = 10;

function makeHarness(
    tab: BrowserTab | (() => BrowserTab),
    opts: {
        approvePayment?: boolean;
        onApproval?: () => void;
        snapshotLimit?: number;
        env?: ToolExecutionApi["env"];
        conversationId?: number;
    } = {},
) {
    const getTab = typeof tab === "function" ? tab : () => tab;
    const host = {
        browsers: {
            open: async () => getTab(),
            use: async <T>(_id: number, fn: () => Promise<T>) => fn(),
            downloadPath: undefined,
        },
        botOf: () => undefined,
        onHost: () => true,
        limit: (key: string) =>
            key === "browserSnapshotChars" ? (opts.snapshotLimit ?? 64_000) : 16_000,
        approvals: {
            request: async () => (
                opts.onApproval?.(),
                { allow: opts.approvePayment ?? false, by: "Owner" }
            ),
        },
    };
    const tool = createBrowser(host as never).tools!.find((item) => item.name === "browser")!;
    const cid = (opts.conversationId ?? ++nextChat) as ConversationId;
    const api = {
        conversationId: cid,
        taskId: "t1",
        callId: "c1",
        env: opts.env,
        snapshot: async () => ({ cwd: "/tmp" }),
    } as unknown as ToolExecutionApi;

    return (args: Record<string, unknown>, ctx: Context = BACKGROUND_CONTEXT) =>
        tool.execute(args as never, api, ctx) as Promise<ToolExecutionResult>;
}

const textOf = (res: ToolExecutionResult) =>
    (res.output ?? [])
        .filter((b): b is { type: "text"; text: string } => b.type === "text")
        .map((b) => b.text)
        .join("\n");
const obsIdOf = (text: string) => /Observation: (b\d+)/.exec(text)?.[1];
const fakeFileEnv = (onCanon?: () => void) =>
    ({
        absolutePath: async (p: string) => ({ ok: true, value: p }),
        canonicalPath: async (p: string) => (onCanon?.(), { ok: true, value: p }),
        fileInfo: async () => ({ ok: true, value: { kind: "file", size: 12 } }),
    }) as never;

test("observations emit Observation: b<n> and multi-field form fill succeeds without false positives", async () => {
    const tab = makeTab();
    const run = makeHarness(tab, { env: fakeFileEnv() });

    for (const args of [
        { action: "snapshot" },
        { action: "screenshot" },
        { action: "navigate", url: "https://example.test/form" },
        { action: "back" },
        { action: "forward" },
        { action: "reload" },
        { action: "viewport", viewport: "desktop" },
    ]) {
        const res = await run(args);

        assert.notEqual(res.isError, true, args.action);
        assert.ok(obsIdOf(textOf(res)), args.action);
    }

    const obs1 = obsIdOf(textOf(await run({ action: "snapshot" })))!;

    for (const args of [
        { action: "type", ref: "e1", text: "a@b.test" },
        { action: "type", ref: "e2", text: "hello", obsId: obs1 },
        { action: "select", ref: "e3", value: "x" },
        { action: "click", ref: "e4" },
    ]) {
        assert.equal((await run(args)).isError, undefined);
    }

    assert.deepEqual(
        tab.calls.filter((c) => c !== "refreshState"),
        ["type", "type", "select", "click"],
    );
    const uploaded = await run({
        action: "upload",
        ref: "e5",
        paths: ["/tmp/a.pdf"],
        snapshot: true,
    });
    const obs2 = obsIdOf(textOf(uploaded));

    assert.equal(uploaded.isError, undefined);
    assert.ok(obs2 && obs2 !== obs1);
});

test("queued type -> press Enter after redirect delivers zero input and requires acknowledgement", async () => {
    const tab = makeTab({ url: "https://example.test/page-a" });
    const run = makeHarness(tab);
    const obs1 = obsIdOf(textOf(await run({ action: "snapshot" })))!;

    tab.url = "https://example.test/page-b";
    const first = await run({ action: "type", ref: "e1", text: "secret" });
    const obs2 = obsIdOf(textOf(first));

    assert.equal(first.isError, true);
    assert.match(textOf(first), /Stale observation.*No input was sent/);
    assert.ok(obs2 && obs2 !== obs1);

    const queued = await run({ action: "press", key: "Enter" });

    assert.equal(queued.isError, true);
    assert.match(textOf(queued), new RegExp(`Observation: ${obs2}`));
    assert.deepEqual(
        tab.calls.filter((c) => c !== "refreshState"),
        [],
    );

    const acked = await run({ action: "press", key: "Enter", obsId: obs2 });

    assert.equal(acked.isError, undefined);
    assert.deepEqual(
        tab.calls.filter((c) => c !== "refreshState"),
        ["press"],
    );
});

test("final freshness check runs after payFirst approval and upload staging; denials and aborts pass through", async () => {
    const purchase: Purchase = {
        site: "shop.test",
        reason: "final_step",
        label: "Pay $5",
        amount: "$5",
        amountFrom: "button",
    };
    const deniedTab = makeTab({ purchase: async () => purchase });
    const runDenied = makeHarness(deniedTab, { approvePayment: false });

    await runDenied({ action: "snapshot" });
    await assert.rejects(runDenied({ action: "click", ref: "e1" }), /denied this payment/);

    const driftedTab = makeTab({
        url: "https://shop.test/checkout",
        purchase: async () => purchase,
    });
    const runDrifted = makeHarness(driftedTab, {
        approvePayment: true,
        onApproval: () => void (driftedTab.url = "https://shop.test/other"),
    });

    await runDrifted({ action: "snapshot" });
    const staleAfterPay = await runDrifted({ action: "click", ref: "e1" });

    assert.equal(staleAfterPay.isError, true);
    assert.deepEqual(
        driftedTab.calls.filter((c) => c !== "refreshState"),
        [],
    );

    const uploadTab = makeTab({ url: "https://shop.test/upload" });
    const runUpload = makeHarness(uploadTab, {
        env: fakeFileEnv(() => void (uploadTab.url = "https://shop.test/expired")),
    });

    await runUpload({ action: "snapshot" });
    assert.equal(
        (await runUpload({ action: "upload", ref: "e1", paths: ["/tmp/a.pdf"] })).isError,
        true,
    );
    assert.deepEqual(
        uploadTab.calls.filter((c) => c !== "refreshState"),
        [],
    );

    const ctrl = new AbortController();
    const abortTab = makeTab({ purchase: async () => purchase });
    const runAbort = makeHarness(abortTab, {
        approvePayment: true,
        onApproval: () => ctrl.abort(new Error("cancelled mid-payment")),
    });

    await runAbort({ action: "snapshot" });
    await assert.rejects(
        runAbort(
            { action: "click", ref: "e1" },
            { ...BACKGROUND_CONTEXT, abortSignal: ctrl.signal },
        ),
    );
    assert.deepEqual(
        abortTab.calls.filter((c) => c !== "refreshState"),
        [],
        "aborted payment check must never dispatch click",
    );
});

test("abort during slow reconciliation snapshot throws without emitting Observation", async () => {
    const recCtrl = new AbortController();
    const slowRecTab = makeTab({
        snapshot: async () => (slowRecTab.calls.includes("click") ? new Promise(() => {}) : SNAP()),
        click: async () => {
            slowRecTab.calls.push("click");
            setTimeout(() => recCtrl.abort(new Error("cancelled during reconcile")), 15);

            throw new Error("transport lost");
        },
    });
    const runSlowRec = makeHarness(slowRecTab);

    await runSlowRec({ action: "snapshot" });
    await assert.rejects(
        runSlowRec(
            { action: "click", ref: "e1" },
            { ...BACKGROUND_CONTEXT, abortSignal: recCtrl.signal },
        ),
    );
});

test("three-outcome reconciliation covers disabled, settle/post-step, unknown delivery, and failed reconcile", async () => {
    const disabledRun = makeHarness(
        makeTab({
            click: async () => {
                throw new BrowserError('button "Pay" is disabled, so nothing happened.', {
                    rejected: true,
                });
            },
        }),
    );

    await disabledRun({ action: "snapshot" });
    await assert.rejects(disabledRun({ action: "click", ref: "e1" }), /is disabled/);

    const badKeyTab = makeTab();
    const badKeyRun = makeHarness(badKeyTab);

    await badKeyRun({ action: "snapshot" });
    await assert.rejects(badKeyRun({ action: "press", key: "NotARealKeyXYZ" }));
    assert.deepEqual(
        badKeyTab.calls.filter((c) => c !== "refreshState"),
        [],
    );

    const cfx422 = callError(
        new CamofoxError("The control is disabled; nothing was pressed.", 422, undefined, {
            rejected: true,
        }),
        "the click",
    );

    assert.equal(cfx422.rejected, true);
    assert.match(cfx422.message, /disabled/);

    const settleTab = makeTab({
        click: async () => ((settleTab.lastSettled = false), { label: "Submit", navigated: false }),
    });
    const settleRun = makeHarness(settleTab, { snapshotLimit: 2_500 });

    await settleRun({ action: "snapshot" });
    const settleRes = await settleRun({ action: "click", ref: "e1" });

    assert.equal(settleRes.isError, true);
    assert.match(textOf(settleRes), /Input was delivered.*did not finish settling/);
    assert.equal(settleTab.snapshotCalls.at(-1)!.maxChars, 2_500);
    assert.ok((settleTab.snapshotCalls.at(-1)!.options?.timeoutMs ?? 99_999) <= 5_000);

    let snaps = 0;
    const postRun = makeHarness(
        makeTab({
            snapshot: async () =>
                ++snaps === 2 ? Promise.reject(new Error("eval failed")) : SNAP(),
        }),
    );

    await postRun({ action: "snapshot" });
    assert.match(
        textOf(await postRun({ action: "click", ref: "e1", snapshot: true })),
        /Input was delivered.*post-action check failed/,
    );

    const uncTab = makeTab({
        click: async () => {
            throw new CamofoxError("outcome is unknown");
        },
    });
    const uncRun = makeHarness(uncTab, { snapshotLimit: 64_000 });

    await uncRun({ action: "snapshot" });
    const uncRes = await uncRun({ action: "click", ref: "e1" });

    assert.match(textOf(uncRes), /Input delivery uncertain/);
    assert.equal(uncTab.snapshotCalls.at(-1)!.maxChars, 4_000);
    assert.ok(obsIdOf(textOf(uncRes)));

    const closedTab = makeTab({
        click: async () => ((closedTab.closed = true), Promise.reject(new Error("socket closed"))),
    });
    const closedRun = makeHarness(closedTab);

    await closedRun({ action: "snapshot" });
    const closedRes = await closedRun({ action: "click", ref: "e1" });

    assert.equal(closedRes.isError, true);
    assert.equal(obsIdOf(textOf(closedRes)), undefined);
    assert.match(textOf(closedRes), /no fresh observation was issued/);
});

test("CamofoxTab.refreshState detects unattended redirect and dialog drift before input", async () => {
    const calls: string[] = [];
    let state = {
        url: "https://camofox.test/a",
        title: "A",
        loading: false,
        canGoBack: false,
        canGoForward: false,
        logSeq: 1,
        logs: [] as LogEntry[],
        downloads: [],
    };
    const transport: CamofoxTransport = {
        call: async <T>(path: string): Promise<T> => {
            calls.push(path);

            if (path.endsWith("/snapshot")) {
                return { result: SNAP(), state } as T;
            }

            if (path.endsWith("/purchase")) {
                return { result: { site: "camofox.test", purchase: null } } as T;
            }

            return {
                result: path.endsWith("/status") ? null : { label: "btn", navigated: false },
                state,
            } as T;
        },
    };
    const tab = new CamofoxTab({
        client: transport,
        key: "u1",
        tab: "tab1",
        group: "g1",
        viewport: VP_DESKTOP,
        workspace: () => "/tmp",
        update: () => {},
        folder: "/tmp",
    });
    const run = makeHarness(tab);

    await run({ action: "snapshot" });
    state = { ...state, url: "https://camofox.test/b", logSeq: 2 };
    const stale = await run({ action: "click", ref: "e1" });

    assert.equal(stale.isError, true);
    assert.match(
        textOf(stale),
        /URL changed from https:\/\/camofox\.test\/a to https:\/\/camofox\.test\/b/,
    );
    assert.ok(calls.some((p) => p.endsWith("/status")) && !calls.some((p) => p.endsWith("/click")));

    const obsB = obsIdOf(textOf(stale))!;

    state = {
        ...state,
        logSeq: 3,
        logs: [{ seq: 3, at: Date.now(), level: "dialog", text: "alert: Expired" }],
    };
    assert.match(
        textOf(await run({ action: "click", ref: "e1", obsId: obsB })),
        /browser dialog appeared/,
    );
});

async function withCamofoxPlugin(
    fn: (
        events: EventEmitter,
        routes: Record<string, (req: unknown, res: unknown) => Promise<void>>,
    ) => Promise<void>,
) {
    const saved = {
        NADI_CFX_CHECKPOINTS: process.env.NADI_CFX_CHECKPOINTS,
        NADI_CFX_CHECKPOINT_MS: process.env.NADI_CFX_CHECKPOINT_MS,
        NADI_CFX_COMPUTER: process.env.NADI_CFX_COMPUTER,
    };

    Object.assign(process.env, {
        NADI_CFX_CHECKPOINTS: "/tmp/camofox-test-cp",
        NADI_CFX_CHECKPOINT_MS: "60000",
        NADI_CFX_COMPUTER: "false",
    });

    try {
        const events = new EventEmitter();
        const routes: Record<string, (req: unknown, res: unknown) => Promise<void>> = {};
        const sessions = new Map([
            [
                "u1",
                {
                    tabGroups: new Map([
                        ["g1", new Map([["tab1", { toolCalls: 0 }]])],
                        ["g2", new Map([["tab2", { toolCalls: 0 }]])],
                    ]),
                },
            ],
        ]);
        const app = {
            use: () => {},
            post: (p: string, h: (req: unknown, res: unknown) => Promise<void>) =>
                void (routes[p] = h),
            listen: () => ({ once: () => {} }),
        };
        const ctx = {
            events,
            sessions,
            plugin: { registerVirtualDisplayProvider: () => {} },
            ensureBrowser: async () => {},
            auth: () => (_r: unknown, _s: unknown, n: () => void) => n(),
        };
        const { register } = (await import(PLUGIN_URL)) as {
            register: (a: unknown, c: unknown) => Promise<void>;
        };

        await register(app, ctx);
        await fn(events, routes);
    } finally {
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) {
                delete process.env[k];
            } else {
                process.env[k] = v;
            }
        }
    }
}

test("Camofox plugin dialog watcher logs dialogs and preserves existing handlers", async () => {
    await withCamofoxPlugin(async (events, routes) => {
        const page1 = Object.assign(new EventEmitter(), {
            isClosed: () => false,
            viewportSize: () => ({ width: 1280, height: 800 }),
            url: () => "https://camofox.test/",
            mainFrame: () => ({}),
            evaluate: async () => ({ title: "T", canGoBack: false, canGoForward: false }),
        });

        events.emit("tab:created", { userId: "u1", tabId: "tab1", page: page1 });
        let dismissed = 0;

        page1.emit("dialog", {
            type: () => "confirm",
            message: () => "Proceed?",
            dismiss: async () => void dismissed++,
        });
        assert.equal(dismissed, 1);

        let body: { state?: { logs?: LogEntry[] } } = {};
        const res = Object.assign(new EventEmitter(), {
            destroyed: false,
            set: () => res,
            status: () => res,
            json: (d: typeof body) => void (body = d),
        });

        await routes["/nadi/:user/:tab/:op"]!(
            { params: { user: "u1", tab: "tab1", op: "status" }, body: {} },
            res,
        );
        assert.ok(
            body.state?.logs?.some((e) => e.level === "dialog" && e.text === "confirm: Proceed?"),
        );

        const page2 = Object.assign(new EventEmitter(), {
            isClosed: () => false,
            viewportSize: () => ({ width: 1280, height: 800 }),
            url: () => "https://camofox.test/two",
            mainFrame: () => ({}),
            evaluate: async () => ({ title: "Two", canGoBack: false, canGoForward: false }),
        });
        let prior = 0;
        let dismissed2 = 0;

        page2.on("dialog", () => void prior++);
        events.emit("tab:created", { userId: "u1", tabId: "tab2", page: page2 });
        page2.emit("dialog", {
            type: () => "alert",
            message: () => "Hi",
            dismiss: async () => void dismissed2++,
        });
        assert.equal(prior, 1);
        assert.equal(dismissed2, 0);

        let body2: { state?: { logs?: LogEntry[]; dialogSeq?: number } } = {};
        const res2 = Object.assign(new EventEmitter(), {
            destroyed: false,
            set: () => res2,
            status: () => res2,
            json: (d: typeof body2) => void (body2 = d),
        });

        await routes["/nadi/:user/:tab/:op"]!(
            { params: { user: "u1", tab: "tab2", op: "status" }, body: {} },
            res2,
        );
        assert.ok(body2.state?.logs?.some((e) => e.level === "dialog" && e.text === "alert: Hi"));
        assert.ok((body2.state?.dialogSeq ?? 0) > 0);
    });
});

test("viewport change rejects raw (x, y) click while original observation allows ref click", async () => {
    const tab = makeTab();
    const run = makeHarness(tab);

    await run({ action: "snapshot" });
    tab.viewport = { width: 390, height: 844, scale: 1, mobile: true };
    assert.equal((await run({ action: "click", ref: "e1" })).isError, undefined);

    const before = tab.calls.filter((c) => c === "click").length;
    const xyStale = await run({ action: "click", x: 100, y: 200 });

    assert.equal(xyStale.isError, true);
    assert.match(textOf(xyStale), /viewport changed/);
    assert.equal(tab.calls.filter((c) => c === "click").length, before);
});

test("screenshot drift during download poll fails closed and console clear keeps dialogSeq", async () => {
    const tab = makeTab({ url: "https://example.test/a" });
    const res = await executeBrowserAction({
        args: { action: "screenshot" },
        chatKey: "shot-drift",
        page: tab,
        cwd: "/tmp",
        beforeLogSeq: 0,
        target: {},
        pointed: false,
        context: BACKGROUND_CONTEXT,
        snapshotLimit: 4_000,
        textLimit: 4_000,
        askToPay: async () => {},
        stageUpload: async () => [],
        collectDownloads: async () => ((tab.url = "https://example.test/b"), []),
    });

    assert.equal(res.isError, true);
    assert.equal(obsIdOf(textOf(res)), undefined);
    assert.match(textOf(res), /Page state changed while capturing screenshot/);

    let logs: LogEntry[] = [];
    const dialogTab = makeTab({
        logs: (after = 0) => logs.filter((e) => e.seq > after),
        clearLogs: () => void (logs = []),
    });
    const run = makeHarness(dialogTab);

    await run({ action: "snapshot" });
    logs.push({ seq: 5, at: Date.now(), level: "dialog", text: "alert: Stay?" });
    await run({ action: "console", clear: true });
    const stale = await run({ action: "press", key: "Tab" });

    assert.equal(stale.isError, true);
    assert.match(textOf(stale), /browser dialog appeared/);
    assert.deepEqual(
        dialogTab.calls.filter((c) => c !== "refreshState"),
        [],
    );
});

test("replacement tab retains recovery barrier and returned SavedDownload.error reconciles", async () => {
    const tab1 = makeTab({
        url: "https://camofox.test/a",
        refreshState: async () => {
            tab1.closed = true;

            throw new CamofoxError("Tab not found", 404);
        },
    });
    const tab2 = makeTab({ url: "https://camofox.test/a" });
    let active = tab1;
    const run = makeHarness(() => active);

    await run({ action: "snapshot" });
    assert.equal((await run({ action: "type", ref: "e1", text: "hi" })).isError, true);
    active = tab2;
    assert.equal((await run({ action: "press", key: "Enter" })).isError, true);
    assert.deepEqual(
        tab2.calls.filter((c) => c !== "refreshState"),
        [],
    );
    await run({ action: "snapshot" });
    assert.equal((await run({ action: "press", key: "Enter" })).isError, undefined);

    const dlRes = await executeBrowserAction({
        args: { action: "click", ref: "e1" },
        chatKey: "dl-err",
        page: makeTab({ snapshot: async () => SNAP("x".repeat(6_000)) }),
        cwd: "/tmp",
        beforeLogSeq: 0,
        target: { ref: "e1" },
        pointed: true,
        context: BACKGROUND_CONTEXT,
        snapshotLimit: 2_000,
        textLimit: 4_000,
        askToPay: async () => {},
        stageUpload: async () => [],
        collectDownloads: async () => [{ name: "report.pdf", error: "The download failed." }],
    });

    assert.equal(dlRes.isError, true);
    assert.match(textOf(dlRes), /report\.pdf.*The download failed/);
    assert.match(textOf(dlRes), /post-action download failed/);
    assert.ok(obsIdOf(textOf(dlRes)));
    assert.ok(textOf(dlRes).length < 2_600, "reconciled outline clamped to snapshotLimit");
});

test("compound type stops before inserting text or pressing Enter when click navigates", async () => {
    const { actions } = (await import(CONTROLS_URL)) as {
        actions: { type: (p: unknown, args: unknown) => Promise<{ interrupted?: string }> };
    };
    let currentUrl = "https://site.test/a";
    const keyboardOps: string[] = [];
    const mainFrame = {};
    const fakePage = Object.assign(new EventEmitter(), {
        url: () => currentUrl,
        mainFrame: () => mainFrame,
        evaluate: async () => ({ ok: true, value: { x: 10, y: 10, label: 'a "Next"' } }),
        mouse: {
            click: async () => {
                currentUrl = "https://site.test/b";
                fakePage.emit("framenavigated", mainFrame);
            },
        },
        keyboard: {
            insertText: async (t: string) => void keyboardOps.push(`insert:${t}`),
            press: async (k: string) => void keyboardOps.push(`press:${k}`),
        },
        evaluateHandle: async () => ({ evaluate: async () => true, dispose: async () => {} }),
    });
    const out = await actions.type(fakePage, {
        target: { ref: "e1" },
        text: "secret",
        submit: true,
        signal: new AbortController().signal,
    });

    assert.match(out.interrupted ?? "", /navigated the page before typing/);
    assert.deepEqual(keyboardOps, []);

    const run = makeHarness(
        makeTab({
            type: async () => ({
                label: 'a "Next"',
                pageSubmitted: false,
                interrupted: "clicking the target navigated the page before typing",
            }),
        }),
    );

    await run({ action: "snapshot" });
    const res = await run({ action: "type", ref: "e1", text: "secret", submit: true });

    assert.equal(res.isError, true);
    assert.match(textOf(res), /partially delivered before navigation/);
    assert.ok(obsIdOf(textOf(res)));
});

test("Camofox checkedExpression awaits async LOCATE_SCRIPT before Playwright serialization", async () => {
    const { actions, ControlRejected } = (await import(CONTROLS_URL)) as {
        actions: { click: (p: unknown, args: unknown) => Promise<{ label: string }> };
        ControlRejected: new (...args: unknown[]) => Error;
    };
    const clicked: Array<[number, number]> = [];

    const runExpr = async (source: string, findEl: unknown) => {
        const prevDoc = (globalThis as Record<string, unknown>).document;
        const prevWin = (globalThis as Record<string, unknown>).window;
        const prevRaf = (globalThis as Record<string, unknown>).requestAnimationFrame;

        Object.assign(globalThis, {
            document: {
                querySelector: () => findEl,
                querySelectorAll: () => [],
                elementFromPoint: () => findEl,
            },
            window: { __piRefs: new Map() },
            requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
        });

        try {
            // Playwright awaits the outer expression return value, then JSON-serializes it (unawaited inner Promises become {}).
            const raw = await (0, eval)(source);

            return JSON.parse(JSON.stringify(raw));
        } finally {
            Object.assign(globalThis, {
                document: prevDoc,
                window: prevWin,
                requestAnimationFrame: prevRaf,
            });
        }
    };

    const el = {
        tagName: "BUTTON",
        id: "go",
        disabled: false,
        innerText: "Submit",
        getAttribute: () => null,
        scrollIntoView: () => {},
        getBoundingClientRect: () => ({ left: 40, top: 20, width: 80, height: 30 }),
        contains: () => true,
        closest: () => null,
        matches: () => false,
    };
    const fakePage = {
        url: () => "https://form.test/",
        evaluate: (source: string) => runExpr(source, el),
        mouse: { click: async (x: number, y: number) => void clicked.push([x, y]) },
    };
    const ok = await actions.click(fakePage, { target: { selector: "#go" } });

    assert.deepEqual(clicked, [[80, 35]]);
    assert.equal(ok.label, 'button#go "Submit"');

    const missingPage = {
        url: () => "https://form.test/",
        evaluate: (source: string) => runExpr(source, null),
        mouse: { click: async () => void clicked.push([-1, -1]) },
    };

    await assert.rejects(
        () => actions.click(missingPage, { target: { selector: "#missing" } }),
        ControlRejected,
    );
    assert.deepEqual(clicked, [[80, 35]]);
});
