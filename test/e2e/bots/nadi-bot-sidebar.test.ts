import * as fx from "../../helpers.ts";
import { openBotSheetOnceListed, setMotion, signInAs } from "../../ui.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../../../src/server/browser.ts";
import { findBrowser, profileFolder } from "../../../src/server/browser/discovery.ts";
import { Chromium } from "../../../src/server/browser/cdp.ts";
import type { BrowserPage } from "../../../src/server/browser/page.ts";
import { VIEWPORTS } from "../../../src/server/browser/viewport.ts";
import { createHandler } from "../../../src/server/http.ts";
import { startProfileSession } from "../../../src/server/nadi/bots/coordination/profile-sessions.ts";
// @ts-expect-error: a browser module, without types.
import { inBotList, sidebarProfileSessions } from "../../../web/bots/profile-session-list.js";

test("recent slots retain busy rows, break ties by newer ID, hide idle untouched anchors, and append older direct runs", () => {
    const chat = { profileId: "work", botSidebarSession: true };
    const sessions = [
        { ...chat, id: 8, updatedAt: 0, busy: true },
        { ...chat, id: 1, updatedAt: 1, busy: true },
        { ...chat, id: 2, updatedAt: 2, people: [{ id: "owner" }], failed: true },
        { ...chat, id: 3, updatedAt: 3 },
        { ...chat, id: 4, updatedAt: 4 },
        { ...chat, id: 5, updatedAt: 4, busy: true },
        { ...chat, id: 6, updatedAt: 6, archived: true, busy: true },
        { ...chat, id: 7, updatedAt: 7, botSidebarSession: undefined, busy: true },
        { ...chat, id: 11, updatedAt: 8, botSidebarSession: undefined },
        { id: 9, bot: { id: "work", name: "Work" }, updatedAt: 9, botSidebarSession: true },
        {
            id: 10,
            bot: { id: "om", name: "Om", main: true },
            updatedAt: 10,
            botSidebarSession: true,
        },
    ];
    const ids = (count: number, includeDelegations = false) =>
        sidebarProfileSessions(sessions, "work", count, { includeDelegations }).map(
            ({ id }: { id: number }) => id,
        );

    // Working delegation (7) always shows; idle delegation (11) stays hidden unless includeDelegations is true.
    assert.deepEqual(ids(2), [7, 5, 1, 8]);
    assert.deepEqual(ids(3), [7, 5, 4, 1, 8]);
    assert.deepEqual(ids(2, true), [11, 7, 5, 1, 8]);
    assert.deepEqual(
        sidebarProfileSessions(sessions, "om", 2).map(({ id }: { id: number }) => id),
        [],
    );
});

test("a session keeps the sidebar on Bots only while the Bots list shows it", () => {
    const recent = { id: 2, profileId: "work", botSidebarSession: true, updatedAt: 2 };
    const older = { id: 1, profileId: "work", botSidebarSession: true, updatedAt: 1 };
    const delegated = { id: 3, profileId: "work", updatedAt: 3 };
    const sessions = [recent, older, delegated];

    assert.equal(inBotList({ id: 9, bot: { id: "work" } }, sessions, 1), true);
    assert.equal(inBotList(recent, sessions, 1), true);
    assert.equal(inBotList(older, sessions, 1), false);
    assert.equal(inBotList(delegated, sessions, 1), false);
    assert.equal(inBotList(delegated, sessions, 1, { includeDelegations: true }), true);
    assert.equal(inBotList({ id: 4 }, sessions, 1), false);
});

const hold = Promise.withResolvers<void>();
const skillFile = join(fx.home, ".agents/skills/alpha/SKILL.md");
const skillSource =
    "---\nname: actual-skill\ndescription: Readable purpose.\n---\nRaw fixture output.\n";
const model = fx.scriptedModel(async (request) => {
    const input = fx.lastText(request as never);

    if (input.role === "user" && input.text.endsWith("Read skill fixtures")) {
        return fauxAssistantMessage(
            [
                fauxToolCall("read", { path: skillFile, offset: 1, limit: 8 }),
                fauxToolCall("read", { path: join(fx.work, "missing/SKILL.md") }),
            ],
            { stopReason: "toolUse" },
        );
    }

    if (input.text.endsWith("hold this run")) {
        await hold.promise;
    }

    return fauxAssistantMessage([fauxText("Done")]);
});

async function seed() {
    const app = await fx.openApp(model, undefined, undefined, { mainBot: true });
    const user = fx.owner(app);
    const ordinary = await fx.newSession(app);
    const mainBotSession = app.bots.list().find(({ bot }) => bot.main)!.conversationId;
    const { id: anchor, bot } = await app.bots.create(user, {
        name: "Work",
        kind: "host",
        folder: fx.work,
    });
    const rename = async (id: typeof anchor, title: string, archived = false) =>
        app.commands.updateSession(id, user, { title, archived });

    const chat = async (title: string, origin?: "delegation", archived = false) => {
        const { id } = await startProfileSession(app, user, anchor, crypto.randomUUID(), {
            origin,
        });

        await rename(id, title, archived);

        return id;
    };

    const chats = {
        older: await chat("Older open"),
        extra: await chat("Older run"),
        fifth: await chat("Fifth"),
        fourth: await chat("Fourth"),
        third: await chat("Third"),
        second: await chat("Second"),
        latest: await chat("Latest"),
        delegated: await chat("Internal work", "delegation"),
    };

    await chat("Archived", undefined, true);

    return { app, user, ordinary, mainBotSession, bot, chats, rename };
}

let fixture: Awaited<ReturnType<typeof seed>>;

before(async () => {
    fixture = await seed();
});
after(async () => {
    hold.resolve();
    await shared?.then(async ({ chrome, server }) => {
        await chrome.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
    });
    await fixture?.app.close();
    fx.cleanUp();
});

