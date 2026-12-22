import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { checkObsIdAndBarrier, isAbortError, withDeadline } from "../../../browser/observation.ts";
import { describe } from "../../../runtime/errors.ts";
import { onDisplay, screenshot } from "./desktop-commands.ts";
import type { DesktopTreeNode } from "./desktop-tree.ts";

const DESKTOP_RECONCILE_TIMEOUT_MS = 5_000;

export type DesktopWindow = { windowId: string; windowTitle: string };
export type DesktopObservation = DesktopWindow & {
    id: string;
    needsAck: boolean;
    at: number;
    refs?: ReadonlyMap<string, DesktopTreeNode>;
};
export type DesktopReconcileResult =
    | { ok: true; obs: DesktopObservation; image: string }
    | { ok: false; reason: string; window?: DesktopWindow };

const NONE_WINDOW: DesktopWindow = { windowId: "none", windowTitle: "none" };
const ACTIVE_WINDOW_SCRIPT = `id=$(xdotool getactivewindow 2>/dev/null || true)
[ -n "$id" ] && printf '%s\\n%s' "$id" "$(xdotool getwindowname "$id" 2>/dev/null || true)" || true`;

function parseActiveWindow(output: string): DesktopWindow {
    const [rawId = "", ...rest] = output.replace(/\r/g, "").split("\n");
    const windowId = rawId.trim();

    if (windowId === "") {
        return NONE_WINDOW;
    }

    const title = rest.join(" ").trim();

    return { windowId, windowTitle: title === "" ? "none" : title };
}

export async function probeActiveWindow(
    env: ExecutionEnv,
    context: Context,
    timeoutMs = DESKTOP_RECONCILE_TIMEOUT_MS,
): Promise<DesktopWindow> {
    const sec = Math.max(1, Math.ceil(timeoutMs / 1000));

    return parseActiveWindow(
        await withDeadline(
            () => onDisplay(env, ["sh", "-c", ACTIVE_WINDOW_SCRIPT], context, sec),
            timeoutMs,
            context.abortSignal,
        ),
    );
}

function snapshotSignature(win: DesktopWindow, nodes: readonly DesktopTreeNode[]): string {
    return JSON.stringify([
        win.windowId,
        win.windowTitle,
        nodes.map((n) => [n.objectId, n.path, n.role, n.name, n.editable, n.x11WindowId, n.states]),
    ]);
}

export class DesktopObservations {
    readonly #byRoot = new Map<string, DesktopObservation>();
    readonly #lastSnap = new Map<string, { sig: string; nodes: DesktopTreeNode[] }>();
    #seq = 0;
    #refSeq = 0;

    get = (rootId: string) => this.#byRoot.get(rootId);
    clear = (rootId: string) => {
        this.#byRoot.delete(rootId);
        this.#lastSnap.delete(rootId);
    };
    clearAll = () => {
        this.#byRoot.clear();
        this.#lastSnap.clear();
    };

    /**
     * Assign monotonic refs for a snapshot without reassigning prior refs to different controls.
     * Unchanged consecutive snapshots reuse identical refs so repeat-guard detects stuck loops.
     */
    assignRefs(
        rootId: string,
        win: DesktopWindow,
        rawNodes: readonly DesktopTreeNode[],
    ): { nodes: DesktopTreeNode[]; refs: Map<string, DesktopTreeNode> } {
        const sig = snapshotSignature(win, rawNodes);
        const prev = this.#lastSnap.get(rootId);
        const nodes =
            prev !== undefined && prev.sig === sig && this.#byRoot.get(rootId)?.refs !== undefined
                ? prev.nodes
                : rawNodes.map((node) => ({ ...node, ref: `d${++this.#refSeq}` }));

        this.#lastSnap.set(rootId, { sig, nodes });

        return { nodes, refs: new Map(nodes.map((node) => [node.ref, node])) };
    }

    record(
        rootId: string,
        win: DesktopWindow,
        needsAck: boolean,
        refs?: ReadonlyMap<string, DesktopTreeNode>,
    ): DesktopObservation {
        const obs: DesktopObservation = {
            id: `d${++this.#seq}`,
            ...win,
            needsAck,
            at: Date.now(),
            ...(refs !== undefined ? { refs } : {}),
        };

        this.#byRoot.set(rootId, obs);

        if (refs === undefined) {
            this.#lastSnap.delete(rootId);
        }

        return obs;
    }

    block(rootId: string, win: DesktopWindow = NONE_WINDOW): void {
        this.#byRoot.set(rootId, { id: "", ...win, needsAck: true, at: Date.now() });
        this.#lastSnap.delete(rootId);
    }

    acknowledge(rootId: string, obsId: string | undefined): void {
        const obs = this.#byRoot.get(rootId);

        if (obs?.needsAck && obs.id !== "" && obsId === obs.id) {
            obs.needsAck = false;
        }
    }

    clearExcept(rootId: string): void {
        for (const key of this.#byRoot.keys()) {
            if (key !== rootId) {
                this.#byRoot.delete(key);
                this.#lastSnap.delete(key);
            }
        }
    }
}

export const desktopObservationLine = (obs: DesktopObservation) => `Observation: ${obs.id}`;
export const sameDesktopWindow = (a: DesktopWindow, b: DesktopWindow) =>
    a.windowId === b.windowId && a.windowTitle === b.windowTitle;
export const formatDesktopWindow = (win: DesktopWindow) =>
    win.windowId === "none" ? "no active window" : `window ${win.windowId} ("${win.windowTitle}")`;
export const hasDesktopBarrier = (obs: DesktopObservation | undefined, obsId: string | undefined) =>
    obs?.needsAck === true && (obs.id === "" || obsId !== obs.id);

export const checkFreshDesktopState = (
    obs: DesktopObservation | undefined,
    obsId: string | undefined,
    live: DesktopWindow,
): string | undefined =>
    checkObsIdAndBarrier(obs, obsId, "snapshot or screenshot") ??
    (obs && !sameDesktopWindow(obs, live)
        ? `active window changed from ${formatDesktopWindow(obs)} to ${formatDesktopWindow(live)}`
        : undefined);

export async function reconcileDesktop(
    env: ExecutionEnv,
    context: Context,
    observations: DesktopObservations,
    rootId: string,
    knownWindow?: DesktopWindow,
): Promise<DesktopReconcileResult> {
    context.abortSignal?.throwIfAborted();
    const deadline = Date.now() + DESKTOP_RECONCILE_TIMEOUT_MS;
    let win = knownWindow;

    try {
        win ??= await probeActiveWindow(env, context, deadline - Date.now());
        const remaining = deadline - Date.now();
        const image = await withDeadline(
            () => screenshot(env, context, Math.max(1, Math.min(5, Math.ceil(remaining / 1000)))),
            remaining,
            context.abortSignal,
        );

        context.abortSignal?.throwIfAborted();

        return { ok: true, obs: observations.record(rootId, win, true), image };
    } catch (error) {
        if (isAbortError(error, context.abortSignal)) {
            throw error;
        }

        observations.block(rootId, win);

        return { ok: false, reason: describe(error), ...(win ? { window: win } : {}) };
    }
}
