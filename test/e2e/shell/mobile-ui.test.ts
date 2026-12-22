import {
    type App,
    cleanUp,
    context,
    lastText,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    showSessions,
    until,
    work,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../../../src/server/browser.ts";
import { findBrowser } from "../../../src/server/browser/discovery.ts";
import type { BrowserPage } from "../../../src/server/browser/page.ts";
import { VIEWPORTS } from "../../../src/server/browser/viewport.ts";
import { createHandler } from "../../../src/server/http.ts";
import { NOTE_ENTRY } from "../../../src/server/sessions/records/entry-format.ts";

const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

/** The scripted model echoes dialogue except for explicit tool requests. */
const route: FauxResponseStep = (request) => {
    const { role, text } = lastText(request as never);

    if (role === "user" && text === "check the working folder") {
        return fauxAssistantMessage([fauxToolCall("bash", { command: "printf scratch-fixture" })], {
            stopReason: "toolUse",
        });
    }

    if (text === "ask me") {
        const options = [
            { label: "Postgres", description: "One server" },
            { label: "SQLite", description: "A file" },
        ];
        const questions = [{ header: "Database", question: "Which database?", options }];

        return fauxAssistantMessage([fauxToolCall("ask", { questions })], {
            stopReason: "toolUse",
        });
    }

    return fauxAssistantMessage([fauxText(`echo: ${lastText(request as never).text}`)]);
};

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let first: ConversationId;
let clock = Date.now;

/** Run a script in the page and read back the JSON it returns. */
async function inPage<T>(script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

/** Type into a Settings field the way a person does: the page's draft hears an input event. */
const setField = (selector: string, value: string) =>
    page.evaluate(`
        const input = document.querySelector(${JSON.stringify(selector)});
        input.value = ${JSON.stringify(value)};
        input.dispatchEvent(new Event(input.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
    `);

/** The page's one Save, then wait for its bar to settle. */
async function savePage(): Promise<void> {
    const save = ".settings-savebar .button.primary";

    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(!!document.querySelector(${JSON.stringify(save)}))`,
            ),
        "the Save bar",
    );
    await page.evaluate(`document.querySelector(${JSON.stringify(save)}).click()`);
}

const barGone = () =>
    until(
        () =>
            inPage<boolean>(`return JSON.stringify(!document.querySelector(".settings-savebar"))`),
        "the Save bar to go",
    );

type Where = {
    path: string;
    layers: number;
    sheet: string | null;
    files: boolean;
    file: string | null;
};

/** Where the app is: its address, how many layers its history entry stands for, and what is open. */
const where = () =>
    inPage<Where>(`
        const { store } = await import("/sessions/stream/store.js");

        return JSON.stringify({
            path: location.pathname,
            layers: history.state?.pocket?.layers ?? 0,
            sheet: store.state.sheet?.type ?? null,
            files: document.querySelector(".files-tile:not(.leaving)") !== null,
            file: document.querySelector(".ft-view:not(.leaving) .ft-view-name")?.textContent ?? null,
        });
    `);

/** Wait until the app is where `expected` says, in the fields it names. */
async function reach(expected: Partial<Where>, what: string): Promise<void> {
    let last: Where | undefined;

    try {
        await until(async () => {
            last = await where();

            return Object.entries(expected).every(
                ([key, value]) => last![key as keyof Where] === value,
            );
        }, what);
    } catch {
        assert.fail(`${what}: the app is at ${JSON.stringify(last)}`);
    }
}

/** Back, as a phone's back gesture or button does it. */
const back = () => page.evaluate(`history.back()`);

const tap = async (selector: string) => {
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(${JSON.stringify(selector)}) !== null)`,
            )) === true,
        selector,
    );
    await page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
};

test("the owner can queue Recreate in one tap and cancel it at phone width", real, async (t) => {
    let waiting: "recreate" | undefined;
    const status = t.mock.method(app.computer, "status", async () => ({
        state: "stopped",
        waiting,
    }));
    const recreate = t.mock.method(app.computer, "requestMaintenance", () => ({
        waiting: (waiting = "recreate"),
    }));
    const cancel = t.mock.method(app.computer, "cancelMaintenance", () => {
        waiting = undefined;
    });

    await fresh();
    await page.evaluate(
        `const { openSettings } = await import("/sessions/stream/store.js"); openSettings();`,
    );
    await tap('.settings-nav-item[data-page="computer"]');
    const maintenance = '.settings-page[data-page="computer"] .settings-row-head button';

    await until(() => status.mock.callCount() > 0, "Computer status to load");
    await page.evaluate(`
        const realFetch = window.fetch;
        window.recreatePosts = 0;
        window.fetch = (url, init) => {
            if (url === "/api/computer/recreate" && init?.method === "POST") window.recreatePosts++;
            return realFetch(url, init);
        };
        window.confirm = () => { throw new Error("Recreate should not ask"); };
    `);
    await tap(maintenance);
    await until(() => recreate.mock.callCount() === 1, "one-tap Recreate request");
    assert.equal(await inPage<number>(`return JSON.stringify(window.recreatePosts)`), 1);
    const cancelButton = '.settings-page[data-page="computer"] .settings-row-description button';

    await tap(cancelButton);
    await until(() => cancel.mock.callCount() === 1, "cancel waiting Recreate");
    await page.evaluate(`delete window.confirm; delete window.fetch; delete window.recreatePosts;`);
});

