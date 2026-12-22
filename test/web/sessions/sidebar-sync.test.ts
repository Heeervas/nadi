import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error: browser module without types.
import { SidebarSync } from "../../../web/sessions/list/sidebar-sync.js";

const LAYOUT = "nadi.sidebarLayout";
const BACKUP = "nadi.layoutBeforeSync";
const layout = {
    pinned: ["bot:work"],
    pinnedSessions: {},
    folders: [{ id: "some-folder", name: "Work", items: ["bot:work"], separatorAfter: true }],
    topOrder: ["folder:some-folder"],
    botOrder: ["work"],
    sessionPins: [4],
};

type Layout = typeof layout & {
    unread?: number[];
    collapsedBots?: string[];
    pinnedRoutines?: string[];
    pinnedPulses?: string[];
};
type Post = { user: string; rev: number; layout: Layout };
type Reply = { accepted?: boolean; rev: number; layout: Layout };
const tick = () => new Promise<void>((done) => setImmediate(done));

function browser(disk = new Map<string, string>()) {
    const posts: (Post & ReturnType<typeof Promise.withResolvers<Reply>>)[] = [];
    const warnings: string[] = [];
    let state: { sidebarLayout: Layout & { filter: string }; botOrder: string[]; pinned: number[] };
    let backupAllowed = true;
    const sync = new SidebarSync({
        raw: (key: string) => disk.get(key) ?? disk.get(key.replace(/^nadi\./, "pocket.")) ?? null,
        save(key: string, value: unknown) {
            if (key === BACKUP && !backupAllowed) {
                return false;
            }

            disk.set(key, JSON.stringify(value));

            return true;
        },
        paint: (next: typeof state) => {
            state = next;
        },
        warn: () => warnings.push("did not sync"),
        post(body: Post) {
            const pending = Promise.withResolvers<Reply>();

            posts.push({ ...body, ...pending });

            return pending.promise;
        },
    });

    return {
        sync,
        disk,
        posts,
        warnings,
        state: () => state,
        forbidBackup: () => {
            backupAllowed = false;
        },
    };
}

test("an upgraded browser seeds missing fields even at the cached revision; explicit remote clears win", () => {
    const disk = new Map([
        ["nadi.sidebarSync", JSON.stringify({ user: "A", rev: 1, dirty: false })],
        ["nadi.unread", "[7]"],
        ["nadi.collapsedBots", '["!om","work"]'],
    ]);
    const a = browser(disk);

    a.sync.hello("A", { rev: 1, layout });
    assert.deepEqual(a.posts[0]?.layout.unread, [7]);
    assert.deepEqual(a.posts[0]?.layout.collapsedBots, ["!om", "work"]);
    a.sync.receive({ rev: 2, layout: { ...layout, unread: [], collapsedBots: [] } });
    assert.equal(disk.get("nadi.unread"), "[]");
    assert.equal(disk.get("nadi.collapsedBots"), "[]");
    a.sync.edit({ unread: [3], collapsedBots: ["helper"] });
    a.sync.hello("B", { rev: 0, layout: null });
    assert.equal(disk.get("nadi.unread"), "[]");
    assert.equal(disk.get("nadi.collapsedBots"), "[]");
});

test("legacy first seed and a competing first post both preserve the unsynced raw cache", async () => {
    const legacy = '[ "legacy" ]';
    const local = JSON.stringify({ folders: layout.folders });
    const a = browser(
        new Map([
            ["pocket.botOrder", legacy],
            [LAYOUT, local],
        ]),
    );
    const clean = browser();

    clean.sync.hello("A", { rev: 0, layout: null });
    assert.equal(clean.posts.length, 0);
    a.sync.hello("A", { rev: 0, layout: null });
    assert.deepEqual(a.posts[0]!.layout.botOrder, ["legacy"]);
    assert.deepEqual(a.posts[0]!.layout.folders, layout.folders);
    a.posts[0]!.resolve({ accepted: false, rev: 1, layout });
    await tick();
    assert.deepEqual(a.state().botOrder, ["work"]);
    assert.deepEqual(a.state().pinned, [4]);
    assert.deepEqual(JSON.parse(a.disk.get(BACKUP)!), {
        [LAYOUT]: local,
        "nadi.botOrder": legacy,
        "nadi.pinned": null,
        "nadi.unread": null,
        "nadi.collapsedBots": null,
    });
    a.sync.receive({ rev: 2, layout: { ...layout, sessionPins: [] } });
    assert.equal(JSON.parse(a.disk.get(BACKUP)!)["nadi.botOrder"], legacy);
    assert.equal(a.posts.length, 1);
});