test("only the owner session stream adds eligibility, without changing profile identities", async () => {
    const {
        app,
        user,
        bot,
        chats: { older, delegated },
        ordinary,
        mainBotSession,
    } = fixture;
    const oldList = app.sessions(user);
    const ownerTab = fx.fakeTab(undefined, user);

    await app.attach(ownerTab.client);
    app.detach(ownerTab.client);
    type Row = (typeof oldList)[number];
    const rows = ownerTab.last("sessions") as unknown as Row[];

    for (const id of [older, delegated]) {
        const row = rows.find((row) => row.id === Number(id))!;

        assert.equal(row.profileId, bot.id);
        assert.equal(row.botSidebarSession, id === older ? true : undefined);
        assert.ok(!("profileSession" in row) && !("requestKey" in row));
    }

    assert.equal(rows.find((row) => row.id === Number(mainBotSession))?.botSidebarSession, true);
    assert.ok(oldList.every((row) => !("botSidebarSession" in row)));

    for (const role of ["viewer", "guest"] as const) {
        const scoped = app.config.addUser(role, role, [String(ordinary), String(older)]).user;
        const tab = fx.fakeTab(undefined, scoped);

        await app.attach(tab.client);
        app.detach(tab.client);
        assert.deepEqual(tab.last("sessions"), app.sessions(scoped));
        assert.deepEqual(
            (tab.last("sessions") as unknown as Row[]).map(({ id }) => id),
            [Number(ordinary)],
        );
    }
});

/** One phone, one Chrome and one server for the browser tests below: each starts from its own navigation. */
let shared: ReturnType<typeof open> | undefined;

async function open() {
    const { app } = fixture;
    const dataDir = join(fx.root, `sidebar-browser-${crypto.randomUUID().slice(0, 8)}`);
    const executable = findBrowser()!;
    let engine: Chromium;
    const chrome = new Browsers({
        dataDir,
        remote: {
            claims: () => true,
            launch: async () => {
                engine = await Chromium.launch(executable, profileFolder(executable, dataDir), []);

                return engine;
            },
        },
    });
    const listen = { host: "127.0.0.1", port: 0 };
    const server = createServer(createHandler({ app, listen, localOwner: false, restart() {} }));

    await new Promise<void>((resolve) => server.listen(0, listen.host, resolve));
    const base = `http://${listen.host}:${(server.address() as { port: number }).port}`;
    const page = await chrome.open(1);

    await signInAs(page, base, app.config.ownerToken);

    return { chrome, server, page, base, connection: engine!.connection };
}

/** The shared phone, back at the phone's size and with reduced motion, as the fixture's pages have it. */
async function phone() {
    shared ??= open();

    const { page, base, connection } = await shared;
    const wait = (condition: string, timeoutMs?: number) =>
        fx.until(
            async () => (await page.evaluate(`return ${condition};`)) === "true",
            condition,
            timeoutMs,
        );

    const tap = async (selector: string) => {
        const button = `document.querySelector(${JSON.stringify(selector)})`;

        await wait(
            `Boolean(${button}?.checkVisibility({visibilityProperty: true}) && !${button}.closest('[inert]'))`,
        );
        await page.evaluate(`${button}.focus(); ${button}.click();`);
    };

    await page.setViewport(VIEWPORTS.mobile);
    await setMotion(page, false);

    return { page, base, wait, tap, connection };
}

type Phone = Awaited<ReturnType<typeof phone>>;
const drawer = '[data-part="drawer"]:not([data-state="closing"])';
const dragHandle = (name: string) => `[data-bot-drag][aria-label="Drag ${name} to reorder"]`;

async function dragBot({ page, connection }: Phone, from: string, to: string, touch: boolean) {
    const point = (name: string) => page.locate({ selector: dragHandle(name) });
    const { x, y } = await point(from);
    const target = await point(to);
    const { sessionId } = await connection.send("Target.attachToTarget", {
        targetId: page.targetId,
        flatten: true,
    });
    const session = String(sessionId);

    if (touch) {
        const send = (type: string, touchPoints: { x: number; y: number }[]) =>
            connection.send("Input.dispatchTouchEvent", { type, touchPoints }, session);

        await send("touchStart", [{ x, y }]);
        // The horizontal part would close the drawer if it took this gesture.
        await send("touchMove", [{ x: x - 120, y }]);
        await send("touchMove", [{ x: x - 120, y: target.y }]);
        await send("touchEnd", []);
    } else {
        const send = (type: string, yAt: number, buttons: number) =>
            connection.send(
                "Input.dispatchMouseEvent",
                { type, x, y: yAt, button: "left", buttons, clickCount: 1 },
                session,
            );

        await send("mousePressed", y, 1);
        await send("mouseMoved", target.y, 1);
        await send("mouseReleased", target.y, 0);
    }
}

async function fileBot() {
    const { app } = fixture;
    const folder = join(fx.home, ".agents/agents");
    const file = join(folder, "zed.md");

    mkdirSync(join(fx.home, ".agents/skills/alpha"), { recursive: true });
    mkdirSync(folder, { recursive: true });
    writeFileSync(skillFile, skillSource);
    writeFileSync(
        file,
        `---\nname: Zed\nnoidFolder: ${fx.work}\nmodel: faux/faux-1\npreloadSkills: [actual-skill]\n---\nZed instructions\n`,
    );
    await app.bots.syncAgentFiles();

    return { file, id: app.bots.list().find(({ bot }) => bot.file === file)!.conversationId };
}

const botOrderIs = (scope: string, ...names: string[]) =>
    `JSON.stringify([...document.querySelectorAll(${JSON.stringify(`${scope} [data-part="bot-row"] .bot-name`)} )].map(row => row.textContent)) === ${JSON.stringify(JSON.stringify(names))}`;

const chromium = findBrowser() === undefined ? "no Chromium-based browser on this machine" : false;

