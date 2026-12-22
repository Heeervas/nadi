// B1-pilot + GATE (P2 web): Sidebar Routines pane (Cron / Hooks), routine form with gate picker & cap,
// separation from ordinary Sessions, Schedules & Hooks gate pickers/outcomes, phone path, and guest isolation.
import {
    type App,
    cleanUp,
    context,
    loadTools,
    lastText,
    say,
    recordCost,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { type ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../../../src/server/browser.ts";
import { findBrowser } from "../../../src/server/browser/discovery.ts";
import type { BrowserPage } from "../../../src/server/browser/page.ts";
import { VIEWPORTS } from "../../../src/server/browser/viewport.ts";
import {
    HooksDoc,
    ProgramGrantDoc,
    ScheduleDoc,
    SessionsDoc,
} from "../../../src/server/storage/docs.ts";
import { createRoutine } from "../../../src/server/triggers/routines.ts";
import { createHandler } from "../../../src/server/http.ts";
import {
    fakeClassifier,
    modelId,
    source,
} from "../../server/triggers/program-classifier-fixture.ts";

const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let botId = "";
let botSessionId = 0;

const inPage = async <T>(script: string): Promise<T> => JSON.parse(await page.evaluate(script));

async function fillAndSubmitRoutine(fields: {
    bot?: string;
    title: string;
    prompt: string;
    when: string;
    gate: string;
    tokens?: string;
    delivery?: string;
    script?: boolean;
}): Promise<void> {
    const gateName = fields.script ? "Script" : "Gate script";

    if (fields.script) {
        await page.evaluate(
            `Array.from(document.querySelectorAll('.routine-form [aria-label="Runs"] button')).find((b) => b.textContent.trim() === "Script only").click()`,
        );
    }

    await until(
        async () =>
            await inPage<boolean>(`
                const sel = document.querySelector('.routine-form select[aria-label="${gateName}"]');
                return JSON.stringify(sel !== null && [...sel.options].some((o) => o.value === ${JSON.stringify(fields.gate)}));
            `),
        "routine form gate options loaded",
    );
    await inPage(`
        const set = (sel, val) => {
            const el = document.querySelector(".routine-form " + sel);
            if (!el) return;
            el.value = val;
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
        };
        ${fields.bot ? `document.querySelector('.routine-form .bot-chips [data-key=${JSON.stringify(fields.bot)}]').click();` : ""}
        set('input[aria-label="Title"]', ${JSON.stringify(fields.title)});
        set('textarea[aria-label="Prompt"]', ${JSON.stringify(fields.prompt)});
        set('select[aria-label="${gateName}"]', ${JSON.stringify(fields.gate)});
        ${fields.delivery === undefined ? "" : `set('select[aria-label="Chat"]', ${JSON.stringify(fields.delivery)});`}
        ${fields.tokens ? `[...document.querySelectorAll('.routine-form [aria-label="Spend cap unit"] button')].find((b) => b.textContent.trim() === "Tokens").click();` : ""}
        return JSON.stringify(true);
    `);
    await setWhen(fields.when);

    if (fields.tokens) {
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.routine-form input[aria-label="Token cap"]') !== null)`,
                ),
            "token cap input shown",
        );
        await inPage(`
            const el = document.querySelector('.routine-form input[aria-label="Token cap"]');
            el.value = ${JSON.stringify(fields.tokens)};
            el.dispatchEvent(new Event("input", { bubbles: true }));
            return JSON.stringify(true);
        `);
    }

    await until(
        async () =>
            await inPage<boolean>(`
                const btn = document.querySelector('.routine-form button[type="submit"]');
                if (!btn || btn.disabled) return JSON.stringify(false);
                btn.click();
                return JSON.stringify(true);
            `),
        "routine submit enabled and clicked",
    );
}