test(
    "Settings → Models per function: Vision timeout and fallback save, reset, validate, and fit phone/desktop",
    real,
    async () => {
        await fresh();
        await page.evaluate(`(await import("/sessions/stream/store.js")).openSettings("images")`);
        const timeoutInput =
            '.settings-page[data-page="images"] input[aria-label="Vision timeout"]';
        const fallback = (label: string) =>
            `[...document.querySelectorAll('.settings-page[data-page="images"] [role="radiogroup"][aria-label="When vision fails"] [role="radio"]')].find((b) => b.textContent.trim() === ${JSON.stringify(label)})`;
        const saveTimeout = savePage;
        const setTimeoutValue = (value: string) => setField(timeoutInput, value);

        await until(
            async () =>
                (await inPage<string | null>(
                    `return JSON.stringify(document.querySelector(${JSON.stringify(timeoutInput)})?.value ?? null)`,
                )) === "30",
            "default Vision timeout 30",
        );
        assert.equal(
            await inPage<string | null>(
                `return JSON.stringify(${fallback("Use the bot's own model")}?.getAttribute("aria-checked") ?? null)`,
            ),
            "true",
        );

        // Invalid values show an inline alert and leave the server value untouched.
        for (const bad of ["4", "121", "30.5", "abc"]) {
            await setTimeoutValue(bad);
            await saveTimeout();
            await until(
                async () =>
                    (
                        await inPage<string>(
                            `return JSON.stringify(document.querySelector('.settings-page[data-page="images"] [role="alert"]')?.textContent ?? "")`,
                        )
                    ).includes("5 to 120"),
                `alert for invalid timeout ${bad}`,
            );
            assert.equal(app.config.functionModels.visionTimeoutSec, undefined);
        }

        // Valid whole seconds save through POST /api/settings, and clearing resets to 30.
        await setTimeoutValue("45");
        await saveTimeout();
        await until(() => app.config.functionModels.visionTimeoutSec === 45, "saved timeout 45");
        await barGone();
        await setTimeoutValue("");
        await saveTimeout();
        await until(
            () => app.config.functionModels.visionTimeoutSec === undefined,
            "reset timeout to default",
        );
        await until(
            async () =>
                (await inPage<string>(
                    `return JSON.stringify(document.querySelector(${JSON.stringify(timeoutInput)})?.value ?? "")`,
                )) === "30",
            "timeout input reset to 30",
        );

        // Fallback waits for the page's Save, then changes between "none" and "own".
        await page.evaluate(`${fallback("Say it failed")}.click()`);
        assert.equal(app.config.functionModels.visionFallback, undefined);
        await savePage();
        await until(
            () => app.config.functionModels.visionFallback === "none",
            "saved fallback none",
        );
        await barGone();
        await page.evaluate(`${fallback("Use the bot's own model")}.click()`);
        await savePage();
        await until(() => app.config.functionModels.visionFallback === "own", "saved fallback own");

        // Fits phone and desktop viewports without horizontal overflow.
        for (const viewport of [VIEWPORTS.mobile, VIEWPORTS.desktop]) {
            await page.setViewport(viewport);
            assert.equal(
                await inPage<boolean>(`
                    const page = document.querySelector('.settings-page[data-page="images"]');
                    const els = [
                        page.querySelector('input[aria-label="Vision timeout"]'),
                        ...page.querySelectorAll('[aria-label="When vision fails"] [role="radio"]'),
                    ];
                    return JSON.stringify(els.every((el) => {
                        const rect = el.getBoundingClientRect();
                        return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth;
                    }));
                `),
                true,
                `vision settings controls fit ${viewport.width}x${viewport.height}`,
            );
        }
    },
);

test(
    "Settings → Transcription: defaults, validation, save, Test error when off, and fit phone/desktop",
    real,
    async () => {
        await fresh();
        await page.evaluate(
            `(await import("/sessions/stream/store.js")).openSettings("transcription")`,
        );
        const rootSel = '.settings-page[data-page="transcription"]';
        const urlInput = `${rootSel} input[aria-label="Service URL"]`;
        const modelSelect = `${rootSel} select[aria-label="Default model"]`;
        const timeoutInput = `${rootSel} input[aria-label="Transcription timeout"]`;

        await until(
            async () =>
                (await inPage<string | null>(
                    `return JSON.stringify(document.querySelector(${JSON.stringify(modelSelect)})?.value ?? null)`,
                )) === "cohere-transcribe-2.0-nano",
            "default transcription model nano",
        );
        assert.equal(
            await inPage<string | null>(
                `return JSON.stringify(document.querySelector(${JSON.stringify(urlInput)})?.getAttribute("placeholder") ?? null)`,
            ),
            "http://127.0.0.1:8786/v1",
        );

        await page.evaluate(`
            const sel = document.querySelector(${JSON.stringify(modelSelect)});
            sel.value = "whisper-large-v3-turbo";
            sel.dispatchEvent(new Event("change", { bubbles: true }));
        `);
        await until(
            async () =>
                (await inPage<string>(
                    `return JSON.stringify(document.querySelector(${JSON.stringify(modelSelect)})?.value ?? "")`,
                )) === "whisper-large-v3-turbo",
            "model select updated",
        );
        await savePage();
        await until(
            () => app.config.functionModels.transcriptionModel === "whisper-large-v3-turbo",
            "saved transcriptionModel",
        );
        await barGone();

        await page.evaluate(`
            const input = document.querySelector(${JSON.stringify(timeoutInput)});
            input.value = "4";
            input.dispatchEvent(new Event("input", { bubbles: true }));
        `);
        await until(
            async () =>
                (await inPage<string>(
                    `return JSON.stringify(document.querySelector(${JSON.stringify(timeoutInput)})?.value ?? "")`,
                )) === "4",
            "timeout input updated",
        );
        await savePage();
        await until(
            async () =>
                (
                    await inPage<string>(
                        `return JSON.stringify(document.querySelector(${JSON.stringify(`${rootSel} [role="alert"]`)})?.textContent ?? "")`,
                    )
                ).includes("5 to 300"),
            "transcription timeout validation alert",
        );

        await page.evaluate(`
            const testBtn = [...document.querySelectorAll(${JSON.stringify(`${rootSel} button`)})].find((b) => b.textContent.trim() === "Test");
            testBtn.click();
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify([...document.querySelectorAll(${JSON.stringify(`${rootSel} .error-box[role="alert"]`)})].some((el) => el.textContent.includes("Transcription is off")))`,
                ),
            "Test shows off error",
        );

        for (const viewport of [VIEWPORTS.mobile, VIEWPORTS.desktop]) {
            await page.setViewport(viewport);
            assert.equal(
                await inPage<boolean>(`
                    const p = document.querySelector(${JSON.stringify(rootSel)});
                    const els = [...p.querySelectorAll("input, select, button")];
                    return JSON.stringify(els.every((el) => {
                        const rect = el.getBoundingClientRect();
                        return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth;
                    }));
                `),
                true,
                `transcription controls fit ${viewport.width}x${viewport.height}`,
            );
        }

        await page.evaluate(
            `(await import("/sessions/stream/store.js")).api("settings", { transcriptionModel: null })`,
        );
        await until(
            () => app.config.functionModels.transcriptionModel === undefined,
            "reset transcriptionModel",
        );
    },
);

const row = (id: ConversationId) => `.home-list .session-row[data-id="${id}"] .session`;

/** Open the Files tile from the places by the message box, where a phone keeps it while it is closed. */
async function openFiles(): Promise<void> {
    await tap(".composer-row .places-button");
    await reach({ sheet: "places" }, "the places");
    await tap('.place[data-place="files"]');
}

