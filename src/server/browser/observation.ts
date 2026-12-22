import { describe } from "../runtime/errors.ts";
import type { BrowserTab, Target } from "./backend.ts";

const RECONCILE_TIMEOUT_MS = 5_000;
const RECONCILE_MAX_CHARS = 4_000;

export type KeptValue = {
    value: string;
    number: boolean;
    limit?: number;
    password?: boolean;
    single?: boolean;
};

export type BrowserFingerprint = { url: string; viewport: string; dialogSeq: number };
export type BrowserObservation = BrowserFingerprint & {
    id: string;
    title: string;
    needsAck: boolean;
    at: number;
};

export type BrowserSnapshot = Awaited<ReturnType<BrowserTab["snapshot"]>>;
export type ReconcileResult =
    { ok: true; obs: BrowserObservation; outline: BrowserSnapshot } | { ok: false; reason: string };

const observations = new WeakMap<BrowserTab, BrowserObservation>();
const seenDialogSeq = new WeakMap<BrowserTab, number>();
/** Per-conversation recovery barrier that survives tab close / Camofox 404 tab replacement. */
const blockedChats = new Set<string>();
let nextId = 0;

const viewportKey = (page: BrowserTab) => `${page.viewport.width}x${page.viewport.height}`;

export const getBrowserObservation = (page: BrowserTab) => observations.get(page);
export const observationLine = (obs: { id: string }) => `Observation: ${obs.id}`;
export const isAbortError = (error: unknown, signal?: AbortSignal): boolean =>
    Boolean(signal?.aborted) ||
    (error instanceof Error && (error.name === "AbortError" || /abort/i.test(error.name)));

export function latestDialogSeq(page: BrowserTab): number {
    const fromLogs = page
        .logs()
        .reduce((m, e) => (e.level === "dialog" && e.seq > m ? e.seq : m), 0);
    const seq = Math.max(seenDialogSeq.get(page) ?? 0, page.dialogSeq ?? 0, fromLogs);

    seenDialogSeq.set(page, seq);

    return seq;
}

export const captureBrowserFingerprint = (page: BrowserTab): BrowserFingerprint => ({
    url: page.url,
    viewport: viewportKey(page),
    dialogSeq: latestDialogSeq(page),
});

export const sameBrowserFingerprint = (a: BrowserFingerprint, b: BrowserFingerprint): boolean =>
    a.url === b.url && a.viewport === b.viewport && a.dialogSeq === b.dialogSeq;

/** Shared barrier / explicit obsId check for browser and desktop observations. */
export function checkObsIdAndBarrier(
    obs: { id: string; needsAck: boolean } | undefined,
    obsId: string | undefined,
    freshAction: string,
): string | undefined {
    if (obs?.needsAck === true && (obs.id === "" || obsId !== obs.id)) {
        return obs.id === ""
            ? `previous reconciliation failed and requires a fresh ${freshAction}`
            : `previous state change (${observationLine(obs)}) requires a fresh ${freshAction} or explicit obsId: ${obs.id}`;
    }

    if (obsId !== undefined && (obs === undefined || obs.id === "" || obs.id !== obsId)) {
        return obs === undefined || obs.id === ""
            ? `obsId "${obsId}" is not current; no active observation is recorded`
            : `obsId "${obsId}" is stale (current is ${obs.id})`;
    }

    return undefined;
}

function setObs(
    page: BrowserTab,
    chatKey: string,
    id: string,
    needsAck: boolean,
): BrowserObservation {
    const obs: BrowserObservation = {
        id,
        title: page.title,
        ...captureBrowserFingerprint(page),
        needsAck,
        at: Date.now(),
    };

    observations.set(page, obs);

    if (needsAck) {
        blockedChats.add(chatKey);
    } else {
        blockedChats.delete(chatKey);
    }

    return obs;
}

export const recordBrowserObservation = (page: BrowserTab, chatKey: string, needsAck: boolean) =>
    setObs(page, chatKey, `b${++nextId}`, needsAck);

export const blockBrowserObservation = (page: BrowserTab, chatKey: string) =>
    void setObs(page, chatKey, "", true);

export async function withDeadline<T>(
    work: (signal: AbortSignal, timeoutMs: number) => Promise<T>,
    timeoutMs: number,
    callerSignal?: AbortSignal,
): Promise<T> {
    callerSignal?.throwIfAborted();

    if (timeoutMs <= 0) {
        throw new Error("Reconciliation timed out.");
    }

    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;

    try {
        const stop = new Promise<never>((_r, reject) => {
            timer = setTimeout(() => reject(new Error("Reconciliation timed out.")), timeoutMs);
            onAbort = () =>
                reject(
                    callerSignal?.reason ??
                        Object.assign(new Error("Aborted"), { name: "AbortError" }),
                );
            callerSignal?.addEventListener("abort", onAbort, { once: true });
        });
        const pending = work(signal, timeoutMs);

        pending.catch(() => {});
        const result = await Promise.race([pending, stop]);

        callerSignal?.throwIfAborted();

        return result;
    } finally {
        clearTimeout(timer);

        if (onAbort) {
            callerSignal?.removeEventListener("abort", onAbort);
        }
    }
}

export function formatSnapshotLines(outline: BrowserSnapshot): string[] {
    const below = outline.scrollHeight - outline.scrollY - outline.innerHeight;
    const more = below > 0 ? `, ${below}px below the viewport` : "";

    return [
        `Snapshot (scrolled ${outline.scrollY} of ${outline.scrollHeight}px${more}):`,
        outline.lines === "" ? "(no text or controls)" : outline.lines,
        ...(outline.truncated
            ? ["… the snapshot stops here: scroll, or use evaluate to read the rest."]
            : []),
    ];
}