/** The new routine's page starts at every day 09:00; `every Nh` picks the interval in its time editor. */
async function setWhen(when: string): Promise<void> {
    const hours = /^every (\d+)h$/.exec(when)?.[1];

    if (hours === undefined) {
        assert.match(when, /^every day 0?9:00$/);

        return;
    }

    await inPage(`
        const pick = (sel, val, type) => {
            const el = document.querySelector(".routine-form " + sel);
            el.value = val;
            el.dispatchEvent(new Event(type, { bubbles: true }));
        };
        pick('select[aria-label="Repeats"]', "every", "change");
        return JSON.stringify(true);
    `);
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(document.querySelector('.routine-form input[aria-label="Every"]') !== null)`,
            ),
        "interval fields shown",
    );
    await inPage(`
        const el = document.querySelector('.routine-form input[aria-label="Every"]');
        el.value = ${JSON.stringify(hours)};
        el.dispatchEvent(new Event("input", { bubbles: true }));
        return JSON.stringify(true);
    `);
}

function writeGate(name: string): void {
    const gatesDir = join(app.dataDir, "gates");

    mkdirSync(gatesDir, { recursive: true, mode: 0o700 });
    chmodSync(app.dataDir, 0o700);
    chmodSync(gatesDir, 0o700);
    const file = join(gatesDir, name);

    writeFileSync(file, "#!/usr/bin/env node\nprocess.stdout.write('{\"wake\":false}');\n", {
        mode: 0o700,
    });
    chmodSync(file, 0o700);
}

const classifier = fakeClassifier();
const previewSource = `const status=await tools.read({path:"program.txt"});
if(event.kind==="webhook" && event.payload==="triage"){${source}}
if(status==="normal")return {kind:"skip",reason:"On time"};
return {kind:status==="priority"?"wake":"report",reason:"Orders",text:status,actions:["receipt"],operation:status};`;

before(async () => {
    if (chromium === undefined) {
        return;
    }

    const dataDir = mkdtempSync(join(root, "b1-ui-data-"));

    const args = { path: "audit.txt", content: "processed" };

    writeFileSync(join(work, args.path), "initial");
    const actions = [{ id: "receipt", tool: "write", args }];
    const reads = [{ tool: "read", path: "program.txt" }];
    const regular = { source: previewSource, reads, actions };
    const model = scriptedModel((req) => {
        const message = lastText(req).text;
        const external = message.endsWith("RP2 fixture");

        if (!external && !message.endsWith("RP1c fixture")) {
            return fauxAssistantMessage([fauxText("done")]);
        }

        const title = external ? "Inbound" : "Orders";
        const when = external ? "webhook" : "every 1h";
        const program = external ? { ...regular, classify: true } : regular;
        const args = { action: "create", bot: botId, title, when, program };

        return fauxAssistantMessage([fauxToolCall("routine", args)], { stopReason: "toolUse" });
    });

    app = await openApp(model, dataDir, undefined, {
        configureModels: (models) => models.registerNativeProvider(classifier.provider),
    });
    app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    writeGate("smoke");
    writeGate("alt-smoke");
    const createdBot = await app.bots.create(owner(app), {
        name: "ScoutBot",
        instructions: "Watch systems.",
        kind: "host",
        folder: work,
    });

    botId = createdBot.bot.id;
    botSessionId = Number(createdBot.id);
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "b1-ui-chrome-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test(
    "desktop: bot sheet creates routine, Routines lists it and Sessions hides its empty home",
    real,
    async () => {
        await page.setViewport(VIEWPORTS.desktop);
        await page.navigate(`${base}/`);
        await until(
            async () =>
                await inPage<boolean>(`
                const { store } = await import("/sessions/stream/store.js");
                return JSON.stringify(store.state.sessionsLoaded && store.state.sessions.length > 0);
            `),
            "sessions loaded",
            20_000,
        );

        // Open Bot sheet -> Manage tab -> New routine button -> fill & submit.
        await inPage(`
        const { openSheet } = await import("/sessions/stream/store.js");
        openSheet({ type: "bot", id: ${JSON.stringify(botSessionId)} });
        return JSON.stringify(true);
    `);
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('#bot-tab-manage') !== null)`,
                ),
            "bot sheet open",
        );
        await inPage(`
        document.querySelector('#bot-tab-manage').click();
        return JSON.stringify(true);
    `);
        await until(
            async () =>
                await inPage<boolean>(`
                const btn = [...document.querySelectorAll('.bot-manage-row button')].find((b) => b.textContent.trim() === "New routine");
                if (btn) { btn.click(); return JSON.stringify(true); }
                return JSON.stringify(false);
            `),
            "New routine button clicked",
        );
        await fillAndSubmitRoutine({
            title: "Daily Smoke",
            prompt: "Check smoke status",
            when: "every day 9:00",
            gate: "smoke",
            tokens: "50000",
        });

        await until(
            async () =>
                await inPage<boolean>(`
                const row = document.querySelector('[data-part="routine-cron-row"]');
                return JSON.stringify(row !== null && row.textContent.includes("Daily Smoke") && row.textContent.includes("smoke") && row.textContent.includes("50,000 tok cap") && row.textContent.includes("new chat each run"));
            `),
            "routine listed in Routines -> Cron",
            20_000,
        );

        assert.equal(
            await inPage(
                `return JSON.stringify(Boolean(document.querySelector('[data-part="routine-run-chats"]')));`,
            ),
            false,
        );

        // A new per-run routine has no messages in its home.
        await inPage(`
        document.querySelector('[data-part="pane-tabs"] button[aria-label="Sessions"]').click();
        return JSON.stringify(true);
    `);
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('[data-part="session-list-title"]') !== null)`,
                ),
            "Sessions pane shown",
        );
        const inOrdinarySessions = await inPage<boolean>(`
        return JSON.stringify([...document.querySelectorAll('.session-items button.session')].some((b) => b.textContent.includes("Daily Smoke")));
    `);

        assert.equal(inOrdinarySessions, false, "empty routine home hidden from Sessions");
    },
);

test(
    "desktop: Schedules and Hooks sheets show owner gate pickers, outcomes, and Run now on gated rows",
    real,
    async () => {
        const routineMeta = Object.entries(app.sessionCatalogue()).find(
            ([, meta]) => meta.routine !== undefined,
        )!;
        const routineSid = Number(routineMeta[0]) as unknown as ConversationId;
        const scheduleId = routineMeta[1].routine!;

        await app.harness.commit(async (tx) => {
            const item = (await tx.doc(ScheduleDoc, routineSid)).items[scheduleId]!;

            item.gateLog = [{ at: Date.now() - 60_000, outcome: "skipped" }];
        }, context);

        await page.setViewport(VIEWPORTS.desktop);
        await page.navigate(`${base}/s/${String(routineSid)}`);
        await until(
            async () =>
                await inPage<boolean>(`
                const { store, openSheet } = await import("/sessions/stream/store.js");
                if (store.state.view.conversation?.id !== ${Number(routineSid)}) return JSON.stringify(false);
                if (store.state.sheet?.type !== "schedules") openSheet({ type: "schedules" });
                const routinesTab = document.querySelector('[data-part="pane-tabs"] button[aria-label="Routines"]');
                if (routinesTab?.getAttribute("aria-selected") !== "true") routinesTab?.click();
                return JSON.stringify(
                    document.querySelector('[data-part="gate-outcomes"]') !== null &&
                        document.querySelector('button[aria-label="Run Daily Smoke now"]') !== null,
                );
            `),
            "schedules sheet with gate outcomes open",
            20_000,
        );
        const schedState = await inPage<{
            hasRunNow: boolean;
            hasSidebarRun: boolean;
            hasStop: boolean;
            gateValue: string;
            outcomes: string;
        }>(`
        const row = document.querySelector('[data-part="schedule-row"]');
        const btns = [...row.querySelectorAll("button")].map((b) => b.textContent.trim());
        const sel = row.querySelector("select.gate-select");
        const run = document.querySelector('button[aria-label="Run Daily Smoke now"]');
        return JSON.stringify({
            hasRunNow: btns.includes("Run now"),
            hasSidebarRun: run !== null && run.querySelector("svg") !== null && run.textContent.trim() === "",
            hasStop: btns.includes("Stop routine"),
            gateValue: sel?.value ?? "",
            outcomes: row.querySelector('[data-part="gate-outcomes"]')?.textContent ?? "",
        });
    `);

        assert.equal(schedState.hasRunNow, true);
        assert.equal(schedState.hasSidebarRun, true);
        assert.equal(schedState.hasStop, true);
        assert.equal(schedState.gateValue, "smoke");
        assert.match(schedState.outcomes, /skipped/);

        // Hook with gate + outcome appears in Routines -> Hooks and Hooks sheet.
        const sid = await newSession(app);
        const hook = await app.hooks.add(owner(app), sid, {
            name: "Deploy Gate",
            instructions: "Check deploy",
            gate: "smoke",
        });

        await app.harness.commit(async (tx) => {
            (await tx.doc(HooksDoc)).items[hook.id]!.gateLog = [
                { at: Date.now(), outcome: "woke" },
            ];
        }, context);
        await inPage(`
        const { closeSheet } = await import("/sessions/stream/store.js");
        closeSheet();
        document.querySelector('[data-part="pane-tabs"] button[aria-label="Routines"]').click();
        return JSON.stringify(true);
    `);
        await until(
            async () =>
                await inPage<boolean>(`
                const tab = document.querySelector('[data-part="routines-tab"][data-tab="hooks"]');
                if (!tab) return JSON.stringify(false);
                tab.click();
                const row = document.querySelector('[data-part="routine-hook-row"]');
                return JSON.stringify(row !== null && row.textContent.includes("Deploy Gate") && row.textContent.includes("woke"));
            `),
            "hook visible in Routines -> Hooks",
            20_000,
        );
        await editAndMakeHooks(hook.id);
    },
);

/** The card opens the hook's page, whose Save renames it; (+) makes one for a bot, posting to its main chat. */
async function editAndMakeHooks(hookId: string) {
    const name = '[data-part="hook-page"] input[aria-label="Name"]';

    await page.evaluate(
        `document.querySelector('[data-part="routine-hook-row"] .routine-row-main').click()`,
    );
    assert.ok(await page.waitFor({ selector: name }));
    await inPage(`
        const el = document.querySelector('${name}');
        el.value = "Deploy Gate renamed";
        el.dispatchEvent(new Event("input", { bubbles: true }));
        return JSON.stringify(true);
    `);
    await until(
        () =>
            inPage<boolean>(`
            const save = document.querySelector('[data-part="hook-page"] button[type="submit"]');
            if (!save || save.disabled) return JSON.stringify(false);
            save.click();
            return JSON.stringify(true);
        `),
        "Save clicked",
    );
    await until(
        async () =>
            (await app.hooks.list(owner(app))).find((each) => each.id === hookId)?.name ===
            "Deploy Gate renamed",
        "renamed through the page",
    );
    await page.evaluate(
        `document.querySelector('[data-part="routines-pane"] button[aria-label="New webhook"]').click()`,
    );
    const chip = `[data-part="hook-page"] .bot-chips [data-key="${botId}"]`;

    assert.ok(await page.waitFor({ selector: chip }));
    await inPage(`
        document.querySelector(${JSON.stringify(chip)}).click();
        const el = document.querySelector('${name}');
        el.value = "Scout posts";
        el.dispatchEvent(new Event("input", { bubbles: true }));
        return JSON.stringify(true);
    `);
    await until(
        () =>
            inPage<boolean>(`
            const make = document.querySelector('[data-part="hook-page"] button[type="submit"]');
            if (!make || make.disabled) return JSON.stringify(false);
            make.click();
            return JSON.stringify(true);
        `),
        "Make webhook clicked",
    );
    await until(
        async () =>
            (await app.hooks.list(owner(app))).some(
                (each) => each.name === "Scout posts" && each.target === botSessionId,
            ),
        "made for the bot's main chat",
    );
    assert.ok(await page.waitFor({ selector: '[data-part="hook-page"] .hook-address' }));
}

async function stopPhoneRoutine() {
    await until(
        () =>
            inPage<boolean>(`
            const row = [...document.querySelectorAll('[data-part="routine-cron-row"]')].find((el) => el.textContent.includes("Phone Check"));
            if (!row) return JSON.stringify(false);
            row.querySelector('.routine-row-main').click();
            return JSON.stringify(true);
        `),
        "Phone Check card tapped",
        20_000,
    );
    await until(
        () =>
            inPage<boolean>(`
            const page = document.querySelector('[data-part="routine-page"]');
            const settings = page && [...page.querySelectorAll(".segmented button")].find((button) => button.textContent.trim() === "Settings");
            settings?.click();
            const remove = page && [...page.querySelectorAll("button")].find((button) => button.textContent.trim() === "Delete routine");
            if (!remove) return JSON.stringify(false);
            window.confirm = () => true;
            remove.click();
            return JSON.stringify(true);
        `),
        "Delete routine tapped on its page",
        20_000,
    );
}

test("phone (390x844): create -> status -> stop routine with labelled controls", real, async () => {
    await page.setViewport({ width: 390, height: 844, scale: 2, mobile: true });
    await page.navigate(`${base}/`);
    await until(
        async () =>
            await inPage<boolean>(`
                const { store } = await import("/sessions/stream/store.js");
                if (!store.state.sessionsLoaded) return JSON.stringify(false);
                const tab = document.querySelector('[data-part="pane-tabs"] button[aria-label="Routines"]');
                if (!tab) return JSON.stringify(false);
                tab.click();
                return JSON.stringify(document.querySelector('[data-part="routines-pane"]') !== null);
            `),
        "phone Routines pane visible",
        20_000,
    );
    await inPage(`
        document.querySelector('[data-part="routines-tab"][data-tab="cron"]').click();
        return JSON.stringify(true);
    `);
    await until(
        async () =>
            await inPage<boolean>(`
                const add = document.querySelector('[data-part="routines-pane"] button[aria-label="New routine"]');
                if (!add) return JSON.stringify(false);
                add.click();
                return JSON.stringify(true);
            `),
        "New routine button clicked",
    );
    await fillAndSubmitRoutine({
        bot: botId,
        title: "Phone Check",
        prompt: "Ping phone routine",
        when: "every 1h",
        gate: "smoke",
    });
    await until(
        async () =>
            await inPage<boolean>(`
                const { store } = await import("/sessions/stream/store.js");
                return JSON.stringify(store.state.tool?.kind === "routine" && document.querySelector('[data-part="routine-page"] h2')?.textContent === "Phone Check");
            `),
        "phone opened the routine's page",
        20_000,
    );

    // Open drawer -> verify Phone Check status -> tap Manage -> tap Stop routine.
    await inPage(`
        const { store } = await import("/sessions/stream/store.js");
        store.set({ drawer: true });
        return JSON.stringify(true);
    `);
    await stopPhoneRoutine();
    await until(
        async () =>
            await inPage<boolean>(`
                return JSON.stringify(document.querySelector('[data-part="routine-page"]') === null && ![...document.querySelectorAll('[data-part="routine-cron-row"]')].some((el) => el.textContent.includes("Phone Check")));
            `),
        "routine stopped",
        20_000,
    );
});

const gate = ".routine-form .gate-select";
const gateField = ".routine-form .field:has(.gate-select)";
const gateAlert = `${gateField} [role="alert"]`;
const gateFieldText = () => page.evaluate(`document.querySelector('${gateField}').innerText`);

async function openRoutineWithGateResponse(status: 200 | 503): Promise<void> {
    await page.setViewport(VIEWPORTS.desktop);
    await page.navigate(`${base}/`);
    assert.ok(await page.waitFor({ selector: '[data-part="pane-tabs"]' }));
    await page.evaluate(`
        const originalFetch = window.fetch;
        window.fetch = async (url, init) => {
            if (url !== "/api/gates") {
                return originalFetch(url, init);
            }
            window.fetch = originalFetch;
            return Response.json({ gates: [] }, { status: ${status} });
        };
        (await import("/sessions/stream/store.js")).openNewRoutine();
    `);
}

test("routine gate lookup distinguishes failure, Retry and empty results", real, async () => {
    await openRoutineWithGateResponse(503);
    assert.ok(await page.waitFor({ selector: `${gateAlert}:not(:empty)` }), "inline gate error");
    assert.doesNotMatch(await gateFieldText(), /No scripts/);
    assert.ok(await page.waitFor({ selector: `${gate}:disabled` }));

    await page.type({ label: "Title" }, "Keep this title");
    await page.type({ label: "Prompt" }, "Keep this prompt");
    await page.click({ label: "Retry" });
    assert.ok(await page.waitFor({ selector: `${gate}:enabled` }));
    await page.select({ selector: gate }, "smoke");
    const values = await inPage(`
        const form = document.querySelector('.routine-form');
        const draft = ["Title", "Prompt"].map((label) => form.querySelector('[aria-label="' + label + '"]').value);
        const selected = document.querySelector('${gate} option:checked:enabled');
        return JSON.stringify([...draft, selected?.value]);
    `);

    assert.deepEqual(values, ["Keep this title", "Keep this prompt", "smoke"]);
    assert.equal(await inPage(`Boolean(document.querySelector('${gateAlert}'))`), false);

    await openRoutineWithGateResponse(200);
    assert.ok(await page.waitFor({ selector: `${gate}:enabled:has(option:only-child[value=""])` }));
    assert.match(await gateFieldText(), /No scripts.*gates\/ folder yet/);
    assert.doesNotMatch(await gateFieldText(), /Retry/);
    assert.equal(await inPage(`Boolean(document.querySelector('${gateAlert}'))`), false);
});

test("guest sees no Routines tab and no gate picker or badge", real, async () => {
    const sharedSid = await newSession(app);

    await app.schedules.add(sharedSid, {
        when: "every 1h",
        text: "shared gated check",
        by: owner(app),
        gate: "smoke",
    });
    const { token: guestToken } = app.config.addUser("Guest", "guest", [String(sharedSid)]);
    const guestPage = await browsers.open(2);
    const inGuest = async <T>(script: string): Promise<T> =>
        JSON.parse(await guestPage.evaluate(script));

    await guestPage.setViewport(VIEWPORTS.desktop);
    await guestPage.navigate(`${base}/login?token=${encodeURIComponent(guestToken)}`);
    await until(
        async () =>
            await inGuest<boolean>(`
                const { store } = await import("/sessions/stream/store.js");
                return JSON.stringify(store.state.me?.role === "guest");
            `),
        "signed in as guest",
        20_000,
    );
    await guestPage.navigate(`${base}/s/${String(sharedSid)}`);
    await until(
        async () =>
            await inGuest<boolean>(`
                const { store, openSheet } = await import("/sessions/stream/store.js");
                if (store.state.view.conversation?.id !== ${Number(sharedSid)}) return JSON.stringify(false);
                openSheet({ type: "schedules" });
                return JSON.stringify(document.querySelector('[data-part="schedule-row"]') !== null);
            `),
        "guest schedules sheet open",
        20_000,
    );
    const guestUi = await inGuest<{
        hasRoutinesTab: boolean;
        hasGateSelect: boolean;
        hasGateBadge: boolean;
    }>(`
        const row = document.querySelector('[data-part="schedule-row"]');
        return JSON.stringify({
            hasRoutinesTab: document.querySelector('[data-part="pane-tabs"] button[aria-label="Routines"]') !== null,
            hasGateSelect: row.querySelector("select.gate-select") !== null,
            hasGateBadge: row.querySelector('[data-part="gate-badge"]') !== null,
        });
    `);

    assert.deepEqual(guestUi, {
        hasRoutinesTab: false,
        hasGateSelect: false,
        hasGateBadge: false,
    });
});

async function openCreateRoutine() {
    await page.evaluate(`(await import("/sessions/stream/store.js")).openNewRoutine()`);
    assert.ok(await page.waitFor({ selector: '.routine-form select[aria-label="Chat"]' }));
}

async function captureRoutineViews(selector: string, label: string) {
    for (const [size, viewport] of Object.entries({
        phone: { width: 390, height: 844, scale: 1, mobile: true },
        desktop: { width: 1280, height: 800, scale: 1, mobile: false },
    })) {
        await page.setViewport(viewport);

        if (label.startsWith("links")) {
            await page.evaluate(
                `(await import("/sessions/stream/store.js")).store.set({ drawer: true })`,
            );
        }

        const dark = label.startsWith("links-many") ? "violet" : "noid";

        for (const [mode, theme] of Object.entries({ dark, light: "noid-light" })) {
            await page.evaluate(
                `(await import("/appearance/theme.js")).preview(${JSON.stringify(theme)})`,
            );
            const box = () =>
                inPage<{
                    mode: string;
                    width: number;
                    height: number;
                    rect?: DOMRect;
                    content?: number;
                    client?: number;
                }>(`
                const target = Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find((el) => el.getClientRects().length !== 0);
                target?.scrollIntoView({ block: "center", inline: "nearest" });
                return JSON.stringify({ mode: document.documentElement.dataset.mode, width: innerWidth, height: innerHeight,
                    rect: target?.getBoundingClientRect(), content: target?.scrollWidth, client: target?.clientWidth });
            `);
            let measured: Awaited<ReturnType<typeof box>> | undefined;

            try {
                await until(async () => {
                    measured = await box();
                    const { rect } = measured;

                    return (
                        measured.mode === mode &&
                        measured.width === viewport.width &&
                        measured.height === viewport.height &&
                        rect !== undefined &&
                        rect.width > 0 &&
                        rect.left >= 0 &&
                        rect.right <= viewport.width &&
                        rect.top >= 0 &&
                        rect.bottom <= viewport.height &&
                        measured.content! <= measured.client! + 1
                    );
                }, `${label} fits ${size} ${mode}`);
            } catch (error) {
                throw new Error(`${label} ${size} ${mode}: ${JSON.stringify(measured)}`, {
                    cause: error,
                });
            }

            const out = process.env.NADI_B2_CAPTURES;

            if (out !== undefined) {
                const shot = await page.screenshot();

                writeFileSync(
                    join(out, `${label}-${size}-${mode}.jpg`),
                    Buffer.from(shot.data, "base64"),
                );
            }
        }
    }
}

async function createFromBrowser(fields: Parameters<typeof fillAndSubmitRoutine>[0]) {
    await openCreateRoutine();
    assert.equal(
        await inPage<string>(
            `return JSON.stringify(document.querySelector('.routine-form select[aria-label="Chat"]').value)`,
        ),
        "fresh",
    );
    await fillAndSubmitRoutine(fields);
    await until(
        () => inPage<boolean>(`return JSON.stringify(!document.querySelector('.routine-form'))`),
        `the ${fields.title} routine opened`,
    );
    const found = Object.entries(app.sessionCatalogue()).find(
        ([, meta]) => meta.title === fields.title,
    );

    assert.ok(found, `created ${fields.title}`);
    const home = Number(found[0]) as unknown as ConversationId;

    return { home, schedule: (await app.schedules.list(home))[0]! };
}

async function switchInSchedules(home: ConversationId) {
    const before = (await app.schedules.list(home))[0]!;

    await page.navigate(`${base}/s/${home}`);
    const select = 'select[aria-label="Chat for Check the fixture"]';

    await until(
        () =>
            inPage<boolean>(`
        const { store, openSheet } = await import("/sessions/stream/store.js");
        if (store.state.view.conversation?.title !== "Switch fixture") return JSON.stringify(false);
        openSheet({ type: "schedules" });
        return JSON.stringify(document.querySelector(${JSON.stringify(select)}) !== null);
    `),
        "Schedules sheet open",
    );
    await page.select({ selector: select }, "fresh");
    await until(
        async () => (await app.schedules.list(home))[0]?.perRun !== undefined,
        "switch committed through HTTP",
    );
    const after = (await app.schedules.list(home))[0]!;

    assert.deepEqual([after.next, after.text, after.gate], [before.next, before.text, before.gate]);
    await page.evaluate(`(await import("/sessions/stream/store.js")).closeSheet()`);
    await page.evaluate(
        `(await import("/sessions/stream/store.js")).openSheet({ type: "schedules" })`,
    );
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(document.querySelector(${JSON.stringify(select)})?.value === "fresh")`,
            ),
        "the reopened picker shows the committed mode",
        3_000,
    );
    await captureRoutineViews(select, "switch");
}

