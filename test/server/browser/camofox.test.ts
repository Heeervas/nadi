import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { execFileSync } from "node:child_process";
import { createServer, type RequestListener, type Server } from "node:http";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { BrowserEngines } from "../../../src/server/browser/engine.ts";
import { Browsers } from "../../../src/server/browser.ts";
import { VIEWPORTS } from "../../../src/server/browser/viewport.ts";
import { CamofoxBackend } from "../../../src/server/extensions/camofox/backend.ts";
import { CamofoxClient, CamofoxError } from "../../../src/server/extensions/camofox/client.ts";
import {
    diagnosticLogger,
    formatDiagnostic,
    loadSettings,
    runtimeAt,
    SMOKE_GRACE_MS,
    startWorker,
    workerStartMs,
} from "../../../src/server/extensions/camofox/runtime.ts";
import { CamofoxTab } from "../../../src/server/extensions/camofox/tab.ts";

async function sandbox(t: TestContext): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "cfx-test-"));

    t.after(() => rm(root, { force: true, recursive: true }));

    return root;
}

async function serve(t: TestContext, handler: RequestListener) {
    const server = createServer(handler);

    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    t.after(() => closeServer(server));

    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

function closeServer(server: Server) {
    return new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
    });
}

test("manual close waits for placement and keeps bytes when placement fails", async (t) => {
    const folder = await sandbox(t);
    const { manualDownloads, captureManualDownloads, prepareManualClose } = await import(
        new URL("../../../src/server/extensions/camofox/transfers.mjs", import.meta.url).href
    );
    const page = new EventEmitter();
    const manual = manualDownloads(folder);
    const placing = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();

    captureManualDownloads(page, manual, async () => {
        placing.resolve();
        await finish.promise;

        throw new Error("destination not writable");
    });
    page.emit("download", {
        suggestedFilename: () => "test.txt",
        createReadStream: async () => Readable.from([Buffer.from("test bytes")]),
        delete: async () => {},
    });
    await placing.promise;
    const closed = prepareManualClose(manual);

    assert.equal(manual.closing, false);
    finish.resolve();
    assert.equal(await closed, true);
    assert.equal(manual.failed, 1);
    const [file] = await readdir(folder);

    assert.equal(await readFile(join(folder, file!), "utf8"), "test bytes");
});

function mountinfo(roots: readonly string[]): () => string {
    return () =>
        roots.map((root, i) => `${i + 1} 1 0:${i + 1} / ${root} rw - ext4 /dev/vda rw`).join("\n");
}

test("Computer Camofox uploads allow home volume or same managed /nadi/bots/<slug> workspace and keep downloads on home volume", async () => {
    const { checkComputerUpload, folderFor } = (await import(
        new URL("../../../src/server/extensions/camofox/computer/files.mjs", import.meta.url).href
    )) as {
        checkComputerUpload(
            workspace: string,
            path: string,
            configured?: string,
            mountinfo?: string | (() => string | Promise<string>),
        ): Promise<void>;
        folderFor(
            input: { workspace: string; conversation: number },
            mountinfo?: string | (() => string | Promise<string>),
            fsOps?: {
                realpath: (path: string) => Promise<string>;
                stat: (path: string) => Promise<{ isDirectory(): boolean }>;
            },
        ): Promise<string>;
    };

    const mounted = mountinfo(["/", "/home/nadi", "/nadi"]);
    const homeOnly = mountinfo(["/", "/home/nadi"]);
    const nestedNadi = mountinfo(["/", "/home/nadi", "/nadi", "/nadi/bots/om/secret"]);
    const nestedBots = mountinfo(["/", "/home/nadi", "/nadi", "/nadi/bots"]);
    const nestedHome = mountinfo(["/", "/home/nadi", "/home/nadi/bots/om/secret"]);

    await checkComputerUpload(
        "/home/nadi/bots/om",
        "/home/nadi/bots/om/report.pdf",
        "/home/nadi/bots/om",
        homeOnly,
    );
    await checkComputerUpload(
        "/home/nadi/bots/om",
        "/home/nadi/bots/om/report.pdf",
        "/home/noid/bots/om",
        homeOnly,
    );
    await checkComputerUpload(
        "/nadi/bots/om",
        "/nadi/bots/om/report.pdf",
        "/nadi/bots/om",
        mounted,
    );
    await checkComputerUpload(
        "/nadi/bots/om/sub",
        "/nadi/bots/om/sub/report.pdf",
        "/nadi/bots/om/sub",
        mounted,
    );

    const refused: [string, string, string, () => string][] = [
        ["/nadi/bots/om", "/nadi/bots/om/report.pdf", "/nadi/bots/om", homeOnly],
        ["/nadi/bots/om", "/nadi/bots/om/secret/key.txt", "/nadi/bots/om", nestedNadi],
        ["/nadi/bots/om", "/nadi/bots/om/report.pdf", "/nadi/bots/om", nestedBots],
        [
            "/home/nadi/bots/om",
            "/home/nadi/bots/om/secret/key.txt",
            "/home/nadi/bots/om",
            nestedHome,
        ],
        ["/nadi", "/nadi/file.txt", "/nadi", mounted],
        ["/nadi/bots", "/nadi/bots/om/report.pdf", "/nadi/bots", mounted],
        ["/nadi/shared", "/nadi/shared/file.txt", "/nadi/shared", mounted],
        ["/nadi/bots/om", "/nadi/bots/other/report.pdf", "/nadi/bots/om", mounted],
        // Configured workspace replaced by a symlink to another bot's folder (Sol review MAJOR #1).
        ["/nadi/bots/other", "/nadi/bots/other/secret.txt", "/nadi/bots/om", mounted],
        ["/home/nadi/bots/other", "/home/nadi/bots/other/secret.txt", "/nadi/bots/om", mounted],
        [
            "/home/nadi/bots/other",
            "/home/nadi/bots/other/secret.txt",
            "/home/nadi/bots/om",
            homeOnly,
        ],
        ["/nadi/bots/om/sub", "/nadi/bots/om/other.txt", "/nadi/bots/om/sub", mounted],
        [
            "/opt/data",
            "/opt/data/file.txt",
            "/opt/data",
            mountinfo(["/", "/home/nadi", "/nadi", "/opt/data"]),
        ],
        [
            "/mnt/agents-workspaces/om",
            "/mnt/agents-workspaces/om/file.txt",
            "/mnt/agents-workspaces/om",
            mountinfo(["/", "/home/nadi", "/nadi", "/mnt/agents-workspaces"]),
        ],
    ];

    for (const [workspace, path, configured, mounts] of refused) {
        await assert.rejects(
            checkComputerUpload(workspace, path, configured, mounts),
            /Computer home volume or in the same managed \/nadi\/bots\/<bot> workspace/,
            `expected ${configured} (${workspace}) -> ${path} to be refused`,
        );
    }

    assert.equal(
        await folderFor({ workspace: "/nadi/bots/om", conversation: 42 }, mounted),
        "/home/nadi/shared/downloads/chats/42",
    );
    // Redirected /nadi or /home/nadi workspace never routes downloads into another bot's Downloads (Sol review MAJOR #2).
    const redirectedFs = {
        realpath: async () => "/home/nadi/bots/other",
        stat: async () => ({ isDirectory: () => true }),
    };

    assert.equal(
        await folderFor({ workspace: "/nadi/bots/om", conversation: 42 }, mounted, redirectedFs),
        "/home/nadi/shared/downloads/chats/42",
    );
    assert.equal(
        await folderFor(
            { workspace: "/home/nadi/bots/om", conversation: 42 },
            mounted,
            redirectedFs,
        ),
        "/home/nadi/shared/downloads/chats/42",
    );
    await assert.rejects(
        folderFor({ workspace: "/nadi/bots/om", conversation: 42 }, mountinfo(["/", "/nadi"])),
        /Computer home volume/,
    );
});

