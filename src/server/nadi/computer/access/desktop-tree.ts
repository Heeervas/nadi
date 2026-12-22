import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ExecutionEnv, ShellOutputInfo } from "@earendil-works/pi-durable/env";
import { withDeadline } from "../../../browser/observation.ts";
import { DESKTOP_DISPLAY } from "./desktop-commands.ts";
import { formatDesktopWindow, type DesktopWindow } from "./desktop-observation.ts";

export const DESKTOP_TREE_HELPER = "/opt/nadi/desktop-tree.py";
export const MAX_TREE_STDOUT_BYTES = 128 * 1024;
export const MAX_TREE_STDERR_BYTES = 2 * 1024;
const TREE_TIMEOUT_MS = 7_000;
const PROBE_TIMEOUT_MS = 5_000;

export const OLDER_IMAGE_SNAPSHOT_MESSAGE =
    "Desktop snapshot requires the updated Computer image (/opt/nadi/desktop-tree.py is not installed). Wait for the pending Computer image update to finish and restart or idle-cycle the Computer (or rebuild in Settings -> Computer with the reviewed saved package list). Use desktop screenshot meanwhile.";

export type DesktopTreeNode = {
    ref: string;
    role: string;
    name: string;
    appName: string;
    windowTitle: string;
    x11WindowId: string;
    states: string[];
    editable: boolean;
    x: number;
    y: number;
    w: number;
    h: number;
    path: string;
    objectId: string;
};
export type DesktopTreeSnapshot = {
    activeWindow: DesktopWindow;
    windows: { windowId: string; title: string; appName: string; active: boolean }[];
    nodes: DesktopTreeNode[];
    visited: number;
    truncated: boolean;
};
export type DesktopLocateResult =
    | { ok: true; x: number; y: number; windowId: string; focused: boolean }
    | { ok: false; stale: true; reason: string };
export type DesktopFocusResult =
    { ok: true; focused: true } | { ok: false; focused: false; reason: string };

const RUN_HELPER =
    'i=0; while [ ! -S /tmp/.X11-unix/X100 ] && [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done; [ -r /tmp/nadi/dbus-session ] && . /tmp/nadi/dbus-session; exec python3 /opt/nadi/desktop-tree.py "$@"';

function appendTailBytes(prev: Buffer, text: string, maxBytes: number): Buffer {
    const chunk = Buffer.from(text, "utf8");
    const combined = prev.length === 0 ? chunk : Buffer.concat([prev, chunk]);

    if (combined.length <= maxBytes) {
        return combined;
    }

    let start = combined.length - maxBytes;

    while (start < combined.length && (combined[start]! & 0xc0) === 0x80) {
        start++;
    }

    return combined.subarray(start);
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal === undefined) {
        return promise;
    }

    if (signal.aborted) {
        return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    }

    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));

        signal.addEventListener("abort", onAbort, { once: true });
        promise.then(
            (value) => {
                signal.removeEventListener("abort", onAbort);
                resolve(value);
            },
            (error) => {
                signal.removeEventListener("abort", onAbort);
                reject(error);
            },
        );
    });
}

/** Run `/opt/nadi/desktop-tree.py` with bounded separate stdout/stderr streams and a short deadline. */
export async function runTreeHelper<T>(
    env: ExecutionEnv,
    args: string[],
    context: Context,
    timeoutMs = TREE_TIMEOUT_MS,
): Promise<T> {
    let stdout = "";
    let stdoutBytes = 0;
    let overflow = false;
    let stderrBuf: Buffer = Buffer.alloc(0);

    const onOutput = (text: string, _ctx?: Context, info?: ShellOutputInfo) => {
        if (info?.stream === "stderr") {
            stderrBuf = appendTailBytes(stderrBuf, text, MAX_TREE_STDERR_BYTES);

            return;
        }

        const chunk = Buffer.byteLength(text, "utf8");

        if (overflow || stdoutBytes + chunk > MAX_TREE_STDOUT_BYTES) {
            overflow = true;

            return;
        }

        stdout += text;
        stdoutBytes += chunk;
    };

    const result = await withDeadline(
        () =>
            env.exec(
                ["sh", "-c", RUN_HELPER, "desktop-tree", ...args],
                {
                    env: { DISPLAY: DESKTOP_DISPLAY },
                    timeout: Math.max(1, Math.ceil(timeoutMs / 1000)),
                    onOutput,
                },
                context,
            ),
        timeoutMs,
        context.abortSignal,
    );

    if (!result.ok) {
        throw result.error;
    }

    if (overflow) {
        throw new Error(`Desktop accessibility output exceeded ${MAX_TREE_STDOUT_BYTES} bytes.`);
    }

    const stderr = stderrBuf.toString("utf8").trim();

    if (result.value.exitCode !== 0) {
        throw new Error(
            stderr || stdout.trim() || `desktop-tree exited (${result.value.exitCode})`,
        );
    }

    try {
        return JSON.parse(stdout) as T;
    } catch {
        throw new Error(
            stderr
                ? `Invalid JSON from desktop-tree (${stderr})`
                : "Invalid JSON from desktop-tree.",
        );
    }
}

const isPwd = (role: string) => role.toLowerCase().replace(/[-_]/g, " ").includes("password");
const nodeArgs = (cmd: string, n: DesktopTreeNode, extra: string[] = []) => [
    cmd,
    "--path",
    n.path,
    "--role",
    n.role,
    "--name",
    n.name,
    "--object-id",
    n.objectId,
    "--window",
    n.x11WindowId,
    ...extra,
];
const strOr = (v: unknown, fallback: string) => (typeof v === "string" ? v : fallback);

