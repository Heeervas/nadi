import { awaitWithContext, type Context } from "@earendil-works/chord/context";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import { describe } from "../runtime/errors.ts";
import {
    isPreDispatchError,
    type BrowserTab,
    type LogEntry,
    type Purchase,
    type Target,
} from "./backend.ts";
import { downloadLines, type SavedDownload } from "./downloads.ts";
import { parseKeys } from "./keys.ts";
import * as obs from "./observation.ts";
import { displayUrl, normalizeUrl } from "./urls.ts";
import { presetOf, viewportFrom } from "./viewport.ts";

export const BROWSER_ACTIONS = [
    "navigate",
    "snapshot",
    "screenshot",
    "click",
    "type",
    "press",
    "select",
    "upload",
    "hover",
    "scroll",
    "wait",
    "evaluate",
    "console",
    "back",
    "forward",
    "reload",
    "viewport",
] as const;
export type BrowserAction = (typeof BROWSER_ACTIONS)[number];
const CHANGING_ACTIONS = new Set<BrowserAction>([
    "navigate",
    "click",
    "type",
    "press",
    "select",
    "upload",
    "back",
    "forward",
    "reload",
    "viewport",
]);
const OBSERVE_ACTIONS = new Set<BrowserAction>([
    "snapshot",
    "screenshot",
    "navigate",
    "back",
    "forward",
    "reload",
    "viewport",
]);
const NAV_ACTIONS = new Set<BrowserAction>(["navigate", "back", "forward", "reload", "viewport"]);
const MUTATING_ACTIONS = new Set<BrowserAction>(["click", "type", "press", "select", "upload"]);
const SETTLE_ACTIONS = new Set<BrowserAction>(["click", "type", "press"]);

export type BrowserArgs = Record<string, unknown> & {
    action: BrowserAction;
    url?: string;
    ref?: string;
    selector?: string;
    label?: string;
    x?: number;
    y?: number;
    text?: string;
    submit?: boolean;
    append?: boolean;
    key?: string;
    value?: string;
    paths?: string[];
    dy?: number;
    script?: string;
    viewport?: string;
    fullPage?: boolean;
    timeoutMs?: number;
    snapshot?: boolean;
    clear?: boolean;
    obsId?: string;
};

export type BrowserHandlerContext = {
    args: BrowserArgs;
    chatKey: string;
    page: BrowserTab;
    cwd: string;
    beforeLogSeq: number;
    target: Target;
    pointed: boolean;
    context: Context;
    snapshotLimit: number;
    textLimit: number;
    askToPay: (check: () => Promise<Purchase | undefined>) => Promise<void>;
    stageUpload: (paths: readonly string[]) => Promise<string[]>;
    collectDownloads: () => Promise<SavedDownload[]>;
};

type ActionOutcome = {
    lines: string[];
    image?: ImageContent;
    failed?: boolean;
    early?: boolean;
    screenshotBefore?: obs.BrowserFingerprint;
    screenshotAfter?: obs.BrowserFingerprint;
};

/** Check cancellation BEFORE invoking `work` so a cancelled call never dispatches input. */
function runWith<T>(ctx: BrowserHandlerContext, work: () => Promise<T>): Promise<T> {
    ctx.context.abortSignal?.throwIfAborted();

    return awaitWithContext(work(), ctx.context);
}

const sigOpt = (ctx: BrowserHandlerContext) =>
    ctx.context.abortSignal ? { signal: ctx.context.abortSignal } : {};