test("worker refuses to start without its plugin bridge and keeps its startup diagnostic", async (t) => {
    const root = await sandbox(t);
    const entry = join(root, "stub.mjs");
    const logs: string[] = [];

    const before = process.env.NADI_CAMOFOX_TMPDIR;

    process.env.NADI_CAMOFOX_TMPDIR = root;
    t.after(() => {
        if (before === undefined) {
            delete process.env.NADI_CAMOFOX_TMPDIR;
        } else {
            process.env.NADI_CAMOFOX_TMPDIR = before;
        }
    });
    await writeFile(entry, 'console.error("fixture stderr tail", process.env.TMPDIR);');
    await assert.rejects(
        startWorker(
            { root, entry, cache: root },
            { ...loadSettings(root), disableDefaultAddons: true },
            (line) => logs.push(line),
        ),
        /did not apply its Nadi plugin bridge/,
    );
    assert.ok(
        logs.some((line) => line.includes(`fixture stderr tail ${join(root, "nadi-cfx-")}`)),
        "NADI_CAMOFOX_TMPDIR holds the throwaway files",
    );
});

test("worker enforces host/computer start limits, smoke shutdown grace, and CAMOFOX_SHUTDOWN_TIMEOUT_MS", async (t) => {
    assert.deepEqual(
        [workerStartMs("host"), workerStartMs("computer"), SMOKE_GRACE_MS],
        [30_000, 60_000, 10_000],
    );
    const root = await sandbox(t);
    const seenEnv: string[] = [];
    let gate = Promise.withResolvers<string>();
    let arrived = Promise.withResolvers<void>();
    const origin = await serve(t, async (req, res) => {
        seenEnv.push(new URL(req.url!, "http://127.0.0.1").searchParams.get("env") ?? "");
        arrived.resolve();
        res.setHeader("connection", "close").end(await gate.promise);
    });

    const step = async (reply: string, tickMs = 0) => {
        await arrived.promise;

        if (tickMs > 0) {
            t.mock.timers.tick(tickMs);
        }

        const prev = gate;

        gate = Promise.withResolvers<string>();
        arrived = Promise.withResolvers<void>();
        prev.resolve(reply);
    };

    await mkdir(join(root, "lib"), { recursive: true });
    await writeFile(
        join(root, "lib", "plugins.js"),
        'export async function loadPlugins() { return ["nadi"]; }',
    );
    const entry = join(root, "stub.mjs");

    await writeFile(
        entry,
        `import "./lib/plugins.js"; const env = process.env.CAMOFOX_SHUTDOWN_TIMEOUT_MS;
process.on("SIGTERM", async () => { if ((await (await fetch("${origin}/stop?env=" + env)).text()) === "clean") process.exit(0); });
if ((await (await fetch("${origin}/start?env=" + env)).text()) === "ok") process.send({ port: 43210 }); else setInterval(() => {}, 60_000);`,
    );
    const settings = { ...loadSettings(root), disableDefaultAddons: true };
    const runtime = { root, entry, cache: root };
    const logs: string[] = [];

    t.mock.timers.enable({ apis: ["setTimeout"] });
    const slow = startWorker(runtime, settings, (line) => logs.push(line));

    await step("ok", 29_000);
    const normal = await slow;
    const forced = normal.stop();

    await step("hang");
    t.mock.timers.tick(3200);
    await forced;
    assert.ok(logs.some((line) => line.includes("did not shut down cleanly")));
    assert.ok((await readdir(root)).includes(normal.folder.split(/[/\\]/).at(-1)!));

    const smokeStart = startWorker(runtime, settings, undefined, undefined, "host", SMOKE_GRACE_MS);

    await step("ok");
    const smoke = await smokeStart;
    const clean = smoke.stop();

    await step("clean", 5200);
    await clean;
    assert.equal((await readdir(root)).includes(smoke.folder.split(/[/\\]/).at(-1)!), false);

    const blocked = assert.rejects(startWorker(runtime, settings), /Camofox did not start/);

    await step("hang");
    t.mock.timers.tick(30_000);
    await blocked;
    assert.deepEqual(seenEnv, ["3500", "3500", "10300", "10300", "3500"]);
});

