import { fork, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BrowserError } from "../../browser/backend.ts";

import {
    BROWSER_RELEASE,
    BROWSER_VERSION,
    camofoxChildEnv,
    ublockDirectory,
} from "./dependencies.ts";

const PACKAGE = "@askjo/camofox-browser";
const VERSION = "1.19.0";

export { BROWSER_RELEASE, BROWSER_VERSION, ublockDirectory } from "./dependencies.ts";

export type WorkerMode = "host" | "computer";

const HOST_START_MS = 30_000;

export const COMPUTER_START_MS = 60_000;
const GRACE_MS = 3200;

export const SMOKE_GRACE_MS = 10_000;
const EXIT_MS = 300;

export function workerStartMs(mode: WorkerMode): number {
    return mode === "computer" ? COMPUTER_START_MS : HOST_START_MS;
}

const USE_CHROMIUM = "Turn off the Camofox extension to use Chromium again.";
const REPAIR_RUNTIME =
    "The Camofox runtime is damaged or does not match this version of Nadi. Repair or remove it in Settings, or turn off the Camofox extension to use Chromium again.";

export type Settings = {
    disableDefaultAddons: boolean;
    isolateBots: readonly string[];
    indexedDB: boolean;
    checkpointMs: number;
    tabIdleMs: number;
};

export type Runtime = { entry: string; cache: string; root: string };
export type RuntimeProbe =
    | { status: "ready"; runtime: Runtime }
    | { status: "absent" }
    | { status: "invalid"; reason: string; unreadable?: true };

function jsonFile(path: string): Record<string, unknown> {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));

    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("Expected a JSON object.");
    }

    return value as Record<string, unknown>;
}

function browserBinary(cache: string): string {
    switch (process.platform) {
        case "win32":
            return join(cache, "camoufox.exe");
        case "darwin":
            return join(cache, "Camoufox.app", "Contents", "MacOS", "camoufox");
        default:
            return join(cache, "camoufox-bin");
    }
}

/** Distinguish an absent install from a present runtime that is damaged or version-mismatched. */
export function probeRuntime(
    dataDir: string,
    override = process.env.NADI_CAMOFOX_RUNTIME,
): RuntimeProbe {
    const root = resolve(dataDir, "camofox");
    const installed = resolve(override ?? join(root, "runtime"));
    let exists = false;

    try {
        lstatSync(installed);
        exists = true;

        if (!statSync(installed).isDirectory()) {
            return { status: "invalid", reason: REPAIR_RUNTIME };
        }
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;

        if (!exists && code === "ENOENT" && override === undefined) {
            return { status: "absent" };
        }

        return { status: "invalid", reason: REPAIR_RUNTIME };
    }

    const pkg = join(installed, "node_modules", PACKAGE);
    const entry = join(pkg, "server.js");
    const cache = join(installed, "camoufox");

    try {
        const manifest = jsonFile(join(pkg, "package.json"));
        const binary = jsonFile(join(cache, "version.json"));

        if (
            manifest.name === PACKAGE &&
            manifest.version === VERSION &&
            binary.version === BROWSER_VERSION &&
            binary.release === BROWSER_RELEASE &&
            statSync(entry).isFile() &&
            statSync(browserBinary(cache)).isFile()
        ) {
            return { status: "ready", runtime: { entry, cache, root } };
        }
    } catch (error) {
        if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) {
            return {
                status: "invalid",
                reason: "The Camofox runtime manifest could not be read. Repair or remove it in Settings, or turn off the Camofox extension to use Chromium again.",
                unreadable: true,
            };
        }
    }

    return { status: "invalid", reason: REPAIR_RUNTIME };
}

export function runtimeAt(
    dataDir: string,
    override = process.env.NADI_CAMOFOX_RUNTIME,
): Runtime | undefined {
    const probed = probeRuntime(dataDir, override);

    if (probed.status === "ready") {
        return probed.runtime;
    }

    if (probed.status === "invalid" && probed.unreadable) {
        throw new BrowserError("The Camofox runtime manifest could not be read.");
    }

    return undefined;
}

function interval(value: unknown, fallback: number, min: number, max: number): number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max
        ? value
        : fallback;
}

export function readSettingsFile(root: string): Record<string, unknown> {
    try {
        return jsonFile(join(root, "settings.json"));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw new BrowserError("Camofox settings could not be read.");
        }
    }

    return {};
}

