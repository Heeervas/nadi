#!/usr/bin/env node
/**
 * Nadi server. Run it through `bin/nadi.js`, which restarts it when the app asks to (exit code 75).
 *
 *   node bin/nadi.js [--host 127.0.0.1] [--port 8787] [--cwd DIR] [--data DIR] [--rotate-token]
 *
 * Under the launcher (`NADI_LAUNCHER=1` with an IPC channel) the server reports `ready` instead of printing its
 * sign-in links, and takes `access` messages that say how other devices reach it (a tunnel's public URL).
 * A launcher that can update Nadi sets `NADI_LAUNCHER_UPDATE=1`: the server asks it over IPC, then exits with code 76.
 * `NADI_SUPERVISED=1` allows app-requested restarts. The matching `PI_POCKET_*` names are fallbacks only.
 */
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { networkInterfaces, homedir } from "node:os";
import { join, resolve } from "node:path";
// Only types from the app here: its modules load below, after the signal handlers (loading takes a moment).
import { refuseNewerDataVersion, stampDataVersion } from "../data-version.ts";
import { refuseDuringRestore } from "../restore-marker.ts";
import type { AccessInfo, NadiApp } from "./app.ts";
import { APP_ROOT, dataDir } from "./runtime/paths.ts";
import { DYNAMIC_ROOTS, serveStatic } from "./http/assets.ts";
import type { createHandler } from "./http.ts";
import type { UpdateRequest } from "./nadi/updates.ts";

const RESTART_CODE = 75;
/** Stopped for an update that the launcher accepted: it installs it and starts the server again. */
const UPDATE_CODE = 76;
const UPDATE_ANSWER_MS = 3000;
/**
 * The server cannot start as configured (for example, the port is taken). On a first start the launcher gives up; after
 * the server has run, it keeps trying, since the port may still be closing or the address may come back.
 */
const CONFIG_ERROR_CODE = 78;
const launcher =
    (process.env.NADI_LAUNCHER ?? process.env.PI_POCKET_LAUNCHER) === "1" &&
    typeof process.send === "function";
const supervised = (process.env.NADI_SUPERVISED ?? process.env.PI_POCKET_SUPERVISED) === "1";
const launcherUpdate = launcher && process.env.NADI_LAUNCHER_UPDATE === "1";
const launcherRestartRecommended =
    launcher && process.env.NADI_LAUNCHER_RESTART_RECOMMENDED === "1";
const hostCutoverUntil = process.env.NADI_HOST_CUTOVER_UNTIL ?? process.env.NOID_HOST_CUTOVER_UNTIL;

delete process.env.NADI_LAUNCHER_UPDATE;
delete process.env.NADI_LAUNCHER_RESTART_RECOMMENDED;
delete process.env.PI_POCKET_LAUNCHER;
delete process.env.PI_POCKET_SUPERVISED;
delete process.env.NOID_HOST_CUTOVER_UNTIL;

// Node read the launcher's cache path at startup; commands Pi runs must not cache into the server's folder.
// A cache supplied by the operator has no launcher marker and stays available to child commands.
if ((process.env.NADI_COMPILE_CACHE ?? process.env.NOID_COMPILE_CACHE) === "1") {
    delete process.env.NODE_COMPILE_CACHE;
}

delete process.env.NADI_COMPILE_CACHE;
delete process.env.NOID_COMPILE_CACHE;

const envHost = process.env.NADI_HOST ?? process.env.PI_POCKET_HOST;
const envPort = process.env.NADI_PORT ?? process.env.PI_POCKET_PORT;

function parseArgs(argv: string[]) {
    const options = {
        host: envHost ?? "127.0.0.1",
        port: Number(envPort ?? 8787),
        cwd: process.cwd(),
        rotateToken: false,
    };
    let data: string | undefined;

    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index]!;

        const value = () => {
            const next = argv[++index];

            if (next === undefined) {
                throw new Error(`${arg} needs a value`);
            }

            return next;
        };

        if (arg === "--host") {
            options.host = value();
        } else if (arg === "--port" || arg === "-p") {
            options.port = Number(value());
        } else if (arg === "--cwd") {
            options.cwd = resolve(value());
        } else if (arg === "--data") {
            data = value();
        } else if (arg === "--rotate-token") {
            options.rotateToken = true;
        } else if (arg === "--help" || arg === "-h") {
            console.log(
                "nadi [--host 127.0.0.1] [--port 8787] [--cwd DIR] [--data DIR] [--rotate-token]",
            );
            process.exit(0);
        } else {
            throw new Error(`Unknown argument: ${arg}`);
        }
    }

    if (!Number.isInteger(options.port) || options.port <= 0) {
        throw new Error("--port must be a number");
    }

    return { ...options, data: dataDir(data) };
}

const options = parseArgs(process.argv.slice(2));