test(
    "Camofox shutdown abandons an open blocked in saved-state loading",
    { timeout: 2000 },
    async (t) => {
        const root = await sandbox(t);
        const saved = Promise.withResolvers<undefined>();
        const browser = new CamofoxBackend({
            runtime: { root, entry: join(root, "never-started"), cache: root },
            settings: loadSettings(root),
            profile: () => "host",
            workspace: () => root,
            load: () => saved.promise,
        });

        t.after(() => saved.resolve(undefined));
        const opening = assert.rejects(browser.open(1), /stopping/);

        await browser.closeAll({ final: true });
        assert.equal(browser.state(1).loading, false);
        saved.resolve(undefined);
        await opening;
        assert.deepEqual(await readdir(root), []);
    },
);

const record = {
    url: "about:blank",
    title: "",
    loading: false,
    canGoBack: false,
    canGoForward: false,
    logSeq: 0,
    logs: [],
    downloads: [],
};

function tab(base: string, folder: string, tab = "tab1") {
    return new CamofoxTab({
        client: new CamofoxClient(base, "fixture"),
        key: "host",
        tab,
        group: "chat",
        folder,
        viewport: VIEWPORTS.desktop,
        workspace: () => folder,
        update: () => {},
    });
}

test("an ambiguous click or upload is dispatched once; an invalid payment read fails closed", async (t) => {
    const requests: string[] = [];
    const base = await serve(t, (req, res) => {
        assert.equal(req.headers.authorization, "Bearer fixture");
        requests.push(req.url!);

        if (req.url?.endsWith("/purchase")) {
            res.end(JSON.stringify({ result: { site: "payment.local" }, state: record }));
        } else {
            req.socket.destroy();
        }
    });
    const page = tab(base, await sandbox(t));

    await assert.rejects(page.click({ ref: "e1" }), /outcome is unknown/);
    await assert.rejects(page.upload({ ref: "e2" }, ["fixture.txt"]), /outcome is unknown/);
    assert.equal((await page.purchase({ ref: "e1" }))?.reason, "unreadable");
    assert.deepEqual(requests, [
        "/nadi/host/tab1/click",
        "/nadi/host/tab1/upload",
        "/nadi/host/tab1/purchase",
    ]);
});

test("the Host extension deactivates back to the original browser", async (t) => {
    const root = await sandbox(t);
    const core = new Browsers({
        dataDir: root,
        executable: null,
        hostProfile: (id) => (id === 1 ? "host" : undefined),
        remote: {
            claims: (id) => id === 2,
            launch: () => Promise.reject(new Error("not part of this test")),
            use: async (work) => {
                computer++;

                return work();
            },
        },
    });
    const browser = new BrowserEngines(core, {});
    let computer = 0;
    let stops = 0;
    const original = [1, 2, 3].map((id) => browser.state(id));

    t.after(() => browser.closeAll({ final: true }));
    const engine: Parameters<BrowserEngines["setEngine"]>[0] = () => ({
        state: () => ({ ...original[0]!, available: true, url: "camofox" }),
        page: () => undefined,
        open: () => Promise.reject(new Error("not part of this test")),
        use: (_id, work) => work(),
        downloadPath: undefined,
        subscribe: () => () => {},
        close: async () => {},
        closeAll: async () => {
            stops++;

            throw new Error("fixture retirement timeout");
        },
    });

    browser.setEngine(engine);
    assert.equal(browser.state(1).url, "camofox");
    assert.deepEqual(browser.state(2), original[1]);
    assert.deepEqual(browser.state(3), original[2]);
    await browser.use(2, async () => {});
    assert.equal(computer, 1);
    browser.setEngine(undefined);
    assert.deepEqual(
        [1, 2, 3].map((id) => browser.state(id)),
        original,
    );
    assert.equal(stops, 1);
    browser.setEngine(engine);
    await assert.rejects(browser.open(1), /not part of this test/);
});

const fixture = `<!doctype html><title>Nadi browser test</title>
    <input id="field" placeholder="Name"><input id="file" type="file" aria-label="File">
    <button id="press" onclick="window.presses=(window.presses||0)+1">Count</button>
    <button id="pay" onclick="window.paid=true">Place order · €40</button>
    <select id="select"><option>A</option><option value="b">Beta</option></select>
    <a id="download" href="/file" download>Download file</a>
    <a id="popup" href="/popup" target="_blank">Popup</a>
    <script>console.error("fixture ready");</script>`;

function jpegSize(bytes: Buffer) {
    for (let at = 2; at + 9 < bytes.length; at += 2 + bytes.readUInt16BE(at + 2)) {
        if ([0xc0, 0xc1, 0xc2, 0xc3].includes(bytes[at + 1]!)) {
            return [bytes.readUInt16BE(at + 7), bytes.readUInt16BE(at + 5)];
        }
    }

    throw new Error("Missing JPEG size");
}

