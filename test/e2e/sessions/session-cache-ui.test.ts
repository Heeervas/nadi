// Sessions a browser keeps, in a tab's memory and on the device (`web/sessions/stream/store.js`, `web/sessions/list/session-cache.js`; pi-pocket
// 6ea6d3e5, 3cabe340, 2cf83526, e4d66262): one gone back to shows at once and the server sends only what is new, it
// ends as a fresh load has it, and nothing of it outlasts another run of the server or a sign-out.
import { fakeTab, newSession, owner, root, say, until } from "../../helpers.ts";
import { chromium, real, uiFixture } from "../../ui.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Chromium, type Connection } from "../../../src/server/browser/cdp.ts";
import { VIEWPORTS } from "../../../src/server/browser/viewport.ts";
import type { Client } from "../../../src/server/sessions/room.ts";

const ui = uiFixture();
const { inPage } = ui;
let { app, page, base, server } = ui;

/** What each connection said it had of its session, as the server read it (`Client.have`). */
const attached: { id: number | null; have: string | null; held?: boolean }[] = [];

before(async () => {
    await ui.ready;

    if (real.skip) {
        return;
    }

    ({ app, page, base, server } = ui);
    const attach = app.attach.bind(app);
    const focus = app.focus.bind(app);

    app.attach = (client: Client) => {
        const connection: (typeof attached)[number] = {
            id: client.conversationId === undefined ? null : Number(client.conversationId),
            have:
                client.have === undefined
                    ? null
                    : `${client.have.from}.${client.have.count}.${client.have.key}.${client.have.build}`,
        };
        const send = client.send;

        // Whether its first view went on from what it named.
        client.send = (event, data) => {
            if (event === "view") {
                connection.held ??= (data as { orderFrom?: number }).orderFrom !== undefined;
            }

            send.call(client, event, data);
        };

        attached.push(connection);

        return attach(client);
    };

    app.focus = (user, connection, next, have, seq) => {
        attached.push({
            id: next === undefined ? null : Number(next),
            have:
                have === undefined ? null : `${have.from}.${have.count}.${have.key}.${have.build}`,
        });

        return focus(user, connection, next, have, seq);
    };

    await page.setViewport(VIEWPORTS.desktop);
});

/**
 * Save the session shown now, as the page does when it goes to the background (`visibilitychange`), instead of
 * waiting out the few seconds it otherwise lets pass first. In the frame `second`, if given.
 */
const saveNow = (frame?: string) =>
    inPage(`
        const doc = ${frame === undefined ? "document" : `document.getElementById(${JSON.stringify(frame)}).contentDocument`};

        Object.defineProperty(doc, "visibilityState", { configurable: true, get: () => "hidden" });
        doc.dispatchEvent(new Event("visibilitychange"));
        delete doc.visibilityState;

        return "true";
    `);

/** Go to a session from inside the app, as a session row does. */
const goTo = (id: ConversationId | null) =>
    page.evaluate(
        `(await import("/sessions/stream/store.js")).navigate(${id === null ? "null" : Number(id)})`,
    );

/** Wait until the transcript shows `text`. */
const shown = (text: string) =>
    until(
        async () =>
            await inPage<boolean>(
                `return JSON.stringify((document.querySelector('[data-part="transcript"]')?.textContent ?? "").includes(${JSON.stringify(text)}))`,
            ),
        text,
        15_000,
    );

/** Wait until the tab has the session shown whole, on an open connection: as it keeps it. */
const settled = () =>
    until(
        async () =>
            await inPage<boolean>(`
                const { store } = await import("/sessions/stream/store.js");
                const { view } = store.state;

                return JSON.stringify(store.state.connection === "open" && view.conversation?.id === store.state.conversationId &&
                    view.build === store.state.server?.build && ![...view.entries.values()].some((each) => each.partial));
            `),
        "the session, whole",
        15_000,
    );

/** The sessions the device keeps, by id. */
const onDevice = () =>
    inPage<number[]>(`
        const { list } = await import("/sessions/list/session-cache.js");

        return JSON.stringify((await list()).map((each) => each.id));
    `);

type Shown = { order: number[]; entries: Record<string, unknown>[] };

/** The session the page shows, as its store has it: the order, and each entry it has, in that order. */
const pageView = () =>
    inPage<Shown>(`
        const { store } = await import("/sessions/stream/store.js");
        const { view } = store.state;

        return JSON.stringify({ order: view.order, entries: view.order.filter((id) => view.entries.has(id)).map((id) => view.entries.get(id)) });
    `);

/** The session as a tab that kept nothing gets it, every entry whole (protocol 2). */
async function freshView(id: ConversationId): Promise<Shown> {
    const tab = fakeTab(id, owner(app), 2);

    await app.attach(tab.client);
    await until(() => tab.events.some((each) => each.event === "view"), "a fresh view");
    app.detach(tab.client);
    const view = tab.events.find((each) => each.event === "view")!.data as {
        order: number[];
        entries: { id: number }[];
    };

    return { order: view.order, entries: view.entries };
}

/** The page shows what a fresh load shows: the same order, and each entry it has the same as the server's. */
async function sameAsFresh(id: ConversationId, what: string): Promise<void> {
    const [mine, fresh] = [await pageView(), await freshView(id)];
    const byId = new Map(fresh.entries.map((each) => [(each as { id: number }).id, each]));

    assert.deepEqual(mine.order, fresh.order, `${what}: the order`);
    assert.ok(mine.entries.length > 0, `${what}: some entries`);

    for (const entry of mine.entries) {
        assert.deepEqual(entry, byId.get((entry as { id: number }).id), `${what}: an entry`);
    }
}