async function runAndFollowLink(home: ConversationId) {
    await page.evaluate(`
        const row = document.querySelector('[data-part="schedule-row"]');
        [...row.querySelectorAll('button')].find((button) => button.textContent.trim() === "Run now").click();
    `);
    await until(
        async () => (await app.schedules.list(home))[0]?.history?.length === 1,
        "Run now admitted through the sheet",
    );
    const run = (await app.schedules.list(home))[0]!.history![0]!.chat!;
    const link = `[data-part="routine-run-chats"] a[href="/s/${run}"]`;

    await page.evaluate(`
        const { closeSheet, store } = await import("/sessions/stream/store.js");
        closeSheet();
        store.set({ drawer: true });
        document.querySelector('[data-part="pane-tabs"] button[aria-label="Routines"]').click();
    `);
    const toggle = '[data-part="routine-run-chats"] .routine-runs-fold';

    assert.ok(
        await page.waitFor({ selector: link }),
        "latest run is directly clickable in 1 click",
    );
    assert.equal(
        await page.evaluate(`document.querySelector('${toggle}') === null`),
        "true",
        "a single run shows no fold button",
    );
    await captureRoutineViews('[data-part="routine-run-chats"]', "links");
    await page.evaluate(`document.querySelector(${JSON.stringify(link)}).click()`);
    await waitForRunChat(run);
    await page.evaluate(`
        document.querySelector('[data-part="pane-tabs"] button[aria-label="Sessions"]').click();
    `);
    assert.ok(await page.waitFor({ selector: '[data-part="session-list-title"]' }));
    assert.equal(
        await inPage<boolean>(`
            return JSON.stringify(document.querySelector('[data-part="session-row"][data-id="${run}"]') !== null);
        `),
        true,
        "the run chat surfaces in ordinary Sessions",
    );
    assert.equal(
        await inPage<boolean>(`
            return JSON.stringify(document.querySelector('[data-part="session-row"][data-id="${Number(home)}"]') !== null);
        `),
        false,
        "its empty routine home stays hidden from ordinary Sessions",
    );
}