async function eventually<T>(read: () => Promise<T | undefined>): Promise<T> {
    for (let tries = 0; tries < 40; tries++) {
        const value = await read();

        if (value !== undefined) {
            return value;
        }

        await sleep(100);
    }

    throw new Error("Browser result did not arrive");
}

function realBackend(root: string) {
    const runtime = runtimeAt(root)!;

    return new CamofoxBackend({
        runtime,
        settings: {
            ...loadSettings(runtime.root),
            disableDefaultAddons: true,
            indexedDB: true,
            checkpointMs: 1000,
        },
        profile: (id) => (id === 3 ? "isolated" : "host"),
        workspace: (id) => join(root, `chat-${id}`),
    });
}

async function checkControls(page: CamofoxTab) {
    const ref = /\[(e\d+)\] button "Count"/.exec((await page.snapshot()).lines)?.[1];

    assert.ok(ref);

    await page.click({ ref });
    await page.type({ selector: "#field" }, "A");
    await page.input([{ type: "text", text: "B" }]);
    await page.press("space");
    assert.equal(await page.evaluate("document.querySelector('#field').value"), "AB ");
    await page.input([
        { type: "key", key: "Shift", modifiers: 8 },
        { type: "key", key: "ñ", modifiers: 0 },
        { type: "key", key: "á", modifiers: 0 },
        { type: "key", key: "¿", modifiers: 0 },
        { type: "key", key: "€", modifiers: 0 },
        { type: "key", key: "+", modifiers: 8 },
        { type: "key", key: "?", modifiers: 8 },
        { type: "key", key: "/", modifiers: 8 },
        { type: "key", key: "=", modifiers: 8 },
        { type: "key", key: ";", modifiers: 8 },
        { type: "key", key: "A", modifiers: 8 },
    ]);
    assert.equal(await page.evaluate("document.querySelector('#field').value"), "AB ñá¿€+?/=;A");
    assert.equal(await page.evaluate("window.presses"), "1");
    await page.evaluate("document.querySelector('#press').focus()");
    await page.press("\r");
    assert.equal(await page.evaluate("window.presses"), "2");
    const [x, y] = JSON.parse(
        await page.evaluate(
            "const r = document.querySelector('#press').getBoundingClientRect(); return [r.x + 5, r.y + 5]",
        ),
    );

    await page.input([
        { type: "mouse", action: "down", x, y },
        { type: "mouse", action: "up", x, y },
    ]);
    assert.equal(await page.evaluate("window.presses"), "3");
    assert.equal(await page.select({ selector: "#select" }, "b"), "Beta");
    assert.equal((await page.purchase({ selector: "#pay" }))?.amount, "€40");
    await page.evaluate("document.querySelector('#pay').focus()");
    assert.equal((await page.purchase(undefined, "enter"))?.label, "Place order · €40");
    assert.equal(await page.evaluate("Boolean(window.paid)"), "false");
}

async function checkCode(page: CamofoxTab) {
    await page.evaluate(`document.body.insertAdjacentHTML('beforeend', '<form id="otp">${Array.from({ length: 4 }, (_, n) => `<input id="digit${n}" inputmode="numeric" maxlength="1" size="1">`).join("")}</form>');
        const form = document.querySelector('#otp');
        form.onsubmit = (event) => { event.preventDefault(); window.codes = (window.codes || 0) + 1; };
        form.oninput = (event) => {
            if (!event.target.value) return;
            const next = event.target.nextElementSibling;
            if (next) next.focus();
            else { window.otpValue = Array.from(form.elements, elm => elm.value).join(''); form.requestSubmit(); }
        };`);
    const typed = await page.type({ selector: "#digit0" }, "12 34", { submit: true });

    assert.equal(typed.pageSubmitted, true);
    assert.equal(await page.evaluate("otpValue"), "1234");
    assert.equal(await page.evaluate("codes"), "1");

    await checkAbortedCode(page, "5");
    await checkAbortedCode(page, "5678");
}

async function checkAbortedCode(page: CamofoxTab, expected: string) {
    await page.evaluate(`const form = document.querySelector('#otp');
        for (const field of form.elements) field.value = '';
        window.enters = 0;
        form.onkeydown = (event) => { if (event.key === 'Enter') window.enters++; };
        form.oninput = (event) => {
            const next = event.target.nextElementSibling;
            if (!next) return; // After the last key only an explicit Enter can submit.
            if (${expected.length === 1} && event.target.id === 'digit0') setTimeout(() => next.focus(), 250);
            else next.focus();
        };`);
    const code = () =>
        page.evaluate(
            "Array.from(document.querySelector('#otp').elements, elm => elm.value).join('')",
        );
    const stop = new AbortController();
    const typing = assert.rejects(
        page.type({ selector: "#digit0" }, "5678", { submit: true, signal: stop.signal }),
    );

    await eventually(async () => ((await code()) === expected ? true : undefined));
    stop.abort();
    await typing;
    await eventually(() =>
        page.clearLogs().then(
            () => true,
            (error) => {
                if (!(error instanceof CamofoxError) || error.status !== 409) {
                    throw error;
                }
            },
        ),
    );
    assert.equal(await code(), expected);
    assert.equal(await page.evaluate("enters"), "0");
    assert.equal(await page.evaluate("codes"), "1");
}