export function loadSettings(root: string): Settings {
    const value = readSettingsFile(root);
    const bots = value.isolateBots;

    if (
        bots !== undefined &&
        (!Array.isArray(bots) || bots.some((id) => typeof id !== "string" || id.length === 0))
    ) {
        throw new BrowserError("Camofox isolateBots must be an array of bot IDs.");
    }

    return {
        disableDefaultAddons: value.disableDefaultAddons === true,
        indexedDB: value.indexedDB === true,
        isolateBots: bots ?? [],
        checkpointMs: interval(value.checkpointMs, 5000, 1000, 60_000),
        tabIdleMs: interval(value.tabIdleMs, 8 * 3600_000, 30 * 60_000, 7 * 24 * 3600_000),
    };
}

async function installKey(root: string): Promise<string> {
    const path = join(root, "access-key");
    const generated = randomBytes(32).toString("hex");

    try {
        await writeFile(path, generated, { flag: "wx", mode: 0o600 });

        return generated;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
            throw error;
        }
    }

    const key = await readFile(path, "utf8");

    if (!/^[0-9a-f]{64}$/.test(key)) {
        throw new BrowserError("The Camofox access key file is invalid.");
    }

    return key;
}

function workerEnv(
    runtime: Runtime,
    folder: string,
    scratch: string,
    key: string,
    settings: Settings,
    { mode, graceMs }: { mode: WorkerMode; graceMs: number },
): NodeJS.ProcessEnv {
    return {
        ...camofoxChildEnv(),
        HOME: folder,
        USERPROFILE: folder,
        APPDATA: folder,
        LOCALAPPDATA: folder,
        TMP: scratch,
        TEMP: scratch,
        TMPDIR: scratch,
        XDG_CACHE_HOME: scratch,
        // The browser's own copy of a download has no size limit: keep it out of a scratch folder in memory.
        ...(scratch !== folder && { NADI_CFX_DOWNLOADS: join(folder, "browser-downloads") }),
        XDG_CONFIG_HOME: folder,
        // Do not attach this headless browser to the desktop's document portal (which can outlive it).
        DBUS_SESSION_BUS_ADDRESS: "disabled:",
        GTK_USE_PORTAL: "0",
        NODE_ENV: "production",
        CAMOUFOX_INSTALL_DIR: runtime.cache,
        PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
        ...(settings.disableDefaultAddons
            ? {}
            : { NADI_CFX_UBLOCK_PATH: ublockDirectory(runtime.cache) }),
        CAMOFOX_PORT: "0",
        CAMOFOX_BIND_HOST: "127.0.0.1",
        CAMOFOX_ACCESS_KEY: key,
        CAMOFOX_CRASH_REPORT_ENABLED: "false",
        ENABLE_VNC: "false",
        NADI_CFX_COMPUTER: String(mode === "computer"),
        CAMOFOX_INTERACTIVE: mode === "computer" ? "desktop" : "off",
        ...(mode === "computer" && { DISPLAY: ":100", GDK_BACKEND: "x11" }),
        CAMOFOX_DISABLE_DEFAULT_ADDONS: String(settings.disableDefaultAddons),
        SESSION_TIMEOUT_MS: String(settings.tabIdleMs * 2),
        TAB_INACTIVITY_MS: String(settings.tabIdleMs),
        BROWSER_IDLE_TIMEOUT_MS: "300000",
        CAMOFOX_SHUTDOWN_TIMEOUT_MS: String(graceMs + EXIT_MS),
        NADI_CFX_CHECKPOINTS: join(runtime.root, "profiles"),
        NADI_CFX_CHECKPOINT_MS: String(settings.checkpointMs),
        NADI_CFX_INDEXED_DB: String(settings.indexedDB),
    };
}

function ready(child: ChildProcess, startMs: number, cancelled?: AbortSignal): Promise<number> {
    return new Promise((resolve, reject) => {
        const fail = () =>
            finish(
                new BrowserError(
                    "Camofox did not start. Repair or reinstall it in Settings → Browser.",
                ),
            );
        const timer = setTimeout(fail, startMs);
        const abort = () => finish(new BrowserError("The Camofox browser is stopping."));

        const onMessage = (data: { port?: unknown; startupError?: unknown } | null) => {
            const port = data?.port;

            if (typeof data?.startupError === "string") {
                finish(new BrowserError(data.startupError));
            } else if (
                typeof port === "number" &&
                Number.isInteger(port) &&
                port > 0 &&
                port <= 65535
            ) {
                finish(undefined, port);
            }
        };

        function finish(error?: BrowserError, port?: number) {
            clearTimeout(timer);
            cancelled?.removeEventListener("abort", abort);
            child.off("message", onMessage);
            child.off("exit", fail);
            child.off("error", fail);

            if (error !== undefined) {
                reject(error);
            } else {
                resolve(port!);
            }
        }

        child.on("message", onMessage);
        child.once("exit", fail);
        child.once("error", fail);
        cancelled?.addEventListener("abort", abort, { once: true });

        if (cancelled?.aborted) {
            abort();
        }
    });
}