async function createArchivedRunHistory(home: ConversationId) {
    const schedule = (await app.schedules.list(home))[0]!;

    for (let count = 0; count < 4; count++) {
        await app.schedules.runNow(home, schedule.id, { owner: true });
        await until(async () => !(await app.schedules.list(home))[0]?.gatePending, "run settled");
    }

    const runs = (await app.schedules.list(home))[0]!
        .history!.map((entry) => entry.chat!)
        .reverse();
    const archived = runs.at(-1)! as unknown as ConversationId;

    await app.commands.updateSession(archived, owner(app), {
        archived: true,
        title: "Archived printer proof and studio exports",
    });

    return { runs, archived };
}

function waitForRunChat(id: number) {
    return until(
        () =>
            inPage<boolean>(`
        const { store } = await import('/sessions/stream/store.js');
        return JSON.stringify(location.pathname === '/s/${id}' && store.state.view.conversation?.id === ${id});
    `),
        `native run chat ${id} is loaded`,
    );
}

async function foldAndFollowRuns(home: ConversationId) {
    const logStart = page.logSeq;
    const { runs, archived } = await createArchivedRunHistory(home);
    const latest = runs[0]!;
    const group = '[data-part="drawer"] [data-part="routine-run-chats"]';
    const fold = `${group} button`;
    const hrefs = () =>
        inPage<string[]>(`
        const group = document.querySelector(${JSON.stringify(group)});
        return JSON.stringify([...group.querySelectorAll('a')].filter(a => a.getClientRects().length).map(a => a.getAttribute('href')));
    `);

    const show = async () => {
        await page.evaluate(`
            const { store } = await import('/sessions/stream/store.js');
            store.set({ drawer: true });
        `);
        assert.ok(await page.waitFor({ selector: fold }));
    };

    await page.evaluate(
        `document.querySelector('[data-part="pane-tabs"] button[aria-label="Routines"]').click()`,
    );
    await show();
    assert.deepEqual(
        await hrefs(),
        [`/s/${latest}`],
        "latest run is visible directly; older runs fold",
    );
    assert.equal(
        await inPage(
            `return JSON.stringify(document.querySelector(${JSON.stringify(fold)}).getAttribute('aria-expanded'));`,
        ),
        "false",
    );
    await captureRoutineViews(group, "links-many-collapsed");
    await page.evaluate(`document.querySelector(${JSON.stringify(fold)}).focus()`);
    await page.press("Enter");
    assert.deepEqual(
        await hrefs(),
        runs.map((id) => `/s/${id}`),
    );
    const oldLink = `${group} a[href="/s/${Number(archived)}"]`;

    assert.match(
        await inPage<string>(
            `return JSON.stringify(document.querySelector(${JSON.stringify(oldLink)}).textContent);`,
        ),
        /Archived printer proof and studio exports.*Archived/s,
    );
    await captureRoutineViews(group, "links-many-expanded");
    await app.commands.updateSession(archived, owner(app), { title: "Older proof, renamed" });
    await page.click({
        selector:
            '[data-part="drawer"] [data-part="routines-pane"] button[aria-label="Refresh routines"]',
    });
    await until(
        () =>
            inPage<boolean>(`
        const link = document.querySelector(${JSON.stringify(oldLink)});
        return JSON.stringify(link?.getClientRects().length > 0 && link.textContent.includes('Older proof, renamed'));
    `),
        "Refresh updates the visible archived link without collapsing the fold",
    );
    await page.click({ selector: oldLink });
    await waitForRunChat(Number(archived));
    await show();
    await page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
    const beforeTap = await hrefs();

    await page.click({ selector: fold });
    assert.equal((await hrefs()).length, beforeTap.length === 1 ? runs.length : 1);

    await page.click({ selector: `${group} a[href="/s/${latest}"]` });
    await waitForRunChat(latest);
    assert.deepEqual(
        page.logs(logStart).filter(({ level }) => level === "error"),
        [],
    );
}

