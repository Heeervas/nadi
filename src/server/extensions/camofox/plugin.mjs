import { dirname, join } from "node:path";
import { rm } from "node:fs/promises";
import { actions, ControlRejected } from "./controls.mjs";
import { registerCheckpoints } from "./checkpoints.mjs";
import {
    captureDownloads,
    captureManualDownloads,
    manualDownloads,
    prepareManualClose,
    discardDownloads,
    downloadFolder,
    upload,
    UploadRejected,
} from "./transfers.mjs";

import {
    cancelComputerDownload,
    checkComputerUpload,
    folderFor,
    saveComputerDownload,
    saveManualDownload,
} from "./computer/files.mjs";

// Fixed window geometry conflicts with runtime viewport resizing in Camoufox 152. Leave all other settings alone.
function allowResize({ options }) {
    const keys = Object.keys(options.env).filter((key) => /^CAMOU_CONFIG_\d+$/.test(key));

    keys.sort((a, b) => Number(a.slice(13)) - Number(b.slice(13)));
    const config = JSON.parse(keys.map((key) => options.env[key]).join(""));

    for (const field of ["innerWidth", "innerHeight", "outerWidth", "outerHeight"]) {
        delete config[`window.${field}`];
    }

    delete config["document.body.clientWidth"];
    delete config["document.body.clientHeight"];
    config.allowMainWorld = true; // Only the explicit evaluate action uses it; payment reads stay isolated.

    for (const key of keys) {
        delete options.env[key];
    }

    const text = JSON.stringify(config);
    const chunk = process.platform === "win32" ? 2047 : 32767;

    for (let i = 0; i < text.length; i += chunk) {
        options.env[`CAMOU_CONFIG_${i / chunk + 1}`] = text.slice(i, i + chunk);
    }
}

function launchProblem(error) {
    const detail = String(error);
    const abi = /NODE_MODULE_VERSION (\d+)/.exec(detail)?.[1];

    if (abi) {
        return `Camofox cannot start: its SQLite binary is ABI ${abi}, but Node ${process.versions.node} needs ABI ${process.versions.modules}. Reinstall its runtime for this Node version.`;
    }

    return "Camofox could not launch its browser. Check the server log and repair the runtime.";
}

function listenReady(app, ensureBrowser) {
    const listen = app.listen.bind(app);

    app.listen = (...args) => {
        const server = listen(...args);

        server.once("listening", async () => {
            const address = server.address();

            if (address?.address !== "127.0.0.1" || !process.connected) {
                server.close();

                return;
            }

            try {
                await ensureBrowser();
                process.send?.({ port: address.port }, () => {});
            } catch (error) {
                console.error(error);
                process.send?.({ startupError: launchProblem(error) }, () => {});
            }
        });

        return server;
    };
}

function logLine(chat, level, text) {
    chat.logs.push({ seq: ++chat.logSeq, at: Date.now(), level, text: text.slice(0, 2048) });

    if (chat.logs.length > 100) {
        chat.logs.shift();
    }
}

function newChat(root, userId) {
    return {
        userId,
        root,
        folder: downloadFolder(root),
        pages: new Map(),
        downloads: new Map(),
        downloadSeq: 0,
        logs: [],
        logSeq: 0,
        dialogSeq: 0,
        viewport: undefined,
        loading: false,
        loads: 0,
        framesInFlight: 0,
        pending: undefined,
        pendingTrace: undefined,
    };
}

/** An address as logs show it: never a `user:password@` part. */
function shown(address) {
    try {
        const url = new URL(address);

        url.username = "";
        url.password = "";

        return url.href;
    } catch {
        return address;
    }
}

/** The site each browser context last signed in to (it holds one sign-in): a refusal from it shows as failed. */
const answered = new WeakMap();
const signInKey = ({ origin, scheme, realm }) => `${origin} ${scheme} ${realm}`;
/** By page: the sign-in its site asks for, and the address it refused. */
const requests = new WeakMap();
/** A realm past this is no sign-in to offer: it would only fill the panel's state. */
const REALM_MAX = 1024;