test(
    "a session gone back to shows at once, the server sends only what came while away, and it ends as a fresh load",
    real,
    async () => {
        const [first, other] = [await newSession(app), await newSession(app)];

        await say(app, first, "kept here");
        await page.navigate(`${base}/s/${first}`);
        await shown("kept here");
        await settled();
        await goTo(other);
        await settled();
        await say(app, first, "new while away");

        const back = await inPage<{
            drawn: boolean;
            asked: string;
            reconnected: boolean;
            views: { orderFrom: number | null; entries: string[] }[];
        }>(`
        const { navigate, store } = await import("/sessions/stream/store.js");
        const Source = window.EventSource;
        const realFetch = window.fetch;
        const views = [];
        let asked = "";
        let reconnected = false;
        let lastEntries = 0;

        window.EventSource = class extends Source {
            constructor(url) {
                super(url);
                reconnected = true;
                asked ||= String(url);
                this.addEventListener("view", (event) => {
                    const data = JSON.parse(event.data);

                    views.push({ orderFrom: data.orderFrom ?? null, entries: data.entries.map((each) => each.text ?? each.kind) });
                });
            }
        };
        window.fetch = async (input, init) => {
            const url = String(input);

            if (url === "/api/focus" && typeof init?.body === "string") {
                const body = JSON.parse(init.body);

                asked ||= body.have ? \`/api/focus?c=\${body.conversationId}&have=\${body.have}\` : \`/api/focus?c=\${body.conversationId}\`;
            }

            return realFetch(input, init);
        };
        const stop = store.subscribe((state) => {
            if (state.view.conversation?.id !== ${Number(first)}) {
                return;
            }

            const texts = [...state.view.entries.values()].map((each) => each.text ?? each.kind);

            if (texts.length > lastEntries) {
                lastEntries = texts.length;
                views.push({ orderFrom: state.view.order.length > 0 ? 1 : null, entries: texts });
            }
        });

        try {
            navigate(${Number(first)});
            // What the switch put in the store before any event came: the kept session.
            const drawn = store.state.view.conversation?.id === ${Number(first)} &&
                [...store.state.view.entries.values()].some((each) => each.text === "kept here");
            const until = Date.now() + 5000;

            while (![...store.state.view.entries.values()].some((each) => each.text === "new while away") && Date.now() < until) {
                await new Promise((resolve) => setTimeout(resolve, 25));
            }

            return JSON.stringify({ drawn, asked, reconnected, views });
        } finally {
            window.EventSource = Source;
            window.fetch = realFetch;
            stop();
        }
    `);

        assert.ok(back.drawn, "the kept session shows before the server answers");
        assert.equal(back.reconnected, false, "switching kept the existing EventSource open");
        assert.match(
            back.asked,
            /&have=\d+\.\d+\.[0-9a-z]+\.[0-9a-f]{16}/,
            "the tab says what it kept",
        );
        assert.ok(back.views.at(-1)!.entries.includes("new while away"), "what came while away");
        await shown("new while away");
        await settled();
        await sameAsFresh(first, "back");
    },
);

test(
    "a reset while away: the whole session comes again, and the page is as a fresh load",
    real,
    async () => {
        const [first, other] = [await newSession(app), await newSession(app)];

        await say(app, first, "before the reset");
        await page.navigate(`${base}/s/${first}`);
        await shown("before the reset");
        await settled();
        await goTo(other);
        await settled();
        await app.commands.reset(first, owner(app), undefined);
        await say(app, first, "after the reset");
        attached.length = 0;
        await goTo(first);
        await shown("after the reset");
        await settled();
        assert.ok(attached[0]?.have !== null, "the tab named what it kept");
        await sameAsFresh(first, "after a reset");
    },
);

test(
    "a session kept on the device shows after a reload; another person's, another run's, or none when the server says so",
    real,
    async () => {
        const session = await newSession(app);

        const reload = async () => {
            attached.length = 0;
            await page.reload();
            await until(() => attached.length > 0, "a connection after the reload");

            return attached[0]!;
        };

        try {
            await say(app, session, "kept on the device");
            await page.navigate(`${base}/s/${session}`);
            await shown("kept on the device");
            await settled();
            await saveNow();
            await until(
                async () => (await onDevice()).includes(Number(session)),
                "saved on the device",
                15_000,
            );
            await say(app, session, "new since the reload");

            // A reload: the tab's memory is gone, so what it says it has came from the device.
            const again = await reload();

            assert.equal(again.id, Number(session), "the connection names the session");
            assert.match(again.have ?? "", new RegExp(`\\.${app.build}$`), "what the device kept");
            await shown("new since the reload");
            await settled();
            await sameAsFresh(session, "after a reload");

            // Another person's (here: the record says so): not shown, and not named to the server.
            await inPage(`
            const disk = await import("/sessions/list/session-cache.js");
            const found = await disk.read(${Number(session)});

            await disk.save(${Number(session)}, found.record, { ...found.info, owner: "someone else" }, 1e9);

            return "true";
        `);
            assert.equal((await reload()).have, null, "another person's is not used");
            await settled();
            await saveNow();
            await until(
                async () => (await onDevice()).includes(Number(session)),
                "saved again",
                15_000,
            );

            // Another run of the server (a restart): named by content, so what is still so need not come again.
            const build = app.build;

            (app as { build: string }).build =
                build === "0".repeat(16) ? "1".repeat(16) : "0".repeat(16);

            try {
                const named = await reload();

                assert.match(named.have ?? "", new RegExp(`\\.${build}$`), "named");
                await settled();
                assert.equal(named.held, true, "and still so: it did not come again");
                await sameAsFresh(session, "after a restart");
            } finally {
                (app as { build: string }).build = build;
            }

            // The server keeps sessions out of devices: what was kept goes, and nothing is saved.
            await reload();
            await settled();
            process.env.PI_POCKET_SESSION_CACHE = "off";
            await reload();
            await shown("new since the reload");
            await until(async () => (await onDevice()).length === 0, "nothing on the device");
            // The save the page makes when it goes to the background, as it would a few seconds on: refused too.
            await saveNow();
            await new Promise((resolve) => setTimeout(resolve, 300));
            assert.deepEqual(await onDevice(), [], "nothing saved");
            assert.equal((await reload()).have, null, "nothing named");
        } finally {
            delete process.env.PI_POCKET_SESSION_CACHE;
        }
    },
);