test(
    "mobile drag, move buttons, desktop drag and folded rail use one saved order; retire, undo and restore take one action",
    { skip: chromium },
    async () => {
        const { app, ordinary } = fixture;
        const { file } = await fileBot();
        const ui = await phone();
        const { page, base, wait, tap } = ui;
        const reorder = '[aria-label="Reorder bots"]';
        const order = (...names: string[]) => wait(botOrderIs(drawer, ...names));

        await page.navigate(`${base}/s/${ordinary}`);
        await wait('document.querySelector(".title-open")?.disabled === false');
        await page.press("Ctrl+B");
        await tap(`${drawer} [role="tab"][aria-label="Bots"]`);
        await order("Om", "Work", "Zed");
        await tap(`${drawer} ${reorder}`);
        await wait(`document.querySelectorAll('${drawer} [data-bot-drag]').length === 2`);
        await dragBot(ui, "Zed", "Work", true);
        await order("Om", "Zed", "Work");
        await tap(`${drawer} .bot-entry:has(${dragHandle("Work")}) [aria-label="Move up"]`);
        await order("Om", "Work", "Zed");
        await dragBot(ui, "Zed", "Work", true);
        await order("Om", "Zed", "Work");
        await page.reload();
        await wait('document.querySelector(".title-open")?.disabled === false');

        if (
            (await page.evaluate(
                `return Boolean(document.querySelector(${JSON.stringify(drawer)}));`,
            )) !== "true"
        ) {
            await page.press("Ctrl+B");
        }

        await tap(`${drawer} [role="tab"][aria-label="Bots"]`);
        await order("Om", "Zed", "Work");

        await tap(`${drawer} [aria-label="Retire Zed"]`);
        // The retired list starts folded: open it once (the choice is remembered on the device).
        await tap(`${drawer} [data-part="retired-bots-title"]`);
        await wait(`Boolean(document.querySelector('${drawer} [aria-label="Restore Zed"]'))`);
        // With the Retired head showing, the list scrolls up and down only: a section head or Om's aura must not widen it.
        await wait(
            `(list => list.scrollWidth <= list.clientWidth)(document.querySelector('${drawer} .bot-items'))`,
        );
        await wait(
            `Array.from(document.querySelectorAll('button')).some(el => el.textContent.includes('Retired Zed. Tap to undo.'))`,
        );
        await page.evaluate(
            `Array.from(document.querySelectorAll('button')).find(el => el.textContent.includes('Retired Zed. Tap to undo.')).click()`,
        );
        await order("Om", "Zed", "Work");
        await tap(`${drawer} [aria-label="Retire Zed"]`);
        await tap(`${drawer} [aria-label="Restore Zed"]`);
        await order("Om", "Zed", "Work");

        await page.press("Ctrl+B");
        await wait(`!document.querySelector('[data-part="drawer"]')`);
        await page.setViewport(VIEWPORTS.desktop);
        await tap('.sidebar [role="tab"][aria-label="Bots"]');
        await wait(botOrderIs(".sidebar", "Om", "Zed", "Work"));
        await tap(`.sidebar ${reorder}`);
        await wait(
            `document.querySelector('.sidebar ${reorder}')?.getAttribute('aria-pressed') === 'true'`,
        );
        await dragBot(ui, "Work", "Zed", false);
        await wait(botOrderIs(".sidebar", "Om", "Work", "Zed"));
        await page.press("Ctrl+B");
        await wait(
            `JSON.stringify([...document.querySelectorAll('[data-part="rail-bot"]')].map(el => el.title)) === '["Om","Work","Zed"]'`,
        );

        rmSync(file);
        await app.bots.syncAgentFiles();
        await page.press("Ctrl+B");
        await tap('.sidebar [role="tab"][aria-label="Bots"]');
        await wait(
            "document.querySelector('[aria-label=\"Restore Zed: file missing\"]')?.disabled === true",
        );
    },
);

test(
    "opening a bot's session from the Sessions list keeps the sidebar on Sessions",
    { skip: chromium },
    async () => {
        const { ordinary, chats } = fixture;
        const { page, base, wait, tap } = await phone();

        await page.navigate(`${base}/s/${ordinary}`);
        await wait('document.querySelector(".title-open")?.disabled === false');
        await page.press("Ctrl+B");
        await tap(`${drawer} [role="tab"][aria-label="Sessions"]`);
        await tap(`${drawer} .session-row[data-id="${chats.latest}"] .session`);
        await wait(`location.pathname === "/s/${chats.latest}"`);
        await wait(
            `document.querySelector('[role="tab"][aria-label="Sessions"]')?.ariaSelected === "true"`,
        );
    },
);

async function skillActivity(page: BrowserPage, wait: Phone["wait"], tap: Phone["tap"]) {
    const read = `[data-part="tool-call"][data-status="done"]`;
    const error = `[data-part="tool-call"][data-status="error"]`;

    await wait(
        `document.querySelector('.preloaded-skill summary')?.textContent.includes('Loaded skill: actual-skill')`,
    );
    await tap(".preloaded-skill summary");
    await wait(
        `document.querySelector('.preloaded-skill pre')?.textContent.includes('"filePath"')`,
    );
    await wait(`document.querySelector('${read}')?.textContent.includes('Readable purpose.')`);
    await wait(
        `document.querySelector('${error}')?.textContent.includes('missing') && document.querySelector('.activity-failed')?.textContent === '1 failed'`,
    );
    await tap(`${read} [data-part="step-head"]`);
    const trace = JSON.parse(
        await page.evaluate(
            `return JSON.stringify(Array.from(document.querySelectorAll('${read} [data-part="step-detail"] pre')).map(el => el.textContent));`,
        ),
    );

    assert.deepEqual(JSON.parse(trace[0]), { path: skillFile, offset: 1, limit: 8 });
    assert.ok(trace[1].startsWith(skillSource.trimEnd()), trace[1]);
}