// Publish the selected root, including --data, for extensions and child commands.
process.env.NADI_DIR = options.data;
delete process.env.NOID_DIR;
delete process.env.PI_POCKET_DIR;
delete process.env.PI_POCKET_ACCESS;
delete process.env.PI_POCKET_HOST;
delete process.env.PI_POCKET_PORT;
// The data folder holds the database, sign-in tokens, push keys, and uploads: only this user may open it, also when
// --data named a folder that already existed.
refuseDuringRestore(options.data);
refuseNewerDataVersion(options.data);
mkdirSync(options.data, { recursive: true, mode: 0o700 });
chmodSync(options.data, 0o700);

/** How long stopping may wait for running work to stop (above Computer Camofox's 16 s drain, below launcher 19 s SIGKILL). */
const STOP_LIMIT_MS = 18_000;

let app: NadiApp | undefined;

let stopWatching = () => {};

let stopping = false;
/** A stop asked for while starting, done once the start finishes. */
let stopWhenStarted: number | undefined;

const stop = async (code: number) => {
    if (app === undefined) {
        stopWhenStarted ??= code;

        return;
    }

    if (stopping) {
        return;
    }

    stopping = true;
    stopWatching();
    server.close();
    server.closeAllConnections();

    try {
        // A tool or model stream that ignores its abort must not hold a restart (and the phone's only way in) forever.
        // The timer holds the process: if nothing else did, Node would end it before `process.exit` gave the code.
        const limit = new Promise<false>((resolve) => setTimeout(resolve, STOP_LIMIT_MS, false));

        // Leave time after forcing the worker for Node to observe its exit and for Nadi to release its lock.
        const forceBrowserStop = AbortSignal.timeout(STOP_LIMIT_MS - 500);

        const closed = await Promise.race([app.close(forceBrowserStop).then(() => true), limit]);

        if (!closed) {
            console.error(
                "Nadi shutdown timed out. Do not rely on a fresh Computer Camofox checkpoint.",
            );
        }
    } catch (error) {
        console.error(
            "Nadi shutdown failed. Do not rely on a fresh Computer Camofox checkpoint.",
            error,
        );
    }

    process.exit(code);
};

// Signals before anything slow (loading the app, opening the database): Node's default for SIGUSR2 and SIGHUP ends
// the process mid-start.
process.on("SIGINT", () => void stop(0));
process.on("SIGTERM", () => void stop(0));
// The terminal closed.
process.on("SIGHUP", () => void stop(0));
process.on("SIGUSR2", () => void stop(RESTART_CODE));
process.on("unhandledRejection", (error) => console.error("Unhandled rejection:", error));

if (launcher) {
    // The launcher is gone (killed, or its terminal closed): stop instead of holding the port and the database.
    process.on("disconnect", () => void stop(0));
    process.on("message", (message: { type?: string; access?: AccessInfo }) => {
        if (message?.type === "access" && app !== undefined) {
            app.setReach(message.access);
        }
    });
}

/** Ask the launcher to update once this server exits with `UPDATE_CODE`. Rejects unless it agrees. */
function requestUpdate(update: UpdateRequest): Promise<void> {
    const id = randomUUID();

    return new Promise((resolve, reject) => {
        const settle = (problem?: string) => {
            clearTimeout(timer);
            process.off("message", onMessage);

            if (problem === undefined) {
                resolve();
            } else {
                reject(new Error(problem));
            }
        };

        const onMessage = (message: { type?: string; id?: string; reason?: string }) => {
            if (message?.id !== id) {
                return;
            }

            if (message.type === "update-accepted") {
                settle();
            } else if (message.type === "update-rejected") {
                settle(message.reason ?? "The launcher refused the update.");
            }
        };

        const timer = setTimeout(() => {
            // It may still read the request later: take it back, so it does not block the next one.
            process.send?.({ type: "update-cancel", id }, () => {});
            settle("The launcher did not answer. Nothing was changed. Try again.");
        }, UPDATE_ANSWER_MS);

        process.on("message", onMessage);
        process.send!({ type: "update-request", id, ...update }, (error: Error | null) => {
            if (error) {
                settle("The launcher cannot be reached. Nothing was changed.");
            }
        });
    });
}

/** Answers requests once the app is open. */
let handle: ReturnType<typeof createHandler> | undefined;
/** Settles once `handle` is set: requests that came while the app opened are answered then. */
let openedNow!: () => void;
const ready = new Promise<void>((resolve) => {
    openedNow = resolve;
});
/** How long a request waits for the app to open before it is told to come back. */
const OPEN_WAIT_MS = 30_000;

const server = createServer((request, response) => {
    if (handle !== undefined) {
        return void handle(request, response);
    }

    // While the app opens (most of a start is loading Pi's packages and resuming work): its own files at once, so a
    // browser loads the page meanwhile, and anything else as soon as the app is open, not after a retry.
    if (request.method === "GET" || request.method === "HEAD") {
        let parts: string[] | undefined;

        try {
            parts = decodeURIComponent(new URL(request.url ?? "/", "http://nadi.local").pathname)
                .split("/")
                .filter((part) => part !== "");
        } catch {
            parts = undefined;
        }

        if (parts !== undefined && !DYNAMIC_ROOTS.has(parts[0] ?? "")) {
            response.setHeader("x-content-type-options", "nosniff");

            if (serveStatic(request, response, parts)) {
                return;
            }
        }
    }

    const waiting = setTimeout(() => {
        if (!response.headersSent) {
            response.writeHead(503, {
                "content-type": "text/plain; charset=utf-8",
                "retry-after": "2",
                "cache-control": "no-store",
            });
            response.end("Nadi is starting…");
        }
    }, OPEN_WAIT_MS);

    void ready.then(() => {
        clearTimeout(waiting);

        if (!response.headersSent && !response.destroyed) {
            void handle!(request, response);
        }
    });
});