async function checkTransfers(root: string, page: CamofoxTab, other: CamofoxTab) {
    const workspace = join(root, "chat-1");
    const outside = join(root, "outside.txt");
    const good = join(workspace, "allowed.txt");
    const link = join(workspace, "linked.txt");

    await mkdir(workspace);
    await writeFile(good, "allowed");
    await writeFile(outside, "outside");
    assert.equal(await page.upload({ selector: "#file" }, [good]), "allowed.txt");
    await assert.rejects(
        page.upload({ selector: "#file" }, [outside]),
        /must be regular files in this chat/,
    );

    if (process.platform !== "win32") {
        await symlink(outside, link);
        await assert.rejects(
            page.upload({ selector: "#file" }, [link]),
            /must be regular files in this chat/,
        );
    }

    assert.equal(
        await page.evaluate("document.querySelector('#file').files[0].name"),
        "allowed.txt",
    );
    await page.click({ selector: "#download" });
    const download = await eventually(async () => {
        await page.downloadChange(50);

        return page.downloads().find((item) => item.state === "completed");
    });

    assert.ok(page.hostDownloadPath, "Host staging remains on the Host");
    assert.equal(download.name, "demo.txt");
    assert.equal(
        await readFile(join(page.hostDownloadPath, download.guid), "utf8"),
        "download payload",
    );
    // The browser's own copy goes to the run folder on disk, not to the scratch folder, and is then deleted.
    const originals = join(dirname(dirname(page.hostDownloadPath)), "browser-downloads");

    await eventually(async () => ((await readdir(originals)).length === 0 ? true : undefined));
    assert.deepEqual(other.downloads(), []);
}

const installed = runtimeAt(join(tmpdir(), "cfx-test-not-installed")) !== undefined;

test(
    "pinned runtime: one chat's tab, input, JPEG, actions and files stay with that chat",
    { skip: !installed },
    async (t) => {
        const root = await sandbox(t);
        const browser = realBackend(root);
        const base = await serve(t, (req, res) => {
            if (req.url === "/file") {
                res.writeHead(200, {
                    "content-disposition": "attachment; filename=demo.txt",
                    "content-type": "application/octet-stream",
                });
                res.end("download payload");
            } else {
                res.setHeader("content-type", "text/html; charset=utf-8");
                res.end(req.url === "/popup" ? "<title>Popup</title>opened by chat one" : fixture);
            }
        });

        try {
            const page = await browser.open(1);
            const other = await browser.open(2);

            assert.equal((await page.navigate(base)).status, 200);
            assert.equal(other.url, "about:blank");
            await checkControls(page);
            assert.ok(page.logs().some((log) => log.text === "fixture ready"));
            const logSeq = page.logSeq;

            await page.clearLogs();
            assert.deepEqual(page.logs(), []);
            assert.ok(page.logSeq > logSeq, "the panel refreshes on clear");
            await checkCode(page);

            await page.setViewport(VIEWPORTS.mobile);
            assert.equal(
                await page.evaluate(
                    "[innerWidth, document.documentElement.clientWidth, matchMedia('(width: 390px)').matches]",
                ),
                "[390,390,true]",
            );
            assert.deepEqual(jpegSize((await page.frame(0))!.data), [390, 844]);
            assert.equal(await other.evaluate("innerWidth"), "1280");
            await page.setViewport(VIEWPORTS.desktop);
            assert.deepEqual(jpegSize((await page.frame(0))!.data), [1280, 800]);

            await checkTransfers(root, page, other);
            const isolated = await browser.open(3);

            await page.evaluate('document.cookie = "shared=1; Path=/";');
            await other.navigate(base);
            await isolated.navigate(base);
            assert.equal(await other.evaluate("document.cookie"), "shared=1");
            assert.equal(await isolated.evaluate("document.cookie"), "");
            await page.click({ selector: "#popup" });
            await eventually(async () =>
                (await page.snapshot()).lines.includes("opened by chat one") ? true : undefined,
            );
            assert.equal(other.url, `${base}/`);
        } finally {
            await browser.closeAll({ final: true });
        }

        assert.equal(
            (await readdir(join(root, "camofox"))).some((name) => name.startsWith("run-")),
            false,
        );
    },
);

const STORE = `const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('fixture-store', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('login');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
});`;

async function store(page: CamofoxTab, key: number, value: string) {
    await page.evaluate(`${STORE}
        await new Promise((resolve, reject) => {
          const tx = db.transaction('login', 'readwrite');
          tx.objectStore('login').put(${JSON.stringify(value)}, ${key});
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
        });
        db.close();`);
}

async function workerTab(worker: Awaited<ReturnType<typeof startWorker>>, group = "fixture-chat") {
    const client = new CamofoxClient(worker.base, worker.key);
    const made = await client.call<{ tabId: string }>("/tabs", {
        body: { userId: "host", sessionKey: group },
        timeoutMs: 30_000,
    });

    return {
        client,
        id: made.tabId,
        page: new CamofoxTab({
            client,
            key: "host",
            tab: made.tabId,
            group,
            folder: worker.folder,
            viewport: VIEWPORTS.desktop,
            workspace: () => worker.folder,
            update: () => {},
        }),
    };
}

async function savedState(root: string) {
    const folder = join(root, "profiles");
    const file = (await readdir(folder)).find((name) => name.endsWith(".json"));

    return file && (await readFile(join(folder, file), "utf8"));
}

// Read-only Linux evidence. Select the disposable Firefox by its profile path, then check its Playwright process group.
function liveGroups(): string[] {
    return execFileSync("ps", ["-eo", "pgid=,stat=,args="], { encoding: "utf8" })
        .trim()
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => !/^\d+ Z/.test(line));
}