test(
    "mobile skills editor saves the agent file and the transcript shows real preload and read details",
    { skip: chromium },
    async () => {
        const { app } = fixture;
        const { id } = await fileBot();
        const { page, base, wait, tap } = await phone();

        await page.navigate(`${base}/s/${id}`);
        await wait(
            `document.querySelector('.preloaded-skill summary')?.textContent.includes('preload pending')`,
        );
        await page.evaluate(
            `(await import('/sessions/stream/store.js')).openSheet({ type: 'bot', id: ${id} });`,
        );
        await tap("#bot-tab-skills");
        await wait(
            `document.querySelector('.skill-feedback')?.textContent.includes('1 / 10 skills')`,
        );
        await tap('.skill-form [role="radiogroup"] button:nth-child(2)');
        await wait(`Boolean(document.querySelector('.bot-skill-add input'))`);
        await page.evaluate(`document.querySelector('.bot-skill-add input').focus();`);
        await page.type(undefined, "actual-skill, offline-only");
        await tap(".bot-skill-add button");
        await page.evaluate(`
            const preloadSet = document.querySelector('.skill-form fieldset.chip-set:last-of-type');
            const customToggle = [...preloadSet.querySelectorAll('.chip-set-cat-toggle')]
                .find((btn) => btn.querySelector('.chip-set-cat-name')?.textContent === 'Custom');
            if (customToggle && customToggle.getAttribute('aria-expanded') === 'false') {
                customToggle.click();
            }
        `);
        await tap('.skill-form fieldset.chip-set:last-of-type .chip.pick[data-key="offline-only"]');
        await wait(
            `document.querySelector('.skill-feedback')?.textContent.includes('offline-only: Skill not found in catalogue')`,
        );
        await tap(".bot-sheet-footer button.primary");
        await wait(`document.body.textContent.includes('Saved. Tap to apply file')`);
        await wait(`document.querySelector('.bot-sheet') === null`);
        const saved = await app.bots.skillSettings(fx.owner(app), id);

        assert.deepEqual(saved.skills, ["actual-skill", "offline-only"]);
        assert.deepEqual(saved.preloadSkills, ["actual-skill", "offline-only"]);
        await fx.say(app, id, "Read skill fixtures");
        await skillActivity(page, wait, tap);
    },
);

async function exerciseWorkPicker(
    { page, wait, tap }: Pick<Phone, "page" | "wait" | "tap">,
    sheet: string,
    more: string,
) {
    await tap(more);
    await wait(
        `document.querySelectorAll('${sheet} .profile-chat').length === 8 && !document.querySelector('${sheet}')?.textContent.includes('Internal work') && history.state?.pocket?.layers === 2`,
    );
    await page.evaluate(`
        const dialog = document.querySelector(${JSON.stringify(sheet)});
        await Promise.all(dialog.getAnimations()
            .filter((a) => a.effect?.getComputedTiming().endTime !== Infinity)
            .map((a) => a.finished.catch(() => {})));
    `);
    await tap(`${sheet} button[title="Include internal delegation sessions"]`);
    await wait(
        `document.querySelectorAll('${sheet} .profile-chat').length === 9 && document.querySelector('${sheet}')?.textContent.includes('Internal work')`,
    );
    await page.type({ selector: `${sheet} input[type="search"]` }, "internal");
    await wait(
        `JSON.stringify([...document.querySelectorAll('${sheet} .profile-chat-title')].map(row => row.textContent)) === '["Internal work"]'`,
    );
    await page.evaluate("history.back()");
    await wait(`!document.querySelector('${sheet}') && document.activeElement.matches('${more}')`);
}

test(
    "desktop Bots rows share the session bar: Open to the side and drag",
    { skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false },
    async () => {
        const { chats } = fixture;
        const { page, base, wait, tap } = await phone();

        await page.setViewport(VIEWPORTS.desktop);
        await page.navigate(`${base}/s/${chats.latest}`);
        await tap('.sidebar [role="tab"][aria-label="Bots"]');
        await wait(
            `[...document.querySelectorAll('.sidebar [aria-label="Work recent and running sessions"] .sidebar-chat-row')].some((row) => row.getAttribute("draggable") === "true" && row.querySelector('button[aria-label="Open to the side"]'))`,
        );
        await page.evaluate(`
            const {store} = await import("/sessions/stream/store.js");
            const anchor = store.state.sessions.find(s => s.bot?.name === "Work");
            const worker = {busy:true, updatedAt:Date.now(), worksFor:anchor.bot};
            const sessions = store.state.sessions.map(row => row.id === ${chats.delegated}
                ? {...row, delegatedFrom: {id:${fixture.mainBotSession}}} : row);
            store.set(s => ({sessions: [...sessions,
                {...worker, id:998001, title:"Nested worker", linkedFrom:{id:${chats.latest}}},
                {...worker, id:998002, title:"Private branch", linkedFrom:{id:${chats.delegated}}},
            ], sessionsRevision:s.sessionsRevision+1}));
        `);
        const list = `document.querySelector('.sidebar [aria-label="Work recent and running sessions"]')`;

        await wait(`${list}.textContent.includes("Nested worker")`);
        assert.equal(
            await page.evaluate(`return ${list}.textContent.includes("Private branch")`),
            "false",
        );
    },
);