test(
    "a restart under an open tab: entries it had from the run before go, as other entries may have their ids",
    real,
    async () => {
        const session = await newSession(app);

        // More rows than a first view brings, so the tab holds entries a full view does not send again.
        for (let n = 1; n <= 45; n++) {
            await say(app, session, `row ${n}`);
        }

        await page.navigate(`${base}/s/${session}`);
        await shown("row 45");
        await settled();
        // Earlier messages loaded, and the oldest made into what another run would have under its id.
        await inPage(`
        const { loadEarlier, store } = await import("/sessions/stream/store.js");

        await loadEarlier();
        const { view } = store.state;
        const oldest = view.order.find((id) => view.entries.get(id)?.kind === "user");
        const entries = new Map(view.entries);

        entries.set(oldest, { ...entries.get(oldest), text: "another run's words" });
        store.set({ view: { ...view, entries } });

        return "true";
    `);
        assert.ok(
            await inPage<boolean>(`
            const { store } = await import("/sessions/stream/store.js");

            return JSON.stringify([...store.state.view.entries.values()].some((each) => each.text === "another run's words"));
        `),
        );
        const build = app.build;

        (app as { build: string }).build =
            build === "0".repeat(16) ? "1".repeat(16) : "0".repeat(16);

        try {
            attached.length = 0;
            server.closeAllConnections();
            await until(() => attached.length > 0, "the tab connects again");
            await until(
                async () =>
                    await inPage<boolean>(`
                    const { store } = await import("/sessions/stream/store.js");

                    return JSON.stringify(store.state.view.run === ${JSON.stringify(app.build)} && store.state.connection === "open");
                `),
                "the view of the new run",
            );
            await new Promise((resolve) => setTimeout(resolve, 300));
            assert.equal(
                await inPage<boolean>(`
                const { store } = await import("/sessions/stream/store.js");

                return JSON.stringify([...store.state.view.entries.values()].some((each) => each.text === "another run's words"));
            `),
                false,
                "nothing of the run before stays",
            );
            await sameAsFresh(session, "after a restart under the tab");
        } finally {
            (app as { build: string }).build = build;
        }
    },
);

/**
 * Keep on the device what it kept of session `from` as if it were session `to`'s: a copy the page may show for `to`
 * only if it checks it, with words of `from`'s alone.
 */
const keptAs = (from: ConversationId, to: number) =>
    inPage(`
        const disk = await import("/sessions/list/session-cache.js");
        const found = await disk.read(${Number(from)});
        const view = { ...found.record.view, conversation: { ...found.record.view.conversation, id: ${to} } };

        await disk.save(${to}, { ...found.record, view }, found.info, 1e9);

        return "true";
    `);

/** Leave session `id` for the list, and wait until the device keeps it. */
async function keptOnDevice(id: ConversationId): Promise<void> {
    await goTo(null);
    await until(async () => (await onDevice()).includes(Number(id)), "saved on the device", 15_000);
}

type Switch = { waited: number; asked: string; painted: boolean };

/**
 * Go to session `id` from inside the app, with `setUp` run first and `tearDown` after: how long it took to connect, what
 * the connection asked for, and whether the page ever showed `foreign` in it, up to `watchMs` after.
 */
const switchTo = (id: number, foreign: string, setUp: string, tearDown: string, watchMs: number) =>
    inPage<Switch>(`
        const { navigate, store } = await import("/sessions/stream/store.js");
        const Source = window.EventSource;
        const realFetch = window.fetch;
        let at = 0;
        let asked = "";
        let painted = false;

        window.EventSource = class extends Source {
            constructor(url) {
                super(url);
                at ||= performance.now();
                asked ||= String(url);
            }
        };
        window.fetch = async (input, init) => {
            const url = String(input);

            if (url === "/api/focus" && typeof init?.body === "string") {
                const body = JSON.parse(init.body);

                at ||= performance.now();
                asked ||= body.have ? \`/api/focus?c=\${body.conversationId}&have=\${body.have}\` : \`/api/focus?c=\${body.conversationId}\`;
            }

            return realFetch(input, init);
        };
        const stop = store.subscribe((state) => {
            painted ||= state.view.conversation?.id === ${id} &&
                [...state.view.entries.values()].some((each) => each.text === ${JSON.stringify(foreign)});
        });
        ${setUp}
        const started = performance.now();

        try {
            navigate(${id});

            while (at === 0 && performance.now() - started < 5000) {
                await new Promise((resolve) => setTimeout(resolve, 5));
            }

            await new Promise((resolve) => setTimeout(resolve, ${watchMs}));

            return JSON.stringify({ waited: Math.round(at - started), asked, painted });
        } finally {
            window.EventSource = Source;
            window.fetch = realFetch;
            stop();
            ${tearDown}
        }
    `);