test("a pin projected into the other list by the server replaces the optimistic draft", async () => {
    const a = browser();

    a.sync.hello("A", { rev: 1, layout });
    a.sync.edit({ pinned: [4, 9] });
    const first = a.posts[0]!;

    first.resolve({
        accepted: true,
        rev: 2,
        layout: { ...first.layout, pinnedSessions: { work: [9] } },
    });
    await tick();
    assert.deepEqual(a.state().sidebarLayout.pinnedSessions, { work: [9] });
    assert.equal(a.posts.length, 1);
});

test("queued global pin survives a projected reply without removing the bot pin", async () => {
    const a = browser();

    a.sync.hello("A", { rev: 1, layout });
    a.sync.edit({ pinned: [4, 9] });
    a.sync.edit({ pinned: [4, 9, 10] });
    const projected = { ...a.posts[0]!.layout, pinnedSessions: { work: [9] } };

    a.posts[0]!.resolve({ accepted: true, rev: 2, layout: projected });
    await tick();
    assert.deepEqual(a.state().pinned, [4, 9, 10]);
    assert.deepEqual(a.state().sidebarLayout.pinnedSessions, projected.pinnedSessions);
    assert.equal(a.posts[1]!.rev, 2);
    assert.deepEqual(a.posts[1]!.layout, { ...projected, sessionPins: [4, 9, 10] });
});

test("a projected echo keeps queued unread, collapse and edits to both pin lists", async () => {
    const a = browser();

    a.sync.hello("A", { rev: 1, layout });
    a.sync.edit({ pinned: [4, 9] });
    const queued = { unread: [7], collapsedBots: ["work"] };

    a.sync.edit({
        ...queued,
        pinned: [9, 10],
        sidebarLayout: { ...a.state().sidebarLayout, pinnedSessions: { work: [11] } },
    });
    const projected = {
        ...a.posts[0]!.layout,
        sessionPins: [4, 9, 8],
        pinnedSessions: { work: [9] },
    };

    a.sync.receive({ rev: 2, layout: projected });
    assert.equal(a.disk.get("nadi.unread"), "[7]");
    assert.equal(a.disk.get("nadi.collapsedBots"), '["work"]');
    a.posts[0]!.resolve({ accepted: true, rev: 2, layout: projected });
    await tick();
    assert.deepEqual(a.posts[1]!.layout, {
        ...projected,
        ...queued,
        sessionPins: [9, 8, 10],
        pinnedSessions: { work: [11, 9] },
    });
});

for (const echo of [false, true]) {
    test(`a rejected next revision discards the queued draft (echo first: ${echo})`, async () => {
        const a = browser();

        a.sync.hello("A", { rev: 1, layout });
        a.sync.edit({ pinned: [4, 9] });
        a.sync.edit({ unread: [7] });
        const winner = { rev: 2, layout: { ...layout, sessionPins: [5], unread: [] } };

        if (echo) {
            a.sync.receive(winner);
        }

        a.posts[0]!.resolve({ ...winner, accepted: false });
        await tick();
        assert.deepEqual(a.state().pinned, [5]);
        assert.equal(a.disk.get("nadi.unread"), "[]");
        assert.equal(a.posts.length, 1);
    });
}

test("one in-flight post; an early echo preserves subsequent edits and older updates do not rewind", async () => {
    const a = browser();

    a.sync.hello("A", { rev: 1, layout });
    a.sync.edit({ pinned: [2] });
    a.sync.edit({ botOrder: ["next"] });
    assert.equal(a.posts.length, 1);
    a.sync.receive({ rev: 2, layout: a.posts[0]!.layout });
    a.sync.receive({ rev: 1, layout });
    assert.deepEqual(a.state().botOrder, ["next"]);
    a.posts[0]!.resolve({ accepted: true, rev: 2, layout: a.posts[0]!.layout });
    await tick();
    assert.equal(a.posts[1]!.rev, 2);
    assert.deepEqual(a.posts[1]!.layout.botOrder, ["next"]);
    assert.deepEqual(a.posts[1]!.layout.sessionPins, [2]);
});