async function streamedAdmissionRefusal(home: ConversationId) {
    await page.evaluate(
        `document.querySelector('[data-part="pane-tabs"] button[aria-label="Routines"]').click()`,
    );
    const row = '[data-part="routine-cron-row"]';
    const reason = "The reserved chat was removed.";

    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify([...document.querySelectorAll('${row}')].some((el) => el.textContent.includes("Switch fixture")));`,
            ),
        "open Routines has the loaded row",
    );
    const count = app.sessions(owner(app)).length;

    await app.harness.commit(async (tx) => {
        const [item] = Object.values((await tx.doc(ScheduleDoc, home)).items);

        item!.admissionError = reason;
    }, context);

    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify([...document.querySelectorAll('${row} [role="status"]')].some((el) => el.textContent === ${JSON.stringify(reason)}));`,
            ),
        "the stored refusal appears without reloading or changing tabs",
        3_000,
    );
    assert.equal(app.sessions(owner(app)).length, count);
}

async function editArchiveLimit() {
    await page.evaluate(`(await import("/sessions/stream/store.js")).openSettings("limits")`);
    const input = "#limit-routineRunArchiveDays";

    assert.ok(await page.waitFor({ selector: input }));
    assert.equal(
        await inPage<string>(`return JSON.stringify(document.querySelector('${input}').value)`),
        "30",
    );
    await captureRoutineViews(input, "limits");
    await page.type({ selector: input }, "21");
    await page.click({ selector: ".settings-savebar .button.primary" });
    await until(() => app.config.limit("routineRunArchiveDays") === 21, "custom retention saved");
}