test(
    "a device slow to answer does not hold a switch back, and what it brings late is not shown",
    real,
    async () => {
        const [elsewhere, slow] = [await newSession(app), await newSession(app)];

        await say(app, elsewhere, "words from elsewhere");
        await say(app, slow, "the slow one's own");
        await page.navigate(`${base}/s/${elsewhere}`);
        await shown("words from elsewhere");
        await settled();
        await keptOnDevice(elsewhere);
        await keptAs(elsewhere, Number(slow));

        // Every transaction of the device answers a second after it is done: past the switch's wait (400 ms).
        const slowed = await switchTo(
            Number(slow),
            "words from elsewhere",
            `
            const transaction = IDBDatabase.prototype.transaction;

            IDBDatabase.prototype.transaction = function (...args) {
                const made = transaction.apply(this, args);
                let then;

                made.addEventListener("complete", () => setTimeout(() => then?.(), 1000));
                Object.defineProperty(made, "oncomplete", { set: (f) => { then = f; }, get: () => then });

                return made;
            };
            `,
            `IDBDatabase.prototype.transaction = transaction;`,
            1400,
        );

        assert.ok(slowed.waited < 700, `connected after ${slowed.waited} ms`);
        assert.doesNotMatch(slowed.asked, /&have=/, "nothing named, as nothing was kept in time");
        assert.equal(slowed.painted, false, "the device's late copy is not shown");
        await shown("the slow one's own");
        await settled();
        await sameAsFresh(slow, "after a slow device");
    },
);

test("a session the list does not have is not shown from the device", real, async () => {
    const source = await newSession(app);
    const unlisted = 99_999;

    await say(app, source, "not for an unlisted session");
    await page.navigate(`${base}/s/${source}`);
    await shown("not for an unlisted session");
    await settled();
    await keptOnDevice(source);
    await keptAs(source, unlisted);
    assert.ok(
        await inPage<boolean>(
            `return JSON.stringify((await import("/sessions/stream/store.js")).store.state.sessionsLoaded)`,
        ),
        "the list is in",
    );

    const went = await switchTo(unlisted, "not for an unlisted session", "", "", 300);

    assert.doesNotMatch(went.asked, /&have=/, "nothing named");
    assert.equal(went.painted, false, "the device's copy is not shown");
    await goTo(null);
});

test(
    "a subagent of a listed session, never in the list itself, is shown from the device",
    real,
    async () => {
        const source = await newSession(app);
        const subagent = 99_998;

        await say(app, source, "kept for a subagent");
        await page.navigate(`${base}/s/${source}`);
        await shown("kept for a subagent");
        await settled();
        await keptOnDevice(source);
        await keptAs(source, subagent);
        await goTo(source);
        await shown("kept for a subagent");
        // Its session's subagents bar names it, as the server's view of the session does.
        await page.evaluate(`
        const { store } = await import("/sessions/stream/store.js");
        const { view } = store.state;

        store.set({ view: { ...view, subagents: [{ name: "helper", conversationId: ${subagent}, busy: false }] } });
    `);

        const went = await switchTo(subagent, "kept for a subagent", "", "", 300);

        assert.match(went.asked, /&have=/, "what the device kept is named");
        assert.ok(went.painted, "the device's copy is shown");
        await goTo(null);
    },
);