/** The session list, freshly loaded at phone size with no panel open: each test starts from here. */
async function fresh(): Promise<void> {
    await page.setViewport(VIEWPORTS.mobile);
    await page.evaluate(`
        for (const key of Object.keys(sessionStorage)) {
            if (/^pocket\.(files|browser)/.test(key)) {
                sessionStorage.removeItem(key);
            }
        }
    `);
    await page.navigate(`${base}/`);
    await showSessions(page);
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(${JSON.stringify(row(first))}) !== null)`,
            )) === true,
        "the session list",
        20_000,
    );
}

/** Go to a session from inside the app, as a peek tile or a subagent's link does. */
const goTo = (id: ConversationId) =>
    page.evaluate(`(await import("/sessions/stream/store.js")).navigate(${Number(id)})`);

before(async () => {
    if (chromium === undefined) {
        return;
    }

    writeFileSync(join(work, "README.md"), "# Hello\n\nA file to read.\n");
    writeFileSync(join(work, "web.env"), "PORT=3000\nHOST=127.0.0.1\n");
    app = await openApp(scriptedModel(route), undefined, () => clock());
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "mobile-ui-")),
        load: async () => undefined,
        save: () => {},
    });
    first = await newSession(app);
    page = await browsers.open(1);
    await page.setViewport(VIEWPORTS.mobile);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await showSessions(page);
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(${JSON.stringify(row(first))}) !== null)`,
            )) === true,
        "the session list",
        20_000,
    );
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test("Computer saves one startup draft", real, async (t) => {
    await fresh();
    await page.evaluate(`(await import('/sessions/stream/store.js')).openSettings('computer')`);
    const preference = '[data-setting="startOnBoot"] button[role="switch"]';

    assert.ok(await page.waitFor({ selector: `${preference}:not(:disabled)` }));
    await tap(preference);
    assert.equal(app.config.computerStartOnBoot, false, "draft does not save before Save");
    await savePage();
    await until(() => app.config.computerStartOnBoot, "startup preference persisted");
    t.after(() => {
        app.config.setComputerStartOnBoot(false);
    });
});

test("Apps retries a late listener without Refresh", real, async (t) => {
    await fresh();
    await page.setViewport({ width: 1280, height: 800, scale: 1, mobile: false });
    let starts = 0;
    let reads = 0;
    let running = false;
    let release!: () => void;
    const firstStart = new Promise<void>((resolve) => {
        release = resolve;
    });

    t.mock.method(app.computer, "startApps", async () => {
        starts++;
        await firstStart;
        running = true;
    });
    t.after(release);
    t.mock.method(app.computer, "appsSnapshot", async () => {
        reads++;

        return {
            state: running ? "ready" : "stopped",
            checkedAt: Date.now(),
            ports: [
                {
                    port: 12100,
                    status: starts === 2 ? "open" : "closed",
                    enrolled: running,
                    registered: running,
                    title: "Late app",
                    project: null,
                    purpose: null,
                    lifecycle: "persistent",
                    deadline: null,
                    dataPath: null,
                    routes: [],
                    internalUrl: "http://nadi-computer:12100/",
                },
            ],
        };
    });
    await app.setExtensionEnabled(owner(app), "nadi-apps.ts", true);
    t.after(async () => {
        await app.setExtensionEnabled(owner(app), "nadi-apps.ts", false);
    });
    const rail = '.rail-ext[title="Apps"]';
    const wake = ".na-hero-actions button:first-child";
    const label = () => page.evaluate(`document.querySelector('${wake}')?.textContent.trim()`);

    assert.ok(await page.waitFor({ selector: rail }));
    await tap(rail);
    await until(async () => (await label()) === "Start Computer", "Apps recovery button");
    await page.setViewport({ ...VIEWPORTS.mobile, width: 390, height: 844 });
    assert.equal(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"), "true");
    const beforeRefresh = reads;

    await tap(".na-hero-actions button:nth-child(2)");
    await until(() => reads > beforeRefresh, "passive Refresh read");
    assert.equal(starts, 0);
    await tap(wake);
    await until(async () => (await label()) === "Starting Computer…", "busy label");
    assert.equal(await page.evaluate(`document.querySelector('${wake}').disabled`), "true");
    release();
    await until(async () => (await label()) === "Waiting for apps…", "listener wait after startup");
    await until(async () => (await label()) === "Retry", "retry after listener deadline", 30_000);
    assert.ok(running && reads > beforeRefresh + 1);
    await tap(wake);
    await until(async () => (await label()) === "Refresh", "listener ready after retry");
    assert.equal(starts, 2);
});

test("back closes the open file, then the Files tile, then leaves the session", real, async () => {
    await fresh();
    await tap(row(first));
    await reach({ path: `/s/${first}` }, "the session");
    await openFiles();
    await reach({ files: true, layers: 1 }, "the Files tile");
    await tap('.ft-row[data-path$="/README.md"]');
    await reach({ file: "README.md", layers: 2 }, "the file, over the tree");

    await back();
    await reach({ files: true, file: null, layers: 1 }, "back to the tree");
    await back();
    await reach({ files: false, layers: 0, path: `/s/${first}` }, "back to the conversation");
    await back();
    await reach({ path: "/" }, "back to the list");
});

test("local Markdown file links and app links stay in the app", real, async () => {
    const linked = await newSession(app);

    await say(
        app,
        linked,
        [
            "[web.env](web.env)",
            "[Website](https://example.com/web.env)",
            "[Unsafe](javascript:alert%281%29)",
            '<a href="https://example.com" data-path="web.env">Forged</a>',
            `[Report](/a/${linked}/report/1)`,
            `[Full](${base}/a/${linked}/report/latest)`,
            `[Chat](/s/${first})`,
            '<a href="https://example.com/a/1/report/1" data-route="">Elsewhere</a>',
        ].join("\n\n"),
    );
    await fresh();
    await goTo(linked);
    await reach({ path: `/s/${linked}` }, "the reply with file links");
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector('.reply .md a[data-path="web.env"]') !== null)`,
            )) === true,
        "the rendered links",
    );
    const links = await inPage<
        Record<
            string,
            {
                path: string | null;
                route: string | null;
                target: string | null;
                href: string | null;
            }
        >
    >(`
        return JSON.stringify(Object.fromEntries(
            [...document.querySelectorAll(".reply .md a")].map((link) => [link.textContent, {
                path: link.getAttribute("data-path"),
                route: link.getAttribute("data-route"),
                target: link.getAttribute("target"),
                href: link.getAttribute("href"),
            }]),
        ));
    `);

    assert.equal(links["web.env"]?.path, "web.env");
    assert.equal(links["web.env"]?.target, null, "local links stay in the app");

    for (const label of ["Website", "Unsafe", "Forged"]) {
        assert.equal(links[label]?.path, null, `${label} stays outside the file viewer`);
    }

    assert.equal(links.Unsafe?.href, null, "unsafe schemes are still stripped");

    for (const label of ["Report", "Full", "Chat"]) {
        assert.equal(links[label]?.route, "", `${label} opens in the app`);
        assert.equal(links[label]?.target, null, `${label} stays in the app`);
    }

    for (const label of ["Website", "Elsewhere"]) {
        assert.equal(links[label]?.route, null, `${label} stays an outside link`);
    }

    await page.evaluate(`document.querySelector('.reply .md a[data-path="web.env"]').focus()`);
    await page.press("Enter");
    await reach({ sheet: "file", layers: 1 }, "the file opened by keyboard");
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(".file-viewer")?.textContent.includes("PORT=3000") === true)`,
            )) === true,
        "the environment file contents",
    );
    await back();
    await reach({ sheet: null }, "the file closed");
    await tap('.reply .md a[href$="/report/1"][data-route]');
    await reach(
        { path: `/s/${linked}`, sheet: "viewer", layers: 1 },
        "the artifact opened in its viewer",
    );
    await back();
    await reach({ path: `/s/${linked}`, sheet: null }, "the viewer closed");
    await tap('.reply .md a[href="/s/' + first + '"]');
    await reach({ path: `/s/${first}`, sheet: null }, "the linked chat opened in place");
});