/**
 * A top-level load the site refused for want of an HTTP sign-in (Basic or Digest) shows the panel's card over that
 * page; any other top-level answer clears it. Firefox already cancelled its own prompt, so the 401 page is what loads.
 */
function noteSignIn(page, response) {
    try {
        if (!response.request().isNavigationRequest() || response.frame() !== page.mainFrame()) {
            return;
        }
    } catch {
        return;
    }

    const challenge = response.status() === 401 ? signInRequest(response) : undefined;

    if (challenge === undefined) {
        requests.delete(page);
    } else {
        const failed = answered.get(page.context()) === signInKey(challenge);

        requests.set(page, { auth: { ...challenge, failed }, url: response.url() });
    }
}

/** The page's sign-in request, if it still shows. */
const signInOf = (page) => requests.get(page)?.auth;

function signInRequest(response) {
    // Repeated headers come joined by newlines, and one header may list several, as `Negotiate, Basic realm="…"`.
    for (const line of (response.headers()["www-authenticate"] ?? "").split("\n")) {
        const offered = /(?:^|,)\s*(basic|digest)(?=\s|$)/i.exec(line);

        if (offered === null) {
            continue;
        }

        const realm = /realm\s*=\s*"([^"]*)"/i.exec(line.slice(offered.index))?.[1] ?? "";

        try {
            const origin = new URL(response.url()).origin;

            return /^https?:/.test(origin) && realm.length <= REALM_MAX
                ? { origin, realm, scheme: offered[1].toLowerCase() }
                : undefined;
        } catch {
            return undefined;
        }
    }

    return undefined;
}

/** Sign-ins in progress by browser context: it holds one sign-in at a time, so they never overlap. */
const signing = new WeakMap();

/** Answer the card: the profile's context signs in to that site alone, and the page loads again. */
function signIn(page, body) {
    const context = page.context();
    const next = (signing.get(context) ?? Promise.resolve()).then(() => retry(page, body));

    signing.set(
        context,
        next.catch(() => {}),
    );

    return next;
}

/** Whether the site took the sign-in: only its answer to the refused address, loaded again, says so. */
async function retry(page, { origin, realm, scheme, username, password }) {
    const request = requests.get(page);
    const auth = request?.auth;

    // Only the request the owner saw: the page may have moved on while the card was open.
    if (auth?.origin !== origin || auth.realm !== realm || auth.scheme !== scheme) {
        return false;
    }

    requests.delete(page);

    if (typeof username !== "string" || typeof password !== "string") {
        return false;
    }

    try {
        // For this origin only: Playwright passes `origin` on to Firefox, which answers no other site with it.
        await page.context().setHTTPCredentials({ username, password, origin });
        answered.set(page.context(), signInKey(auth));
        const response = await page.goto(request.url, { waitUntil: "commit", timeout: 30_000 });
        let first = response?.request();

        while (first?.redirectedFrom()) {
            first = first.redirectedFrom();
        }

        return response?.status() !== 401 && first?.url() === request.url;
    } catch (error) {
        // Nothing loaded in its place: the page still asks.
        if (!requests.has(page)) {
            requests.set(page, request);
        }

        throw error;
    }
}

function tabGroup(session, tabId) {
    return [...(session?.tabGroups.entries() ?? [])].find(([, group]) => group.has(tabId));
}

function watchDialogs(page, chat) {
    // Preserve any existing dialog listener; if none is registered, keep Playwright's default auto-dismiss.
    const hadHandler = (page.listenerCount?.("dialog") ?? 0) > 0;

    page.on("dialog", (dialog) => {
        logLine(chat, "dialog", `${dialog.type()}: ${dialog.message()}`);
        chat.dialogSeq = chat.logSeq;

        if (!hadHandler) {
            void dialog.dismiss().catch(() => {});
        }
    });
}