// The whole request must arrive within this: long enough for a 50 MB upload on a slow phone connection. Event streams
// and long polls are GET requests without a body, so their time on the connection does not count.
server.requestTimeout = 15 * 60_000;
server.headersTimeout = 60_000;

// Take the port before opening the database: opening resumes interrupted work, which must not start in a process
// that then exits because it cannot serve.
try {
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(options.port, options.host, () => {
            server.off("error", reject);
            resolve();
        });
    });
} catch (error) {
    const code = (error as NodeJS.ErrnoException).code;

    console.error(
        code === "EADDRINUSE"
            ? `Port ${options.port} is already in use on ${options.host}. Is Nadi already running? Pick another with --port.`
            : `Could not listen on ${options.host}:${options.port}: ${(error as Error).message}`,
    );
    process.exit(CONFIG_ERROR_CODE);
}

server.on("error", (error) => console.error("Server error:", error));

// Pi's packages one at a time (most of a start), with a turn of the event loop after each: a page asked for meanwhile
// is served between them (its own files, above), not after the whole load. The app's import then finds them loaded.
for (const load of [
    () => import("@earendil-works/chord"),
    () => import("@earendil-works/pi-ai"),
    () => import("@earendil-works/pi-durable"),
    () => import("@earendil-works/pi-coding-agent"),
]) {
    await load();
    await new Promise((resolve) => setImmediate(resolve));
}

const [{ NadiApp: App }, { createHandler: makeHandler }, { watchTree }, { seedStarterTemplates }] =
    await Promise.all([
        import("./app.ts"),
        import("./http.ts"),
        import("./extension-runtime/reload.ts"),
        import("./nadi/tools/tool-templates.ts"),
    ]);

try {
    const ownerHome =
        process.platform === "win32"
            ? process.env.USERPROFILE || homedir()
            : process.env.HOME || homedir();

    seedStarterTemplates(ownerHome);
} catch (error) {
    console.error("Could not seed starter tool templates:", error);
}

const opened = await App.open({
    dataDir: options.data,
    defaultCwd: options.cwd,
    supervised,
    hostCutoverUntil,
    shutdownPending: () => stopWhenStarted !== undefined,
});

app = opened;

try {
    stampDataVersion(options.data);
} catch (error) {
    // Without the stamp, an older Nadi would later open data it does not understand.
    console.error(
        `Could not record the data version in ${options.data}, so Nadi does not start: ${(error as Error).message} Check the folder's free space and permissions, then start Nadi again.`,
    );
    await stop(1);
}

if (options.rotateToken) {
    opened.config.rotateOwnerToken();
    console.log("Rotated the owner token; old owner links no longer work.");
}

handle = makeHandler({
    app: opened,
    listen: { host: options.host, port: options.port },
    restart: () => void stop(RESTART_CODE),
    launcherUpdate,
    launcherRestartRecommended,
    requestUpdate,
    update: () => void stop(UPDATE_CODE),
    localOwner: true,
});
openedNow();
stopWatching = (() => {
    const stops = [watchTree(join(APP_ROOT, "web"), (file) => opened.reloadClients(file))];

    opened.loader.watch();
    opened.themes.watch();

    return () => {
        for (const each of stops) {
            each();
        }
    };
})();

const token = encodeURIComponent(opened.config.ownerToken);

if (launcher) {
    process.send?.({
        type: "ready",
        host: options.host,
        port: options.port,
        loginPath: `/login?token=${token}`,
    });
} else {
    const hosts = new Set<string>([
        options.host === "0.0.0.0" || options.host === "::" ? "127.0.0.1" : options.host,
    ]);

    if (options.host === "0.0.0.0" || options.host === "::") {
        for (const list of Object.values(networkInterfaces())) {
            for (const net of list ?? []) {
                if (net.family === "IPv4" && !net.internal) {
                    hosts.add(net.address);
                }
            }
        }
    }

    console.log("\nNadi is running.");
    console.log(`  data:     ${options.data}`);
    console.log(`  sessions: new sessions start in ${options.cwd}`);
    // a browser on this machine needs no sign-in; other devices do.
    console.log(
        `  Open http://localhost:${options.port} on this machine. Other devices sign in as the owner with one of these (keep them private):`,
    );

    for (const host of hosts) {
        console.log(`    http://${host}:${options.port}/login?token=${token}`);
    }

    console.log("  Other devices: open the app's menu and use “Sign in another device”.\n");
}

if (stopWhenStarted !== undefined) {
    void stop(stopWhenStarted);
}