test(
    "phone Bots show 5 live recents, inline Show all, older runs, remember 3, and keep More and Back scoped",
    {
        skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
    },
    async () => {
        const { app, user, chats, rename } = fixture;
        const { older, extra, latest, second, third, fourth, fifth } = chats;
        const { page, base, wait, tap } = await phone();
        const drawer = '[data-part="drawer"]:not([data-state="closing"])';

        // The sheet and the drawer leave with their motion: what Back and the focus must come out of.
        await setMotion(page, true);
        const bots = `${drawer} [role="tab"][aria-label="Bots"]`;
        const list = (name: string) =>
            `${drawer} [aria-label="${name} recent and running sessions"]`;
        const more = (name: string) => `${drawer} button[aria-label="${name} sessions"]`;

        // After a reload with two runs held busy, the open chat can take past 10 s to load when the check runs
        // several test files at once.
        const openDrawer = async () => {
            await wait('document.querySelector(".title-open")?.disabled === false', 30_000);
            await page.press("Ctrl+B");
        };

        const sheet = '[data-sheet="profile-sessions"]:not([data-state="closing"])';
        const titles = (name: string, expected: string[]) =>
            wait(
                `JSON.stringify([...document.querySelectorAll('${list(name)} .profile-chat-title')].map(row => row.textContent)) === ${JSON.stringify(JSON.stringify(expected))}`,
            );

        await page.navigate(`${base}/s/${older}`);
        await openDrawer();
        await wait(
            `Array.from(document.querySelectorAll('${drawer} button.session')).some(row => row.textContent.includes('Older open'))`,
        );
        await tap(bots);
        // The currently open older chat lingers visibly under its bot past the 5 recent slots.
        await titles("Work", ["Latest", "Second", "Third", "Fourth", "Fifth", "Older open"]);
        await wait(
            `document.querySelector('${drawer} .bot-show-all')?.textContent === 'Show more'`,
        );
        await tap(`${drawer} .bot-show-all`);
        await titles("Work", [
            "Latest",
            "Second",
            "Third",
            "Fourth",
            "Fifth",
            "Older run",
            "Older open",
        ]);
        await wait(
            `document.querySelector('${drawer} .bot-show-all')?.textContent === 'Show fewer' && document.querySelector('${drawer} .bot-show-sheet') === null`,
        );
        await tap(`${drawer} .bot-show-all`);
        await titles("Work", ["Latest", "Second", "Third", "Fourth", "Fifth", "Older open"]);
        await wait(`document.querySelector('${list("Om")}') === null`);
        await wait(`document.querySelectorAll('${more("Om")}, ${more("Work")}').length === 2`);
        await tap(more("Om"));
        await wait(
            `document.querySelector('${sheet}')?.textContent.includes('Om sessions') === true && history.state?.pocket?.layers === 2`,
        );
        await page.evaluate("history.back()");
        await wait(`document.activeElement.matches('${more("Om")}')`);

        for (const id of [extra, latest]) {
            await app.commands.submit(id, user, {
                text: "hold this run",
                requestId: crypto.randomUUID(),
            });
        }

        await fx.until(() => app.isBusy(extra) && app.isBusy(latest), "both direct runs");
        await rename(fifth, "Fifth");
        await rename(fourth, "Fourth");
        await rename(third, "Third");
        await rename(second, "Second");
        await rename(latest, "Latest");
        await titles("Work", [
            "Latest",
            "Second",
            "Third",
            "Fourth",
            "Fifth",
            "Older run",
            "Older open",
        ]);

        await page.press("Ctrl+,");
        await tap('button[data-page="chats"]');
        await tap('[aria-label="Recent chats per bot"] button:nth-child(2)');
        await tap(".settings-savebar .button.primary");
        await wait("document.querySelector('.settings-savebar')?.dataset.state === 'saved'");
        // Close Settings first: a reload with layers open can land on the list (Chrome's history across a reload,
        // FORK.md), and this checks only that the choice outlives the reload.
        await page.press("Escape");
        await wait("history.state?.pocket?.layers === 0");
        await page.reload();
        await openDrawer();
        await tap(bots);
        await titles("Work", ["Latest", "Second", "Third", "Older run", "Older open"]);
        hold.resolve();
        // Finished unseen runs + open lingering chat stay visible past the recent cap and peek past bot collapse.
        await wait(`!document.querySelector('${list("Work")} .is-working-sheen')`);
        await titles("Work", ["Latest", "Second", "Third", "Older run", "Older open"]);

        await tap(`${drawer} button[aria-label="Collapse Work sessions"]`);
        await titles("Work", ["Latest", "Older run", "Older open"]);
        await tap(`${drawer} button[aria-label="Expand Work sessions"]`);
        await titles("Work", ["Latest", "Second", "Third", "Older run", "Older open"]);

        await exerciseWorkPicker({ page, wait, tap }, sheet, more("Work"));
        await tap(`${list("Work")} li:first-child button`);
        await wait(`location.pathname === '/s/${latest}'`);
        // A session opened from its bot's list keeps the Bots list in sight.
        await openDrawer();
        await wait(`document.querySelector('${bots}')?.getAttribute('aria-selected') === 'true'`);
    },
);