function watchTabs(ctx, chats, manualGroups, profileRoot) {
    ctx.events.on("tab:created", ({ userId, tabId, page }) => {
        const [groupKey, group] = tabGroup(ctx.sessions.get(userId), tabId) ?? [];
        const root = group?.keys().next().value;

        if (typeof root !== "string" || !/^[\w-]+$/.test(root)) {
            return;
        }

        const chat = chats.get(root) ?? newChat(root, userId);

        chats.set(root, chat);
        chat.pages.set(tabId, page);
        const manual = computer && /^manual-[a-f0-9-]{36}$/.test(groupKey);

        if (manual) {
            const transfers =
                manualGroups.get(groupKey) ??
                manualDownloads(join(profileRoot, "manual-downloads", groupKey));

            manualGroups.set(groupKey, transfers);
            captureManualDownloads(page, transfers, saveManualDownload);
        } else {
            captureDownloads(page, chat);
        }

        page.on("response", (response) => noteSignIn(page, response));
        page.on("console", (msg) => logLine(chat, msg.type(), msg.text()));
        page.on("pageerror", (error) => logLine(chat, "error", error.message));
        watchDialogs(page, chat);
        page.on("framenavigated", (frame) => {
            if (frame === page.mainFrame()) {
                logLine(chat, "nav", shown(frame.url()));
            }
        });
        page.on("crash", () => emitDiagnostic({ op: "lifecycle", outcome: "page-crash" }));
        page.on("close", () => {
            chat.pages.delete(tabId);

            if (chat.pages.size === 0) {
                chats.delete(root);

                if (!manual) {
                    void discardDownloads(chat).catch(() => {});
                }
            }
        });
    });
}

const STATUS_TIMEOUT_MS = 1500;
const SLOW_OP_MS = 2000;
const STALL_OP_MS = 10_000;
const EMPTY_STATUS = { title: "", canGoBack: false, canGoForward: false };

function emitDiagnostic(event) {
    if (!computer && process.connected) {
        process.send?.({ diagnostic: event }, () => {});
    }
}

function classifyLifecycleReason(raw) {
    const text = String(raw ?? "").toLowerCase();

    if (/rss|mem|oom|pressure/.test(text)) {
        return "browser-rss-pressure";
    }

    if (/health|probe|hang|watchdog/.test(text)) {
        return "health-probe-failed";
    }

    if (/disconnect|exit|closed|died|crash/.test(text)) {
        return "browser-disconnected";
    }

    if (/idle|timeout|expir/.test(text)) {
        return "idle";
    }

    if (/shutdown|close|manual|delete|destroy/.test(text)) {
        return "normal-close";
    }

    return "unknown";
}

function watchLifecycle(events) {
    let generation = 0;

    events.on("browser:launched", () => {
        generation++;
        emitDiagnostic({ op: "lifecycle", outcome: "browser-launched", generation });
    });
    events.on("browser:restart", (payload) => {
        emitDiagnostic({
            op: "lifecycle",
            outcome: "browser-restart",
            reason: classifyLifecycleReason(payload?.reason ?? payload),
        });
    });
    events.on("session:destroying", (payload) => {
        emitDiagnostic({
            op: "lifecycle",
            outcome: "session-destroying",
            reason: classifyLifecycleReason(payload?.reason),
        });
    });
}

async function status(page, chat) {
    let timer;
    const timed = new Promise((resolve) => {
        timer = setTimeout(() => resolve(EMPTY_STATUS), STATUS_TIMEOUT_MS);
    });
    const content = await Promise.race([
        page
            .evaluate(() => ({
                title: document.title,
                canGoBack: window.navigation?.canGoBack ?? history.length > 1,
                canGoForward: window.navigation?.canGoForward ?? false,
            }))
            .catch(() => EMPTY_STATUS),
        timed,
    ]).finally(() => clearTimeout(timer));

    return {
        ...content,
        url: shown(page.url()),
        loading: chat.loading,
        ...(signInOf(page) === undefined ? {} : { auth: signInOf(page) }),
        logSeq: chat.logSeq,
        dialogSeq: chat.dialogSeq,
        logs: chat.logs,
        downloads: Array.from(chat.downloads.values(), ({ item }) => item),
    };
}

