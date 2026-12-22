import { type App, cleanUp, fakeTab, openApp, owner, scriptedModel } from "../../helpers.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { createHandler } from "../../../src/server/http.ts";

let app: App;
let base: string;
const server = createServer();
const layout = {
    pinned: ["bot:work.v2"],
    pinnedSessions: { "work.v2": [7] },
    folders: [
        { id: "folder-cafe-2", name: "My Café ✨", items: ["bot:work.v2"], separatorAfter: true },
    ],
    topOrder: ["folder:folder-cafe-2"],
    botOrder: ["work.v2"],
    sessionPins: [8],
    unread: [12],
    collapsedBots: ["!om", "work.v2"],
};

before(async () => {
    app = await openApp(scriptedModel());
    const listen = { host: "127.0.0.1", port: 0 };

    server.on("request", createHandler({ app, listen, localOwner: true, restart() {} }));
    await new Promise<void>((done) => server.listen(0, listen.host, done));
    base = `http://${listen.host}:${(server.address() as { port: number }).port}/api`;
});

after(async () => {
    server.closeAllConnections();
    server.close();
    await app?.close();
    cleanUp();
});

const post = (body: object, path = "sidebar-layout") =>
    fetch(`${base}/${path}`, {
        method: "POST",
        headers: { "X-Nadi": "1", "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });

test("user attention: HTTP merges, targeted undo and live delivery stay per person", async () => {
    const user = owner(app);
    const guest = app.config.addUser("Other", "guest").user;
    const phone = fakeTab(undefined, user);
    const desktop = fakeTab(undefined, user);
    const other = fakeTab(undefined, guest);
    const at = Date.now() - 500;
    const marks = { sessions: { 1: at, 2: at }, groups: { work: at } };

    for (const tab of [phone, desktop, other]) {
        await app.attach(tab.client);
    }

    try {
        assert.equal((await post(marks, "seen")).status, 200);
        assert.deepEqual(phone.last("seen"), marks);
        assert.deepEqual(desktop.last("seen"), marks);
        assert.equal(other.last("seen"), undefined);
        await post({ sessions: { 1: at - 1 }, groups: { work: at - 1 } }, "seen");
        assert.deepEqual((await app.hello(user)).seen, marks);
        assert.deepEqual((await app.hello(guest)).seen, { sessions: {}, groups: {} });
        await post({ restore: { 1: 0, 2: at - 100 } }, "seen");
        assert.deepEqual((await app.hello(user)).seen, {
            sessions: { 2: at - 100 },
            groups: marks.groups,
        });
    } finally {
        for (const tab of [phone, desktop, other]) {
            app.detach(tab.client);
        }
    }
});

test("user attention: invalid writes, scoped and stale identities cannot mutate; retention is bounded", async () => {
    const user = app.config.addUser("Writer", "guest").user;
    const at = Date.now();
    const sessions = Object.fromEntries(Array.from({ length: 2048 }, (_, i) => [i + 1, at - i]));
    const update = (body: Record<string, unknown>) => app.userAttention.update(user, body);

    for (const body of [
        { groups: { constructor: at } },
        { sessions: { 1: "x" } },
        { restore: [] },
        { sessions: { ...sessions, 2049: at } },
    ]) {
        await assert.rejects(update(body), { status: 400 });
    }

    await update({ sessions });
    await update({ sessions: { 2049: at }, groups: { expired: 1, future: at + 86400000 } });
    const seen = (await app.hello(user)).seen!;

    assert.equal(Object.keys(seen.sessions).length, 2048);
    assert.equal(seen.sessions[2048], undefined);
    assert.equal(seen.groups.expired, undefined);
    assert.ok(seen.groups.future! < at + 86400000);

    for (const denied of [
        { ...user, role: "viewer" as const },
        { ...user, sessions: ["1"] },
        { ...user, id: "gone" },
    ]) {
        assert.deepEqual(await app.userAttention.hello(denied), {});
        await assert.rejects(app.userAttention.update(denied, { sessions }), { status: 403 });
    }
});

test("same-revision HTTP writers cannot overwrite each other; reads and fan-out are per person", async () => {
    const me = owner(app);
    const guest = app.config.addUser("Guest", "guest").user;
    const mine = fakeTab(undefined, me);
    const theirs = fakeTab(undefined, guest);

    await app.attach(mine.client);
    await app.attach(theirs.client);

    try {
        assert.deepEqual((await app.hello(me)).sidebarLayout, { rev: 0, layout: null });
        const alternate = { ...layout, pinned: [] };
        const replies = await Promise.all(
            [layout, alternate].map(async (value) => {
                const response = await post({ user: me.id, rev: 0, layout: value });

                assert.equal(response.status, 200);

                return response.json();
            }),
        );
        const accepted = replies.find((reply) => reply.accepted);
        const rejected = replies.find((reply) => !reply.accepted);

        assert.equal(accepted.rev, 1);
        assert.deepEqual(rejected, { ...accepted, accepted: false });
        assert.deepEqual(
            (await (await fetch(`${base}/me`)).json()).sidebarLayout,
            mine.last("sidebar-layout"),
        );
        assert.deepEqual(mine.last("sidebar-layout"), { rev: 1, layout: accepted.layout });
        assert.equal(theirs.last("sidebar-layout"), undefined);
        assert.deepEqual((await app.hello(guest)).sidebarLayout, { rev: 0, layout: null });
        assert.equal((await post({ user: guest.id, rev: 0, layout })).status, 409);
        await app.sidebarLayout.set(guest, { user: guest.id, rev: 0, layout });
        assert.deepEqual(theirs.last("sidebar-layout"), { rev: 1, layout });
        assert.deepEqual((await app.hello(me)).sidebarLayout, { rev: 1, layout: accepted.layout });
    } finally {
        app.detach(mine.client);
        app.detach(theirs.client);
    }
});

test("invalid layouts leave stored data alone and viewer/scoped streams get no sync field or events", async () => {
    const me = owner(app);
    const before = (await app.hello(me)).sidebarLayout!;

    for (const invalid of [
        { ...layout, unread: [0] },
        { ...layout, collapsedBots: ["!!om"] },
        { ...layout, filter: "all" },
        { ...layout, sessionPins: [Number.MAX_SAFE_INTEGER + 1] },
        { ...layout, pinnedSessions: JSON.parse('{"__proto__":[1]}') },
        { ...layout, pinned: ["folder:test"] },
        { ...layout, folders: Array.from({ length: 129 }, () => layout.folders[0]) },
        { ...layout, botOrder: Array(512).fill("a".repeat(128)) },
    ]) {
        assert.equal((await post({ user: me.id, rev: before.rev, layout: invalid })).status, 400);
    }

    assert.deepEqual((await app.hello(me)).sidebarLayout, before);

    for (const [role, scope] of [
        ["viewer", undefined],
        ["guest", ["1"]],
    ] as const) {
        const { user } = app.config.addUser(
            role,
            role,
            scope === undefined ? undefined : [...scope],
        );
        const tab = fakeTab(undefined, user);

        await app.attach(tab.client);

        try {
            assert.equal(Object.hasOwn(tab.last("hello")!, "sidebarLayout"), false);
            await assert.rejects(app.sidebarLayout.set(user, { user: user.id, rev: 0, layout }), {
                status: 403,
            });
            await app.sidebarLayout.set(me, {
                user: me.id,
                rev: (await app.hello(me)).sidebarLayout!.rev,
                layout,
            });
            assert.equal(tab.last("sidebar-layout"), undefined);
        } finally {
            app.detach(tab.client);
        }
    }
});

test("pinnedRoutines and pinnedPulses validate, persist, survive older clients, and clear explicitly", async () => {
    const me = owner(app);
    const start = (await app.hello(me)).sidebarLayout!;
    const withOptIns = {
        ...layout,
        pinnedRoutines: ["42:daily-check"],
        pinnedPulses: ["work"],
    };
    const saved = await app.sidebarLayout.set(me, {
        user: me.id,
        rev: start.rev,
        layout: withOptIns,
    });

    assert.equal(saved.accepted, true);
    assert.deepEqual(saved.layout!.pinnedRoutines, ["42:daily-check"]);
    assert.deepEqual(saved.layout!.pinnedPulses, ["work"]);

    // Older tab omitting the new optional keys preserves them.
    const olderSave = await app.sidebarLayout.set(me, {
        user: me.id,
        rev: saved.rev,
        layout: { ...layout, botOrder: ["work"] },
    });

    assert.equal(olderSave.accepted, true);
    assert.deepEqual(olderSave.layout!.pinnedRoutines, ["42:daily-check"]);
    assert.deepEqual(olderSave.layout!.pinnedPulses, ["work"]);

    // Explicit empty arrays clear them.
    const cleared = await app.sidebarLayout.set(me, {
        user: me.id,
        rev: olderSave.rev,
        layout: { ...layout, pinnedRoutines: [], pinnedPulses: [] },
    });

    assert.equal(cleared.accepted, true);
    assert.deepEqual(cleared.layout!.pinnedRoutines, []);
    assert.deepEqual(cleared.layout!.pinnedPulses, []);

    for (const invalid of [
        { ...layout, pinnedRoutines: ["1:constructor"] },
        { ...layout, pinnedRoutines: ["0:daily"] },
        { ...layout, pinnedRoutines: ["bad-key"] },
        { ...layout, pinnedPulses: ["__proto__"] },
        {
            ...layout,
            pinnedPulses: Array.from({ length: 129 }, (_, i) => `bot-${i}`),
        },
    ]) {
        assert.equal((await post({ user: me.id, rev: cleared.rev, layout: invalid })).status, 400);
    }
});