test(
    "create picks the delivery mode, then Schedules switches in place and Routines opens the run link",
    real,
    async () => {
        const other = await newSession(app);

        await page.navigate(`${base}/`);
        await page.evaluate(
            `(await import("/appearance/theme.js")).setPrefs({ motion: "reduce" })`,
        );
        await until(
            () =>
                inPage<boolean>(`
        const { store } = await import("/sessions/stream/store.js");
        return JSON.stringify(store.state.sessions.some((row) => row.id === ${Number(other)}));
    `),
            "destination appears in the browser",
        );
        const pointed = await createFromBrowser({
            title: "Switch fixture",
            prompt: "Check the fixture",
            when: "every day 09:00",
            gate: "smoke",
            delivery: String(other),
        });

        assert.equal(pointed.schedule.runIn?.chat, Number(other));
        assert.equal(pointed.schedule.perRun, undefined);

        const kept = await createFromBrowser({
            title: "Keep fixture",
            prompt: "Keep it here",
            when: "every day 09:00",
            gate: "",
            delivery: "",
        });

        assert.equal(kept.schedule.perRun, undefined);
        const script = await createFromBrowser({
            title: "Script fixture",
            prompt: "",
            when: "every day 09:00",
            gate: "smoke",
            script: true,
        });

        assert.equal(script.schedule.script, true);
        assert.ok(script.schedule.perRun, "script-only defaults to a new chat each run");

        await switchInSchedules(pointed.home);
        await runAndFollowLink(pointed.home);
        await streamedAdmissionRefusal(pointed.home);
        await foldAndFollowRuns(pointed.home);

        // Schedules tab lists upcoming in-session schedules, hides +, and clicking opens the session.
        const chatSched = await app.schedules.add(other, {
            when: "in 2h",
            text: "Follow up on fixture",
            by: owner(app),
        });

        await page.evaluate(
            `document.querySelector('[data-part="pane-tabs"] button[aria-label="Routines"]').click()`,
        );
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('[data-part="routines-tab"][data-tab="schedules"]') !== null);`,
                ),
            "Schedules tab mounted",
        );
        await page.evaluate(
            `document.querySelector('[data-part="routines-tab"][data-tab="schedules"]').click()`,
        );
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify([...document.querySelectorAll('[data-part="routine-cron-row"]')].some((el) => el.textContent.includes("Follow up on fixture")) && document.querySelector('[data-part="routines-pane"] .new-button') === null);`,
                ),
            "Schedules tab shows in-session schedule and hides +",
        );
        await page.evaluate(`
            const row = [...document.querySelectorAll('[data-part="routine-cron-row"]')].find((el) => el.textContent.includes("Follow up on fixture"));
            row.querySelector('.routine-row-main').click();
        `);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(location.pathname === '/s/${Number(other)}' && document.querySelector('[data-part="pane-tabs"] button[aria-label="Routines"]')?.getAttribute('aria-selected') === 'false');`,
                ),
            "clicking a schedule row opens its session and leaves Routines",
        );
        // Archiving the chat live-updates an already-open Schedules tab without reloading.
        await page.evaluate(
            `document.querySelector('[data-part="pane-tabs"] button[aria-label="Routines"]').click()`,
        );
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify([...document.querySelectorAll('[data-part="routine-cron-row"]')].some((el) => el.textContent.includes("Follow up on fixture")));`,
                ),
            "Schedules tab still shows the schedule while open",
        );
        await app.harness.commit(async (tx) => {
            (await tx.doc(SessionsDoc)).items[String(other)]!.archived = true;
        }, context);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(![...document.querySelectorAll('[data-part="routine-cron-row"]')].some((el) => el.textContent.includes("Follow up on fixture")));`,
                ),
            "archiving the chat removes its schedule live from the open Schedules tab",
            4_000,
        );
        await app.harness.commit(async (tx) => {
            delete (await tx.doc(SessionsDoc)).items[String(other)]!.archived;
        }, context);
        await app.schedules.cancel(other, chatSched.id);

        await editArchiveLimit();
    },
);

async function approvedProgram(external = false) {
    const chat = await newSession(app);

    await loadTools(app, chat, "routine", "webhook");
    const sent = say(app, chat, external ? "RP2 fixture" : "RP1c fixture");

    await until(() => app.approvals.all().length > 0, "owner program card");
    await app.answerApproval(app.approvals.all()[0]!.id, true, owner(app), false, {
        decision: "Allow",
    });
    await sent;
    const [id, meta] = Object.entries(app.sessionCatalogue()).find(
        ([, meta]) => meta.routine && meta.title === (external ? "Inbound" : "Orders"),
    )!;
    const home = Number(id) as ConversationId;

    return { home, id: meta.routine! };
}

const panel = "[data-program-test]";

function proofText(selector: string, word: string) {
    const test = `document.querySelector(${JSON.stringify(selector)})?.textContent.includes(${JSON.stringify(word)})`;

    return until(() => inPage<boolean>(`return JSON.stringify(${test}===true)`), word);
}

async function programViewport(variant: string, mode: string) {
    const mobile = variant === "phone";
    const theme = mode === "light" ? "noid-light" : "noid";

    const size = mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 };

    await page.setViewport({ ...size, scale: 1, mobile });
    await page.evaluate(
        '(await import("/appearance/theme.js")).preview(' + JSON.stringify(theme) + ")",
    );

    return mobile;
}

async function checkProgramPage(variant: string, mode: string, prefix = "") {
    const mobile = await programViewport(variant, mode);
    const test =
        (mobile ? ".routine-page.narrow " : ".routine-page:not(.narrow) ") + panel + " [data-test]";

    assert.ok(await page.waitFor({ selector: test }));
    await page.type({ selector: panel + " textarea" }, "delays");
    await page.click({ selector: test });
    await proofText(panel, "Would report");
    await proofText(panel, prefix ? "Simulated classification" : "Planned: receipt");
    await programShot(prefix + variant + "-" + mode);

    if (mobile) {
        const tabs = ".routine-page-views button";

        await page.click({ selector: tabs + ":nth-child(2)" });
        await proofText(".routine-page-col", "Edit in chat");
        assert.ok(await page.waitFor({ selector: '.routine-page-form [data-part="model-chip"]' }));
        assert.ok(await page.waitFor({ selector: '.routine-page-foot [type="submit"]' }));
        await programShot(prefix + "settings-" + mode);
        await page.click({ selector: tabs + ":nth-child(3)" });
        await proofText(".routine-page-col", "No runs yet");
        await page.click({ selector: tabs + ":first-child" });
        await proofText(panel, "Would report");
    }

    const view = await inPage<{
        size: number[];
        theme: string;
        touch: boolean;
        fit: boolean;
        leak: boolean;
        target: number;
        font: string;
    }>(`
        const el=document.querySelector('[data-program-test]');
        const p=document.querySelector('.routine-page');
        return JSON.stringify({size:[innerWidth,innerHeight],theme:document.documentElement.dataset.mode,
            touch:matchMedia('(pointer:coarse)').matches, font:getComputedStyle(el.querySelector('textarea')).fontSize,
            target:el.querySelector('[data-test]').getBoundingClientRect().height,
            fit:p.scrollWidth<=p.clientWidth && el.scrollWidth<=el.clientWidth,
            leak:p.querySelectorAll('.routine-page-foot [type=submit]').length>1||p.innerText.includes('Duplicate')||p.innerText.includes('const status=')});`);

    assert.deepEqual(view.size, mobile ? [390, 844] : [1280, 800]);
    assert.deepEqual([view.theme, view.touch, view.fit, view.leak], [mode, mobile, true, false]);

    if (mobile) {
        assert.equal(view.font, "16px");
        assert.ok(view.target >= 44);
    }
}

async function programShot(name: string) {
    const out = process.env.NADI_B2_CAPTURES;

    if (out) {
        const shot = await page.screenshot();

        writeFileSync(join(out, name + ".jpg"), Buffer.from(shot.data, "base64"));
    }
}

test("RP1c fixture-only Test and real program activity in both layouts", real, async (t) => {
    // Leave the live sidebar before creation: its own list refresh would enter the snapshot spy.
    await page.navigate(`${base}/api/routines`);
    const { home, id } = await approvedProgram();
    const list = () =>
        inPage<{ fields?: string[] }>(`
        const {cron}=await (await fetch('/api/routines')).json();
        return JSON.stringify(cron.find(row=>row.sessionId===${home}).program);`);
    const spy = t.mock.method(app.harness, "snapshot");

    assert.deepEqual((await list()).fields, ["Read · program.txt"]);
    const reads = spy.mock.calls.filter(
        ({ arguments: [doc, key] }) => Object.is(doc, ScheduleDoc) && Object.is(key, home),
    );

    assert.equal(reads.length, 1);
    spy.mock.restore();
    const runs = async () =>
        (await app.schedules.list(home)).find((r) => r.id === id)!.history ?? [];

    await app.spend.setSessionBudget(owner(app), home, 1);
    await recordCost(app, home, 2);
    await until(() => !!app.spend.routineCapReached(home), "routine cap");
    await page.navigate(base + "/s/" + home + "/routine");
    const test = panel + " [data-test]";

    assert.ok(await page.waitFor({ selector: test }));
    await page.click({ selector: test });
    await proofText(panel + " [role=alert]", "response");
    await programShot("empty-error");

    for (const size of ["phone", "desktop"]) {
        for (const mode of ["dark", "light"]) {
            await checkProgramPage(size, mode);
        }
    }

    assert.deepEqual(await runs(), []);
    writeFileSync(join(work, "program.txt"), "delays");
    await proofText(".routine-page-head", "Cap reached");
    await page.click({ selector: ".routine-page-head .button" });
    await proofText(".routine-page-runs", "Report");
    assert.equal((await runs()).length, 1);
    await proofText(".routine-page-runs", "Confirmed");
    await programShot("report");
    writeFileSync(join(work, "program.txt"), "priority");
    await page.click({ selector: ".routine-page-head .button" });
    await proofText(".routine-page-runs", "Retry delivery only");
    await proofText(".routine-page-head", "Held");
    await programShot("held");
    const url = `/api/c/${home}/schedules/${id}/recover`;
    const stale = `await fetch('${url}',{method:'POST',headers:{'X-Pocket':'1'},body:'{"mode":"retry","requestId":"old"}'})`;

    assert.equal(await inPage(`return JSON.stringify((${stale}).status)`), 409);
    await app.spend.setSessionBudget(owner(app), home, 1000);
    await page.click({ selector: ".routine-page-runs .hook-actions button" });
    await proofText(".routine-page-runs", "Answered");
    assert.equal((await runs()).length, 2);
    await programShot("recovered");
    await page.click({ selector: ".routine-page-section .button" });
    const draft = `document.querySelector('.composer textarea')?.value.includes('set_program')`;

    await until(() => inPage<boolean>(`return JSON.stringify(${draft}===true)`), "edit draft");
    const guest = app.config.addUser("Preview guest", "guest", [String(home)]);
    const request = {
        method: "POST",
        headers: { authorization: "Bearer " + guest.token, "X-Pocket": "1", connection: "close" },
        body: JSON.stringify({ revision: 1, fixtures: ["normal"] }),
    };
    const denied = await fetch(`${base}/api/c/${home}/schedules/${id}/test`, request);

    assert.equal(denied.status, 404, "private bot chats stay hidden even from invited guests");
    assert.equal((await fetch(base + url, request)).status, 404);
    const spec = (await app.schedules.list(home))[0]!.program!;
    const anchor = spec.anchor as ConversationId;

    await app.harness.commit(async (tx) => {
        const doc = await tx.doc(ProgramGrantDoc, anchor, spec.id, null);

        doc.grant!.revision++;
    }, context);
    assert.equal((await list()).fields, undefined);
    await app.harness.commit((tx) => tx.retireDoc(ProgramGrantDoc, anchor, spec.id), context);
    assert.equal((await list()).fields, undefined);
});

test(
    "RP2 hook opens its program, address and payload Test without timed controls",
    real,
    async () => {
        await app.setFunctionModel(owner(app), "classifyModel", `${modelId}/local-fake`);
        await app.toolPolicies.save(owner(app), botSessionId as ConversationId, {
            tools: ["codemode", "read", "write", "classify"],
        });
        const { home } = await approvedProgram(true);
        const hook = (await app.hooks.list(owner(app))).find((h) => h.target === home)!;

        await page.navigate(`${base}/s/${home}/routine`);
        await proofText(".routine-page", "Webhook address");
        await page.click({ selector: ".routine-page-side .button" });
        await proofText(".routine-page", "Copy address");
        // back.js intentionally discards trusted taps for 280 ms after a layer change.
        await new Promise((resolve) => setTimeout(resolve, 300));
        await page.type({ selector: panel + " textarea" }, "delays");
        await page.click({ selector: panel + " [data-test]" });
        await proofText(panel + " [role=alert]", "payload");
        await programShot("payload-error");
        await page.type({ selector: panel + " label:last-of-type textarea" }, "triage");
        await page.click({ selector: panel + " [data-test]" });
        await proofText(panel + " [role=alert]", "classifier fixture");
        await page.type({ selector: panel + " label:nth-of-type(2) textarea" }, '{"priority":0.9}');

        for (const size of ["desktop", "phone"]) {
            for (const mode of ["light", "dark"]) {
                await checkProgramPage(size, mode, "hook-");
                await proofText(".routine-page", "Copy address");
                const words = await inPage<string>(
                    "return JSON.stringify(document.querySelector('.routine-page').innerText)",
                );

                assert.doesNotMatch(words, /Run now|Next runs|Run early|1970|Remove webhook/);
            }
        }

        const list = () => app.hooks.list(owner(app));

        assert.equal((await list()).find((h) => h.id === hook.id)?.count, 0);
        writeFileSync(join(work, "program.txt"), "delays");
        assert.deepEqual(classifier.fake.calls, []);
        const post = () =>
            fetch(base + hook.path, {
                method: "POST",
                body: "triage",
                headers: { connection: "close" },
            });

        assert.equal((await post()).status, 202);
        await proofText(".routine-page-runs", "Report");
        await page.click({ selector: ".routine-page-views button:nth-child(3)" });
        await proofText(".routine-page-runs", "Delivered");
        const runs = ".routine-page-runs";

        await proofText(runs, "1 call · 11 tokens · $0.01");
        await programShot("hook-runs");
        assert.equal((await post()).status, 202);
        await proofText(runs, "Cached");
        assert.deepEqual(classifier.fake.calls, [["priority"]]);

        for (const size of ["phone", "desktop"]) {
            for (const mode of ["dark", "light"]) {
                await programViewport(size, mode);
                const layout =
                    size === "phone" ? ".routine-page.narrow" : ".routine-page:not(.narrow)";

                assert.ok(await page.waitFor({ selector: layout + " " + runs }));
                await proofText(runs, "0 calls · 0 tokens · $0");
                await programShot(`receipt-${size}-${mode}`);
            }
        }
    },
);

async function openDraftFixture() {
    await page.setViewport(VIEWPORTS.desktop);
    await page.navigate(`${base}/`);
    assert.ok(await page.waitFor({ selector: '[data-part="pane-tabs"]' }));
}

async function backToLeaveDialog() {
    await page.evaluate("history.back()");
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(document.querySelector('.settings-leave') !== null && history.state.pocket.layers === 2)`,
            ),
        "leave dialog",
    );
    await page.evaluate(
        `await Promise.all(document.querySelector('.settings-leave').getAnimations({subtree:true}).map(a=>a.finished));`,
    );
}