test("completed replies show stored message times across providers", real, async () => {
    await fresh();
    await goTo(first);
    await until(
        () =>
            inPage<boolean>(`
                return JSON.stringify((await import("/sessions/stream/store.js")).store.state.view.conversation?.id === ${first});
            `),
        "the session view",
    );
    const expected = await inPage<{ text: string; dateTime: string; title: string }[]>(`
        const { store } = await import("/sessions/stream/store.js");
        const { fromServer } = await import("/sessions/list/seen.js");
        const today = new Date().setHours(10, 30, 0, 0);
        const earlier = new Date(2020, 0, 2, 10, 30).getTime();
        const entries = [
            { id: 900101, kind: "assistant", provider: "anthropic", stopReason: "stop", at: today,
                blocks: [{ type: "text", text: "Today's answer." }] },
            { id: 900102, kind: "assistant", provider: "openai", stopReason: "stop", at: earlier,
                blocks: [{ type: "text", text: "An older answer." }] },
            { id: 900103, kind: "assistant", provider: "google", stopReason: "stop",
                blocks: [{ type: "text", text: "An answer without a timestamp." }] },
            { id: 900104, kind: "assistant", provider: "anthropic", stopReason: "toolUse", at: today,
                blocks: [{ type: "text", text: "An intermediate step." }] },
            { id: 900105, kind: "assistant", provider: "custom", stopReason: "stop", at: today,
                blocks: [
                    { type: "text", text: "Before thinking." },
                    { type: "thinking", text: "Thinking." },
                    { type: "text", text: "After thinking." },
                ] },
        ];

        store.set({ view: { ...store.state.view,
            entries: new Map(entries.map(entry => [entry.id, entry])),
            order: entries.map(entry => entry.id),
        } });
        // The page draws the entries before the script returns: its evaluation is lost if it returns in the middle.
        await new Promise(r => setTimeout(r, 500));

        return JSON.stringify([today, earlier, today].map((at, index) => {
            const date = new Date(fromServer(at));
            const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

            return {
                text: index === 1
                    ? date.toLocaleDateString([], { month: "short", day: "numeric" }) + " " + time
                    : time,
                dateTime: date.toISOString(),
                title: date.toLocaleString(),
            };
        }));
    `);

    for (const viewport of [VIEWPORTS.mobile, VIEWPORTS.desktop]) {
        await page.setViewport(viewport);
        await until(
            () =>
                inPage<boolean>(`
                    return JSON.stringify(document.querySelectorAll(".reply").length === 6);
                `),
            "completed and intermediate replies rendered",
        );
        const shown = await inPage<typeof expected>(`
            return JSON.stringify([...document.querySelectorAll(".reply time")].map(time => ({
                text: time.textContent,
                dateTime: time.dateTime,
                title: time.title,
            })));
        `);

        assert.deepEqual(shown, expected, "one timestamp per completed answer with a stored time");
        assert.equal(
            await inPage<boolean>(`
                return JSON.stringify([...document.querySelectorAll(".reply time")].every(time => {
                    const bounds = time.getBoundingClientRect();

                    return bounds.width > 0 && bounds.right <= innerWidth && getComputedStyle(time).opacity === "1";
                }));
            `),
            true,
            "timestamps remain visible without hovering and fit the viewport",
        );
    }
});

test(
    "on a phone, an invite lasts as long as chosen, and the one it replaces ends",
    real,
    async (t) => {
        const code = () =>
            inPage<string | null>(
                `return JSON.stringify(document.querySelector(".invite-code-value")?.textContent.replace(/\\s/g, "") ?? null)`,
            );
        const status = async (invite: string | null) =>
            (await fetch(`${base}/join/${invite}`)).status;

        await fresh();
        await page.evaluate(
            `(await import("/sessions/stream/store.js")).openSheet({ type: "invite" })`,
        );
        await until(async () => (await code()) !== null, "the first invite");
        const first = await code();

        await page.evaluate(
            `[...document.querySelectorAll(".sheet .segmented button")].find((each) => each.textContent.trim() === "1 week").click()`,
        );
        await until(async () => ![null, first].includes(await code()), "the week's invite");
        const week = await code();

        assert.equal(await status(week), 200);
        await until(async () => (await status(first)) === 410, "the 15 minutes' invite, ended");

        await tap('.sheet label.check input[type="checkbox"]');
        await until(async () => ![null, week].includes(await code()), "the owner's invite");
        await until(async () => (await status(week)) === 410, "the week's invite, ended");
        await tap('.sheet label.check input[type="checkbox"]');
        await until(async () => (await code()) !== null, "a guest's invite again");
        const steer = await code();

        // Not for a frame does the sheet show an invite made for other settings: View only shows no Steer invite.
        await page.evaluate(`
            window.frames = [];
            const watch = () => {
                const on = document.querySelector(".sheet .segmented .on")?.textContent.trim();
                const code = document.querySelector(".invite-code-value")?.textContent.replace(/\\s/g, "");

                window.frames.push([on, code ?? null]);

                if (window.frames.length < 60) {
                    requestAnimationFrame(watch);
                }
            };

            requestAnimationFrame(watch);
            [...document.querySelectorAll(".sheet .segmented button")].find((each) => each.textContent.trim() === "View only").click();
        `);
        await until(async () => ![null, steer].includes(await code()), "the view-only invite");
        const frames = await inPage<[string, string | null][]>(
            `return JSON.stringify(window.frames)`,
        );

        assert.ok(
            !frames.some(([on, shown]) => on === "View only" && shown === steer),
            "no frame shows the Steer invite under View only",
        );
        const viewOnly = (await code())!;

        t.after(() => {
            app.config.removeInvite(viewOnly);
        });

        // New invite makes another and leaves the one before working; closing leaves the last one working.
        await tap(".sheet .button.wide:last-of-type");
        await until(async () => ![null, viewOnly].includes(await code()), "another invite");
        const another = (await code())!;

        t.after(() => {
            app.config.removeInvite(another);
        });

        assert.equal(await status(viewOnly), 200, "the one before New invite still works");
        await back();
        await reach({ sheet: null, layers: 0 }, "closed");
        assert.equal(await status(another), 200, "the last one shown still works");
    },
);

/** A compacted view can keep recent entries whose ids also occur before its summary. */
async function compactedView(): Promise<void> {
    await fresh();
    await goTo(first);
    await until(
        async () =>
            await inPage<boolean>(`
                return JSON.stringify((await import("/sessions/stream/store.js")).store.state.view.conversation?.id === ${first});
            `),
        "the session view",
    );
    await page.evaluate(`
        const { store, actions } = await import("/sessions/stream/store.js");
        const retained = { id: 900001, kind: "user", text: "retained message", images: 0, at: Date.now() };
        const summary = { id: 900002, kind: "compaction", summary: "Earlier messages" };

        window.earlierEntries = [retained];
        actions.history = async () => window.earlierEntries;
        store.set({ view: { ...store.state.view,
            entries: new Map([[summary.id, summary], [retained.id, retained]]),
            order: [summary.id, retained.id],
        } });
    `);
    await until(
        async () =>
            await inPage<boolean>(`
                return JSON.stringify([...document.querySelectorAll(".transcript button")]
                    .some(each => each.textContent === "Show earlier messages"));
            `),
        "earlier history available",
    );
}