const clip = (text: string, max: number) =>
    text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} more characters)` : text;

const need = (action: BrowserAction, ok: boolean, what: string) => {
    if (!ok) {
        throw new Error(`${action} needs ${what}.`);
    }
};

const formatLog = (e: LogEntry) =>
    e.level === "nav"
        ? `--- navigated to ${e.text} ---`
        : `[${e.level}] ${e.text}${e.source === undefined ? "" : ` (${e.source})`}`;

function whereLine(page: BrowserTab): string {
    const vp = page.viewport;
    const url = page.url === "about:blank" ? "a blank page" : page.url;

    return `Page: ${page.title === "" ? "" : `"${page.title}" · `}${url} · ${presetOf(vp) ?? "custom"} ${vp.width}×${vp.height}`;
}

async function reconcileFailure(
    ctx: BrowserHandlerContext,
    lines: string[],
): Promise<ActionOutcome> {
    const rec = await obs.reconcileBrowser(
        ctx.page,
        ctx.chatKey,
        ctx.snapshotLimit,
        ctx.context.abortSignal,
    );

    lines.push(
        ...(rec.ok
            ? [...obs.formatSnapshotLines(rec.outline), obs.observationLine(rec.obs)]
            : [`Reconciliation failed (${rec.reason}); no fresh observation was issued.`]),
    );

    return { lines, failed: true, early: true };
}

async function verifyBrowserFresh(
    ctx: BrowserHandlerContext,
    reuseBarrier: boolean,
): Promise<ActionOutcome | undefined> {
    const prev = obs.getBrowserObservation(ctx.page);

    try {
        await obs.refreshBrowserState(ctx.page, ctx.context.abortSignal);
    } catch (error) {
        if (obs.isAbortError(error, ctx.context.abortSignal)) {
            throw error;
        }

        obs.blockBrowserObservation(ctx.page, ctx.chatKey);

        return {
            lines: [
                `Could not verify live page state before ${ctx.args.action} (${describe(error)}). No input was sent.`,
            ],
            failed: true,
            early: true,
        };
    }

    const reason = obs.checkFreshBrowserState(ctx.page, ctx.chatKey, ctx.args.obsId, ctx.target);

    if (reason === undefined) {
        return undefined;
    }

    const lines = [`Stale observation: ${reason}. No input was sent.`];
    const point = ctx.target.x !== undefined && ctx.target.y !== undefined;

    if (
        reuseBarrier &&
        prev &&
        prev.id !== "" &&
        !obs.describeBrowserDrift(ctx.page, prev, point)
    ) {
        lines.push(
            `Inspect ${obs.observationLine(prev)} or take a fresh snapshot/screenshot before acting.`,
        );

        return { lines, failed: true, early: true };
    }

    return reconcileFailure(ctx, lines);
}

async function runNavigate(ctx: BrowserHandlerContext): Promise<ActionOutcome> {
    const { args, page, cwd } = ctx;

    need(args.action, Boolean(args.url?.trim()), "a url");
    const url = normalizeUrl(args.url!, { trusted: true, cwd });

    if (url === undefined) {
        throw new Error(
            `"${args.url}" is not an address the browser opens: give an http(s) URL, host:port, or a file path.`,
        );
    }

    const res = await runWith(ctx, () =>
        page.navigate(url, { timeoutMs: args.timeoutMs ?? 30_000, ...sigOpt(ctx) }),
    );

    if (res.download) {
        return { lines: [`${url} is a file: the browser downloaded it.`] };
    }

    if (res.error !== undefined) {
        const hint = /CONNECTION_REFUSED/.test(res.error)
            ? " Nothing answers there: is the server running?"
            : "";

        return { lines: [`Could not open ${url}: ${res.error}.${hint}`], failed: true };
    }

    return {
        lines: [
            `Opened ${url}${res.status === undefined ? "" : ` (HTTP ${res.status})`}.`,
            ...(res.slow ? ["It is still loading."] : []),
        ],
    };
}

async function runNavigation(ctx: BrowserHandlerContext): Promise<ActionOutcome> {
    const { args, page } = ctx;

    if (args.action === "navigate") {
        return runNavigate(ctx);
    }

    if (args.action === "back" || args.action === "forward") {
        const moved = await runWith(ctx, () =>
            page.go(args.action === "back" ? -1 : 1, sigOpt(ctx)),
        );

        return {
            lines: [moved ? `Went ${args.action}.` : `There is no page to go ${args.action} to.`],
        };
    }

    if (args.action === "reload") {
        await runWith(ctx, () => page.reload(sigOpt(ctx)));

        return { lines: ["Reloaded."] };
    }

    const vp = viewportFrom(args.viewport);

    if (vp === undefined) {
        throw new Error("viewport needs mobile, tablet, desktop, or WIDTHxHEIGHT.");
    }

    await runWith(ctx, () => page.setViewport(vp));

    return { lines: [`The page is now ${presetOf(vp) ?? "custom"} ${vp.width}×${vp.height}.`] };
}

async function runScreenshot(ctx: BrowserHandlerContext): Promise<ActionOutcome> {
    const { args, page, context } = ctx;

    await obs.refreshBrowserState(page, context.abortSignal).catch((error) => {
        if (obs.isAbortError(error, context.abortSignal)) {
            throw error;
        }
    });
    const screenshotBefore = obs.captureBrowserFingerprint(page);
    const shot = await runWith(ctx, () => page.screenshot({ fullPage: args.fullPage === true }));
    const screenshotAfter = obs.captureBrowserFingerprint(page);
    const smaller =
        shot.scale < 1
            ? `, shown at ${Math.round(shot.width * shot.scale)}×${Math.round(shot.height * shot.scale)}: multiply a point in it by ${(1 / shot.scale).toFixed(2)} for CSS pixels`
            : "";

    return {
        lines: [
            `Screenshot of ${args.fullPage ? "the whole page" : "the viewport"}, ${shot.width}×${shot.height} CSS pixels${smaller}.`,
        ],
        image: { type: "image", data: shot.data, mimeType: "image/jpeg" },
        screenshotBefore,
        screenshotAfter,
    };
}

async function runReadAction(ctx: BrowserHandlerContext): Promise<ActionOutcome> {
    const { args, page, target, pointed, textLimit } = ctx;

    if (args.action === "snapshot") {
        return { lines: [] };
    }

    if (args.action === "screenshot") {
        return runScreenshot(ctx);
    }

    if (args.action === "hover" || args.action === "scroll") {
        if (args.action === "hover") {
            need(args.action, pointed, "a ref, selector, label, or x and y");
        }

        const stale = args.obsId !== undefined ? await verifyBrowserFresh(ctx, false) : undefined;

        if (stale) {
            return stale;
        }

        const line =
            args.action === "hover"
                ? `The mouse is over ${await runWith(ctx, () => page.hover(target))}.`
                : `Scrolled ${pointed ? "to " : ""}${await runWith(ctx, () => page.scroll(pointed ? target : undefined, args.dy))}.`;

        return { lines: [line] };
    }

    return runWaitEvalOrConsole(ctx, textLimit);
}

async function runWaitEvalOrConsole(
    ctx: BrowserHandlerContext,
    textLimit: number,
): Promise<ActionOutcome> {
    const { args, page } = ctx;

    if (args.action === "wait") {
        const found = await runWith(ctx, () =>
            page.waitFor({
                ...(args.text === undefined ? {} : { text: args.text }),
                ...(args.selector === undefined ? {} : { selector: args.selector }),
                ...(args.timeoutMs === undefined
                    ? {}
                    : { timeoutMs: args.timeoutMs, ms: args.timeoutMs }),
                ...sigOpt(ctx),
            }),
        );
        const what = args.text !== undefined ? `"${args.text}"` : args.selector;

        return {
            lines: [
                what === undefined
                    ? "Waited."
                    : found
                      ? `Found ${what}.`
                      : `${what} did not show up in time.`,
            ],
            failed: what !== undefined && !found,
        };
    }

    if (args.action === "evaluate") {
        need(args.action, Boolean(args.script?.trim()), "a script");

        return {
            lines: [
                clip(
                    await runWith(ctx, () =>
                        page.evaluate(args.script!, { timeoutMs: args.timeoutMs ?? 30_000 }),
                    ),
                    textLimit,
                ),
            ],
        };
    }

    const entries = page.logs();
    const text =
        entries.length === 0
            ? "The console is empty."
            : clip(entries.map(formatLog).join("\n"), textLimit);

    if (args.clear === true) {
        obs.latestDialogSeq(page);
        await runWith(ctx, () => Promise.resolve(page.clearLogs()));
    }

    return { lines: [text] };
}

async function prepareMutation(ctx: BrowserHandlerContext): Promise<string[] | undefined> {
    const { args, page, target, pointed } = ctx;

    if (args.action === "click") {
        need(args.action, pointed, "a ref, selector, label, or x and y");
        await ctx.askToPay(() => page.purchase(target));
    } else if (args.action === "type") {
        need(args.action, args.text !== undefined, "text");

        if (pointed || args.submit === true) {
            await ctx.askToPay(
                async () =>
                    (pointed ? await page.purchase(target) : undefined) ??
                    (args.submit
                        ? await page.purchase(pointed ? target : undefined, "enter")
                        : undefined),
            );
        }
    } else if (args.action === "press") {
        need(args.action, Boolean(args.key), "a key");
        const parsed = parseKeys(args.key!);
        const key = parsed.key === "Enter" ? "enter" : parsed.key === " " ? "space" : undefined;

        if (key) {
            await ctx.askToPay(() => page.purchase(undefined, key));
        }
    } else if (args.action === "select") {
        need(args.action, pointed && args.value !== undefined, "a ref or selector and a value");
    } else if (args.action === "upload") {
        need(
            args.action,
            pointed && (args.paths?.length ?? 0) > 0,
            "a ref (or selector) and paths",
        );

        return ctx.stageUpload(args.paths!);
    }

    return undefined;
}

async function dispatchType(
    ctx: BrowserHandlerContext,
): Promise<{ lines: string[]; interrupted?: string }> {
    const { args, page, target, pointed } = ctx;
    const typed = await runWith(ctx, () =>
        page.type(pointed ? target : undefined, args.text!, {
            ...(args.append === undefined ? {} : { append: args.append }),
            ...(args.submit === undefined ? {} : { submit: args.submit }),
            ...sigOpt(ctx),
        }),
    );

    if (typed.interrupted !== undefined) {
        return {
            lines: [
                `Stopped during type on ${typed.label}: ${typed.interrupted}.`,
                ...(typed.note === undefined ? [] : [`Note: ${typed.note}`]),
            ],
            interrupted: typed.interrupted,
        };
    }

    const summary =
        args.text === ""
            ? `Cleared ${typed.label}.`
            : typed.pageSubmitted
              ? `Typed into ${typed.label}; the page submitted the code itself${args.submit ? ", so Enter was not pressed" : ""}.`
              : `Typed into ${typed.label}${args.submit ? " and pressed Enter" : ""}.`;

    return { lines: typed.note === undefined ? [summary] : [summary, `Note: ${typed.note}`] };
}

async function dispatchMutation(
    ctx: BrowserHandlerContext,
    files?: string[],
): Promise<{ lines: string[]; interrupted?: string }> {
    const { args, page, target } = ctx;

    if (args.action === "click") {
        const c = await runWith(ctx, () => page.click(target, sigOpt(ctx)));

        return {
            lines: [
                `Clicked ${c.label}.`,
                ...(c.covered
                    ? [`Something else was on top of it: ${c.covered}, which got the click.`]
                    : []),
                ...(c.navigated ? [`The page changed to ${page.url}.`] : []),
            ],
        };
    }

    if (args.action === "type") {
        return dispatchType(ctx);
    }

    if (args.action === "press") {
        await runWith(ctx, () => page.press(args.key!, sigOpt(ctx)));

        return { lines: [`Pressed ${args.key}.`] };
    }

    if (args.action === "select") {
        return {
            lines: [`Selected "${await runWith(ctx, () => page.select(target, args.value!))}".`],
        };
    }

    const names = await runWith(ctx, () => page.upload(target, files ?? []));

    return { lines: [`Attached ${names === "" ? "nothing" : names}.`] };
}

async function runMutatingAction(ctx: BrowserHandlerContext): Promise<ActionOutcome> {
    if (obs.hasQueuedBarrier(ctx.page, ctx.chatKey, ctx.args.obsId)) {
        const barrier = await verifyBrowserFresh(ctx, true);

        if (barrier) {
            return barrier;
        }
    }

    const files = await prepareMutation(ctx);

    ctx.context.abortSignal?.throwIfAborted();
    const stale = await verifyBrowserFresh(ctx, false);

    if (stale) {
        return stale;
    }

    try {
        const result = await dispatchMutation(ctx, files);

        if (result.interrupted !== undefined) {
            result.lines.push(
                "Input was partially delivered before navigation — inspect current state before retrying.",
            );

            return reconcileFailure(ctx, result.lines);
        }

        if (SETTLE_ACTIONS.has(ctx.args.action) && ctx.page.lastSettled === false) {
            result.lines.push(
                "Input was delivered, but the page did not finish settling in time — inspect current state before retrying.",
            );

            return reconcileFailure(ctx, result.lines);
        }

        return { lines: result.lines };
    } catch (error) {
        if (obs.isAbortError(error, ctx.context.abortSignal) || isPreDispatchError(error)) {
            throw error;
        }

        return reconcileFailure(ctx, [
            `${ctx.args.action} failed: ${describe(error)}`,
            "Input delivery uncertain — do not blindly retry without inspecting current state.",
        ]);
    }
}

async function handlePostSteps(ctx: BrowserHandlerContext, outcome: ActionOutcome) {
    const { args, page, context, snapshotLimit } = ctx;
    let downloads: SavedDownload[] = [];

    try {
        downloads = await ctx.collectDownloads();
        outcome.lines.push(...downloadLines(downloads));
        const dlErrors = downloads.filter((d) => d.error !== undefined);

        if (MUTATING_ACTIONS.has(args.action) && dlErrors.length > 0) {
            const detail = dlErrors.map((d) => `${d.name}: ${d.error}`).join("; ");

            outcome.lines.push(
                `Input was delivered, but post-action download failed (${detail}) — inspect current state before retrying.`,
            );
            await reconcileFailure(ctx, outcome.lines);

            return { downloads, failed: true, postFailed: true };
        }

        if (
            args.action === "snapshot" ||
            (args.snapshot === true && CHANGING_ACTIONS.has(args.action))
        ) {
            outcome.lines.push(
                ...obs.formatSnapshotLines(await runWith(ctx, () => page.snapshot(snapshotLimit))),
            );
        }

        return { downloads, failed: outcome.failed === true, postFailed: false };
    } catch (error) {
        if (!MUTATING_ACTIONS.has(args.action) || obs.isAbortError(error, context.abortSignal)) {
            throw error;
        }

        outcome.lines.push(
            `Input was delivered, but post-action check failed (${describe(error)}) — inspect current state before retrying.`,
        );
        await reconcileFailure(ctx, outcome.lines);

        return { downloads, failed: true, postFailed: true };
    }
}

function finalizeObservation(
    ctx: BrowserHandlerContext,
    outcome: ActionOutcome,
    failed: boolean,
): boolean {
    const { action } = ctx.args;

    if (action === "screenshot" && !failed && outcome.screenshotBefore && outcome.screenshotAfter) {
        const now = obs.captureBrowserFingerprint(ctx.page);

        if (
            !obs.sameBrowserFingerprint(outcome.screenshotBefore, outcome.screenshotAfter) ||
            !obs.sameBrowserFingerprint(outcome.screenshotAfter, now)
        ) {
            obs.blockBrowserObservation(ctx.page, ctx.chatKey);
            outcome.lines.push(
                "Page state changed while capturing screenshot; no observation ID was issued. Take a fresh screenshot or snapshot before acting.",
            );

            return true;
        }
    }

    const record =
        !failed &&
        (OBSERVE_ACTIONS.has(action) ||
            (ctx.args.snapshot === true && CHANGING_ACTIONS.has(action)));

    if (record) {
        outcome.lines.push(
            obs.observationLine(obs.recordBrowserObservation(ctx.page, ctx.chatKey, false)),
        );
    } else if (MUTATING_ACTIONS.has(action)) {
        obs.keepValidAfterMutation(ctx.page, ctx.chatKey, ctx.args.obsId);
    }

    return failed;
}

function appendConsoleTail(ctx: BrowserHandlerContext, lines: string[]): void {
    if (ctx.args.action === "console") {
        return;
    }

    const errors = ctx.page
        .logs(ctx.beforeLogSeq)
        .filter((e) => e.level === "error" || e.level === "dialog");

    if (errors.length > 0) {
        lines.push(
            "Console errors and dialogs during this call:",
            ...errors.slice(0, 10).map((e) => `- ${formatLog(e)}`),
            ...(errors.length > 10 ? [`- … and ${errors.length - 10} more (see console)`] : []),
        );
    }
}

export async function executeBrowserAction(
    ctx: BrowserHandlerContext,
): Promise<ToolExecutionResult> {
    const { action } = ctx.args;
    const outcome = MUTATING_ACTIONS.has(action)
        ? await runMutatingAction(ctx)
        : NAV_ACTIONS.has(action)
          ? await runNavigation(ctx)
          : await runReadAction(ctx);

    let downloads: SavedDownload[] = [];
    let failed = outcome.failed === true;

    if (!outcome.early) {
        const post = await handlePostSteps(ctx, outcome);

        downloads = post.downloads;
        failed = post.postFailed ? true : finalizeObservation(ctx, outcome, post.failed);
    }

    appendConsoleTail(ctx, outcome.lines);
    outcome.lines.push(whereLine(ctx.page));
    const content: (TextContent | ImageContent)[] = [
        { type: "text", text: outcome.lines.join("\n") },
        ...(outcome.image ? [outcome.image] : []),
    ];

    return {
        output: content,
        ...(failed ? { isError: true } : {}),
        details: {
            action,
            url: ctx.page.url,
            address: displayUrl(ctx.page.url),
            title: ctx.page.title,
            ...(downloads.length === 0 ? {} : { downloads }),
        },
    };
}