/** Format a semantic desktop snapshot cleanly, ending with `Observation: d<n>`. */
export function formatDesktopSnapshot(
    snap: DesktopTreeSnapshot,
    active: DesktopWindow,
    obsLine: string,
    header: string,
): string {
    const lines = [header, `Active: ${formatDesktopWindow(active)}.`];

    if (snap.nodes.length === 0) {
        lines.push(
            "No accessible controls found (apps like xterm or custom canvases do not expose AT-SPI; use desktop screenshot with x/y coordinates).",
        );
    } else {
        let prev: string | undefined;

        for (const n of snap.nodes) {
            const key = `${n.x11WindowId}|${n.appName}|${n.windowTitle}`;

            if (key !== prev) {
                prev = key;
                const tag = n.x11WindowId && n.x11WindowId === active.windowId ? " [active]" : "";

                lines.push(
                    `Window ${n.x11WindowId || "unknown"} "${n.windowTitle || "untitled"}" (${n.appName})${tag}:`,
                );
            }

            const states = n.states.length > 0 ? ` [${n.states.join(", ")}]` : "";

            lines.push(
                `[${n.ref}] ${n.role}${n.name ? ` "${n.name}"` : ""}${states}${isPwd(n.role) ? " (value redacted)" : ""}`,
            );
        }
    }

    if (snap.truncated) {
        lines.push(`(Truncated after ${snap.nodes.length} controls / ${snap.visited} visited.)`);
    }

    return [...lines, obsLine].join("\n");
}

/** Per-Computer-start probe and AT-SPI2 helper calls (reset on `computer.onStop`). */
export class DesktopTree {
    #available: Promise<boolean> | undefined;
    reset = () => void (this.#available = undefined);

    async isAvailable(
        env: ExecutionEnv,
        context: Context,
        timeoutMs = PROBE_TIMEOUT_MS,
    ): Promise<boolean> {
        context.abortSignal?.throwIfAborted();

        if (this.#available === undefined) {
            const sec = Math.max(1, Math.ceil(timeoutMs / 1000));
            const probe = withDeadline(
                (signal) =>
                    env.exec(
                        ["test", "-x", DESKTOP_TREE_HELPER],
                        { timeout: sec },
                        { ...BACKGROUND_CONTEXT, abortSignal: signal },
                    ),
                timeoutMs,
            ).then((r) => {
                if (!r.ok) {
                    throw r.error;
                }

                return r.value.exitCode === 0;
            });

            const wrapped = probe.catch((error) => {
                if (this.#available === wrapped) {
                    this.#available = undefined;
                }

                throw error;
            });

            this.#available = wrapped;
            // Prevent unhandled rejection if every caller aborts before the shared probe fails.
            wrapped.catch(() => undefined);
        }

        return raceAbort(this.#available, context.abortSignal);
    }

    async snapshot(
        env: ExecutionEnv,
        context: Context,
        maxChars = 8_000,
        maxNodes = 250,
    ): Promise<DesktopTreeSnapshot> {
        const raw = await runTreeHelper<Record<string, unknown>>(
            env,
            ["snapshot", "--max-chars", String(maxChars), "--max-nodes", String(maxNodes)],
            context,
        );

        if (raw.ok !== true || !Array.isArray(raw.nodes)) {
            throw new Error(strOr(raw.reason, "Desktop accessibility snapshot failed."));
        }

        const active = (raw.activeWindow ?? {}) as Partial<DesktopWindow>;

        return {
            activeWindow: {
                windowId: strOr(active.windowId, "none"),
                windowTitle: strOr(active.windowTitle, "none"),
            },
            windows: Array.isArray(raw.windows)
                ? (raw.windows as DesktopTreeSnapshot["windows"])
                : [],
            nodes: raw.nodes as DesktopTreeNode[],
            visited: typeof raw.visited === "number" ? raw.visited : 0,
            truncated: raw.truncated === true,
        };
    }

    async locate(
        env: ExecutionEnv,
        node: DesktopTreeNode,
        editable: boolean,
        context: Context,
    ): Promise<DesktopLocateResult> {
        const raw = await runTreeHelper<Record<string, unknown>>(
            env,
            nodeArgs("locate", node, ["--editable", editable ? "1" : "0"]),
            context,
        );

        return raw.ok === true && typeof raw.x === "number" && typeof raw.y === "number"
            ? {
                  ok: true,
                  x: Math.round(raw.x),
                  y: Math.round(raw.y),
                  windowId: strOr(raw.windowId, node.x11WindowId),
                  focused: raw.focused === true,
              }
            : {
                  ok: false,
                  stale: true,
                  reason: strOr(raw.reason, "target control is no longer available"),
              };
    }

    async focusCheck(
        env: ExecutionEnv,
        node: DesktopTreeNode,
        context: Context,
    ): Promise<DesktopFocusResult> {
        const raw = await runTreeHelper<Record<string, unknown>>(
            env,
            nodeArgs("focus-check", node),
            context,
        );

        return raw.ok === true && raw.focused === true
            ? { ok: true, focused: true }
            : {
                  ok: false,
                  focused: false,
                  reason: strOr(raw.reason, "element did not receive keyboard focus"),
              };
    }
}