test("webhook gate failure blocks save; Retry and Back preserve the draft", real, async () => {
    await openDraftFixture();
    await page.evaluate(`
        const {actions,openHookPage} = await import('/sessions/stream/store.js');
        const gates = actions.gates;
        actions.gates = async () => {
            actions.gates = gates;
            throw Error('offline');
        };
        openHookPage();
    `);
    const name = '.hook-form [aria-label="Name"]';

    assert.ok(await page.waitFor({ selector: name }));
    await page.type({ selector: name }, "Keep my webhook");
    await page.click({ selector: '.hook-form [aria-label="Posted by"] button:last-child' });
    const retry = '.hook-form [role="alert"] button';

    assert.ok(await page.waitFor({ selector: retry }));
    assert.ok(await page.waitFor({ selector: '.hook-form [type="submit"]:disabled' }));
    await page.click({ selector: retry });
    assert.ok(await page.waitFor({ selector: '.hook-form [type="submit"]:enabled' }));
    await backToLeaveDialog();
    await page.click({ label: "Stay" });
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(!document.querySelector('.settings-leave') && history.state.pocket.layers === 1)`,
            ),
        "back to draft",
    );
    assert.equal(await page.evaluate(`document.querySelector('${name}').value`), "Keep my webhook");
    await backToLeaveDialog();
    await page.click({ label: "Discard" });
    await until(
        () => inPage<boolean>(`return JSON.stringify(!document.querySelector('.hook-form'))`),
        "discarded",
    );
});

test("routine refresh updates untouched fields and Back saves the edited title", real, async () => {
    await openDraftFixture();
    const { home } = await createFromBrowser({
        title: "Rebase fixture",
        prompt: "Original",
        when: "every day 09:00",
        gate: "",
    });
    const title = '.routine-page-form input[aria-label="Title"]';

    assert.ok(await page.waitFor({ selector: title }));
    await page.type({ selector: title }, "Edited title");
    await page.evaluate(`
        const {actions, api} = await import('/sessions/stream/store.js');
        const row = {...await api('routines/${home}'), text: 'Server prompt', times: 3};
        const real = window.fetch;
        window.fetch = (url, init) => String(url).startsWith('/api/routines/${home}')
            ? Promise.resolve(Response.json(row)) : real(url, init);
        actions.editRoutine = async (home,id,body) => { window.saved = body; };
        window.dispatchEvent(new Event('nadi:routines-changed'));
    `);
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(document.querySelector('.routine-page-form textarea[aria-label="Prompt"]').value === 'Server prompt')`,
            ),
        "fresh prompt",
    );
    assert.equal(await page.evaluate(`document.querySelector('${title}').value`), "Edited title");
    await backToLeaveDialog();
    await page.click({ selector: ".settings-leave .primary" });
    await until(
        () =>
            inPage<boolean>(`return JSON.stringify(!document.querySelector('.routine-page-form'))`),
        "saved and closed",
    );
    const saved = await inPage<{ title: string; times?: number }>(
        `return JSON.stringify(window.saved)`,
    );

    assert.equal(saved.title, "Edited title");
    assert.equal(saved.times, undefined);
});

let seeded: ReturnType<typeof seedCalendar> | undefined;
const calendarFixtures = () => (seeded ??= seedCalendar());
const calendarButton = '[aria-label="Open calendar"]';
const phone = { width: 390, height: 844, scale: 1, mobile: true };
const cronRow = '[data-part="routine-cron-row"]';

const drawerScope = '[data-part="drawer"] ';

async function showCron(drawer = false) {
    const scope = drawer ? drawerScope : '[data-part="sidebar"] ';

    await page.evaluate(`
        const {store}=await import('/sessions/stream/store.js');
        store.set({drawer:${drawer}});
        await new Promise(resolve=>requestAnimationFrame(resolve));
    `);
    const tab = scope + '[data-part="pane-tabs"] button[aria-label="Routines"]';

    assert.ok(await page.waitFor({ selector: tab }));
    await page.evaluate(`document.querySelector('${tab}').click()`);
    assert.ok(await page.waitFor({ selector: scope + '[data-tab="cron"]' }));
    await page.evaluate(`document.querySelector('${scope}[data-tab="cron"]').click()`);
    assert.ok(await page.waitFor({ selector: scope + ".routine-controls" }));
    await page.evaluate(
        `await Promise.all(document.querySelector('${scope}').getAnimations({subtree:true}).filter(a=>a.effect.getTiming().iterations===1).map(a=>a.finished.catch(()=>{})))`,
    );
}