test(
    "pinned runtime: forced stop preserves the last usable checkpoint and IDB opt-out is reversible",
    { skip: !installed || process.platform === "win32" },
    async (t) => {
        const root = await sandbox(t);
        const origin = await serve(t, (_req, res) => res.end("<title>Login fixture</title>"));
        const runtime = runtimeAt(root)!;
        const settings = {
            ...loadSettings(runtime.root),
            disableDefaultAddons: true,
            indexedDB: true,
            checkpointMs: 1000,
        };
        const problems: string[] = [];
        const first = await startWorker(runtime, settings, (problem) => problems.push(problem));

        t.after(() => rm(first.scratch, { recursive: true, force: true }));

        let firefox: string | undefined;

        try {
            const { page, id, client } = await workerTab(first);
            const denied = new CamofoxClient(first.base, "wrong-fixture");

            await assert.rejects(denied.call(`/nadi/host/${id}/status`), /HTTP 401/);
            await assert.rejects(client.call(`/nadi/other/${id}/status`), /HTTP 404/);
            await page.navigate(origin);
            await page.evaluate(
                'document.cookie = "demo=saved; Path=/"; localStorage.demo = "saved";',
            );
            await store(page, 1, "saved");
            await eventually(async () =>
                (await savedState(runtime.root))?.includes('"indexedDB"') ? true : undefined,
            );
            await store(page, 0, "unsupported");
            await page.evaluate(
                'document.cookie = "demo=lost; Path=/"; localStorage.demo = "lost";',
            );
            await eventually(async () =>
                problems.some((problem) => /previous checkpoint was kept/.test(problem))
                    ? true
                    : undefined,
            );

            if (process.platform === "linux") {
                const browser = liveGroups().find(
                    (line) => line.includes("camoufox-bin") && line.includes(first.scratch),
                );

                assert.ok(browser, "Firefox is still running before the worker hangs");
                assert.ok(
                    first.scratch.startsWith(
                        join(process.env.NADI_CAMOFOX_TMPDIR || tmpdir(), "nadi-cfx-"),
                    ),
                );
                assert.ok(
                    !(await readdir(first.folder)).some((name) => name.includes("profile")),
                    "the throwaway profile stays out of the run folder",
                );
                firefox = browser.split(/\s+/, 1)[0];
            }

            // Hang the owned fixture worker; only the parent's force path may terminate it.
            process.kill(first.pid, "SIGSTOP");
        } finally {
            const stoppedAt = performance.now();

            await first.stop(AbortSignal.timeout(100));
            assert.ok(
                performance.now() - stoppedAt < 1000,
                "force-stopping honors a nearly spent budget",
            );
            assert.ok(problems.some((line) => line.includes("Kept its run folder")));
            assert.ok((await readdir(runtime.root)).includes(first.folder.split(/[/\\]/).at(-1)!));

            if (firefox !== undefined) {
                await eventually(async () =>
                    liveGroups().every((line) => line.split(/\s+/, 1)[0] !== firefox)
                        ? true
                        : undefined,
                );
            }
        }

        await checkRestoredProfile(runtime, settings, origin);
    },
);

async function checkRestoredProfile(
    runtime: Parameters<typeof startWorker>[0],
    settings: Parameters<typeof startWorker>[1],
    origin: string,
) {
    const second = await startWorker(runtime, {
        ...settings,
        indexedDB: false,
        checkpointMs: 60_000,
    });

    try {
        await Promise.all(
            ["one", "two"].map(async (group) => {
                const { page } = await workerTab(second, group);

                await page.navigate(origin);
                assert.equal(await page.evaluate("document.cookie"), "demo=saved");
                assert.equal(await page.evaluate("localStorage.demo"), "saved");
                assert.equal(await page.evaluate("await indexedDB.databases()"), "[]");
            }),
        );
        const { page } = await workerTab(second, "close");

        await page.navigate(origin);
        await page.evaluate('localStorage.demo = "saved-on-close"');
    } finally {
        await second.stop();
    }

    const third = await startWorker(runtime, settings);

    try {
        const { page } = await workerTab(third);

        await page.navigate(origin);
        assert.equal(await page.evaluate("localStorage.demo"), "saved-on-close");
        assert.equal(
            await page.evaluate(`${STORE} return await new Promise((resolve, reject) => {
            const request = db.transaction('login').objectStore('login').get(1);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });`),
            "saved",
        );
    } finally {
        await third.stop();
    }
}

/** Nadi's Camofox plugin with one fake page in tab `tab1`: `call` posts one of its operations. */
async function pluginWith(t: TestContext, page: object, events = new EventEmitter()) {
    process.env.NADI_CFX_CHECKPOINTS = join(await sandbox(t), "profiles");
    process.env.NADI_CFX_CHECKPOINT_MS = "60000";
    const plugin = new URL("../../../src/server/extensions/camofox/plugin.mjs", import.meta.url);
    const { register } = (await import(plugin.href)) as {
        register: (app: object, ctx: object) => Promise<void>;
    };

    let serve: (req: object, res: object) => Promise<void> = async () => {};

    const app = {
        use() {},
        listen() {},
        post: (_: string, route: typeof serve) => (serve = route),
    };
    const group = new Map([["tab1", { toolCalls: 0 }]]);
    const sessions = new Map([["host", { tabGroups: new Map([["chat-1", group]]) }]]);
    const plugins = { registerVirtualDisplayProvider() {} };

    await register(app, { events, sessions, plugin: plugins, auth: () => () => {} });
    t.after(() => events.emit("server:shutdown"));
    events.emit("tab:created", { userId: "host", tabId: "tab1", page });

    return (op: string, body: object, signal?: AbortSignal) =>
        new Promise<{ code: number; value: any }>((done) => {
            let code = 200;
            let onClose: (() => void) | undefined;
            const res = {
                destroyed: false,
                status: (status: number) => ((code = status), res),
                set: () => res,
                json: (value: unknown) => done({ code, value }),
                once: (name: string, fn: () => void) => {
                    if (name === "close") {
                        onClose = fn;
                    }
                },
                off: () => (onClose = undefined),
            };

            signal?.addEventListener(
                "abort",
                () => {
                    res.destroyed = true;
                    onClose?.();
                    done({ code: 0, value: undefined });
                },
                { once: true },
            );
            void serve({ params: { user: "host", tab: "tab1", op }, body }, res);
        });
}