test(
    "storage that is full: the older sessions kept go, and the save goes through",
    real,
    async () => {
        // A page that has nothing of its own left to save, as the session the last test left would be, half a second
        // later. Its stream's hello, which tidies the device of what another person or run kept (these sessions too),
        // is in: it names the stream (`streamId`) after starting the tidy.
        await page.navigate(base);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify((await import("/sessions/stream/store.js")).store.state.streamId !== undefined)`,
                ),
            "the stream's hello",
        );

        const kept = await inPage<{ saved: boolean; ids: number[] }>(`
        const disk = await import("/sessions/list/session-cache.js");
        const ids = [90_001, 90_002, 90_003];
        const info = { owner: "test", build: "test", size: 10 };

        // Only these three kept, oldest first.
        await disk.clear();

        for (const id of ids) {
            await disk.save(id, { view: id }, info, 1e9);
            await new Promise((resolve) => setTimeout(resolve, 5));
        }

        // The next save finds the storage full, once, as browsers tell it: its requests go through, and then its
        // transaction aborts with the error. Only this save's: the page may save or tidy meanwhile.
        const { getAll, put } = IDBObjectStore.prototype;
        const saving = new WeakSet();
        let full = true;

        IDBObjectStore.prototype.put = function (value, key) {
            if (key === 90_004 && this.name === "views") {
                saving.add(this.transaction);
            }

            return put.call(this, value, key);
        };
        IDBObjectStore.prototype.getAll = function (...args) {
            const request = getAll.apply(this, args);
            const transaction = this.transaction;

            if (full && saving.has(transaction)) {
                full = false;
                request.addEventListener("success", () => {
                    const error = new DOMException("The storage is full", "QuotaExceededError");

                    Object.defineProperty(transaction, "error", { value: error });
                    transaction.abort();
                });
            }

            return request;
        };

        let saved = true;

        try {
            await disk.save(90_004, { view: 90_004 }, info, 1e9);
        } catch {
            saved = false;
        } finally {
            Object.assign(IDBObjectStore.prototype, { getAll, put });
        }

        const left = (await disk.list()).map((each) => each.id).filter((id) => id >= 90_000);

        await disk.drop((each) => each.id >= 90_000);

        return JSON.stringify({ saved, ids: left.sort() });
    `);

        assert.ok(kept.saved, "the save went through");
        assert.deepEqual(kept.ids, [90_003, 90_004], "the older half of the others went");
    },
);

test(
    "a device that never answers holds a switch back only a moment, and is not waited for again",
    real,
    async () => {
        const [first, second, third] = [
            await newSession(app),
            await newSession(app),
            await newSession(app),
        ];

        await say(app, first, "before it stops answering");
        await page.navigate(`${base}/s/${first}`);
        await shown("before it stops answering");
        await settled();

        // Dropping the database makes the page let go of its connection, so its next use opens it again: an open that
        // never answers, as some browsers' do.
        await inPage(`
            await new Promise((resolve) => {
                const request = indexedDB.deleteDatabase("pocket-sessions");

                request.onsuccess = request.onerror = request.onblocked = resolve;
            });

            return "true";
        `);
        const hang = `
            const open = IDBFactory.prototype.open;

            window.opens ??= 0;
            IDBFactory.prototype.open = function () {
                window.opens++;

                return {};
            };
        `;
        const restore = `IDBFactory.prototype.open = open;`;

        try {
            const once = await switchTo(Number(second), "", hang, restore, 0);

            assert.ok(once.waited < 700, `the first switch connected after ${once.waited} ms`);
            // Past the open's own wait (a second): it has failed, for good.
            await new Promise((resolve) => setTimeout(resolve, 1200));

            const again = await switchTo(Number(third), "", hang, restore, 0);

            assert.ok(again.waited < 100, `the next switch connected after ${again.waited} ms`);
            assert.equal(
                await inPage<number>(`return JSON.stringify(window.opens)`),
                1,
                "one open",
            );
        } finally {
            // A fresh page, with the device as it was.
            await page.navigate(`${base}/`);
        }
    },
);

test(
    "a device slow to open its storage, not stuck: once it answers, the cache is used",
    real,
    async () => {
        const late = await inPage<{ first: string; second: string; saved: string; opens: number }>(`
        // A copy of the module of its own, so the app's is left as it is.
        const disk = await import("/sessions/list/session-cache.js?late-open");
        const open = IDBFactory.prototype.open;
        let opens = 0;

        // Every open answers 1.3 s on: past the module's wait (a second), as a slow phone's may.
        IDBFactory.prototype.open = function (...args) {
            opens++;
            const request = open.apply(this, args);
            const slow = { get result() { return request.result; }, get error() { return request.error; } };

            request.onupgradeneeded = (event) => slow.onupgradeneeded?.(event);
            request.onerror = (event) => slow.onerror?.(event);
            request.onsuccess = (event) => setTimeout(() => slow.onsuccess?.(event), 1300);

            return slow;
        };

        const outcome = (promise) => promise.then(() => "ok", (error) => error.message);

        try {
            const first = await outcome(disk.read(90_100));

            await new Promise((resolve) => setTimeout(resolve, 600));

            return JSON.stringify({
                first,
                second: await outcome(disk.read(90_100)),
                saved: await outcome(disk.save(90_100, { view: 1 }, { owner: "test", build: "test", size: 1 }, 1e9)),
                opens,
            });
        } finally {
            IDBFactory.prototype.open = open;
            await disk.drop((each) => each.id === 90_100).catch(() => {});
        }
    `);

        assert.equal(late.first, "The session cache did not open", "not waited for past a second");
        assert.equal(late.second, "ok", "read once it answered");
        assert.equal(late.saved, "ok", "saved once it answered");
        assert.equal(late.opens, 1, "the open that answered late is the one used");
    },
);

test(
    "two tabs of a browser share what the device keeps; a sign-out in one stops the other's saves",
    real,
    async () => {
        const [shared, other] = [await newSession(app), await newSession(app)];

        await say(app, shared, "seen in the first tab");
        await say(app, other, "elsewhere");
        await page.navigate(`${base}/s/${shared}`);
        await shown("seen in the first tab");
        await settled();
        await goTo(other);
        await settled();
        // To the list: nothing shown is saved, and what was left is saved now.
        await goTo(null);
        await until(
            async () => {
                const kept = await onDevice();

                return kept.includes(Number(shared)) && kept.includes(Number(other));
            },
            "saved on the device",
            15_000,
        );
        await say(app, shared, "new for the second tab");

        // A second tab of the same browser: a frame of the app, with the same storage, opened on the session.
        attached.length = 0;
        await inPage(`
            const frame = document.createElement("iframe");

            frame.id = "second";
            frame.src = "/s/${Number(shared)}";
            frame.style.cssText = "width: 800px; height: 600px";
            document.body.append(frame);

            return "true";
        `);
        const inSecond = (text: string) =>
            inPage<boolean>(`
                const doc = document.getElementById("second").contentDocument;

                return JSON.stringify((doc?.querySelector('[data-part="transcript"]')?.textContent ?? "").includes(${JSON.stringify(text)}));
            `);

        await until(() => attached.some((each) => each.id === Number(shared)), "its connection");
        assert.match(
            attached.find((each) => each.id === Number(shared))!.have ?? "",
            new RegExp(`\\.${app.build}$`),
            "the second tab names what the first kept",
        );
        await until(() => inSecond("seen in the first tab"), "the kept session, in the second tab");
        await until(() => inSecond("new for the second tab"), "what came since, in the second tab");

        // The first tab signs out (here: only its word to the others, the storage event, and the device emptied): the
        // second, leaving the session, saves nothing more.
        await inPage(`
            localStorage.setItem("pocket.signedOut", String(Date.now()));
            await (await import("/sessions/list/session-cache.js")).clear();

            return "true";
        `);
        await inPage(`
            const win = document.getElementById("second").contentWindow;

            win.history.pushState(null, "", "/s/${Number(other)}");
            win.dispatchEvent(new win.PopStateEvent("popstate", { state: null }));

            return "true";
        `);
        await until(() => inSecond("elsewhere"), "the other session, in the second tab");
        // The save of the one it left comes 500 ms after; the one it shows, as it goes to the background.
        await saveNow("second");
        await new Promise((resolve) => setTimeout(resolve, 800));
        assert.deepEqual(await onDevice(), [], "nothing saved after the sign-out");
        await inPage(`document.getElementById("second").remove(); return "true";`);
    },
);

/** Unlike an iframe, two targets in one browser share localStorage but have independent sessionStorage. */
async function openPreferenceTab(cdp: Connection) {
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });

    return {
        async blockApp(block: boolean) {
            await cdp.send("Network.enable", {}, sessionId);
            await cdp.send(
                "Network.setBlockedURLs",
                { urls: block ? ["*/app.js?v=*"] : [] },
                sessionId,
            );
        },
        async holdHello() {
            await cdp.send(
                "Page.addScriptToEvaluateOnNewDocument",
                {
                    source: `
                    const held = new Promise((resolve) => (window.releaseHello = resolve));
                    window.EventSource = class extends EventSource {
                        addEventListener(name, listener, options) {
                            if (name === "hello") {
                                super.addEventListener(name, (event) => {
                                    window.helloHeld = true;
                                    held.then(() => listener.call(this, event));
                                }, options);
                            } else {
                                super.addEventListener(name, listener, options);
                            }
                        }
                    };
                `,
                },
                sessionId,
            );
        },
        async evaluate<T>(expression: string): Promise<T> {
            const { result, exceptionDetails } = await cdp.send(
                "Runtime.evaluate",
                {
                    expression: `(async () => { ${expression} })()`,
                    awaitPromise: true,
                    returnByValue: true,
                },
                sessionId,
            );

            assert.equal(exceptionDetails, undefined, result.description);

            return result.value as T;
        },
        async navigate(path: string) {
            await cdp.send("Page.enable", {}, sessionId);
            const loaded = Promise.withResolvers<void>();

            cdp.listen(sessionId, (method) => {
                if (method === "Page.loadEventFired") {
                    loaded.resolve();
                }
            });

            try {
                const { errorText } = await cdp.send(
                    "Page.navigate",
                    { url: `${base}${path}` },
                    sessionId,
                );

                assert.equal(errorText, undefined);
                await loaded.promise;
            } finally {
                cdp.unlisten(sessionId);
            }
        },
    };
}

type PreferenceTab = Awaited<ReturnType<typeof openPreferenceTab>>;

async function checkMixedTabMarks(tab: PreferenceTab, old: PreferenceTab) {
    const observed = () =>
        tab.evaluate(`
        const { store } = await import("/sessions/stream/store.js");
        return [store.state.expandedLinked, Boolean(store.state.peekSeen[91])];
    `);

    await old.evaluate(`
        localStorage.setItem("nadi.expandedLinked", "[91]");
        localStorage.setItem("pocket.peekSeen.91", String(Date.now()));
    `);
    await until(
        async () => JSON.stringify(await observed()) === "[[91],true]",
        "expandedLinked and legacy peekSeen updates from the other tab",
    );
    await tab.evaluate(`
        (await import("/sessions/stream/store.js")).toggleLinkedFold(91);
        (await import("/sessions/list/seen.js")).restoreSeen({91: 0});
    `);
    await old.evaluate(`
        localStorage.setItem("pocket.peekSeen.91", String(Date.now() + 1));
        localStorage.setItem("pocket.peekSeen.92", String(Date.now()));
    `);
    await until(
        () =>
            tab.evaluate<boolean>(
                `return Boolean((await import("/sessions/stream/store.js")).store.state.peekSeen[92])`,
            ),
        "the last storage event reached the upgraded tab",
    );
    assert.deepEqual(
        await observed(),
        [[], false],
        "canonical clear holds across tabs and later old peekSeen cannot undo it",
    );
    assert.equal(
        await old.evaluate(`return localStorage.getItem("pocket.peekSeen.90")`),
        "1",
        "expired old key was not removed",
    );
}

test(
    "old browser preferences survive alongside canonical clears in two independent tabs",
    real,
    async () => {
        const chrome = await Chromium.launch(chromium!, join(root, "prefs-tabs"), []);

        try {
            const tab = await openPreferenceTab(chrome.connection);
            const old = await openPreferenceTab(chrome.connection);

            // Seed an existing profile before the app or any of its modules has run in this tab.
            await tab.navigate("/icon.svg");
            await tab.evaluate(`
            sessionStorage.setItem("pocket.browser", "1");
            localStorage.setItem("pocket.debugFace", "noid");
            localStorage.setItem("pocket.peekSeen.90", "1");
        `);
            await tab.navigate(`/login?token=${encodeURIComponent(app.config.ownerToken)}`);
            await old.navigate("/icon.svg");
            const panels = () =>
                tab.evaluate(`
            const { store } = await import("/sessions/stream/store.js");
            return [store.state.browserOpen, store.state.filesOpen, sessionStorage.getItem("pocket.browser")];
        `);

            assert.deepEqual(await panels(), [true, false, "1"], "old-only panel state loaded");
            await tab.evaluate(`(await import("/files/files-panel.js")).setFilesOpen(true)`);
            await tab.navigate("/");
            assert.deepEqual(
                await panels(),
                [false, true, "1"],
                "Files persisted and masked the old open Browser",
            );
            assert.deepEqual(
                await old.evaluate(
                    `return [sessionStorage.getItem("nadi.files"), sessionStorage.getItem("pocket.browser")]`,
                ),
                [null, null],
            );
            assert.equal(
                await tab.evaluate(
                    `return (await import("/faces/face.js")).debugFaceStyle() ?? null`,
                ),
                null,
            );

            await checkMixedTabMarks(tab, old);
        } finally {
            chrome.kill();
            await chrome.exited;
        }
    },
);

async function seedOldAppearance(tab: PreferenceTab) {
    const [sheet] = app.themes.list().find((theme) => theme.id === "lantern")!.css;
    const font = sheet!.replace("theme.css", "fixture.woff2");
    const appearance = { look: "lantern", theme: "noid-light", text: 14, tiling: true };
    const boot = {
        attrs: { theme: "lantern", colors: "noid-light", mode: "light" },
        palette: { "--o-bg": "#fafaf8" },
        vars: { "--text-size": "14px" },
        color: "#fafaf8",
        css: [sheet],
        fonts: [font],
    };

    await tab.navigate("/icon.svg");
    await tab.evaluate(`
        localStorage.setItem("pocket.appearance", ${JSON.stringify(JSON.stringify(appearance))});
        localStorage.setItem("pocket.themeCache", ${JSON.stringify(JSON.stringify(boot))});
        localStorage.setItem("pocket.themeChosen", '{"look":true,"theme":true}');
        for (const key of ["noidLook", "railBeside", "softTiles"]) {
            localStorage.setItem("pocket." + key, "1");
        }
    `);

    return { appearance, boot, font };
}

test(
    "old appearance boots before the app and survives hello without rewriting saved preferences",
    real,
    async () => {
        // uiFixture's separate fresh browser used the normal motion setting, with no legacy appearance seeded.
        const fresh = await inPage(`return JSON.stringify([
            JSON.parse(localStorage.getItem("nadi.appearance"))?.motion,
            localStorage.getItem("pocket.appearance"),
            localStorage.getItem("pocket.themeCache"),
        ]);`);

        assert.deepEqual(
            fresh,
            ["reduced", null, null],
            "fresh browser writes no old appearance keys",
        );
        const chrome = await Chromium.launch(chromium!, join(root, "prefs-appearance"), []);
        const previous = app.config.themeDefault;

        try {
            const tab = await openPreferenceTab(chrome.connection);
            const { appearance, boot, font } = await seedOldAppearance(tab);
            const ownerDefault = { look: "pocket", colors: "noid-light" };
            const expected = ["lantern", "noid-light", "light", "14px", true];
            const painted = () =>
                tab.evaluate<unknown[]>(`
                const { dataset, style } = document.documentElement;
                return [dataset.theme ?? null, dataset.colors ?? null, dataset.mode ?? null, style.getPropertyValue("--text-size"), Boolean(document.querySelector("#nadi-theme[data-urls]"))];
            `);
            const fontPreloaded = () =>
                tab.evaluate(
                    `return Boolean(document.querySelector('link[as="font"][href=${JSON.stringify(font)}]'))`,
                );

            app.config.themeDefault = ownerDefault;

            await tab.blockApp(true);
            await tab.navigate(`/login?token=${encodeURIComponent(app.config.ownerToken)}`);
            assert.deepEqual(await painted(), expected, "first paint came from the legacy cache");
            assert.equal(await fontPreloaded(), true);
            assert.equal(
                await tab.evaluate('return !!document.querySelector(".boot.failed")'),
                true,
            );
            await tab.navigate("/?noext=1");
            assert.equal((await painted()).at(-1), false, "safe mode skipped cached styles");
            assert.equal(await fontPreloaded(), false);
            await tab.blockApp(false);
            await tab.holdHello();
            await tab.navigate("/?noext=0");
            await until(
                () => tab.evaluate<boolean>("return window.helloHeld === true"),
                "held hello",
            );
            assert.deepEqual(await painted(), expected, "the app kept the cache before hello");
            await checkAndReleaseHello(tab);
            assert.deepEqual(await painted(), expected);
            assert.deepEqual(app.config.themeDefault, ownerDefault, "owner default unchanged");
            assert.equal(
                await tab.evaluate(`return localStorage.getItem("nadi.appearance")`),
                null,
                "read-only boot did not promote the old appearance",
            );
            await checkAppearanceWrite(tab, appearance, boot);
            await tab.evaluate(`localStorage.setItem("nadi.themeCache", "null");`);
            await tab.blockApp(true);
            await tab.navigate("/");
            assert.deepEqual(
                await painted(),
                [null, null, null, "", false],
                "explicit canonical null did not load stale legacy CSS",
            );
        } finally {
            app.config.themeDefault = previous;
            chrome.kill();
            await chrome.exited;
        }
    },
);

test(
    "owner folders named nadi and nadi-light keep their identities in canonical preference writes",
    real,
    async () => {
        const previous = app.config.themeDefault;
        const ownerDefault = { look: "nadi", colors: "nadi-light" };
        const chrome = await Chromium.launch(chromium!, join(root, "prefs-owner-themes"), []);

        try {
            for (const [id, background] of [
                ["nadi", "#112233"],
                ["nadi-light", "#eeddaa"],
            ]) {
                const folder = join(app.themes.dir, id!);

                mkdirSync(folder);
                writeFileSync(
                    join(folder, "theme.json"),
                    JSON.stringify({ themeApi: 1, name: `Owner ${id}` }),
                );
                writeFileSync(join(folder, "theme.css"), `:root { --fixture-look: ${id}; }`);
                writeFileSync(
                    join(folder, "colors.toml"),
                    `background = "${background}"\nforeground = "#777777"\n`,
                );
            }

            app.themes.rescan();
            await app.setThemeDefault(owner(app), ownerDefault);
            const tab = await openPreferenceTab(chrome.connection);
            const look = () =>
                tab.evaluate<string[]>(`
            const root = document.documentElement;
            const style = getComputedStyle(root);
            return [root.dataset.theme, root.dataset.colors, style.getPropertyValue("--fixture-look").trim(), style.getPropertyValue("--o-bg").trim()];
        `);
            const shows = async (want: string[]) =>
                JSON.stringify(await look()) === JSON.stringify(want);
            const own = ["nadi-light", "nadi", "nadi-light", "#112233"];

            await tab.navigate(`/login?token=${encodeURIComponent(app.config.ownerToken)}`);
            await until(
                () => shows(["nadi", "nadi-light", "nadi", "#eeddaa"]),
                "the configured owner folders loaded",
            );
            await tab.evaluate(`
            const { chooseLook, chooseTheme, setPrefs } = await import("/appearance/theme.js");
            setPrefs({ motion: "reduced" });
            chooseLook("nadi-light");
            chooseTheme("nadi");
        `);
            await until(() => shows(own), "browser choices loaded the opposite owner folders");
            await tab.navigate("/");
            await until(
                () => shows(own),
                "the saved browser choices loaded their original CSS and colors on reload",
            );
            assert.deepEqual(
                await tab.evaluate(`
            const own = JSON.parse(localStorage.getItem("nadi.appearance"));
            return [own.look, own.theme, JSON.parse(localStorage.getItem("nadi.themeDefault")), localStorage.getItem("pocket.appearance")];
        `),
                ["nadi-light", "nadi", ownerDefault, null],
            );
            assert.deepEqual(
                app.config.themeDefault,
                ownerDefault,
                "a browser choice did not rewrite the server default",
            );
        } finally {
            app.config.themeDefault = previous;
            chrome.kill();
            await chrome.exited;
        }
    },
);

test(
    "dropping SSE after a POST /api/focus switch reconnects to the focused session and keeps live updates",
    real,
    async () => {
        const b = await newSession(app);

        await say(app, b, "before sse drop");
        await page.navigate(`${base}/`);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify((await import("/sessions/stream/store.js")).store.state.streamId !== undefined)`,
                ),
            "home stream open",
        );

        await goTo(b);
        await shown("before sse drop");
        await settled();

        // Simulate a network drop on the live SSE stream: EventSource must NOT stay reattached to Home.
        attached.length = 0;
        server.closeAllConnections();
        await until(
            () => attached.some((each) => each.id === Number(b)),
            "reconnected SSE attached to focused session B",
            10_000,
        );
        await say(app, b, "live after sse drop");
        await shown("live after sse drop");
    },
);