test("earlier history does not repeat a message kept after compaction", real, async () => {
    await compactedView();
    await page.evaluate(`
        [...document.querySelectorAll(".transcript button")]
            .find(each => each.textContent === "Show earlier messages").click();
    `);
    await until(
        async () =>
            await inPage<boolean>(
                `return JSON.stringify(document.querySelector(".history") !== null)`,
            ),
        "earlier history shown",
    );
    assert.equal(
        await inPage<number>(
            `return JSON.stringify(document.querySelectorAll("#entry-900001").length)`,
        ),
        1,
    );
});

test("a late earlier-history response stays out of another conversation", real, async () => {
    const other = await newSession(app);

    await compactedView();
    await page.evaluate(`
        (await import("/sessions/stream/store.js")).actions.history = () => new Promise(resolve => window.finishHistory = resolve);
        [...document.querySelectorAll(".transcript button")]
            .find(each => each.textContent === "Show earlier messages").click();
    `);
    await goTo(other);
    await reach({ path: `/s/${other}` }, "the other conversation");
    await page.evaluate(`
        window.finishHistory(window.earlierEntries);
        await new Promise(resolve => requestAnimationFrame(resolve));
    `);
    assert.equal(
        await inPage<unknown>(
            `return JSON.stringify((await import("/sessions/stream/store.js")).store.state.history)`,
        ),
        null,
    );
});

test(
    "a streamed update draws only the answer's last block, and not the session list",
    real,
    async () => {
        await fresh();
        await goTo(first);
        await reach({ path: `/s/${first}` }, "the session");
        await until(
            async () =>
                (await inPage<boolean>(
                    `const { store } = await import("/sessions/stream/store.js"); return JSON.stringify(store.state.view.conversation?.id === ${Number(first)} && (store.state.sessions.find((s) => s.id === ${Number(first)})?.people?.length ?? 0) > 0)`,
                )) === true,
            "its view and presence in the session list",
        );
        const drawn = await inPage<{
            kept: boolean;
            text: string;
            quiet: number;
            listed: number;
            image: string | null;
        }>(`
        const { h, options, render } = await import("preact");
        const { Markdown } = await import("/shell/ui.js");
        const { store } = await import("/sessions/stream/store.js");
        const settle = () => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve)));
        const box = document.createElement("div");

        render(h(Markdown, { text: "First block.\\n\\n![x](a.png)\\n\\nSecond", cache: false }), box);
        const first = box.querySelector("p");

        render(h(Markdown, { text: "First block.\\n\\n![x](a.png)\\n\\nSecond, longer", cache: false }), box);
        let rows = 0;
        const diffed = options.diffed;

        let quiet;

        options.diffed = (vnode) => {
            rows += vnode.type?.name === "SessionRow" ? 1 : 0;
            diffed?.(vnode);
        };

        try {
            store.set((state) => ({ view: { ...state.view } }));
            await settle();
            quiet = rows;
            store.set((state) => ({ sessions: [...state.sessions] }));
            await settle();
        } finally {
            options.diffed = diffed;
        }

        return JSON.stringify({ kept: box.querySelector("p") === first, text: box.textContent, quiet, listed: rows, image: box.querySelector("img")?.getAttribute("src") ?? null });
    `);

        assert.ok(drawn.kept, "the first block stays as it was drawn");
        assert.match(drawn.text, /Second, longer/, "the last block grows");
        assert.match(drawn.image ?? "", /^\/api\//, "an image path points at the server");
        assert.equal(drawn.quiet, 0, "a new view leaves the session list alone");
        assert.ok(drawn.listed > 0, "a new session list draws it");
    },
);

test("the top bar waits for a turn before requesting Changes", real, async (t) => {
    const id = await newSession(app);

    await say(app, id, "existing history");
    await fresh();
    const reads = t.mock.method(app.workspace, "changes");

    await goTo(id);
    await until(
        async () =>
            (await page.evaluate('document.body.innerText.includes("existing history")')) ===
            "true",
        "loaded session",
    );
    // Wait beyond the quiet refresh delay: loading history isn't a new turn.
    await new Promise((resolve) => setTimeout(resolve, 1800));
    assert.equal(reads.mock.callCount(), 0);
    await say(app, id, "another turn");
    await until(() => reads.mock.calls.some((call) => call.arguments[0] === id), "badge refresh");
});

test(
    "Refresh in Changes reads the diffs on screen again, even when the file list is the same",
    real,
    async () => {
        await fresh();

        const requests = await inPage<{ before: number; after: number }>(`
        const { store } = await import("/sessions/stream/store.js");
        const { DiffReview } = await import("/files/diff.js");
        const { h, render } = await import("preact");
        const box = document.createElement("div");
        const fetched = window.fetch;
        let diffs = 0;

        window.fetch = async (url, ...args) => {
            if (String(url).endsWith("/changes")) {
                return new Response(JSON.stringify({ repo: { root: "/tmp", head: "abc" }, more: 0, piOnly: [],
                    files: [{ path: "a.txt", kind: "modified", version: "5:1", added: 1, removed: 1 }] }));
            }

            if (String(url).includes("/changes/diff?")) {
                diffs++;

                return new Response("diff --git a/a.txt b/a.txt\\n--- a/a.txt\\n+++ b/a.txt\\n@@ -1 +1 @@\\n-old\\n+new\\n");
            }

            return fetched(url, ...args);
        };
        document.body.append(box);
        store.set({ conversationId: ${Number(first)} });
        render(h(DiffReview, { active: false }), box);
        store.subscribe(() => render(h(DiffReview, { active: false }), box));
        await new Promise((resolve) => setTimeout(resolve, 1000));

        const before = diffs;

        box.querySelector('[aria-label="Refresh"]').click();
        await new Promise((resolve) => setTimeout(resolve, 700));
        window.fetch = fetched;

        return JSON.stringify({ before, after: diffs });
    `);

        assert.equal(requests.before, 1);
        assert.equal(requests.after, 2, "Refresh asks for the diff again");
    },
);

test("Pi's question shows its answers as buttons a thumb can tap", real, async () => {
    const id = await newSession(app);
    const heights = `return JSON.stringify([...document.querySelectorAll("button.ask-option")].map((b) => b.offsetHeight))`;

    await fresh();
    await goTo(id);
    await app.commands.submit(id, owner(app), { text: "ask me", requestId: "ask-ui" });
    await until(async () => (await inPage<number[]>(heights)).length === 2, "the answers", 20_000);
    assert.ok((await inPage<number[]>(heights)).every((height) => height >= 44));
    await page.evaluate(`document.querySelectorAll("button.ask-option")[1].click()`);
    await page.evaluate(`document.querySelector(".approval.ask button[type=submit]").click()`);
    await until(
        async () => (await modelTexts(app, id)).join().includes("Database: SQLite"),
        "the answer",
    );
});

test(
    "an answer half-typed to Pi's question stays through a switch and a reload, and goes once sent (pi-pocket b009fe46)",
    real,
    async () => {
        const id = await newSession(app);
        const other = await newSession(app);
        const OWN = ".approval.ask input.ask-other";
        const typed = () =>
            inPage<string | null>(
                `return JSON.stringify(document.querySelector(${JSON.stringify(OWN)})?.value ?? null)`,
            );

        await fresh();
        await goTo(id);
        await app.commands.submit(id, owner(app), { text: "ask me", requestId: "ask-kept-ui" });
        await until(async () => (await typed()) !== null, "the question", 20_000);
        await page.type({ selector: OWN }, "DuckDB, for now");

        // Away and back, then a reload: the words are still there.
        await goTo(other);
        await until(async () => (await typed()) === null, "the other session");
        await goTo(id);
        await until(async () => (await typed()) === "DuckDB, for now", "back with the answer");
        await page.navigate(`${base}/s/${Number(id)}`);
        await until(async () => (await typed()) === "DuckDB, for now", "after a reload", 20_000);

        await page.evaluate(`document.querySelector(".approval.ask button[type=submit]").click()`);
        await until(
            async () => (await modelTexts(app, id)).join().includes("DuckDB, for now"),
            "the answer",
        );
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(localStorage.getItem("pocket.askAnswers.${Number(id)}") === null)`,
                ),
            "nothing kept once sent",
        );
    },
);

test("Settings saves On-demand vision mode", real, async () => {
    await fresh();
    await page.evaluate(`(await import("/sessions/stream/store.js")).openSettings("images")`);
    const selector = 'select[aria-label="How bots get images"]';

    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(!!document.querySelector(${JSON.stringify(selector)}))`,
            ),
        "Vision mode choices",
    );
    await page.evaluate(`
        const select = document.querySelector(${JSON.stringify(selector)});
        select.value = "on-demand";
        select.dispatchEvent(new Event("change", { bubbles: true }));
    `);
    await savePage();
    await until(() => app.config.functionModels.visionMode === "on-demand", "saved On-demand mode");
});