test("Camofox panel loads leave the page free and the newest load wins", async (t) => {
    const loads: { done: () => void; fail: (error: Error) => void }[] = [];
    const page = Object.assign(new EventEmitter(), {
        url: () => "http://site.test/",
        isClosed: () => false,
        evaluate: async () => ({ title: "", width: 800, height: 600 }),
        reload: () => new Promise((done, fail) => loads.push({ done: () => done(null), fail })),
        keyboard: { insertText: async () => {} },
    });
    const call = await pluginWith(t, page);
    const typed = () => call("input", { events: [{ type: "text", text: "a" }] });
    const started = (count: number) => eventually(async () => loads.length === count || undefined);

    const first = call("reload", { wait: false });

    await started(1);
    assert.equal((await typed()).code, 200, "typing during a panel reload is not busy");
    const second = call("reload", { wait: false });

    await started(2);
    loads[0]!.fail(new Error("Navigation interrupted"));
    assert.deepEqual([(await first).code, (await first).value.state.loading], [200, true]);
    loads[1]!.done();
    assert.equal((await second).value.state.loading, false);

    const waited = call("reload", {});

    await started(3);
    const busy = await typed();

    assert.equal(busy.code, 409, "a load someone waits for keeps the page");
    assert.equal(busy.value.holder, "reload");
    assert.equal(typeof busy.value.holderAgeMs, "number");
    loads[2]!.done();
    assert.equal((await waited).code, 200);
});

test("Camofox desktop input skips evaluate/redundant moves, inserts non-ASCII, and aborts between events", async (t) => {
    let evaluates = 0;
    const ops: string[] = [];
    let releaseMove: (() => void) | undefined;
    const page = Object.assign(new EventEmitter(), {
        url: () => "http://site.test/",
        isClosed: () => false,
        evaluate: async () => {
            evaluates++;

            return { title: "", width: 800, height: 600 };
        },
        mouse: {
            move: async (x: number, y: number) => {
                ops.push(`move:${x},${y}`);

                if (x === 99) {
                    await new Promise<void>((done) => {
                        releaseMove = done;
                    });
                }
            },
            down: async () => ops.push("down"),
            up: async () => ops.push("up"),
        },
        keyboard: {
            press: async (k: string) => ops.push(`press:${k}`),
            insertText: async (text: string) => ops.push(`text:${text}`),
        },
    });
    const call = await pluginWith(t, page);

    // Keyboard-only input does 0 page.evaluate calls, ignores bare Shift, inserts non-ASCII, returns ack.
    const keyReply = await call("input", {
        events: [
            { type: "key", key: "Shift", modifiers: 8 },
            { type: "key", key: "a", modifiers: 0 },
            { type: "key", key: "ñ", modifiers: 0 },
            { type: "key", key: "Enter", modifiers: 0 },
        ],
    });

    assert.equal(keyReply.code, 200);
    assert.equal(keyReply.value.ack, true);
    assert.equal(keyReply.value.state, undefined);
    assert.equal(evaluates, 0);
    assert.deepEqual(ops, ["press:a", "text:ñ", "press:Enter"]);

    // Passive hover before down is compacted; up at same coordinates skips redundant mouse.move.
    ops.length = 0;
    await call("input", {
        events: [
            { type: "mouse", action: "move", x: 10, y: 10 },
            { type: "mouse", action: "move", x: 20, y: 20 },
            { type: "mouse", action: "down", x: 50, y: 60 },
            { type: "mouse", action: "up", x: 50, y: 60 },
        ],
    });
    assert.deepEqual(ops, ["move:50,60", "down", "up"]);

    // Client abort stops remaining events in the batch and frees the lock once the in-flight call settles.
    ops.length = 0;
    const stop = new AbortController();
    const slow = call(
        "input",
        {
            events: [
                { type: "mouse", action: "move", x: 99, y: 10 },
                { type: "mouse", action: "down", x: 99, y: 10 },
            ],
        },
        stop.signal,
    );

    await eventually(async () => (releaseMove ? true : undefined));
    stop.abort();
    await slow;
    releaseMove!();
    await eventually(async () =>
        (await call("input", { events: [] })).code === 200 ? true : undefined,
    );
    assert.deepEqual(ops, ["move:99,10"]);
});