async function seedCalendar() {
    const other = await app.bots.create(owner(app), {
        name: "Day planner",
        kind: "host",
        folder: work,
        instructions: "Plan.",
    });
    const target = await newSession(app);
    const ids = [];

    for (let i = 0; i < 8; i++) {
        const title = `Calendar proof ${i}`;
        const { sessionId, schedule } = await createRoutine(app, owner(app), {
            title,
            attemptId: `calendar-proof-${i}`,
            bot: i < 6 ? other.id : botSessionId || other.id,
            keepHome: true,
            when: i === 0 ? "every 1h" : `every day 1${i}:00`,
            zone: "UTC",
            text: `Summary ${i}`,
        });

        ids.push(sessionId);
        await app.harness.commit(async (tx) => {
            const item = (await tx.doc(ScheduleDoc, sessionId as ConversationId)).items[
                schedule.id
            ]!;

            if (i === 1) {
                item.paused = { at: Date.now() };
            }

            if (i === 2) {
                item.history = [{ requestId: "sent", at: Date.now(), chat: Number(target) }];
            }

            if (i === 5) {
                item.next = Date.now() + 3 * 86400000;
            }
        }, context);
    }

    return { home: ids[5]!, target: Number(target) };
}

async function filterGeometry(scope = "") {
    const top = () =>
        page.evaluate(
            `String(document.querySelector('${scope}.routine-items').getBoundingClientRect().top)`,
        );
    const y = await top();

    await page.click({ selector: scope + ".routine-controls .sb-menu-wrap button" });
    assert.ok(await page.waitFor({ selector: scope + ".routine-controls .sb-menu" }));
    assert.equal(await top(), y);
    assert.ok(
        await inPage<boolean>(`
        const r=document.querySelector('${scope}.routine-controls .sb-menu').getBoundingClientRect();
        return JSON.stringify(r.left>=0 && r.right<=innerWidth && r.top>=0 && r.bottom<=innerHeight);
    `),
    );
    await page.press("Escape");
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(!document.querySelector('${scope}.routine-controls .sb-menu') && !!document.querySelector('${scope}.routine-items'))`,
            ),
        "escape only dismisses popover",
    );
}

async function leaveDraftForCalendar() {
    await page.evaluate(
        `[...document.querySelectorAll('${cronRow}')].find(r=>r.textContent.includes('Summary 2')).querySelector('.routine-row-main').click()`,
    );
    const title = '.routine-page-form input[aria-label="Title"]';

    assert.ok(await page.waitFor({ selector: title }));
    await page.waitFor({ ms: 320 });
    await page.type({ selector: title }, "Draft");
    assert.ok(await page.waitFor({ selector: ".routine-page-form button.primary:not(:disabled)" }));
    assert.equal(await page.evaluate(`document.querySelector('${title}').value`), "Draft");
    await page.waitFor({ ms: 320 });
    await page.click({ selector: calendarButton });
    assert.ok(await page.waitFor({ selector: ".settings-leave" }));
    await page.evaluate(
        `await Promise.all(document.querySelector('.settings-leave').getAnimations({subtree:true}).map(a=>a.finished))`,
    );
    await page.click({ selector: ".settings-leave .sheet-actions button" });
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(!document.querySelector('.settings-leave') && history.state.pocket.layers === 1)`,
            ),
        "Stay keeps draft",
    );
    assert.equal(await page.evaluate(`document.querySelector('${title}').value`), "Draft");
    await page.waitFor({ ms: 320 });
    await page.click({ selector: calendarButton });
    assert.ok(await page.waitFor({ selector: ".settings-leave .danger" }));
    await page.evaluate(
        `await Promise.all(document.querySelector('.settings-leave').getAnimations({subtree:true}).map(a=>a.finished))`,
    );
    await page.click({ selector: ".settings-leave .danger" });
}

test(
    "Card D groups and chronological views; calendar protects drafts and opens retained chats",
    real,
    async () => {
        const { target } = await calendarFixtures();

        await openDraftFixture();
        await showCron();
        assert.ok(
            await inPage<boolean>(`
        const heads=[...document.querySelectorAll('.routine-items .group-head')];
        return JSON.stringify(heads.length>=2 && heads.some(h=>h.textContent.includes('Day planner')) && document.querySelector('.routine-items').textContent.includes('Paused'));
    `),
        );
        await filterGeometry();
        const sort = '[data-part=sidebar] .routine-controls [title="Sort"]';

        for (const mode of ["Recientes", "Próxima", "Smart"]) {
            await page.evaluate(`document.querySelector('${sort}').click()`);
            assert.equal(
                await page.evaluate(`document.querySelector('${sort}').textContent.trim()`),
                mode,
            );
            assert.equal(
                await inPage(
                    `return JSON.stringify(!!document.querySelector('[data-part=sidebar] .routine-items .group-head'))`,
                ),
                mode === "Smart",
            );
            assert.equal(
                await inPage(
                    `return JSON.stringify(!!document.querySelector('[data-part=sidebar] .routine-bot'))`,
                ),
                mode !== "Smart",
            );
        }

        await leaveDraftForCalendar();
        assert.ok(await page.waitFor({ selector: ".calendar-grid" }));
        assert.match(
            await page.evaluate(
                `document.querySelector('[aria-label="High frequency"]').textContent`,
            ),
            /Calendar proof 0/,
        );

        for (const mode of ["Week", "Agenda"]) {
            await page.evaluate(
                `[...document.querySelectorAll('[data-part="routine-calendar"] .segmented button')].find(b=>b.textContent.trim()==='${mode}').click()`,
            );
            assert.ok(await page.waitFor({ selector: '.calendar-body [data-past="true"]' }));
            assert.equal(
                await page.evaluate(
                    `document.querySelector('[data-part="routine-calendar"] .segmented .on').textContent.trim()`,
                ),
                mode,
            );
        }

        await page.evaluate(
            `[...document.querySelectorAll('.calendar-body [data-past="true"]')].find(b=>b.textContent.includes('Calendar proof 2')).click()`,
        );
        await waitForRunChat(target);
    },
);

test(
    "390px: drawer retains read rank through reload until refresh; calendar Back restores drawer",
    real,
    async () => {
        const { home, target } = await calendarFixtures();

        await page.setViewport(phone);
        await page.navigate(`${base}/s/${target}`);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify((await import('/sessions/stream/store.js')).store.state.sessionsLoaded)`,
                ),
            "loaded",
        );
        await showCron(true);
        await filterGeometry(drawerScope);
        await page.evaluate(`(await import('/sessions/stream/store.js')).setUnread(${home},true)`);
        const first = () =>
            inPage<string>(
                `return JSON.stringify([...document.querySelectorAll('${drawerScope}${cronRow}')].find(r=>/Summary [0-5]/.test(r.textContent))?.querySelector('.routine-row-title').textContent ?? '')`,
            );

        await until(async () => (await first()) === "Calendar proof 5", "unread first");
        await page.evaluate(
            `[...document.querySelectorAll('${drawerScope}${cronRow}')].find(r=>r.textContent.includes('Summary 5')).querySelector('[aria-label="Open chat"]').click()`,
        );
        await waitForRunChat(home);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(!document.querySelector('[data-part="drawer"]'))`,
                ),
            "mobile drawer unmounted",
        );
        await showCron(true);
        await page.evaluate(`window.dispatchEvent(new Event('nadi:routines-changed'))`);
        assert.ok(
            await page.waitFor({
                selector: drawerScope + '[aria-label="Refresh routines"] .icon:not(.is-spinning)',
            }),
        );
        assert.equal(await first(), "Calendar proof 5");
        await page.click({ selector: drawerScope + '[aria-label="Refresh routines"]' });
        await until(
            async () => (await first()) !== "Calendar proof 5",
            "explicit refresh releases read rank",
        );
        await page.click({ selector: drawerScope + calendarButton });
        assert.ok(await page.waitFor({ selector: ".calendar-grid" }));
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(!document.querySelector('[data-part="drawer"]'))`,
                ),
            "calendar replaces drawer",
        );
        await page.waitFor({ ms: 320 });
        await page.click({ selector: '[data-part="routine-calendar"] [aria-label="Back"]' });
        assert.ok(await page.waitFor({ selector: drawerScope + calendarButton }));
    },
);