function exitedWithin(exited: Promise<void>, ms: number, force?: AbortSignal): Promise<boolean> {
    if (force?.aborted) {
        return Promise.resolve(false);
    }

    return new Promise((resolve) => {
        const done = (result: boolean) => {
            clearTimeout(timer);
            force?.removeEventListener("abort", abort);
            resolve(result);
        };

        const abort = () => done(false);
        const timer = setTimeout(abort, ms);

        force?.addEventListener("abort", abort, { once: true });
        void exited.then(() => done(true));
    });
}

async function stopChild(
    child: ChildProcess,
    exited: Promise<void>,
    graceMs = GRACE_MS,
    force?: AbortSignal,
): Promise<boolean> {
    if (child.connected) {
        child.send("close", () => {});
    }

    if (await exitedWithin(exited, graceMs, force)) {
        return child.exitCode === 0;
    }

    // Only the worker handle is ours to signal. Firefox sees EOF on its Playwright pipe.
    if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
    }

    if (!(await exitedWithin(exited, EXIT_MS))) {
        child.channel?.unref();
        child.stderr?.destroy();
        child.unref();
    }

    return false;
}

export type Worker = {
    pid: number;
    base: string;
    key: string;
    folder: string;
    /** Throwaway browser files; the same as `folder` on the Computer. */
    scratch: string;
    exited: Promise<void>;
    stop(force?: AbortSignal): Promise<void>;
};

const DIAG_TOKEN = /^[a-zA-Z0-9_-]{1,32}$/;
const DIAG_STRINGS = ["holder", "phase", "eventKind", "reason", "errorName"] as const;
const DIAG_NUMBERS = ["elapsedMs", "holderAgeMs", "phaseAgeMs", "generation"] as const;
const DIAG_BOOLEANS = ["aborted", "frameInFlight", "checkpointInFlight"] as const;

function appendDiagFields(parts: string[], data: Record<string, unknown>): void {
    for (const key of DIAG_NUMBERS) {
        const value = data[key];

        if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
            parts.push(`${key}=${Math.round(value)}`);
        }
    }

    for (const key of DIAG_STRINGS) {
        const value = data[key];

        if (typeof value === "string" && DIAG_TOKEN.test(value)) {
            parts.push(`${key === "errorName" ? "error" : key}=${value}`);
        }
    }

    for (const key of DIAG_BOOLEANS) {
        if (typeof data[key] === "boolean") {
            parts.push(`${key}=${data[key]}`);
        }
    }
}

export function formatDiagnostic(
    raw: unknown,
): { line: string; bucket: "busy" | "other" } | undefined {
    if (typeof raw !== "object" || raw === null) {
        return undefined;
    }

    const data = raw as Record<string, unknown>;
    const op = typeof data.op === "string" && DIAG_TOKEN.test(data.op) ? data.op : undefined;
    const outcome =
        typeof data.outcome === "string" && DIAG_TOKEN.test(data.outcome)
            ? data.outcome
            : undefined;

    if (op === undefined || outcome === undefined) {
        return undefined;
    }

    const parts = [`Camofox [host] op=${op}`, `outcome=${outcome}`];

    appendDiagFields(parts, data);

    return { line: parts.join(" "), bucket: outcome === "busy" ? "busy" : "other" };
}

export function diagnosticLogger(log?: (line: string) => void): (raw: unknown) => void {
    const windows = { busy: { start: 0, count: 0 }, other: { start: 0, count: 0 } };

    return (raw) => {
        if (!log) {
            return;
        }

        const formatted = formatDiagnostic(raw);

        if (formatted === undefined) {
            return;
        }

        const state = windows[formatted.bucket];
        const now = Date.now();

        if (now - state.start >= 10_000) {
            state.start = now;
            state.count = 0;
        }

        if (state.count < 10) {
            state.count++;
            log(formatted.line);
        }
    };
}

function attachWorkerLogs(
    child: ChildProcess,
    tail: (chunk: string) => void,
    log?: (line: string) => void,
): void {
    const logDiagnostic = diagnosticLogger(log);

    child.stderr!.setEncoding("utf8").on("data", tail);
    child.on("error", () => log?.("The Camofox child process reported an error."));
    child.on("message", (value) => {
        if (value === "checkpoint-failed") {
            log?.("Camofox could not save a login checkpoint; the previous checkpoint was kept.");
        } else if (typeof value === "object" && value !== null && "diagnostic" in value) {
            logDiagnostic((value as { diagnostic: unknown }).diagnostic);
        }
    });
}

