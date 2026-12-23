import {
    type App,
    cleanUp,
    context,
    lastText,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { after, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../../../src/server/browser.ts";
import { Chromium } from "../../../src/server/browser/cdp.ts";
import { findBrowser } from "../../../src/server/browser/discovery.ts";
import type { BrowserPage } from "../../../src/server/browser/page.ts";
import { VIEWPORTS } from "../../../src/server/browser/viewport.ts";
import { createHandler } from "../../../src/server/http.ts";
import { SessionsDoc } from "../../../src/server/storage/docs.ts";

const launch = 'button[title="New chat with Work"]';
const scoutLaunch = 'button[title="New chat with Scout"]';
const editor = "#first-bot-message";
const send = '[data-part="profile-draft"] button:enabled';
const recents = 'button[aria-label="Work sessions"]';
const dialog = '[data-sheet="profile-sessions"]:not([data-state="closing"])';
const titles = `${dialog} .profile-chat-title`;

after(cleanUp);

type DraftNode = {
    type: string | ((props: object) => DraftNode);
    props: { [name: string]: unknown };
    children: DraftNode[];
};

function renderDraftChild(node: DraftNode): DraftNode {
    assert.equal(typeof node.type, "function");

    return (node.type as (props: object) => DraftNode)(node.props);
}

function mountedDraftControls(nodes: DraftNode[]) {
    const footer = renderDraftChild(nodes.at(-1)!);
    const form = footer.children.find(({ type }) => type === "form")!;
    const message = form.children.find(
        ({ type }) => typeof type === "function" && type.name === "DraftMessageBox",
    )!;
    const field = renderDraftChild(message);
    const controls = form.children.find(({ type }) => type === "div")!;
    const submitButton = renderDraftChild(controls.children[0]!);

    assert.equal(field.type, "textarea");
    assert.equal(submitButton.type, "button");
    assert.equal(submitButton.props.type, "submit");

    return {
        editable: field.props.readOnly === false,
        disabled: submitButton.props.disabled === true,
        input: field.props.onInput as (event: { currentTarget: { value: string } }) => void,
        submit: form.props.onSubmit as (event: { preventDefault(): void }) => void,
    };
}

const DRAFT_STUBS: Record<string, string> = {
    "preact/hooks": `
        export const useState = (initial) => [typeof initial === 'function' ? initial() : initial, () => {}];
        export const useEffect = () => {};
        export const useRef = (initial) => ({ current: initial });
    `,
    "../../bots/avatar.js": `export const folderColor = () => '#888';`,
    "../../bots/bot-workspace.js": `export const BotWorkspacePortada = () => null;`,
    "../../faces/bot-flight.js": `export const launchBotFlight = (from, id, go) => go();`,
    "../../faces/face.js": `export const Face = () => null; export const faceOf = (p) => p ?? {};`,
    "../../onboarding/onboarding.js": `export const OnboardingReminder = () => null;`,
    "../../onboarding/reminder.js": `export const OnboardingReminder = () => null;`,
    "./voice.js": `
        export const useDictation = () => ({ listening: false, toggle() {}, stop() {} });
        export const DictationControls = () => null; export const join = () => ({});
        export const VoiceStrip = () => null;
    `,
    "../stream/store.js": `
        export const records = new Map();
        export const store = { state: {me: {id: 'owner'}, sessions: [{id: 4, bot: {name: 'Work'}}], sessionsLoaded: true, server: {profileFirstSubmit: true}}, set() {} };
        export const storedJSON = (key) => records.get(key) ?? null;
        export const storeJSON = (key, value) => { records.set(key, value); return true; };
        export const canKeepProfileDraft = () => true;
        export const navigations = [];
        export const navigate = (id) => navigations.push(id);
        export const uid = () => 'new-attempt';
        export const actions = { submitFirstBotMessage() { actions.posts++; }, posts: 0 };
        export const api = () => Promise.resolve(null);
        export const drafts = new Map();
        export const putProfileHandoff = () => {};
        export const notify = () => {};
        export const openSheet = () => {};
    `,
    "../list/sessions.js": `export const toSessions = () => {};`,
    "../../models/model-picker.js": `
        export const adjustedThinking = () => 'off';
        export const ModelChip = () => null;
        export const modelKey = () => null;
    `,
    "./commands.js": `export const draftSelectionCommand = () => null;`,
    "../settings/shelf.js": `export const BotShelfButton = () => null;`,
    "../../shell/ui.js": `
        import htm from ${JSON.stringify(import.meta.resolve("htm"))};
        export const html = htm.bind((type, props, ...children) => ({type, props, children}));
        export const Icon = () => null;
        export const composing = () => false;
        export const modelLabel = () => 'No model';
        export const shortModelName = (name) => name;
        export const shortPath = (path) => path ?? '';
        export const Spinner = () => null;
    `,
};

async function draftControls() {
    const stubUrl = (key: string) =>
        `data:text/javascript,${encodeURIComponent(DRAFT_STUBS[key]!)}`;
    const hooks = registerHooks({
        resolve(specifier, context, next) {
            if (
                context.parentURL?.endsWith("/web/sessions/composer/profile-draft.js") &&
                Object.hasOwn(DRAFT_STUBS, specifier)
            ) {
                return { url: stubUrl(specifier), shortCircuit: true };
            }

            return next(specifier, context);
        },
    });

    try {
        const { ProfileDraft } = await import(
            new URL("../../../web/sessions/composer/profile-draft.js", import.meta.url).href
        );
        const { store, records, actions, navigations } = await import(
            stubUrl("../stream/store.js")
        );

        const mount = () => {
            const view = { anchor: 4 };

            store.state.profileDraft = view;

            return mountedDraftControls(ProfileDraft({ view }) as DraftNode[]);
        };

        return { store, records, actions, navigations, mount };
    } finally {
        hooks.deregister();
    }
}

test("first-draft storage and capability guards", async (t) => {
    const { store, records, actions, navigations, mount } = await draftControls();
    const key = "pocket.draft.profile.owner.4";
    const pending = { attempt: "other-tab", text: "Original first message", status: "pending" };

    t.beforeEach(() => {
        actions.posts = 0;
        navigations.length = 0;
    });

    await t.test("stale input cannot erase a shared attempt or receipt", () => {
        records.set(key, { text: pending.text });
        const stale = mount();

        for (const saved of [pending, { conversationId: 5 }]) {
            records.set(key, saved);
            stale.input({ currentTarget: { value: "" } });
            assert.deepEqual(
                records.get(key),
                saved,
                "an edit before any storage event must not clear the shared record",
            );
        }
    });

    await t.test("a still-rendered Retry cannot recreate a draft after a peer opened it", () => {
        records.set(key, pending);
        const retry = mount();

        assert.equal(retry.editable, false);
        assert.equal(retry.disabled, false);
        records.set(key, { conversationId: 5 });
        records.delete(key);
        retry.submit({ preventDefault() {} });
        assert.equal(records.has(key), false, "stale Retry must not recreate the cleared key");
        assert.equal(actions.posts, 0);
        assert.deepEqual(navigations, []);
    });

    await t.test("Retry requires the same pending attempt and text", () => {
        for (const current of [
            { ...pending, attempt: "replacement" },
            { ...pending, text: "Different text" },
            { ...pending, status: "rejected" },
            { conversationId: 5 },
        ]) {
            records.set(key, pending);
            const retry = mount();

            records.set(key, current);
            retry.submit({ preventDefault() {} });
            assert.deepEqual(records.get(key), current);
            assert.equal(actions.posts, 0);
            assert.deepEqual(navigations, []);
        }
    });

    await t.test("a still-rendered Send cannot use a peer's attempt or receipt", () => {
        for (const current of [pending, { conversationId: 5 }]) {
            records.set(key, { text: "Edited in this tab" });
            const send = mount();

            records.set(key, current);
            send.submit({ preventDefault() {} });
            assert.deepEqual(records.get(key), current);
            assert.equal(actions.posts, 0);
            assert.deepEqual(navigations, []);
        }
    });

    await t.test("an old hello cannot post or make an editable draft pending", () => {
        store.state.server = {};

        for (const saved of [{ text: "Keep this editable on an old server" }, pending]) {
            records.set(key, saved);
            const unsupported = mount();

            unsupported.submit({ preventDefault() {} });
            assert.equal(actions.posts, 0);
            assert.deepEqual(records.get(key), saved);
            assert.equal(unsupported.editable, saved !== pending);
            assert.equal(unsupported.disabled, true);
        }
    });
});

function controls(page: BrowserPage) {
    const read = async <T>(expr: string): Promise<T> =>
        JSON.parse(await page.evaluate(`return JSON.stringify(${expr});`));
    const wait = (expr: string) => until(() => read<boolean>(expr), expr);

    const tap = async (selector: string, twice = false) => {
        const find = `Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(button => button.checkVisibility({ visibilityProperty: true }) && !button.closest('[inert]'))`;

        await wait(`Boolean(${find})`);
        await page.evaluate(
            `const button = ${find}; button.focus(); button.click(); if (${twice}) button.click();`,
        );
    };

    const back = () => page.evaluate("history.back()");
    const path = (id?: ConversationId) => wait(`location.pathname === '${id ? `/s/${id}` : "/"}'`);
    const bots = () => tap('[role="tab"][aria-label="Bots"]');

    const expectRecent = async (expected: string[]) => {
        const found = `Array.from(document.querySelectorAll('${titles}'), row => row.textContent)`;

        await wait(`JSON.stringify(${found}) === ${JSON.stringify(JSON.stringify(expected))}`);
    };

    return { read, wait, tap, back, path, bots, expectRecent };
}

async function screenshots(page: BrowserPage, scene: string) {
    const dir = process.env.NADI_S2_SCREENSHOTS;

    if (!dir) {
        return;
    }

    for (const theme of ["noid", "noid-light"]) {
        await page.evaluate(
            `(await import('/appearance/theme.js')).setPrefs({ theme: '${theme}' });`,
        );
        await controls(page).wait(`document.documentElement.dataset.colors === '${theme}'`);
        const { data, width, height } = await page.screenshot();

        assert.deepEqual([width, height], [390, 844]);
        writeFileSync(join(dir, `${scene}-${theme}.jpg`), Buffer.from(data, "base64"));
    }
}

const draftPath = (id: ConversationId) => `/s/draft/${id}`;
const selectedWorkspace = join(work, "selected-workspace");
const conversations = (app: App) =>
    app.harness.commit((tx) => tx.scanConversations({}, 100), context);

async function expectNoAllocation(app: App, before: number) {
    assert.equal((await conversations(app)).items.length, before);
    assert.equal(
        (await app.harness.snapshot(SessionsDoc, context))?.pendingProfileSessions,
        undefined,
    );
}

async function typeDraft(page: BrowserPage, text: string) {
    await controls(page).wait(`document.querySelector('${editor}')?.readOnly === false`);
    await page.evaluate(`document.querySelector('${editor}').focus()`);
    await page.type(undefined, text);
}

async function draftRetry(page: BrowserPage, text: string) {
    const { wait } = controls(page);

    await wait(`document.querySelector('${send}')?.textContent.trim() === 'Retry'`);
    await wait(
        `document.querySelector('${editor}')?.readOnly === true && document.querySelector('${editor}').value === ${JSON.stringify(text)}`,
    );
}

async function breakFirstResponse(
    page: BrowserPage,
    anchor: ConversationId,
    where: "before" | "after" | "hold",
) {
    await page.evaluate(`
        window.firstBody = null;
        window.confirmedFirst = null;
        const real = window.fetch;
        window.fetch = async (url, init) => {
            if (url !== '/api/profile-sessions/${anchor}/submit') {
                return real(url, init);
            }
            window.firstBody = JSON.parse(init.body);
            if ('${where}' === 'before') {
                throw new TypeError('Connection lost before sending');
            }
            const response = await real(url, init);
            if (response.status === 200) {
                window.confirmedFirst = await response.clone().json();
            }
            if ('${where}' === 'after') {
                throw new TypeError('Connection lost after response');
            }
            await new Promise(resolve => { window.releaseFirst = resolve; });
            return response;
        };
    `);
}

async function switchDrafts(page: BrowserPage, work: ConversationId, scout: ConversationId) {
    const { tap, wait } = controls(page);

    await tap(launch);
    await wait(
        `location.pathname === '${draftPath(work)}' && !!document.querySelector('${editor}') && (history.state?.pocket?.layers ?? 0) === 0`,
    );
    await page.press("Ctrl+B");
    await wait("history.state?.pocket?.layers === 1");
    await tap(scoutLaunch);
    await wait(
        `location.pathname === '${draftPath(scout)}' && !!document.querySelector('${editor}') && (history.state?.pocket?.layers ?? 0) === 0`,
    );
}

async function loseFirstResponses(
    page: BrowserPage,
    app: App,
    anchor: ConversationId,
    text: string,
    before: number,
) {
    const { tap, read } = controls(page);

    await breakFirstResponse(page, anchor, "before");
    await tap(send, true);
    await draftRetry(page, text);
    const attempted = await read<{ attempt: string; text: string }>("window.firstBody");

    await expectNoAllocation(app, before);
    await page.reload();
    await draftRetry(page, text);
    await breakFirstResponse(page, anchor, "after");
    await tap(send);
    await draftRetry(page, text);
    await screenshots(page, "first-message-retry");
    assert.deepEqual(await read("window.firstBody"), attempted);
    const confirmed = await read<{ id: ConversationId; requestId: string; submissionId: number }>(
        "window.confirmedFirst",
    );

    assert.equal((await conversations(app)).items.length, before + 1);
    assert.equal(app.sessionMeta(confirmed.id)?.profileSession?.anchor, Number(anchor));
    assert.equal(app.cwdOf(confirmed.id), selectedWorkspace);
    const native = await app.harness.commit(
        (tx) => tx.submissionByRequest(confirmed.id, confirmed.requestId),
        context,
    );

    assert.equal(native?.id, confirmed.submissionId);

    return { attempted, confirmed };
}

async function recoverFirstChat(
    page: BrowserPage,
    app: App,
    anchor: ConversationId,
    scout: ConversationId,
    peer: BrowserPage,
    base: string,
) {
    const { tap, wait, read, back, path } = controls(page);
    const peerControls = controls(peer);
    const before = (await conversations(app)).items.length;

    await switchDrafts(page, anchor, scout);
    await back();
    await wait(
        `location.pathname === '${draftPath(anchor)}' && !!document.querySelector('${editor}')`,
    );
    assert.equal(
        await read("document.querySelector('.title-folder').textContent"),
        "selected-workspace",
    );
    await wait(`!!document.querySelector('.bw-empty-note')`);
    assert.match(
        await read<string>("document.querySelector('.bw-empty-note').textContent"),
        /Works in [^·]*selected-workspace/,
    );
    await screenshots(page, "first-message");
    await expectNoAllocation(app, before);
    const text = "First notes";

    await typeDraft(page, text);
    await peer.setViewport(VIEWPORTS.mobile);
    await peer.navigate(`${base}${draftPath(anchor)}`);
    await peerControls.wait(
        `document.querySelector('${editor}')?.readOnly === false && document.querySelector('${editor}').value === ${JSON.stringify(text)}`,
    );

    app.config.defaultModel = { provider: "faux", modelId: "missing", thinkingLevel: "off" };
    await tap(send);
    await wait(
        `!!document.querySelector('[data-part="profile-draft"] [role="alert"]') && document.querySelector('${editor}')?.readOnly === false`,
    );
    assert.equal(await read(`document.querySelector('${editor}').value`), text);
    await expectNoAllocation(app, before);
    app.config.defaultModel = undefined;

    const { attempted, confirmed } = await loseFirstResponses(page, app, anchor, text, before);
    const key = `pocket.draft.profile.${owner(app).id}.${anchor}`;

    await draftRetry(peer, text);
    const stored = `JSON.parse(localStorage.getItem(${JSON.stringify(key)}))`;

    assert.deepEqual(await peerControls.read(stored), { ...attempted, status: "pending" });
    await page.reload();
    await draftRetry(page, text);
    await breakFirstResponse(peer, anchor, "hold");
    await peerControls.tap(send);
    await peerControls.wait("typeof window.releaseFirst === 'function'");
    assert.deepEqual(await peerControls.read("window.confirmedFirst"), confirmed);
    assert.deepEqual(await peerControls.read("window.firstBody"), attempted);
    const scoutRoute = `location.pathname === '${draftPath(scout)}'`;

    await peer.press("Ctrl+B");
    await peerControls.tap(scoutLaunch);
    await peerControls.wait(scoutRoute);
    await peer.evaluate("window.releaseFirst()");
    const open = '[data-part="pane"] .composer-wrap > button.primary';

    await wait(
        `location.pathname === '${draftPath(anchor)}' && document.querySelector('${open}')?.textContent.trim() === 'Open session'`,
    );
    assert.equal(await peerControls.read(scoutRoute), true);
    await tap(open);
    await path(confirmed.id);
    assert.equal(await read(stored), null);
    assert.equal(await peerControls.read(scoutRoute), true);
    await wait(
        `document.querySelector('.reply')?.textContent.includes('${text}') === true && !!document.querySelector('[data-part="composer"] textarea')`,
    );
    assert.equal((await conversations(app)).items.length, before + 1);
    const entries = await (
        await app.conversation(confirmed.id)
    ).entries({}, 100, undefined, context);

    assert.equal(entries.items.filter(({ kind }) => kind === "pi.user").length, 1);
    await app.commands.updateSession(confirmed.id, owner(app), { title: text });
    await tap('button[aria-label="Back to sessions"]');
    await path();
}

async function sendSecondChat(page: BrowserPage, app: App, profile: string) {
    const { tap, wait, path } = controls(page);

    // A new load also removes the test's response interception.
    await page.reload();
    await tap(launch);
    await typeDraft(page, "Second notes");
    await tap(send);
    await wait("document.querySelector('.reply')?.textContent.includes('Second notes') === true");
    const second = app.sessions(owner(app)).find((row) => row.profileId === profile)!
        .id as unknown as ConversationId;

    await path(second);
    await app.commands.updateSession(second, owner(app), { title: "Second notes" });
    await tap('button[aria-label="Back to sessions"]');
    await path();

    return second;
}

async function addFixtureChats(app: App, base: string, anchor: ConversationId) {
    for (let number = 3; number <= 6; number++) {
        const response = await fetch(`${base}/api/profile-sessions/${anchor}`, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${app.config.ownerToken}`,
                "X-Pocket": "1",
                "Content-Type": "application/json",
            },
            body: JSON.stringify({ requestId: `roster-${number}` }),
        });

        assert.equal(response.status, 200);
        await app.commands.updateSession((await response.json()).id, owner(app), {
            title: `Chat ${number}`,
        });
    }
}

async function checkNestedRecentsBack(page: BrowserPage, session: ConversationId) {
    const { tap, bots, back, wait, path } = controls(page);

    await page.press("Ctrl+B");
    await bots();
    await tap(recents);
    await wait("history.state?.pocket?.layers === 2");
    await back();
    await wait(`!document.querySelector('${dialog}') && history.state?.pocket?.layers === 1`);
    await path(session);
    await back();
    await wait("history.state?.pocket?.layers === 0");
    await back();
    await path();
}

async function checkDesktopRecents(chrome: Browsers, app: App, base: string, latest: string[]) {
    const desktop = await chrome.open(2);
    const wide = controls(desktop);

    await desktop.setViewport(VIEWPORTS.desktop);
    await desktop.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await desktop.navigate(`${base}/`);
    await wide.bots();
    await wide.tap(recents);
    await wide.expectRecent(latest);

    return desktop.logs();
}

async function openPhoneRoster(page: BrowserPage, app: App, base: string, main: ConversationId) {
    const { wait, tap, back, path, bots } = controls(page);

    await page.setViewport(VIEWPORTS.mobile);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await bots();
    await tap(".bot-main");
    await wait(`location.pathname === '/s/draft/${main}'`);
    await tap(".bw-card.is-infinite");
    await path(main);
    await back();
    await wait(`location.pathname === '/s/draft/${main}'`);
    await back();
    await path();
    await bots();
    await wait(`Boolean(document.querySelector('${launch}'))`);
    await screenshots(page, "roster");
}

function rosterBrowsers() {
    const executable = findBrowser();

    return new Browsers({
        dataDir: join(root, "roster-browser"),
        // The two phone tabs share a disposable profile; the desktop regression stays isolated.
        remote:
            executable === undefined
                ? undefined
                : {
                      claims: (tab) => tab !== 2,
                      launch: () =>
                          Chromium.launch(executable, join(root, "roster-shared-profile"), []),
                      tabs: true,
                  },
    });
}

test("the phone bot roster sends once through network failures and opens five ordered recents", async (t) => {
    const received: string[] = [];
    const model = scriptedModel((request) => {
        const { text } = lastText(request as never);

        received.push(text);

        return fauxAssistantMessage([fauxText(`echo: ${text}`)]);
    });
    const app = await openApp(model, join(root, "roster"), undefined, { mainBot: true });
    const chrome = rosterBrowsers();
    const listen = { host: "127.0.0.1", port: 0 };
    const server = createServer(createHandler({ app, listen, localOwner: false, restart() {} }));

    t.after(async () => {
        await chrome.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    });
    await new Promise<void>((resolve) => server.listen(0, listen.host, resolve));
    const base = `http://${listen.host}:${(server.address() as { port: number }).port}`;
    const user = owner(app);

    app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    const { id, bot } = await app.bots.create(user, { name: "Work", kind: "host", folder: work });

    mkdirSync(selectedWorkspace);
    await app.bots.update(user, id, { workspacePath: selectedWorkspace });
    const { id: scout } = await app.bots.create(user, {
        name: "Scout",
        kind: "host",
        folder: work,
    });
    const main = app.bots.list().find(({ bot }) => bot.main)!.conversationId;
    const chats = () => app.sessions(user).filter((row) => row.profileId === bot.id);
    const page = await chrome.open(1);
    const { wait, tap, back, path, expectRecent } = controls(page);

    await openPhoneRoster(page, app, base, main);
    const peer = await chrome.open(3);

    await recoverFirstChat(page, app, id, scout, peer, base);
    await chrome.close(3);
    assert.deepEqual(
        received.filter((text) => text === "First notes"),
        ["First notes"],
    );
    assert.equal(chats().length, 1);
    const second = await sendSecondChat(page, app, bot.id);

    await tap(recents);
    await expectRecent(["Second notes", "First notes", "Work"]);
    await tap(`${dialog} button[aria-label="Archive Work"]`);
    await expectRecent(["Second notes", "First notes"]);
    assert.equal(chats().length, 2);
    await wait("history.state?.pocket?.layers === 1");
    await back();
    await wait(
        `!document.querySelector('${dialog}') && document.activeElement.matches('${recents}')`,
    );

    await addFixtureChats(app, base, id);
    // Renaming moves an older chat up only if it gets a newer timestamp; ties go to the higher ID.
    const newest = Math.max(...chats().map(({ updatedAt }) => updatedAt ?? 0));

    await until(() => Date.now() > newest, "a newer timestamp for the rename");
    await app.commands.updateSession(second, user, { title: "Second notes revisited" });
    const latest = [
        "Second notes revisited",
        "Chat 6",
        "Chat 5",
        "Chat 4",
        "Chat 3",
        "First notes",
    ];

    await tap(recents);
    await expectRecent(latest);
    await screenshots(page, "recents");
    await tap(`${dialog} .profile-chat-line:first-child .profile-chat`);
    await path(second);
    await wait(
        `!document.querySelector('${dialog}') && document.querySelector('.reply')?.textContent.includes('Second notes') === true`,
    );
    await checkNestedRecentsBack(page, second);
    const desktopLogs = await checkDesktopRecents(chrome, app, base, latest);

    const firstSubmit = `${base}/api/profile-sessions/${id}/submit`;
    const errors = [...page.logs(), ...desktopLogs].filter(
        ({ level, source, text }) =>
            level === "error" && !(source === firstSubmit && text.includes("status of 409")),
    );

    assert.deepEqual(errors, []);
});