async function screenshot(page, { fullPage }) {
    const frame = await page.evaluate(
        (full) => ({
            width: innerWidth,
            height: full
                ? Math.max(innerHeight, document.documentElement.scrollHeight)
                : innerHeight,
        }),
        fullPage === true,
    );
    const clip =
        fullPage === true
            ? { x: 0, y: 0, width: frame.width, height: Math.min(frame.height, 8000) }
            : undefined;
    const bytes = await page.screenshot({
        type: "jpeg",
        quality: 75,
        scale: "css",
        timeout: 2500,
        ...(clip ? { clip, fullPage: true } : {}),
    });

    return {
        data: bytes.toString("base64"),
        width: frame.width,
        height: clip?.height ?? frame.height,
        scale: 1,
    };
}

async function activePage(chat, mark) {
    mark?.("active-page");
    // When the site opens a popup (including a sign-in), its opener's chat sees it, not another chat in the profile.
    const page = Array.from(chat.pages.values()).at(-1);

    if (page === undefined || page.isClosed()) {
        throw new Error("This page has closed");
    }

    if (
        chat.viewport &&
        (page.viewportSize()?.width !== chat.viewport.width ||
            page.viewportSize()?.height !== chat.viewport.height)
    ) {
        mark?.("resize");
        await actions.resize(page, chat.viewport);
    }

    return page;
}

const computer = process.env.NADI_CFX_COMPUTER === "true";

function navigate(page, body, chat) {
    if (computer && !/^https?:\/\//i.test(body.url) && body.url !== "about:blank") {
        return { error: "Computer Camofox opens web addresses only, not local files." };
    }

    return actions.navigate(page, body, chat);
}

function operations(flush) {
    return {
        ...actions,
        navigate,
        signin: signIn,
        upload: (page, body) => upload(page, body, computer ? checkComputerUpload : undefined),
        ...(computer && {
            "download-folder": (_page, body) => folderFor(body),
            "save-download": saveComputerDownload,
        }),
        status: () => null,
        screenshot,
        frame: screenshot,
        clear: (_page, _body, chat) => {
            chat.logs.length = 0;
            chat.logSeq++;
        },
        cancel: async (_page, { guid }, chat) => {
            if (computer) {
                await cancelComputerDownload(chat, guid);
            } else {
                chat.downloads.get(guid)?.abort();
            }
        },
        checkpoint: (_page, _body, chat, session) => {
            const saving = flush(chat.userId, session);

            return computer
                ? saving
                : saving.catch(() => process.send?.("checkpoint-failed", () => {}));
        },
        resize: async (page, body, chat) => {
            await actions.resize(page, body);
            chat.viewport = { width: body.width, height: body.height };
        },
    };
}

function createTrace(op) {
    const now = Date.now();
    const trace = {
        op,
        startedAt: now,
        phase: "active-page",
        phaseStartedAt: now,
        eventKind: undefined,
        abortedAt: 0,
    };

    const mark = (phase, eventKind) => {
        trace.phase = phase;
        trace.phaseStartedAt = Date.now();

        if (eventKind !== undefined) {
            trace.eventKind = eventKind;
        }
    };

    return { trace, mark };
}

function traceFields(trace, now = Date.now()) {
    return {
        phase: trace.phase,
        phaseAgeMs: Math.max(0, now - trace.phaseStartedAt),
        ...(trace.eventKind === undefined ? {} : { eventKind: trace.eventKind }),
    };
}

async function act(chat, session, action, body, op) {
    const page = await activePage(chat, body.mark);
    const result = await action(page, body, chat, session);

    if (op === "input") {
        return { result, ack: true };
    }

    body.mark?.("status");

    return { result, state: await status(page, chat) };
}

function replyBusy(res, chat, op) {
    const now = Date.now();
    const trace = chat.pendingTrace;
    const holder = trace?.op;
    const holderAgeMs = trace ? Math.max(0, now - trace.startedAt) : 0;

    emitDiagnostic({
        op,
        outcome: "busy",
        ...(holder ? { holder, holderAgeMs, ...traceFields(trace, now) } : { holderAgeMs }),
    });

    return res.status(409).json({
        error: "The page is busy.",
        ...(holder ? { holder, holderAgeMs } : {}),
    });
}