export async function startWorker(
    runtime: Runtime,
    settings: Settings,
    log?: (line: string) => void,
    cancelled?: AbortSignal,
    mode: WorkerMode = "host",
    graceMs = GRACE_MS,
): Promise<Worker> {
    try {
        return await launchWorker(runtime, settings, { mode, graceMs }, log, cancelled);
    } catch (error) {
        cancelled?.throwIfAborted();
        const cause =
            error instanceof BrowserError
                ? error.message
                : "Camofox could not start. Check the server log and repair the runtime.";

        if (!(error instanceof BrowserError)) {
            log?.(
                `Camofox startup failed (${(error as NodeJS.ErrnoException).code ?? "unexpected error"}).`,
            );
        }

        throw new BrowserError(`${cause} ${USE_CHROMIUM}`);
    }
}

async function launchWorker(
    runtime: Runtime,
    settings: Settings,
    { mode, graceMs }: { mode: WorkerMode; graceMs: number },
    log?: (line: string) => void,
    cancelled?: AbortSignal,
): Promise<Worker> {
    if (!settings.disableDefaultAddons) {
        const manifest = join(ublockDirectory(runtime.cache), "manifest.json");

        if (!(await stat(manifest).catch(() => undefined))?.isFile()) {
            throw new BrowserError(
                "Camofox's uBlock Origin is missing. Repair the runtime or disable default add-ons.",
            );
        }
    }

    await mkdir(runtime.root, { recursive: true, mode: 0o700 });
    const key =
        mode === "computer" ? randomBytes(32).toString("hex") : await installKey(runtime.root);

    cancelled?.throwIfAborted();
    const folder = await mkdtemp(
        mode === "computer" ? "/tmp/nadi/cfx-run-" : join(runtime.root, "run-"),
    );

    // The throwaway browser profile is rewritten all the time. The system temp folder is often in memory, which
    // spares the disk; NADI_CAMOFOX_TMPDIR names another one when TMPDIR is on disk. Saved logins are elsewhere.
    const scratch =
        mode === "computer"
            ? folder
            : await mkdtemp(
                  join(process.env.NADI_CAMOFOX_TMPDIR?.trim() || tmpdir(), "nadi-cfx-"),
              ).catch(() => folder);

    const removeFolders = async () => {
        await rm(scratch, { recursive: true, force: true });
        await rm(folder, { recursive: true, force: true });
    };

    if (cancelled?.aborted) {
        await removeFolders();
        cancelled.throwIfAborted();
    }

    const child = fork(fileURLToPath(new URL("./worker.mjs", import.meta.url)), [runtime.entry], {
        cwd: folder,
        env: workerEnv(runtime, folder, scratch, key, settings, { mode, graceMs }),
        execArgv: [],
        ...(mode === "computer" && { execPath: "/usr/local/bin/nadi-camofox-worker" }),
        stdio: ["ignore", "ignore", "pipe", "ipc"],
        windowsHide: true,
    });
    const exited = new Promise<void>((done) =>
        child.once(child.pid === undefined ? "close" : "exit", () => done()),
    );
    let stopping: Promise<void> | undefined;
    const stop = (force?: AbortSignal) =>
        (stopping ??= stopChild(child, exited, graceMs, force).then(async (clean) => {
            if (clean) {
                await removeFolders();
            } else if (mode === "computer") {
                throw new BrowserError("Computer Camofox did not shut down cleanly.");
            } else {
                log?.(
                    `Camofox did not shut down cleanly; a browser may remain. Kept its run folder: ${folder} (temporary files: ${scratch})`,
                );
            }
        }));
    let stderr = "";

    const tail = (chunk: string) => {
        stderr = (stderr + chunk).slice(-4096);
    };

    attachWorkerLogs(child, tail, log);

    try {
        const port = await ready(child, workerStartMs(mode), cancelled);

        child.stderr!.off("data", tail).resume();

        return {
            pid: child.pid!,
            base: `http://127.0.0.1:${port}`,
            key,
            folder,
            scratch,
            exited,
            stop,
        };
    } catch (error) {
        await stop(AbortSignal.abort()).catch(() =>
            log?.("Could not verify cleanup after the Camofox startup failure."),
        );

        if (stderr.trim() !== "") {
            log?.(`Camofox startup stderr (tail): ${stderr.replaceAll(key, "[redacted]").trim()}`);
        }

        throw error;
    }
}