test(
    "Settings → Limits saves a custom main-bot threshold and puts the default back",
    real,
    async () => {
        await fresh();
        await page.evaluate(`(await import("/sessions/stream/store.js")).openSettings()`);
        await tap('.settings-nav-item[data-page="limits"]');
        const input = "#limit-mainBotCompactAt";
        const defaultButton = 'button[aria-label="Default Main bot compacts above"]';
        const defaultDisabled = () =>
            inPage<boolean>(`
        return JSON.stringify(document.querySelector('${defaultButton}')?.disabled ?? false)
    `);
        const inputValue = () =>
            inPage<string>(`
        return JSON.stringify(document.querySelector('${input}').value);
    `);

        await until(defaultDisabled, "the main bot's default with Default disabled");
        const before = app.config.noidCompactAt;

        try {
            await setField(input, "2000001");
            await savePage();
            await until(
                async () =>
                    (
                        await inPage<string>(`
                return JSON.stringify(document.querySelector('.limit-row:has(${input}) [role="alert"]')?.textContent ?? "")
            `)
                    ).includes("whole number"),
                "invalid limit is explained in the row",
            );
            assert.equal(app.config.noidCompactAt, before);

            await setField(input, "123456");
            await savePage();
            await until(() => app.config.noidCompactAt === 123_456, "custom threshold saved");
            await barGone();
            await until(async () => !(await defaultDisabled()), "saved override enables Default");

            await tap(defaultButton);
            assert.equal(app.config.noidCompactAt, 123_456, "Default waits for Save");
            await savePage();
            await until(() => app.config.noidCompactAt === 0, "default persisted");
            await until(async () => (await inputValue()) === "0", "the default is shown");
            await barGone();
            assert.ok(await defaultDisabled());
            const ceiling = app.limits(owner(app)).compaction[0]?.toolResultCeilingBytes;

            assert.equal(typeof ceiling, "number");
            const { summary, bytes } = await inPage<{ summary: string; bytes: string }>(`
            return JSON.stringify({
                summary: document.querySelector('#limits-models .settings-row-description').textContent,
                bytes: new Intl.NumberFormat().format(${ceiling}),
            });
        `);

            assert.match(summary, /^Compacts at [\d.,]+ tokens \(\d+%\)/);
            assert.ok(summary.includes(`Largest single tool result: ${bytes} bytes`));
        } finally {
            await app.setLimits(owner(app), { mainBotCompactAt: null });
        }
    },
);

const coldFindText = "Oldest paginated find fixture";

async function seedOlderFindPage(id: ConversationId) {
    await say(app, id, coldFindText);
    await app.harness.commit(async (tx) => {
        for (let index = 0; index < 401; index++) {
            await tx.appendEntry(id, {
                kind: NOTE_ENTRY,
                data: { name: "Fixture", text: `History filler ${index}` },
            });
        }
    }, context);
}

async function jumpToColdFindResult() {
    await page.evaluate(
        `(await import('/sessions/stream/store.js')).openSheet({ type: 'find', query: ${JSON.stringify(coldFindText)} })`,
    );
    await tap(".find-result");
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(document.querySelector('.history')?.textContent.includes(${JSON.stringify(coldFindText)}) === true)`,
            ),
        "Find jumps to a result on an earlier history page",
    );
}

test("a live cold refresh keeps one divider and reopens earlier messages", real, async () => {
    await fresh();
    const id = await newSession(app);
    let now = Date.now();

    clock = () => now;
    const captures = process.env.NADI_COLD_RESUME_CAPTURES;
    const divider = `\n        [...document.querySelectorAll('.transcript .divider')].filter((row) =>
            row.textContent.includes('Context refreshed after inactivity'))\n    `;
    const refreshVisible = () =>
        inPage<boolean>(`return JSON.stringify((${divider}).length === 1)`);

    try {
        await page.evaluate(`(await import('/sessions/stream/store.js')).openSettings('limits')`);
        await tap("#limit-coldResumeMinTokens");
        await setField("#limit-coldResumeIdleMinutes", "1");
        await setField("#limit-coldResumeMinTokens", "1");
        assert.equal(app.config.limit("coldResumeIdleMinutes"), 90);
        await savePage();
        await until(
            () =>
                app.config.limit("coldResumeMinTokens") === 1 &&
                app.config.limit("coldResumeIdleMinutes") === 1,
            "both limits saved together",
        );
        await seedOlderFindPage(id);
        await say(app, id, "Earlier fixture text");
        await page.navigate(`${base}/s/${id}`);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.transcript')?.textContent.includes('Earlier fixture text') === true)`,
                ),
            "initial conversation",
        );

        now += 60_000;
        await say(app, id, "New fixture request");
        await until(refreshVisible, "one divider on live update");
        await page.navigate(`${base}/s/${id}`);
        await until(refreshVisible, "divider after reload");

        for (const viewport of [
            { width: 390, height: 844, scale: 1, mobile: true },
            { width: 1280, height: 800, scale: 1, mobile: false },
        ]) {
            await page.setViewport(viewport);

            for (const theme of ["violet", "flexoki-light"]) {
                await page.evaluate(
                    `(await import('/appearance/theme.js')).setPrefs({ theme: '${theme}' })`,
                );
                assert.ok(
                    await inPage<boolean>(
                        `const row = (${divider})[0]; return JSON.stringify(innerWidth === ${viewport.width} && row.scrollWidth <= row.clientWidth + 1)`,
                    ),
                );

                if (captures !== undefined) {
                    const shot = await page.screenshot();

                    writeFileSync(
                        join(captures, `cold-resume-${viewport.width}-${theme}.jpg`),
                        Buffer.from(shot.data, "base64"),
                    );
                }
            }
        }

        await page.evaluate(`(${divider})[0].querySelector('button').click()`);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.history')?.textContent.includes('Earlier fixture text') === true)`,
                ),
            "earlier history visible",
        );
        assert.ok(
            await inPage<boolean>(
                `const rows = (${divider}); return JSON.stringify(rows[0]?.parentElement.nextElementSibling?.textContent.includes('New fixture request') === true && rows.length === 1)`,
            ),
        );
        await jumpToColdFindResult();
    } finally {
        clock = Date.now;
        await app.setLimits(owner(app), { coldResumeIdleMinutes: null, coldResumeMinTokens: null });
    }
});