function replyError(res, op, startedAt, error, aborted, trace) {
    // Never log upstream errors with payloads (for example text typed into a login form).
    const uploadRejected = error instanceof UploadRejected;
    const controlRejected = error instanceof ControlRejected;
    const rejected = uploadRejected || controlRejected;

    if (!rejected) {
        emitDiagnostic({
            op,
            outcome: aborted ? "aborted" : "error",
            elapsedMs: Date.now() - startedAt,
            errorName: error instanceof Error ? error.name : "Error",
            ...(trace ? traceFields(trace) : {}),
        });
    }

    if (!res.destroyed) {
        res.status(rejected ? 422 : 502).json({
            error: uploadRejected
                ? "Invalid workspace upload"
                : controlRejected
                  ? String(error.message || "Control rejected.").slice(0, 300)
                  : `Camofox ${op} failed.`,
            ...(controlRejected ? { rejected: true } : {}),
        });
    }
}

function watchAbort(res, trace) {
    const cancelled = new AbortController();

    const stop = () => {
        if (trace && trace.abortedAt === 0) {
            trace.abortedAt = Date.now();
        }

        cancelled.abort();
    };

    res.once("close", stop);

    if (res.destroyed) {
        stop();
    }

    return { signal: cancelled.signal, detach: () => res.off("close", stop) };
}

async function serve(req, res, ctx, chats, ops, checkpointInFlight) {
    const { user, tab, op } = req.params;
    const chat = chats.get(tab);
    const session = ctx.sessions.get(user);
    const group = tabGroup(session, tab)?.[1];

    if (!chat || chat.userId !== user || !group || session._closing) {
        return res.status(404).json({ error: "Tab not found for chat" });
    }

    if (!Object.hasOwn(ops, op)) {
        return res.status(400).json({ error: "Unknown browser action" });
    }

    // A user evaluate may never resolve. It must not hold the tab's input lock after the caller times out.
    const background = ["status", "frame", "stop", "evaluate", "visible"].includes(op);

    if (chat.pending && !background) {
        return replyBusy(res, chat, op);
    }

    session.lastAccess = Date.now();
    group.get(tab).toolCalls++;

    const startedAt = Date.now();
    const { trace, mark } = background ? { trace: undefined, mark: undefined } : createTrace(op);
    const { signal, detach } = watchAbort(res, trace);
    const frameDelta = Number(op === "frame");

    chat.framesInFlight += frameDelta;

    try {
        const body = { ...req.body, signal, mark };
        const reply = await dispatch(chat, session, ops[op], body, op, {
            background,
            trace,
            checkpointInFlight,
        });
        const elapsedMs = Date.now() - startedAt;

        if (!background && elapsedMs >= SLOW_OP_MS) {
            emitDiagnostic({ op, outcome: "slow", elapsedMs, ...traceFields(trace) });
        }

        res.set("Cache-Control", "no-store").json(reply);
    } catch (error) {
        replyError(res, op, startedAt, error, signal.aborted, trace);
    } finally {
        chat.framesInFlight = Math.max(0, chat.framesInFlight - frameDelta);
        detach();
    }
}

/** What a load returns when a newer one replaced it before the page committed. */
const SUPERSEDED = { navigate: {}, reload: null, go: false };

function startStallTimer(chat, trace, checkpointInFlight) {
    if (!trace) {
        return undefined;
    }

    return setTimeout(() => {
        const now = Date.now();

        emitDiagnostic({
            op: trace.op,
            outcome: "stalled",
            holderAgeMs: Math.max(0, now - trace.startedAt),
            aborted: trace.abortedAt > 0,
            frameInFlight: chat.framesInFlight > 0,
            checkpointInFlight: checkpointInFlight(),
            ...traceFields(trace, now),
        });
    }, STALL_OP_MS).unref();
}