test("Camofox shows a site's HTTP sign-in and answers it for that site alone", async (t) => {
    const page = Object.assign(new EventEmitter(), {
        url: () => "http://ana:secret@site.test/",
        isClosed: () => false,
        evaluate: async () => ({ title: "", width: 800, height: 600 }),
        mainFrame: () => "main",
        context: () => context,
        goto: async (url: string) => {
            if (context.interrupted) {
                throw new Error("Navigation interrupted by another one");
            }

            return loaded(context.given?.password === "right one" ? 200 : 401, "main", url);
        },
    });
    const context = {
        given: undefined as Record<string, string> | undefined,
        interrupted: false,
        setHTTPCredentials: async (login: Record<string, string>) => (context.given = login),
    };

    const loaded = (status: number, frame = "main", url = "http://site.test/") => {
        const response = {
            request: () => ({
                isNavigationRequest: () => true,
                url: () => url,
                redirectedFrom: () => null,
            }),
            frame: () => frame,
            status: () => status,
            url: () => url,
            headers: () => ({ "www-authenticate": 'Negotiate, Basic realm="Lab"' }),
        };

        page.emit("response", response);

        return response;
    };

    const call = await pluginWith(t, page);
    const asked = { origin: "http://site.test", realm: "Lab", scheme: "basic" };

    loaded(401, "frame");
    assert.equal(
        (await call("status", {})).value.state.auth,
        undefined,
        "a frame's request is not shown",
    );
    loaded(401);
    const shown = (await call("status", {})).value.state;

    assert.deepEqual(shown.auth, { ...asked, failed: false });
    assert.equal(shown.url, "http://site.test/");
    assert.equal(
        (await call("signin", { ...asked, realm: "Other", username: "ana", password: "x" })).value
            .result,
        false,
    );
    loaded(401);
    context.interrupted = true;
    assert.notEqual((await call("signin", { ...asked, username: "ana", password: "x" })).code, 200);
    assert.deepEqual((await call("status", {})).value.state.auth, { ...asked, failed: false });
    context.interrupted = false;
    const wrong = await call("signin", { ...asked, username: "ana", password: "wrong one" });

    assert.deepEqual(context.given, {
        username: "ana",
        password: "wrong one",
        origin: asked.origin,
    });
    assert.deepEqual([wrong.value.result, wrong.value.state.auth?.failed], [false, true]);
    const right = await call("signin", { ...asked, username: "ana", password: "right one" });

    assert.deepEqual([right.value.result, right.value.state.auth], [true, undefined]);
});

test("Camofox diagnostics isolate busy rate limits and allowlist tokens", () => {
    const lines: string[] = [];
    const log = diagnosticLogger((line) => lines.push(line));

    for (let i = 0; i < 12; i++) {
        log({
            op: "input",
            outcome: "busy",
            holder: "input",
            holderAgeMs: 1200,
            phase: "mouse-move",
        });
    }

    log({
        op: "input",
        outcome: "stalled",
        holderAgeMs: 10004,
        phase: "mouse-move",
        phaseAgeMs: 9990,
        eventKind: "mouse-down",
        aborted: true,
        frameInFlight: false,
        checkpointInFlight: true,
        reason: "secret password text with spaces",
    });
    log({ op: "lifecycle", outcome: "browser-launched", generation: 2 });

    assert.equal(lines.filter((line) => line.includes("outcome=busy")).length, 10);
    const stalled = lines.find((line) => line.includes("outcome=stalled")) ?? "";

    assert.match(stalled, /phase=mouse-move/);
    assert.match(stalled, /eventKind=mouse-down/);
    assert.match(stalled, /aborted=true frameInFlight=false checkpointInFlight=true/);
    assert.equal(stalled.includes("secret"), false);
    assert.equal(
        formatDiagnostic({
            op: "lifecycle",
            outcome: "browser-restart",
            reason: "browser-rss-pressure",
        })?.line,
        "Camofox [host] op=lifecycle outcome=browser-restart reason=browser-rss-pressure",
    );
});

test("Camofox plugin emits phase and allowlisted lifecycle diagnostics", async (t) => {
    const emitted: Record<string, unknown>[] = [];
    const prevConnected = Object.getOwnPropertyDescriptor(process, "connected");
    const prevSend = process.send;

    Object.defineProperty(process, "connected", { value: true, configurable: true });
    process.send = ((msg: { diagnostic?: Record<string, unknown> }) => {
        if (msg?.diagnostic) {
            emitted.push(msg.diagnostic);
        }

        return true;
    }) as typeof process.send;
    t.after(() => {
        if (prevConnected) {
            Object.defineProperty(process, "connected", prevConnected);
        } else {
            delete (process as { connected?: boolean }).connected;
        }

        process.send = prevSend;
    });

    let releaseMove: (() => void) | undefined;
    const events = new EventEmitter();
    const page = Object.assign(new EventEmitter(), {
        url: () => "http://site.test/",
        isClosed: () => false,
        evaluate: async () => ({ width: 800, height: 600 }),
        screenshot: async () => Buffer.from("jpg"),
        mouse: {
            move: () => new Promise<void>((done) => (releaseMove = done)),
            down: async () => {},
        },
    });
    const call = await pluginWith(t, page, events);

    const stuck = call("input", { events: [{ type: "mouse", action: "down", x: 10, y: 20 }] });

    await eventually(async () => (releaseMove ? true : undefined));
    assert.equal((await call("frame", {})).code, 200);
    assert.equal((await call("input", { events: [{ type: "text", text: "x" }] })).code, 409);
    releaseMove!();
    await stuck;

    events.emit("browser:launched");
    events.emit("browser:restart", {
        reason: "Memory RSS exceeded 1500MB for https://secret.test",
    });
    events.emit("session:destroying", { reason: "idle timeout" });
    page.emit("crash");

    const busyDiag = emitted.find((item) => item.outcome === "busy");

    assert.equal(busyDiag?.holder, "input");
    assert.equal(busyDiag?.phase, "mouse-move");
    assert.equal(busyDiag?.eventKind, "mouse-down");
    assert.deepEqual(
        emitted.filter((item) => item.op === "lifecycle"),
        [
            { op: "lifecycle", outcome: "browser-launched", generation: 1 },
            { op: "lifecycle", outcome: "browser-restart", reason: "browser-rss-pressure" },
            { op: "lifecycle", outcome: "session-destroying", reason: "idle" },
            { op: "lifecycle", outcome: "page-crash" },
        ],
    );
});
