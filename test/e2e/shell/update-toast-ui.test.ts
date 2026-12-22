import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, test, type TestContext } from "node:test";
import { NadiApp } from "../../../src/server/app.ts";
import { computeWebBuild } from "../../../src/server/http/assets.ts";
import { owner, root, scriptedModel, until, work } from "../../helpers.ts";
import { navigateOk, real, uiFixture } from "../../ui.ts";

const ui = uiFixture({
    model: scriptedModel(() => {
        throw new Error("Update toast test must not call a model");
    }),
});

before(async () => {
    await ui.ready;
});

test("computeWebBuild is deterministic and changes when a web asset changes", () => {
    const dir = mkdtempSync(join(tmpdir(), "nadi-webbuild-"));

    try {
        mkdirSync(join(dir, "sub"), { recursive: true });
        writeFileSync(join(dir, "app.js"), "console.log(1);\n");
        writeFileSync(join(dir, "sub", "style.css"), "body{}\n");
        writeFileSync(join(dir, "ignored.txt"), "ignored\n");

        const first = computeWebBuild(dir);
        const second = computeWebBuild(dir);

        assert.match(first, /^[0-9a-f]{16}$/);
        assert.equal(first, second, "same directory produces identical digest");

        // Changing a tracked file's size or mtime changes the digest.
        writeFileSync(join(dir, "app.js"), "console.log(12345);\n");
        const afterEdit = computeWebBuild(dir);

        assert.notEqual(afterEdit, first, "editing .js changes webBuild");

        // Touching mtime changes the digest too.
        const future = new Date(Date.now() + 60_000);

        utimesSync(join(dir, "sub", "style.css"), future, future);
        const afterMtime = computeWebBuild(dir);

        assert.notEqual(afterMtime, afterEdit, "updating .css mtime changes webBuild");
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("server hello exposes webBuild matching app.webBuild and refreshes on live web edits without restarting", async (t) => {
    const hello = await ui.app.hello(owner(ui.app));

    assert.match(hello.server.webBuild, /^[0-9a-f]{16}$/);
    assert.equal(hello.server.webBuild, ui.app.webBuild);

    const webDir = mkdtempSync(join(tmpdir(), "nadi-live-webbuild-"));

    t.after(() => rmSync(webDir, { recursive: true, force: true }));
    writeFileSync(join(webDir, "app.js"), "console.log('v1');\n");
    const app = await NadiApp.open({
        dataDir: join(root, "live-webbuild-app"),
        defaultCwd: work,
        supervised: false,
        browser: null,
        mainBot: false,
        webDir,
    });

    t.after(() => app.close());
    const initial = (await app.hello(owner(app))).server.webBuild;

    assert.equal(initial, app.webBuild);

    // Hot-editing a file under web/ updates webBuild on reloadClients and hello without restarting.
    writeFileSync(join(webDir, "app.js"), "console.log('v2-updated');\n");
    app.reloadClients("app.js");
    const afterReload = app.webBuild;

    assert.notEqual(afterReload, initial, "reloadClients refreshes webBuild");
    assert.equal((await app.hello(owner(app))).server.webBuild, afterReload);

    // Even without reloadClients, hello() reflects a live web/ edit directly.
    writeFileSync(join(webDir, "app.js"), "console.log('v3-even-newer');\n");
    const afterDirectEdit = (await app.hello(owner(app))).server.webBuild;

    assert.notEqual(afterDirectEdit, afterReload, "hello() refreshes webBuild on live web edits");
    assert.equal(afterDirectEdit, app.webBuild);
});

const versionKey = "nadi:last-seen-version";
const settings = ".settings-dialog";
const starter = "#starter-updates";
const later = `${starter} .button.small:not(.primary):enabled`;
const updateToast = '[data-part="update-toast"]';

function pendingStarter(t: TestContext, clean: boolean) {
    const folder = ui.app.bots.agentFolders()[0]!;
    const path = join(folder, "nadi-starter-reviewer.md");
    const old =
        "---\nname: Fixture Reviewer\nnadiStarter: reviewer\n---\nOld built-in instructions.\n";
    const hash = createHash("sha256").update(old).digest("hex").slice(0, 16);
    const source = clean
        ? old.replace(
              "nadiStarter: reviewer\n",
              `nadiStarter: reviewer\nnadiStarterHash: ${hash}\n`,
          )
        : old;

    mkdirSync(folder, { recursive: true });
    writeFileSync(path, source, { flag: "wx" });
    t.after(() => rmSync(path));
}

function updateReceipt(ok: boolean, at: string) {
    writeFileSync(
        join(ui.app.dataDir, "update.json"),
        JSON.stringify({
            lastUpdate: { ok, at, fromSha: "", toSha: "1".repeat(40), targetRef: "v99.0.0" },
        }),
    );
}

async function deliverHello(server: Record<string, string>) {
    await ui.page.evaluate(`
        const { store } = await import("/sessions/stream/store.js");
        const s = store.state;
        const payload = {
            user: s.me, users: s.users, models: s.models, guard: s.guard,
            server: { ...s.server, ...${JSON.stringify(server)} },
            folderFavorites: s.folderFavorites, themes: s.themeList,
        };
        window.__streams.at(-1).dispatchEvent(new MessageEvent("hello", { data: JSON.stringify(payload) }));
    `);
}

async function assertSettingsClosed() {
    assert.equal(
        await ui.page.evaluate(`Boolean(document.querySelector(${JSON.stringify(settings)}))`),
        "false",
    );
}

async function waitForVersionCheck() {
    await until(
        async () =>
            (await ui.page.evaluate(`Boolean(localStorage.getItem("${versionKey}"))`)) === "true",
        "starter update check recorded the current version",
    );
}

test(
    "starter updates stay quiet after an ordinary restart and a failed update",
    real,
    async (t) => {
        pendingStarter(t, true);
        t.after(() => rmSync(join(ui.app.dataDir, "update.json")));
        await ui.page.evaluate(`localStorage.removeItem("${versionKey}")`);
        await navigateOk(ui.page, ui.base);
        await waitForVersionCheck();
        await assertSettingsClosed();

        // Reload with the same version but an explicit failure receipt. Observe the check finish before asserting silence.
        updateReceipt(false, "2026-12-14T10:00:00Z");
        await ui.page.evaluate(`localStorage.removeItem("${versionKey}")`);
        await navigateOk(ui.page, ui.base);
        await waitForVersionCheck();
        await assertSettingsClosed();
    },
);

test(
    "stale tabs only show the refresh toast; a successful update focuses starters once after refresh",
    real,
    async (t) => {
        const { page, base } = ui;

        pendingStarter(t, true);
        t.after(() => rmSync(join(ui.app.dataDir, "update.json")));
        await page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
        await navigateOk(page, base);
        await waitForVersionCheck();

        // Watch the real HTTP app, with synthetic reconnects instead of swapping the fixture checkout.
        await page.evaluate(`
        const { connect, store } = await import("/sessions/stream/store.js");
        const RealES = EventSource;
        window.__streams = [];
        globalThis.EventSource = class extends RealES {
            constructor(...args) { super(...args); window.__streams.push(this); }
        };
        window.__updateToastMarker = store.state.server.webBuild;
        connect();
    `);
        await page.evaluate(`localStorage.removeItem("${versionKey}")`);
        await deliverHello({ build: "ordinary-restart" });
        await waitForVersionCheck();
        assert.equal(
            await page.evaluate(`Boolean(document.querySelector('${updateToast}'))`),
            "false",
        );
        await assertSettingsClosed();

        await page.evaluate(`
        window.__updateReads = 0;
        const fetchNow = globalThis.fetch;
        globalThis.fetch = (...args) => {
            if (args[0] === "/api/update") { window.__updateReads++; }
            return fetchNow(...args);
        };
    `);
        updateReceipt(true, "2026-12-14T11:00:00Z");
        const stale = { build: "updated-server", webBuild: "new-frontend" };

        await deliverHello(stale);
        assert.ok(await page.waitFor({ selector: updateToast }));
        await page.click({ selector: 'button[aria-label="Dismiss update notice"]' });
        await deliverHello(stale);
        assert.equal(await page.evaluate(`window.__updateReads`), "0");
        assert.equal(
            await page.evaluate(`Boolean(document.querySelector('${updateToast}'))`),
            "false",
        );
        await assertSettingsClosed();

        await deliverHello({ ...stale, webBuild: "newer-frontend" });
        await page.click({ selector: `${updateToast} .update-toast-action` });
        assert.ok(await page.waitFor({ selector: `${starter}:focus` }));
        assert.equal(await page.evaluate(`window.__updateToastMarker === undefined`), "true");
        assert.equal(
            await page.evaluate(`document.querySelector('${starter} .primary').textContent.trim()`),
            "Update recommended",
        );
        assert.equal(
            await page.evaluate(`document.querySelector('${starter} input').checked`),
            "true",
        );
        assert.equal(
            await page.evaluate(
                `document.querySelector('${starter}').getBoundingClientRect().top < innerHeight`,
            ),
            "true",
        );
        await page.press("Escape");
        await assertSettingsClosed();

        await page.evaluate(`localStorage.removeItem("${versionKey}")`);
        await navigateOk(page, base);
        await waitForVersionCheck();
        await assertSettingsClosed();
    },
);

test(
    "manual version changes show modified starters unchecked, with a way to leave them alone",
    real,
    async (t) => {
        const { page, base } = ui;

        pendingStarter(t, false);
        await page.setViewport({ width: 1280, height: 800, scale: 1, mobile: false });
        await page.evaluate(`localStorage.setItem("${versionKey}", "0.0.1")`);
        await navigateOk(page, base);
        assert.ok(await page.waitFor({ selector: `${starter}:focus` }));
        assert.equal(
            await page.evaluate(`document.querySelector('${starter} input').checked`),
            "false",
        );
        assert.equal(
            await page.evaluate(`document.querySelector('${starter} .primary') === null`),
            "true",
        );
        assert.equal(
            await page.evaluate(`document.querySelector('${starter} .chip').textContent`),
            "Modified by you",
        );
        assert.equal(
            await page.evaluate(
                `document.querySelector('${starter} button[disabled]').textContent.trim()`,
            ),
            "Update selected (0)",
        );
        await page.click({ selector: later });
        await assertSettingsClosed();
    },
);

test(
    "custom-bot advisory renders without starter updates, copies prompt, and persists dismissal",
    real,
    async (t) => {
        const { page, base } = ui;
        const advisory = '[data-part="custom-bot-advisory"]';
        const dismissedKey = "nadi:dismissed-bot-advisories";

        t.after(() => page.evaluate(`localStorage.removeItem("${dismissedKey}")`));
        await navigateOk(page, base);
        await page.evaluate(`
            localStorage.removeItem("${dismissedKey}");
            window.__copiedPrompt = null;
            Object.defineProperty(navigator, "clipboard", {
                configurable: true,
                value: { writeText: async (text) => { window.__copiedPrompt = text; } },
            });
            (await import("/sessions/stream/store.js")).openSettings("server");
        `);
        assert.ok(await page.waitFor({ selector: advisory }));
        assert.equal(await page.evaluate(`document.querySelector('${starter}') === null`), "true");
        const promptText = await page.evaluate(
            `document.querySelector('${advisory} pre').textContent`,
        );

        assert.match(promptText, /Reply in your owner's language[^]*Proactivity v2/);
        await page.click({ selector: `${advisory} .server-update-buttons button:last-child` });
        await until(
            async () =>
                (await page.evaluate(
                    `document.querySelector('${advisory} .server-update-buttons button:last-child').textContent.trim()`,
                )) === "Copied",
            "copy button confirms copy",
        );
        assert.equal(await page.evaluate(`window.__copiedPrompt`), promptText);

        await page.click({ selector: `${advisory} .server-update-buttons button:first-child` });
        await until(
            async () =>
                (await page.evaluate(`document.querySelector('${advisory}') === null`)) === "true",
            "advisory dismissed",
        );
        assert.match(
            await page.evaluate(`localStorage.getItem("${dismissedKey}")`),
            /setup-review-0\.17/,
        );
        await page.press("Escape");
        await assertSettingsClosed();
        await page.evaluate(`(await import("/sessions/stream/store.js")).openSettings("server")`);
        assert.ok(await page.waitFor({ selector: settings }));
        assert.equal(await page.evaluate(`document.querySelector('${advisory}') === null`), "true");
    },
);