test("a session left just before signing out is not saved on the device after", real, async () => {
    const [first, second] = [await newSession(app), await newSession(app)];

    await say(app, first, "private words");
    await page.navigate(`${base}/s/${first}`);
    await shown("private words");
    await settled();
    // Leave it, and sign out before its save, while the sign-out waits to reach the server until it is let go.
    const during = await inPage<number[]>(`
        const store = await import("/sessions/stream/store.js");
        const fetched = fetch;
        const held = new Promise((resolve) => (globalThis.letSignOutGo = resolve));

        globalThis.fetch = async (url, options) => {
            if (String(url).endsWith("/logout")) {
                await held;
            }

            return fetched(url, options);
        };
        for (const key of ["draft.home", "pastes.home", "sendRequest.home", "draft.profile.fixture.anchor", "notesDraft.2", "askAnswers.2"]) {
            localStorage.setItem("pocket." + key, "unsent fixture");
        }
        localStorage.setItem("pocket.history", "unscoped fixture");
        store.navigate(${Number(second)});
        void store.signOut();
        // Past the save planned as it left (500 ms), while the sign-out is still on its way.
        await new Promise((resolve) => setTimeout(resolve, 800));

        return JSON.stringify((await (await import("/sessions/list/session-cache.js")).list()).map((each) => each.id));
    `);

    await inPage(`globalThis.letSignOutGo(); return "null";`);
    await until(
        async () => await inPage<boolean>(`return JSON.stringify(location.pathname === "/")`),
        "signed out",
    );
    assert.deepEqual(during, [], "nothing saved while the sign-out is on its way");
    await saveNow();
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(await onDevice(), [], "nothing of the person's sessions on the device");
    const after = await inPage(`
        const { drafts } = await import("/sessions/stream/store.js");
        return JSON.stringify([
            drafts.get(null),
            Object.keys(localStorage).filter((key) => localStorage.getItem(key) === "unsent fixture"),
            localStorage.getItem("pocket.history"),
        ]);
    `);

    assert.deepEqual(
        after,
        ["", [], "unscoped fixture"],
        "only the existing unsent keys were purged and drafts stay empty after reload",
    );
});