test("an offline edit survives reload or poll resume; a view edit does not post", async () => {
    const a = browser();

    a.sync.hello("A", { rev: 1, layout });
    a.sync.edit({ sidebarLayout: { ...a.state().sidebarLayout, filter: "bots" } });
    assert.equal(a.posts.length, 0);
    a.sync.edit({ pinned: [2] });
    a.sync.pause();
    a.posts[0]!.reject(new Error("offline"));
    await tick();
    a.sync.resume();
    assert.equal(a.posts[1]!.rev, 1);
    const reloaded = browser(a.disk);

    reloaded.sync.hello("A", { rev: 1, layout });
    assert.deepEqual(reloaded.posts[0]!.layout.sessionPins, [2]);
    a.sync.receive({ rev: 2, layout: { ...layout, sessionPins: [5] } });
    assert.deepEqual(a.state().pinned, [5]);
    assert.equal(a.state().sidebarLayout.filter, "bots");
});

test("a storage event does not post or upgrade an older tab's draft revision", async () => {
    const a = browser();
    const b = browser(a.disk);

    a.sync.hello("A", { rev: 1, layout });
    b.sync.hello("A", { rev: 1, layout });
    const newer = { ...layout, folders: [{ ...layout.folders[0]!, name: "Renamed" }] };

    a.sync.receive({ rev: 2, layout: newer });
    b.sync.storage(LAYOUT);
    assert.equal(b.posts.length, 0);
    assert.equal(b.state().sidebarLayout.folders[0]!.name, "Work");
    b.sync.edit({ pinned: [7] });
    assert.equal(b.posts[0]!.rev, 1);
    assert.equal(a.disk.get("nadi.pinned"), "[4]", "a stale edit does not stamp the shared cache");
    b.posts[0]!.resolve({ accepted: false, rev: 2, layout: newer });
    await tick();
    assert.equal(b.state().sidebarLayout.folders[0]!.name, "Renamed");
    assert.deepEqual(b.state().pinned, [4]);
});

test("a lost reply and broadcast do not turn our committed reorder into a competing edit", async () => {
    const a = browser();

    a.sync.hello("A", { rev: 4, layout: { ...layout, botOrder: ["work", "helper"] } });
    a.sync.edit({ botOrder: ["helper", "work"] });
    a.sync.edit({
        sidebarLayout: {
            ...a.state().sidebarLayout,
            folders: [{ ...layout.folders[0]!, name: "Renamed" }],
        },
    });
    a.sync.pause();
    a.posts[0]!.reject(new Error("reply lost"));
    await tick();
    a.sync.hello("A", { rev: 5, layout: a.posts[0]!.layout });

    assert.equal(a.state().sidebarLayout.folders[0]!.name, "Renamed");
    assert.equal(a.posts[1]!.rev, 5);
    assert.equal(a.posts[1]!.layout.folders[0]!.name, "Renamed");
});

test("a stale tab's view edit does not overwrite another tab's offline draft", () => {
    const a = browser();
    const b = browser(a.disk);

    a.sync.hello("A", { rev: 4, layout });
    b.sync.hello("A", { rev: 4, layout });
    a.sync.pause();
    b.sync.pause();
    a.sync.edit({
        sidebarLayout: {
            ...a.state().sidebarLayout,
            folders: [{ ...layout.folders[0]!, name: "Renamed" }],
        },
    });
    b.sync.edit({ sidebarLayout: { ...b.state().sidebarLayout, filter: "bots" } });
    const reloaded = browser(a.disk);

    reloaded.sync.hello("A", { rev: 4, layout });
    assert.equal(reloaded.state().sidebarLayout.folders[0]!.name, "Renamed");
    assert.equal(reloaded.state().sidebarLayout.filter, "bots");
    assert.equal(reloaded.posts[0]!.layout.folders[0]!.name, "Renamed", "the draft is still dirty");
    assert.equal(b.posts.length, 0);
});