export function describeBrowserDrift(
    page: BrowserTab,
    obs: BrowserFingerprint,
    pointTarget: boolean,
): string | undefined {
    const reasons = [
        ...(page.url !== obs.url ? [`URL changed from ${obs.url} to ${page.url}`] : []),
        ...(latestDialogSeq(page) > obs.dialogSeq ? ["a browser dialog appeared"] : []),
        ...(pointTarget && viewportKey(page) !== obs.viewport
            ? [`viewport changed from ${obs.viewport} to ${viewportKey(page)}`]
            : []),
    ];

    return reasons.length === 0 ? undefined : reasons.join("; ");
}

export function hasQueuedBarrier(
    page: BrowserTab,
    chatKey: string,
    obsId: string | undefined,
): boolean {
    const obs = observations.get(page);

    if (obs === undefined) {
        return blockedChats.has(chatKey);
    }

    return obs.needsAck && (obs.id === "" || obsId !== obs.id);
}

export function checkFreshBrowserState(
    page: BrowserTab,
    chatKey: string,
    obsId: string | undefined,
    target: Target,
): string | undefined {
    const obs = observations.get(page);

    if (obs === undefined && blockedChats.has(chatKey)) {
        return "previous tab state changed or reconciliation failed; take a fresh snapshot or screenshot on this tab before acting";
    }

    return (
        checkObsIdAndBarrier(obs, obsId, "snapshot or screenshot") ??
        (obs
            ? describeBrowserDrift(page, obs, target.x !== undefined && target.y !== undefined)
            : undefined)
    );
}

export function keepValidAfterMutation(
    page: BrowserTab,
    chatKey: string,
    explicitObsId: string | undefined,
): void {
    const obs = observations.get(page);

    if (
        obs?.needsAck &&
        obs.id !== "" &&
        explicitObsId === obs.id &&
        !describeBrowserDrift(page, obs, true)
    ) {
        obs.needsAck = false;
        blockedChats.delete(chatKey);
    }
}

export async function refreshBrowserState(
    page: BrowserTab,
    signal?: AbortSignal,
    timeoutMs = RECONCILE_TIMEOUT_MS,
): Promise<void> {
    if (page.refreshState && !page.closed) {
        await withDeadline(
            (s, ms) => page.refreshState!({ signal: s, timeoutMs: ms }),
            timeoutMs,
            signal,
        );
    }
}

export async function reconcileBrowser(
    page: BrowserTab,
    chatKey: string,
    maxChars: number,
    signal?: AbortSignal,
): Promise<ReconcileResult> {
    signal?.throwIfAborted();

    if (page.closed) {
        blockBrowserObservation(page, chatKey);

        return { ok: false, reason: "the browser page is closed" };
    }

    const deadline = Date.now() + RECONCILE_TIMEOUT_MS;

    try {
        await refreshBrowserState(page, signal, deadline - Date.now());
        const remaining = deadline - Date.now();
        const limit = Math.min(maxChars, RECONCILE_MAX_CHARS);
        const raw = await withDeadline(
            (s, ms) => page.snapshot(limit, { signal: s, timeoutMs: ms }),
            remaining,
            signal,
        );

        signal?.throwIfAborted();

        if (page.closed) {
            blockBrowserObservation(page, chatKey);

            return { ok: false, reason: "the browser page closed during reconciliation" };
        }

        const outline =
            raw.lines.length > limit
                ? { ...raw, lines: raw.lines.slice(0, limit), truncated: true }
                : raw;

        return { ok: true, obs: recordBrowserObservation(page, chatKey, true), outline };
    } catch (error) {
        if (isAbortError(error, signal)) {
            throw error;
        }

        blockBrowserObservation(page, chatKey);

        return { ok: false, reason: describe(error) };
    }
}

const stripMask = (v: string, password: boolean) =>
    password ? v : v.replace(/[\p{P}\p{Z}\p{Sc}\p{Sm}\s]/gu, "");
const alnum = (v: string) => v.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();

function isSingleCharLoss(kept: KeptValue, taken: string): boolean {
    if (kept.number || kept.limit !== undefined) {
        return false;
    }

    const got = alnum(kept.value);
    const want = alnum(taken);

    return (
        [...got].length === 1 &&
        [...want].length > 1 &&
        (want.startsWith(got) || want.endsWith(got))
    );
}

function isValueCutOrDropped(kept: KeptValue, taken: string, text: string): boolean {
    if (kept.number) {
        const typed = text.replace(/\s+/g, "");

        return kept.value !== typed && !(kept.value !== "" && Number(kept.value) === Number(typed));
    }

    return (
        kept.limit !== undefined &&
        taken.length > kept.limit &&
        kept.value.length < taken.length &&
        stripMask(kept.value, Boolean(kept.password)) !== stripMask(taken, Boolean(kept.password))
    );
}

/** Describe what a form field dropped/clamped during `BrowserPage.type` (moved from page.ts). */
export function keptValueNote(kept: KeptValue, label: string, text: string): string | undefined {
    const lines = kept.single ? text.replace(/\r\n|[\r\n]/g, " ") : text;
    const taken = kept.password ? lines : lines.trimEnd();
    const shown = kept.password
        ? `${String(kept.value.length)} of ${String(taken.length)}`
        : `"${kept.value}" of "${text}"`;

    if (isSingleCharLoss(kept, taken)) {
        return `${label} kept ${shown}${kept.password ? " characters" : ""}: a field per character may need a key at a time (press each).`;
    }

    if (!isValueCutOrDropped(kept, taken, text)) {
        return undefined;
    }

    return kept.number
        ? `${label} is a number field: it kept "${kept.value}" of "${text}".`
        : `${label} takes ${String(kept.limit)} ${kept.limit === 1 ? "character" : "characters"}: it kept ${shown}.`;
}