async function captureScratch() {
    const out = process.env.NADI_SCRATCH_CAPTURES;

    for (const [size, viewport] of Object.entries({
        phone: { width: 390, height: 844, scale: 1, mobile: true },
        desktop: { width: 1280, height: 800, scale: 1, mobile: false },
    })) {
        await page.setViewport(viewport);

        for (const theme of ["violet", "flexoki-light"]) {
            await page.evaluate(
                `(await import("/appearance/theme.js")).setPrefs({ theme: ${JSON.stringify(theme)} })`,
            );
            await until(
                () =>
                    inPage<boolean>(`
                const dialog = document.querySelector(".scratch-sheet");
                const r = dialog?.getBoundingClientRect();
                return JSON.stringify(innerWidth === ${viewport.width} && r?.width > 0 &&
                    r.right <= innerWidth && r.bottom <= innerHeight &&
                    dialog.scrollWidth <= dialog.clientWidth + 1);
            `),
                `Scratch fits ${size} ${theme}`,
            );

            if (out !== undefined) {
                const shot = await page.screenshot();

                writeFileSync(join(out, `${size}-${theme}.jpg`), Buffer.from(shot.data, "base64"));
            }
        }
    }
}

const openedScratch = (id: ConversationId) =>
    Object.entries(app.sessionCatalogue()).find(([, meta]) => meta.scratch?.of === Number(id))?.[0];

const scratchSays = (text: string) =>
    until(
        () =>
            inPage<boolean>(`
    return JSON.stringify(document.querySelector(".scratch-sheet .sheet-body")?.textContent.includes(${JSON.stringify(text)}) === true);
`),
        `Scratch reply: ${text}`,
    );

async function scratchPriority(scratch: string) {
    const priority = '[role="tab"][data-tab="priority"]';
    const badge = `${priority} .tab-count`;

    await tap(priority);
    assert.ok(await page.waitFor({ selector: `${priority}[aria-selected="true"]` }));
    const count = () =>
        inPage<string | null>(`
        return JSON.stringify(document.querySelector(${JSON.stringify(badge)})?.textContent ?? null);
    `);
    const before = await count();

    await reopenScratch();
    await setField(SCRATCH_BOX, "ask me");
    await tap(SCRATCH_SEND);
    assert.ok(await page.waitFor({ selector: ".scratch-sheet .approval .deny" }));
    await tap('.scratch-sheet [aria-label="Close"]');
    assert.equal(await count(), before, "a waiting Scratch does not add to Priority's count");
    assert.equal(
        await inPage<boolean>(`
        return JSON.stringify(!!document.querySelector('.session-row[data-id="${scratch}"]'));
    `),
        false,
        "a waiting Scratch is not a Priority row",
    );
    await reopenScratch();
    await tap(".scratch-sheet .approval .deny");
}

const SCRATCH_BOX = ".scratch-sheet textarea";
const SCRATCH_SEND = '.scratch-sheet [data-part="send-button"]:not(:disabled)';

/** With one parked, the button lists it and New: open the parked one. */
async function reopenScratch(clickItem: (selector: string) => Promise<unknown> = tap) {
    await tap(".scratch-fab");
    assert.ok(await page.waitFor({ selector: ".scratch-menu .sb-menu-item" }));
    await clickItem(".scratch-menu .sb-menu-item");
    assert.ok(await page.waitFor({ selector: SCRATCH_BOX }));
}