test(
    "unified sidebar: Hero Om, filter-independent Pinned strip, mixed folders, and single-column direct group opening",
    { skip: chromium },
    async () => {
        const { app, user, ordinary, bot } = fixture;
        const helper = await app.bots.create(user, {
            name: "Helper",
            kind: "host",
            folder: fx.work,
        });
        const group = await app.groups.create(user, {
            name: "Ops Room",
            members: [bot.id, helper.bot.id],
        });
        const ui = await phone();
        const { page, base, wait, tap, connection } = ui;

        await page.setViewport(VIEWPORTS.desktop);
        await page.navigate(`${base}/s/${ordinary}`);
        await tap('.sidebar [role="tab"][aria-label="Bots"]');

        // Hero Om card sits first and unified sidebar lists the created group directly.
        await wait(
            `Boolean(document.querySelector('.sidebar [data-part="sidebar-hero-om"] .bot-main'))`,
        );
        await wait(`Boolean(document.querySelector('.sidebar [data-group-id="${group.id}"]'))`);

        // Pin both Work bot and Ops Room group; verify Pinned strip stays visible across All/Bots/Groups filters.
        await tap('.sidebar button[aria-label="Pin Work"]');
        await tap('.sidebar button[aria-label="Pin Ops Room"]');
        await wait(
            `JSON.stringify([...document.querySelectorAll('.sidebar [data-part="sidebar-pinned"] .sb-pin-name')].map(el => el.textContent)) === '["Work","Ops Room"]'`,
        );

        await tap('.sidebar [data-part="sidebar-filters"] button[data-filter="groups"]');
        await wait(
            `JSON.stringify([...document.querySelectorAll('.sidebar [data-part="sidebar-pinned"] .sb-pin-name')].map(el => el.textContent)) === '["Work","Ops Room"]'`,
        );
        await wait(
            `Boolean(document.querySelector('.sidebar [data-part="sidebar-hero-om"] .bot-main')) && document.querySelectorAll('.sidebar [data-group-id="${group.id}"]').length === 1`,
        );
        await tap('.sidebar [data-part="sidebar-filters"] button[data-filter="all"]');

        // Create a mixed folder containing both Work (bot) and Ops Room (group) and toggle its separator.
        await tap('.sidebar button[aria-label="New folder"]');
        await page.type({ selector: ".sidebar .sb-folder-input" }, "Core");
        await tap('.sidebar .sb-folder-form button[type="submit"]');
        await wait(
            `Boolean(document.querySelector('.sidebar .sb-folder-block[data-folder-id="folder-core"]'))`,
        );

        await tap('.sidebar button[aria-label="Move Work to folder"]');
        await page.evaluate(`
            [...document.querySelectorAll('.sidebar .sb-folder-menu [role="menuitemradio"]')]
                .find((el) => el.textContent.includes('Core'))
                .click();
        `);
        await tap('.sidebar button[aria-label="Move Ops Room to folder"]');
        await page.evaluate(`
            [...document.querySelectorAll('.sidebar .sb-folder-menu [role="menuitemradio"]')]
                .find((el) => el.textContent.includes('Core'))
                .click();
        `);
        await wait(
            `document.querySelector('.sidebar .sb-folder-block[data-folder-id="folder-core"] .sb-folder-count')?.textContent === '2'`,
        );

        await tap('.sidebar button[aria-label="Core options"]');
        await page.evaluate(`
            [...document.querySelectorAll('.sidebar .sb-folder-block[data-folder-id="folder-core"] [role="menuitem"]')]
                .find((el) => el.textContent.includes('Add separator below'))
                .click();
        `);
        await wait(`Boolean(document.querySelector('.sidebar [data-part="sidebar-separator"]'))`);

        // Clicking the group directly in the unified sidebar opens it single-column with NO 2nd middle column.
        await tap(`.sidebar [data-group-id="${group.id}"] .sb-group-row`);
        await wait(
            `document.querySelector('.group-thread-head strong')?.textContent === 'Ops Room'`,
        );
        await wait(`document.querySelector('.groups-list-col') === null`);
        await wait(
            `document.querySelector('.groups-split')?.classList.contains('single') === true`,
        );

        // Verify in-flow `.bot-profile` / `.bot-actions-hover` + `.bot-collapse` across Flexoki Light & Violet Dark:
        // zero absolute overlay, zero overlap between `.bot-row` and `.bot-actions`, chevron always at right edge.
        for (const [theme, mode] of [
            ["flexoki-light", "light"],
            ["violet", "dark"],
        ] as const) {
            await page.evaluate(`
                (async () => {
                    const { setPrefs } = await import("/appearance/theme.js");

                    setPrefs({ theme: ${JSON.stringify(theme)} });
                })();
            `);
            await wait(`document.documentElement.dataset.mode === ${JSON.stringify(mode)}`);

            await wait(`(() => {
                const profile = document.querySelector('.sidebar button[aria-label="New chat with Work"]')?.closest('.bot-profile');
                const row = profile?.querySelector('.bot-row');
                const actions = profile?.querySelector('.bot-actions');
                const hoverTray = actions?.querySelector('.bot-actions-hover');
                const collapse = actions?.querySelector('.bot-collapse');
                const buttons = ['Pin Work', 'Unpin Work', 'Move Work to folder', 'Retire Work', 'Work sessions']
                    .map((label) => hoverTray?.querySelector(\`button[aria-label="\${label}"]\`))
                    .filter(Boolean);

                if (!row || !actions || !hoverTray || !collapse || buttons.length !== 4) {
                    return false;
                }

                const rowRect = row.getBoundingClientRect();
                const actionsRect = actions.getBoundingClientRect();
                const trayRect = hoverTray.getBoundingClientRect();
                const collapseRect = collapse.getBoundingClientRect();

                return (
                    getComputedStyle(actions).position === 'static' &&
                    rowRect.right <= actionsRect.left + 1 &&
                    trayRect.right <= collapseRect.left + 1 &&
                    buttons.every((btn) => {
                        const rect = btn.getBoundingClientRect();

                        return getComputedStyle(btn).opacity === '1' && rect.width > 0 && rect.height > 0;
                    })
                );
            })()`);
        }

        const cssChecks = JSON.parse(
            await page.evaluate(`
                const css = await fetch('/style.css').then((r) => r.text());
                const inFlowHover =
                    css.includes('@media (hover: hover) and (pointer: fine)') &&
                    css.includes('.bots:not(.reordering) .bot-profile .bot-actions-hover') &&
                    css.includes('display: none;') &&
                    !css.includes('.bots:not(.reordering) .bot-profile .bot-actions {');
                const flyoutPolish =
                    css.includes('left: -22px;') &&
                    css.includes('transform-origin: left top;') &&
                    css.includes('transform-origin: right top;');

                return JSON.stringify({ inFlowHover, flyoutPolish });
            `),
        );

        assert.deepEqual(cssChecks, { inFlowHover: true, flyoutPolish: true });

        // Verify monotonic sidebar avatar & typography scale: Om (52px / 15.5px) > Pinned (42px) > Normal bot (36px / 14.5px).
        const sidebarScale = JSON.parse(
            await page.evaluate(`
                const faceSize = (el) => Math.round(el.getBoundingClientRect().width);
                const omFace = document.querySelector('.sidebar .bot-main .nadi-face, .sidebar .bot-main canvas, .sidebar .bot-main svg');
                const pinBotFace = document.querySelector('.sidebar [data-part="sidebar-pinned"] .sb-pin-tile[title="Work"] .sb-pin-avatar > *');
                const normalBotFace = document.querySelector('.sidebar button[aria-label="New chat with Helper"] > :first-child');
                const omFont = parseFloat(getComputedStyle(document.querySelector('.sidebar .bot-main .bot-name')).fontSize);
                const botFont = parseFloat(getComputedStyle(document.querySelector('.sidebar button[aria-label="New chat with Helper"] .bot-name')).fontSize);

                return JSON.stringify({
                    om: faceSize(omFace),
                    pin: faceSize(pinBotFace),
                    bot: faceSize(normalBotFace),
                    omFont,
                    botFont,
                });
            `),
        );

        assert.equal(sidebarScale.om, 52);
        assert.equal(sidebarScale.pin, 42);
        assert.equal(sidebarScale.bot, 36);
        assert.equal(sidebarScale.omFont, 15.5);
        assert.equal(sidebarScale.botFont, 14.5);

        // Add 5 more sessions to Work (total 12 > 10) to verify Show more caps at 10 + opens All 12 sessions… sheet.
        const workAnchor = app.bots
            .list()
            .find(({ bot: each }) => each.id === bot.id)!.conversationId;

        for (let idx = 1; idx <= 5; idx += 1) {
            const { id } = await startProfileSession(app, user, workAnchor, crypto.randomUUID());

            await app.commands.updateSession(id, user, { title: `Overflow ${idx}` });
        }

        await wait(`document.querySelector('.sidebar .bot-show-all')?.textContent === 'Show more'`);
        await tap(".sidebar .bot-show-all");
        await wait(
            `document.querySelectorAll('.sidebar [aria-label="Work recent and running sessions"] li').length === 10`,
        );
        await wait(
            `document.querySelector('.sidebar .bot-show-all')?.textContent === 'Show fewer' && document.querySelector('.sidebar .bot-show-sheet')?.textContent === 'All 12 sessions…'`,
        );
        await tap(".sidebar .bot-show-sheet");
        // Groups are routes now. Back must pop the sheet entry, not leave the Group before that entry exists.
        await wait(
            `Boolean(document.querySelector('[data-sheet="profile-sessions"]:not([data-state="closing"])')) && history.state?.pocket?.layers === 1`,
        );
        await page.evaluate("history.back()");
        await wait(`!document.querySelector('[data-sheet="profile-sessions"]')`);
        assert.equal(await page.evaluate("location.search"), `?group=${group.id}`);
        await tap(".sidebar .bot-show-all");

        // Mixed Reorder: folders stay visible in Reorder mode, and a loose bot (`Helper`) can drag above `Core` folder.
        await tap('.sidebar [aria-label="Reorder bots"]');
        await wait(
            `Boolean(document.querySelector('.sidebar ${dragHandle("Core")}')) && Boolean(document.querySelector('.sidebar ${dragHandle("Helper")}'))`,
        );
        await dragBot(ui, "Helper", "Core", false);
        await tap('.sidebar [aria-label="Reorder bots"]');
        await wait(`(() => {
            const items = [...document.querySelectorAll('.sidebar .bot-items > .bot-entry:not(.bot-entry-main), .sidebar .bot-items > .sb-folder-block')];
            const labels = items.map((el) => el.dataset.folderId ?? el.querySelector('.bot-name')?.textContent);

            return labels.indexOf('Helper') === 0 && labels.indexOf('folder-core') > 0;
        })()`);

        // Fold sidebar (`3.9` collapsed rail: r4-folder-pills + f3-compact-pill-popover).
        await page.press("Ctrl+B");
        await wait(`document.documentElement.dataset.rail === 'on'`);
        await wait(`Boolean(document.querySelector('.sidebar [data-part="rail-pinned"]'))`);

        // No standalone bottom Groups button and no numbered ordinary sessions in the collapsed rail.
        assert.equal(
            JSON.parse(
                await page.evaluate(
                    `return JSON.stringify(document.querySelector('.sidebar button[data-rail="groups"]') === null)`,
                ),
            ),
            true,
        );
        assert.equal(
            JSON.parse(
                await page.evaluate(
                    `return JSON.stringify([...document.querySelectorAll('.sidebar .rail-items .ws')].every((el) => el.dataset.part === 'rail-bot' || el.dataset.part === 'rail-group'))`,
                ),
            ),
            true,
        );

        // Structure & mixed topOrder: Om at top, Pinned well (Work + Ops Room), then Helper BEFORE Folder pill COR.
        const railSummary = JSON.parse(
            await page.evaluate(`
                const faceSize = (el) => Math.round(el.getBoundingClientRect().width);
                const topEls = [...document.querySelectorAll('.sidebar .rail-items > [data-part="rail-bot"]:not(.rail-main-bot), .sidebar .rail-items > [data-part="rail-folder"]')];

                return JSON.stringify({
                    pinnedBots: [...document.querySelectorAll('.sidebar [data-part="rail-pinned"] [data-part="rail-bot"]')].map((el) => el.title),
                    pinnedGroups: [...document.querySelectorAll('.sidebar [data-part="rail-pinned"] [data-part="rail-group"]')].map((el) => el.title),
                    folderAbbrs: [...document.querySelectorAll('.sidebar [data-part="rail-folder"] .rail-folder-lbl')].map((el) => el.textContent),
                    allRailBots: [...document.querySelectorAll('.sidebar [data-part="rail-bot"]')].map((el) => el.title),
                    topOrder: topEls.map((el) => el.dataset.folderId ?? el.title),
                    omSize: faceSize(document.querySelector('.sidebar .rail-main-bot > :first-child')),
                    pinSize: faceSize(document.querySelector('.sidebar .rail-pin-bot > :first-child')),
                    botSize: faceSize(document.querySelector('.sidebar .rail-items > [data-part="rail-bot"]:not(.rail-main-bot) > :first-child')),
                });
            `),
        );

        assert.deepEqual(railSummary.pinnedBots, ["Work"]);
        assert.deepEqual(railSummary.pinnedGroups, ["Ops Room"]);
        assert.deepEqual(railSummary.folderAbbrs, ["COR"]);
        assert.equal(railSummary.allRailBots[0], "Om");
        assert.equal(railSummary.allRailBots.filter((title: string) => title === "Work").length, 1);
        assert.equal(railSummary.topOrder[0], "Helper");
        assert.ok(
            railSummary.topOrder.indexOf("folder-core") > railSummary.topOrder.indexOf("Helper"),
            `expected Helper before folder-core in ${JSON.stringify(railSummary.topOrder)}`,
        );
        assert.equal(railSummary.omSize, 48);
        assert.equal(railSummary.pinSize, 44);
        assert.equal(railSummary.botSize, 38);

        // Hovering the folder pill opens the compact 204px single-line flyout; keyboard ArrowRight focuses first item;
        // Escape closes it & restores focus to trigger; resize closes an open flyout.
        const { sessionId } = await connection.send("Target.attachToTarget", {
            targetId: page.targetId,
            flatten: true,
        });
        const cdp = String(sessionId);
        const folderPos = await page.locate({
            selector: '.sidebar [data-part="rail-folder"][data-folder-id="folder-core"]',
        });

        await connection.send(
            "Input.dispatchMouseEvent",
            { type: "mouseMoved", x: folderPos.x, y: folderPos.y },
            cdp,
        );
        await wait(
            `Boolean(document.querySelector('[data-part="rail-folder-flyout"][data-folder-id="folder-core"]'))`,
        );

        const flyoutInfo = JSON.parse(
            await page.evaluate(`
                const pop = document.querySelector('[data-part="rail-folder-flyout"][data-folder-id="folder-core"]');

                return JSON.stringify({
                    width: pop.offsetWidth,
                    title: pop.querySelector('.rail-flyout-title')?.textContent,
                    count: pop.querySelector('.rail-flyout-count')?.textContent,
                    items: [...pop.querySelectorAll('[data-part="rail-flyout-item"] .rail-flyout-name')].map((el) => el.textContent),
                });
            `),
        );

        assert.equal(flyoutInfo.width, 204);
        assert.equal(flyoutInfo.title, "Core");
        assert.equal(flyoutInfo.count, "2");
        assert.deepEqual(flyoutInfo.items, ["Work", "Ops Room"]);

        await page.press("Escape");
        await wait(`!document.querySelector('[data-part="rail-folder-flyout"]')`);

        // Keyboard open moves focus to first item, and Escape restores focus to the folder trigger.
        await page.evaluate(
            `document.querySelector('.sidebar [data-part="rail-folder"][data-folder-id="folder-core"]').focus();`,
        );
        await page.press("ArrowRight");
        await wait(
            `document.activeElement?.matches('[data-part="rail-folder-flyout"] [data-part="rail-flyout-item"]')`,
        );
        await page.press("Escape");
        await wait(
            `!document.querySelector('[data-part="rail-folder-flyout"]') && document.activeElement?.matches('.sidebar [data-part="rail-folder"][data-folder-id="folder-core"]')`,
        );

        // Resize closes an open flyout cleanly.
        await tap('.sidebar [data-part="rail-folder"][data-folder-id="folder-core"]');
        await wait(
            `Boolean(document.querySelector('[data-part="rail-folder-flyout"][data-folder-id="folder-core"]'))`,
        );
        await page.evaluate(`window.dispatchEvent(new Event('resize'));`);
        await wait(`!document.querySelector('[data-part="rail-folder-flyout"]')`);

        await tap('.sidebar [data-part="rail-folder"][data-folder-id="folder-core"]');
        await wait(
            `Boolean(document.querySelector('[data-part="rail-folder-flyout"][data-folder-id="folder-core"]'))`,
        );
        await page.evaluate(`
            [...document.querySelectorAll('[data-part="rail-folder-flyout"] [data-part="rail-flyout-item"]')]
                .find((el) => el.textContent.includes('Work'))
                .click();
        `);
        await wait(`!document.querySelector('[data-part="rail-folder-flyout"]')`);
        await wait(`location.pathname.startsWith('/s/draft/')`);

        // Unfold back before mobile viewport check.
        await page.press("Ctrl+B");
        await wait(`document.documentElement.dataset.rail === 'off'`);

        // Verify 390px mobile unified sidebar has zero horizontal page/list overflow with Pinned + Filters + Folder.
        await page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
        await page.navigate(`${base}/`);
        await tap('.home-list [role="tab"][aria-label="Bots"]');
        await wait(`Boolean(document.querySelector('.home-list [data-part="sidebar-pinned"]'))`);
        await wait(
            `document.documentElement.scrollWidth <= 390 && (list => list.scrollWidth <= list.clientWidth)(document.querySelector('.home-list .bot-items'))`,
        );
    },
);