test("backup refusal and 400 keep the local layout; an account change blocks stale replies and painting", async () => {
    const a = browser(new Map([["pocket.botOrder", '["legacy"]']]));

    a.forbidBackup();
    a.sync.hello("A", { rev: 1, layout });
    assert.deepEqual(a.state().botOrder, ["legacy"]);
    assert.equal(a.warnings.length, 1);
    a.sync.hello("A", { rev: 0, layout: null });
    a.posts[0]!.reject({ status: 400 });
    await tick();
    assert.deepEqual(a.state().botOrder, ["legacy"]);
    assert.equal(a.warnings.length, 2);
    a.sync.resume();
    a.sync.hello("B", undefined);
    a.posts[1]!.resolve({ accepted: true, rev: 1, layout });
    await tick();
    assert.deepEqual(a.state().botOrder, []);
    assert.deepEqual(a.state().pinned, []);
    a.sync.hello("B", { rev: 0, layout: null });
    assert.equal(a.posts.length, 2, "no previous-account seed");
});

for (const echo of [false, true]) {
    test(`pinnedRoutines and pinnedPulses deltas survive a rejected revision conflict (echo first: ${echo})`, async () => {
        const a = browser();
        const base = { ...layout, pinnedRoutines: ["10:r1"], pinnedPulses: ["om"] };

        a.sync.hello("A", { rev: 1, layout: base });
        a.sync.edit({
            sidebarLayout: {
                ...a.state().sidebarLayout,
                pinnedRoutines: ["10:r1", "20:r2"],
                pinnedPulses: ["om", "work"],
            },
        });
        const winner = {
            rev: 2,
            layout: {
                ...base,
                sessionPins: [5],
                pinnedRoutines: ["10:r1", "30:r3"],
                pinnedPulses: ["om", "coach"],
            },
        };

        if (echo) {
            a.sync.receive(winner);
        }

        a.posts[0]!.resolve({ ...winner, accepted: false });
        await tick();
        assert.deepEqual(a.state().pinned, [5]);
        assert.deepEqual(a.state().sidebarLayout.pinnedRoutines, ["10:r1", "30:r3", "20:r2"]);
        assert.deepEqual(a.state().sidebarLayout.pinnedPulses, ["om", "coach", "work"]);
        assert.equal(a.posts.length, 2);
        assert.equal(a.posts[1]!.rev, 2);
        assert.deepEqual(a.posts[1]!.layout.pinnedRoutines, ["10:r1", "30:r3", "20:r2"]);
        assert.deepEqual(a.posts[1]!.layout.pinnedPulses, ["om", "coach", "work"]);
    });
}

test("clean stale cache on startup does not resurrect opt-ins removed on another device", () => {
    const disk = new Map([
        ["nadi.sidebarSync", JSON.stringify({ user: "A", rev: 1, dirty: false })],
        [
            LAYOUT,
            JSON.stringify({
                ...layout,
                pinnedRoutines: ["10:r1"],
                pinnedPulses: ["work"],
            }),
        ],
    ]);
    const a = browser(disk);

    a.sync.hello("A", {
        rev: 2,
        layout: { ...layout, pinnedRoutines: [], pinnedPulses: [] },
    });
    assert.deepEqual(a.state().sidebarLayout.pinnedRoutines, []);
    assert.deepEqual(a.state().sidebarLayout.pinnedPulses, []);
    assert.equal(a.posts.length, 0);
});

test("two broadcasts before a rejected POST still preserve the local opt-in delta", async () => {
    const a = browser();
    const base = { ...layout, pinnedRoutines: ["10:r1"], pinnedPulses: ["om"] };

    a.sync.hello("A", { rev: 1, layout: base });
    a.sync.edit({
        sidebarLayout: {
            ...a.state().sidebarLayout,
            pinnedRoutines: ["10:r1", "20:r2"],
            pinnedPulses: ["om", "work"],
        },
    });
    a.sync.receive({
        rev: 2,
        layout: { ...base, pinnedRoutines: ["10:r1", "30:r3"], pinnedPulses: ["om"] },
    });
    a.sync.receive({
        rev: 3,
        layout: { ...base, pinnedRoutines: ["10:r1", "30:r3"], pinnedPulses: ["om", "coach"] },
    });
    a.posts[0]!.resolve({
        accepted: false,
        rev: 2,
        layout: { ...base, pinnedRoutines: ["10:r1", "30:r3"], pinnedPulses: ["om"] },
    });
    await tick();
    assert.deepEqual(a.state().sidebarLayout.pinnedRoutines, ["10:r1", "30:r3", "20:r2"]);
    assert.deepEqual(a.state().sidebarLayout.pinnedPulses, ["om", "coach", "work"]);
    assert.equal(a.posts.length, 2);
    assert.equal(a.posts[1]!.rev, 3);
});