/** The main chat's stream, commands and model chip stay out of an open Scratch. */
async function scratchStaysApart(main: ConversationId, scratch: string) {
    await say(app, main, "Meet at the station");
    await until(
        () =>
            inPage<boolean>(`
    const { store } = await import("/sessions/stream/store.js");
    return JSON.stringify(store.state.conversationId === ${main} &&
        JSON.stringify([...store.state.view.entries.values()]).includes("echo: Meet at the station") &&
        !JSON.stringify([...store.state.view.entries.values()]).includes("Find a quieter trail"));
`),
        "the main stream still has only main replies",
    );
    // The open chat's commands stay out of a Scratch.
    await setField(SCRATCH_BOX, "/cw");
    assert.equal(
        await inPage<boolean>(
            `return JSON.stringify(!!document.querySelector(".scratch-sheet .command"))`,
        ),
        false,
        "/cwd is not offered in Scratch",
    );
    await setField(SCRATCH_BOX, "");
    // The Scratch's own box: its model chip picks for the Scratch, above it; Escape closes only the picker.
    const chip = `.scratch-sheet [data-room="${scratch}"] [data-part="model-chip"]:not(:disabled)`;

    assert.ok(await page.waitFor({ selector: chip }));
    await tap(chip);
    assert.ok(await page.waitFor({ selector: ".model-menu" }));
    await until(
        () =>
            inPage<boolean>(`
    const sheet = document.querySelector('.model-menu').getBoundingClientRect();
    const top = document.elementFromPoint(sheet.left + sheet.width / 2, sheet.top + 20);
    return JSON.stringify(!!top?.closest('.model-menu'));
`),
        "the model picker shows above the Scratch",
    );
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(!!document.activeElement?.closest(".model-menu"))`,
            ),
        "the picker holds focus",
    );
    await page.evaluate(
        `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
    );
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(!document.querySelector('.model-menu') && !!document.querySelector(".scratch-sheet"))`,
            ),
        "Escape closes the picker and keeps the Scratch",
    );
}

test(
    "Scratch parks across reload, keeps the main reader live, and returns after a tool call",
    real,
    async () => {
        const main = await newSession(app);

        await page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
        await page.navigate(`${base}/s/${main}`);
        assert.ok(await page.waitFor({ selector: ".scratch-fab:disabled" }));
        await say(app, main, "Plan the weekend walk");
        assert.ok(await page.waitFor({ selector: ".scratch-fab:not(:disabled)" }));
        await tap(".scratch-fab");
        assert.ok(await page.waitFor({ selector: SCRATCH_BOX }));
        assert.ok(
            await page.waitFor({ selector: '[data-part="scratch-context"], .scratch-copied-rows' }),
        );
        await setField(SCRATCH_BOX, "Find a quieter trail");
        await tap(SCRATCH_SEND);
        await scratchSays("echo: Find a quieter trail");
        const scratch = openedScratch(main)!;

        await scratchStaysApart(main, scratch);
        await tap('.scratch-sheet [aria-label="Close"]');
        assert.ok(
            await page.waitFor({ selector: '.scratch-fab[aria-label="Scratch (1 parked)"]' }),
        );
        await page.navigate(`${base}/s/${main}`);
        assert.ok(
            await page.waitFor({ selector: '.scratch-fab[aria-label="Scratch (1 parked)"]' }),
        );
        assert.equal(
            await inPage<boolean>(
                `return JSON.stringify(!!document.querySelector(".scratch-sheet"))`,
            ),
            false,
        );
        // Use a real pointer on the parked item after reload to catch offscreen menus.
        await reopenScratch((selector) => page.click({ selector }));
        await scratchSays("echo: Find a quieter trail");
        await captureScratch();
        assert.ok(await page.waitFor({ selector: '[data-part="scratch-discard"]' }));
        await setField(SCRATCH_BOX, "check the working folder");
        await tap(SCRATCH_SEND);
        await scratchSays("scratch-fixture");
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(!document.querySelector('[data-part="scratch-discard"]'))`,
                ),
            "Discard goes once a tool may have made changes",
        );
        const status = await inPage<number>(`
        const res = await fetch("/api/c/${scratch}/scratch/discard", { method: "POST", headers: { "X-Nadi": "1" } });
        return JSON.stringify(res.status);
    `);

        assert.equal(status, 409);
        await tap('.scratch-sheet [aria-label="Close"]');
        await scratchPriority(scratch);
        assert.ok(await page.waitFor({ selector: '[data-part="scratch-return"]:not(:disabled)' }));
        await tap('[data-part="scratch-return"]:not(:disabled)');
        await until(
            () => app.sessionMeta(Number(scratch) as ConversationId)?.scratch?.ended === "returned",
            "Scratch returned",
        );
        await until(
            async () =>
                (await modelTexts(app, main))
                    .join("\n")
                    .includes(`Summary from fork /s/${scratch}`),
            "summary placed in main",
        );
    },
);

async function checkFabAndOverflow(vp: { width: number; height: number; mobile: boolean }) {
    await page.setViewport({ ...vp, scale: 1 });
    const slowDist = await inPage<number>(`
        const sc = document.querySelector(".scroller");
        for (const offset of [18, 34, 48]) {
            sc.scrollTop = Math.max(0, sc.scrollHeight - sc.clientHeight - offset);
            sc.dispatchEvent(new Event("scroll"));
            await new Promise((r) => requestAnimationFrame(r));
        }
        return JSON.stringify(Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight));
    `);

    assert.ok(slowDist >= 40, `slow upward scroll holds without snapping back (${slowDist}px)`);

    const rects = await inPage<{
        s: { right: number; bottom: number; width: number };
        j: { right: number; top: number; width: number };
        overflow: number;
        overflowX: string;
        tableScroll: number;
    }>(`
        const sc = document.querySelector(".scroller");
        sc.scrollTop = Math.max(0, sc.scrollHeight - sc.clientHeight - 240);
        sc.dispatchEvent(new Event("scroll"));
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const s = document.querySelector(".scratch-fab").getBoundingClientRect();
        const j = document.querySelector(".jump").getBoundingClientRect();
        const t = document.querySelector(".md table");
        return JSON.stringify({
            s: { right: s.right, bottom: s.bottom, width: s.width },
            j: { right: j.right, top: j.top, width: j.width },
            overflow: sc.scrollWidth - sc.clientWidth,
            overflowX: getComputedStyle(sc).overflowX,
            tableScroll: t ? t.scrollWidth - t.clientWidth : 0,
        });
    `);

    assert.ok(rects.s.bottom <= rects.j.top + 1, "Scratch lifts cleanly above Jump");
    assert.ok(Math.abs(rects.s.right - rects.j.right) <= 1, "Scratch and Jump align on the right");
    assert.ok(Math.abs(rects.s.width - rects.j.width) <= 1, "Scratch and Jump share one width");
    assert.ok(rects.overflow <= 1, "scroller does not overflow horizontally");
    assert.equal(rects.overflowX, "hidden", "scroller avoids mixed clip/auto overflow on WebKit");

    if (vp.mobile) {
        assert.ok(rects.tableScroll > 20, "wide table scrolls inside its own box on mobile");
    }

    const dir = process.env.NADI_FAB_SHOTS;

    if (dir) {
        mkdirSync(dir, { recursive: true });

        for (const theme of ["violet", "flexoki-light"]) {
            await page.evaluate(
                `import("/appearance/theme.js").then((m) => m.setTheme(${JSON.stringify(theme)}))`,
            );
            const shot = await page.screenshot();

            writeFileSync(
                join(dir, `${vp.mobile ? "phone" : "desktop"}-${theme}.jpg`),
                Buffer.from(shot.data, "base64"),
            );
        }
    }

    await tap(".jump");
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(!document.querySelector("[data-jump-up]") && getComputedStyle(document.querySelector(".jump")).visibility === "hidden")`,
            ),
        "Jump returns to the bottom and hides",
    );
}

test(
    "Scratch docks cleanly above Jump on scroll and mobile tables never scroll the pane",
    real,
    async () => {
        const id = await newSession(app);
        const wideTable =
            "Table:\n\n| ColumnaUnoMuyLarga | ColumnaDosMuyLarga | ColumnaTresMuyLarga | ColumnaCuatroMuyLarga |\n" +
            "|---|---|---|---|\n| valor_sin_espacios_muy_largo_1234567890 | dato_extra_2 | dato_extra_3 | dato_extra_4 |\n\n" +
            "```sh\n" +
            "long_tool_output_token_".repeat(12) +
            "\n```";

        await say(app, id, wideTable);

        for (let i = 0; i < 8; i++) {
            await say(app, id, `Long turn ${i}: ${"word ".repeat(35)}`);
        }

        await page.navigate(`${base}/s/${id}`);
        assert.ok(await page.waitFor({ selector: ".scratch-fab:not(:disabled)" }));
        await checkFabAndOverflow({ width: 390, height: 844, mobile: true });
        await checkFabAndOverflow({ width: 1280, height: 800, mobile: false });
    },
);