test(
    "Delegation keeps unmatched chips and saves with a file-backed bot's new name in one Save",
    { skip: chromium },
    async (t) => {
        const { app, user, ordinary } = fixture;
        const agents = join(fx.home, ".agents", "agents");
        const path = join(agents, "rename-sender.md");

        mkdirSync(agents, { recursive: true });
        writeFileSync(
            path,
            `---\nname: Sender\nnadiFolder: ${fx.work}\ndelegates: [Missing bot]\n---\n`,
        );
        t.after(() => rmSync(path, { force: true }));
        await app.bots.resyncAgentFiles();
        const { conversationId: id, bot } = app.bots.list().find(({ bot }) => bot.file === path)!;
        const worker = await app.bots.create(user, {
            name: "Scout",
            kind: "host",
            folder: fx.work,
        });

        const { page, base, tap, wait } = await phone();

        await page.navigate(`${base}/s/${ordinary}`);
        await openBotSheetOnceListed(page, Number(id));
        const name = `.bot-sheet input[aria-label="Name"]`;

        await wait(`document.querySelector('${name}')?.readOnly === false`);
        await page.evaluate(`{
            const field = document.querySelector('${name}');
            field.value = 'Renamed sender';
            field.dispatchEvent(new Event('input', { bubbles: true }));
        }`);
        await tap("#bot-tab-delegation");
        await wait(
            'Boolean(document.querySelector(".bot-recipient-chips .warn[aria-pressed=true]"))',
        );
        await wait(
            'document.querySelector(".bot-delegation-senders li")?.textContent.trim() === "Om"',
        );
        await page.click({ label: "Scout" });
        await page.evaluate("window.confirm = () => false");
        await tap(".bot-sheet .sheet-actions button:not(.primary)");
        assert.deepEqual((await app.toolPolicies.view(user, id)).delegation.recipients, [
            "missing bot",
        ]);
        assert.equal(app.sessionMeta(id)?.bot?.name, "Sender");
        await page.evaluate("window.confirm = () => true");
        await tap(".bot-sheet .sheet-actions .primary");
        await wait('!document.querySelector(".bot-sheet")');
        assert.equal(app.sessionMeta(id)?.bot?.name, "Renamed sender");
        assert.deepEqual((await app.toolPolicies.view(user, id)).delegation.recipients, [
            "missing bot",
            "scout",
        ]);
        assert.ok(
            (await app.toolPolicies.view(user, worker.id)).delegation.incoming.includes(bot.id),
        );
    },
);