/**
 * A load nobody waits for (the panel's address bar, reload, back and forward) only starts it: the page stays free for
 * input and resizing, and a newer load replaces it, as in any browser. Every other action has the page to itself.
 */
async function dispatch(
    chat,
    session,
    action,
    body,
    op,
    { background, trace, checkpointInFlight },
) {
    const load = Object.hasOwn(SUPERSEDED, op);
    const holds = !background && !(load && body.wait === false);
    const seq = load ? ++chat.loads : chat.loads;

    const run =
        holds || !load
            ? action
            : async (...args) => {
                  // A newer load may have reached the page while this one waited for it.
                  if (chat.loads !== seq) {
                      return SUPERSEDED[op];
                  }

                  try {
                      const result = await action(...args);

                      return chat.loads === seq ? result : SUPERSEDED[op];
                  } catch (error) {
                      // Playwright rejects a load that a newer one interrupted.
                      if (chat.loads !== seq) {
                          return SUPERSEDED[op];
                      }

                      throw error;
                  }
              };

    const pending = act(chat, session, run, body, op);
    let stallTimer;

    if (holds) {
        chat.pending = pending;
        chat.pendingTrace = trace;
        stallTimer = startStallTimer(chat, trace, checkpointInFlight);
    }

    if (load) {
        chat.loading = true;
    }

    const reply = await pending.finally(() => {
        clearTimeout(stallTimer);

        if (chat.pending === pending) {
            chat.pending = undefined;
            chat.pendingTrace = undefined;
        }

        if (load && chat.loads === seq) {
            chat.loading = false;
        }
    });

    if (reply.state !== undefined) {
        reply.state.loading = chat.loading;
    }

    return reply;
}

function manualCloseRoutes(app, groups) {
    app.post("/nadi/manual-downloads/:group", async (req, res) => {
        const { group } = req.params;
        const manual = groups.get(group);

        if (req.body?.report === true) {
            groups.delete(group);

            if (manual && !manual.failed) {
                await rm(manual.folder, { recursive: true, force: true }).catch(() => {});
            }

            res.json({ failed: manual?.failed ?? 0, canceled: manual?.canceled ?? 0 });

            return;
        }

        res.json({ ready: !manual || (await prepareManualClose(manual)) });
    });
}

export async function register(app, ctx) {
    const root = process.env.NADI_CFX_CHECKPOINTS;
    const interval = Number(process.env.NADI_CFX_CHECKPOINT_MS);

    if (!root || !Number.isSafeInteger(interval) || interval < 1000) {
        throw new Error("Missing Nadi checkpoint configuration");
    }

    const { flush, drain, inFlight } = await registerCheckpoints(
        ctx,
        root,
        interval,
        process.env.NADI_CFX_INDEXED_DB === "true",
    );
    const chats = new Map();
    const manualGroups = new Map();

    ctx.plugin.registerVirtualDisplayProvider(() => ({ get: () => undefined, kill: () => {} }));
    ctx.events.on("browser:launching", allowResize);
    ctx.events.on("session:creating", ({ contextOptions }) => {
        contextOptions.viewport = null;
        delete contextOptions.deviceScaleFactor;
    });
    watchLifecycle(ctx.events);
    watchTabs(ctx, chats, manualGroups, dirname(root));
    listenReady(app, ctx.ensureBrowser);
    app.use("/nadi", ctx.auth());

    if (computer) {
        manualCloseRoutes(app, manualGroups);
        app.post("/nadi/flush/:user", async (req, res) => {
            const { user } = req.params;

            try {
                const session = ctx.sessions.get(user);

                if (session) {
                    await flush(user, session);
                }

                res.json({ saved: true });
            } catch {
                res.status(503).json({ error: "Could not save Computer Camofox profile." });
            }
        });
        app.post("/nadi/drain", async (_req, res) => {
            try {
                await drain();
                res.json({ saved: true });
            } catch {
                res.status(503).json({ error: "Could not save Computer Camofox profiles." });
            }
        });
    }

    const ops = operations(flush);

    app.post("/nadi/:user/:tab/:op", (req, res) => serve(req, res, ctx, chats, ops, inFlight));
}