async function checkAndReleaseHello(tab: PreferenceTab) {
    assert.equal(
        await tab.evaluate(`
            const { store } = await import("/sessions/stream/store.js");
            return store.state.me === undefined && store.state.server === null &&
                store.state.connection === "open" &&
                performance.getEntriesByName(location.origin + "/api/me").length === 0;
        `),
        true,
        "an open transport is not identity; home did not probe /api/me",
    );
    await tab.evaluate(`window.releaseHello()`);
    await until(
        () =>
            tab.evaluate<boolean>(
                `return Boolean((await import("/sessions/stream/store.js")).store.state.server)`,
            ),
        "real app hello",
    );
}

async function checkAppearanceWrite(tab: PreferenceTab, appearance: unknown, boot: unknown) {
    await tab.evaluate(`
    const { setPrefs } = await import("/appearance/theme.js");
    setPrefs({ text: 16 });
`);
    assert.deepEqual(
        await tab.evaluate(`
    return [JSON.parse(localStorage.getItem("nadi.appearance")).text, JSON.parse(localStorage.getItem("nadi.themeCache")).vars["--text-size"], JSON.parse(localStorage.getItem("pocket.appearance")), JSON.parse(localStorage.getItem("pocket.themeCache"))];
`),
        [16, "16px", appearance, boot],
    );
}
