import { fingerprint, prefixKey } from "../../../web/text-hash.js";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, beforeEach, test } from "node:test";

const makeStorage = () => {
    const map = new Map<string, string>();

    return {
        getItem: (k: string) => map.get(k) ?? null,
        setItem: (k: string, v: string) => void map.set(k, String(v)),
        removeItem: (k: string) => void map.delete(k),
        clear: () => map.clear(),
    };
};

const listeners = new Map<string, Set<(ev: unknown) => void>>();
const addEventListener = (type: string, fn: (ev: unknown) => void) =>
    void listeners.set(type, (listeners.get(type) ?? new Set()).add(fn));

const noop = () => {};

const realSetInterval = globalThis.setInterval;

class FakeEventSource {
    static latest: FakeEventSource | null = null;
    handlers = new Map<string, ((ev: { data: string }) => void)[]>();
    onerror: () => void = noop;
    url: string;
    constructor(url: string) {
        this.url = url;
        FakeEventSource.latest = this;
    }
    addEventListener(name: string, fn: (ev: { data: string }) => void) {
        this.handlers.set(name, [...(this.handlers.get(name) ?? []), fn]);
    }
    emit(name: string, payload: unknown) {
        const data = JSON.stringify(payload);

        (this.handlers.get(name) ?? []).forEach((fn) => fn({ data }));
    }
    close() {}
}

const asked: string[] = [];
let signedOut = false;

Object.assign(globalThis, {
    localStorage: makeStorage(),
    sessionStorage: makeStorage(),
    indexedDB: {},
    location: { pathname: "/", search: "", hostname: "localhost", href: "http://localhost/" },
    history: { state: null, pushState: noop, replaceState: noop },
    document: {
        hidden: false,
        visibilityState: "visible",
        documentElement: { dataset: {} },
        addEventListener,
        removeEventListener: noop,
    },
    window: globalThis,
    addEventListener,
    removeEventListener: noop,
    dispatchEvent: () => true,
    matchMedia: (query: string) => ({
        matches: query.includes("700px"),
        addEventListener: noop,
        removeEventListener: noop,
    }),
    fetch: async (url: string) => {
        asked.push(String(url));

        return url === "/api/me" && signedOut
            ? new Response("{}", { status: 401 })
            : new Response(url === "/api/groups" ? '{"groups":[]}' : "{}", { status: 200 });
    },
    EventSource: FakeEventSource,
    BroadcastChannel: class {
        postMessage() {}
        close() {}
        addEventListener() {}
    },
    MessageChannel: class {
        port1 = { onmessage: null, postMessage: noop, close: noop };
        port2 = { postMessage: noop, close: noop };
    },
    requestAnimationFrame: noop,
    cancelAnimationFrame: noop,
    setInterval: (...args: Parameters<typeof setInterval>) => realSetInterval(...args).unref(),
});

type DiskInfo = { id: number; owner: string; build: string; size: number; usedAt: number };
const diskStore = new Map<number, { info: DiskInfo; record: unknown }>();
const diskLog = { clears: 0, drops: 0, saves: 0, reads: 0 };
let holdSaveId: number | null = null;
let releaseSave: (() => void) | null = null;
let saveStarted: (() => void) | null = null;

const mockDisk = {
    async save(id: number, record: unknown, info: Omit<DiskInfo, "id" | "usedAt">) {
        diskLog.saves++;

        if (holdSaveId === id) {
            saveStarted?.();
            await new Promise<void>((r) => void (releaseSave = r));
            holdSaveId = null;
        }

        diskStore.set(id, { info: { id, ...info, usedAt: Date.now() }, record });
    },
    read: async (id: number) => (diskLog.reads++, diskStore.get(id)),
    async drop(pred: (info: DiskInfo) => boolean) {
        diskLog.drops++;
        [...diskStore].forEach(([id, entry]) => pred(entry.info) && diskStore.delete(id));
    },
    clear: async () => {
        diskLog.clears++;
        diskStore.clear();
    },
    list: async () => [...diskStore.values()].map((e) => e.info),
};

(globalThis as Record<string, unknown>).__mockDisk = mockDisk;
const diskStub = `data:text/javascript,${encodeURIComponent("const d=globalThis.__mockDisk;export const save=d.save,read=d.read,drop=d.drop,clear=d.clear,list=d.list;")}`;
const purifyStub = `data:text/javascript,${encodeURIComponent("export default {addHook(){},sanitize:s=>s};")}`;
const hooks = registerHooks({
    resolve(spec, ctx, next) {
        if (spec === "../list/session-cache.js" && ctx.parentURL?.endsWith("/store.js")) {
            return { url: diskStub, shortCircuit: true };
        }

        return spec === "dompurify" ? { url: purifyStub, shortCircuit: true } : next(spec, ctx);
    },
});

// @ts-expect-error Browser modules without declarations.
const storeMod = await import("../../../web/sessions/stream/store.js");
// @ts-expect-error Browser modules without declarations.
const { sameRowProps } = await import("../../../web/sessions/list/session-row-memo.js");
// @ts-expect-error Browser modules without declarations.
const slices = await import("../../../web/app-slices.js");
// @ts-expect-error Browser modules without declarations.
const panesMod = await import("../../../web/sessions/panes/panes.js");

const { confirmedView, emptyView, mergeAgent } = (await import(
    new URL("../../../web/sessions/stream/store-reactivity.js", import.meta.url).href
)) as { [name: string]: any };

hooks.deregister();

const {
    store,
    shallowEqual,
    reconcileSessions,
    getSessionIndex,
    getGroupIndex,
    planSessionEviction,
    connect,
    navigate,
    prefetchDevice,
    start,
} = storeMod;
const flush = (ms = 20) => new Promise<void>((r) => setTimeout(r, ms));
const makeSession = (id: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    id,
    title: `Chat ${id}`,
    cwd: "/tmp/p",
    updatedAt: 1000 + id,
    busy: false,
    waiting: false,
    archived: false,
    ...extra,
});
const hello = (build = "b1", user: Record<string, unknown> = { id: "u1", role: "owner" }) => ({
    user,
    users: [user],
    models: [],
    guard: null,
    server: { build, deviceCache: true, home: "/home/u1" },
    seen: {},
    themes: [],
});
const fullView = (id: number, subagents: { conversationId: number }[] = []) => ({
    full: true,
    conversation: { id, title: `Chat ${id}` },
    entries: [{ id: 1, kind: "user", text: "hi" }],
    order: [1],
    live: { busy: false },
    subagents,
});

after(() => (listeners.get("pagehide") ?? []).forEach((fn) => fn({})));

beforeEach(() => {
    diskStore.clear();
    Object.assign(diskLog, { clears: 0, drops: 0, saves: 0, reads: 0 });
    holdSaveId = releaseSave = saveStarted = null;
    store.set({
        me: { id: "u1", role: "owner" },
        server: { build: "b1", deviceCache: true, home: "/home/u1" },
        sessions: [],
        sessionsLoaded: false,
        conversationId: null,
        rooms: {},
        notices: [],
    });
});

test("store.select fires only on slice changes while store.subscribe stays compatible", () => {
    const raw: number[] = [];
    const selected: [unknown, unknown][] = [];
    const shallowCalls: unknown[] = [];

    const offRaw = store.subscribe((s: { notices: unknown[] }) => raw.push(s.notices.length));
    const offId = store.select(
        (s: { conversationId: number | null }) => s.conversationId,
        (n: unknown, p: unknown) => selected.push([p, n]),
    );
    const offShallow = store.select(
        (s: { conversationId: number | null; drawer: boolean }) => ({
            id: s.conversationId,
            drawer: s.drawer,
        }),
        (n: unknown) => shallowCalls.push(n),
        shallowEqual,
    );

    store.set({ notices: [{ id: 1, level: "info", message: "ping" }] });
    store.set({});
    assert.deepEqual([raw.length, selected.length, shallowCalls.length], [2, 0, 0]);

    store.set({ conversationId: 7 });
    store.set({ conversationId: 7, notices: [] });
    assert.deepEqual(selected, [[null, 7]]);
    assert.deepEqual(shallowCalls, [{ id: 7, drawer: false }]);

    offRaw();
    offId();
    offShallow();
    store.set({ conversationId: 8 });
    assert.equal(selected.length, 1);
});

test("app-slices react to peekSeen/groupSeen, lineage spend/subagentsHeld, and openBeside with drawer closed", () => {
    const s1 = makeSession(1);
    const s2 = makeSession(2);

    store.set({
        me: { id: "u1", role: "owner" },
        sessions: [s1, s2],
        sessionsLoaded: true,
        conversationId: 1,
        drawer: false,
        groups: [{ id: "g1", name: "Core" }],
    });

    const hits = { side: 0, peeks: 0, tabs: 0, strips: 0, shell: 0 };
    const offs = [
        store.select(slices.selectSidebar, () => void hits.side++, shallowEqual),
        store.select(slices.selectPeeks, () => void hits.peeks++, shallowEqual),
        store.select(slices.selectChatTabs, () => void hits.tabs++, shallowEqual),
        store.select(slices.selectSessionStrips, () => void hits.strips++, shallowEqual),
        store.select(slices.selectAppShell, () => void hits.shell++, shallowEqual),
    ];

    // Mark-seen (`peekSeen` / `groupSeen`) fires sidebar, peeks, tabs without touching `sessions`.
    store.set({ peekSeen: { 2: 999 } });
    assert.equal(hits.side, 1);
    assert.equal(hits.peeks, 1);
    assert.equal(hits.tabs, 1);
    store.set({ groupSeen: { g1: 888 } });
    assert.equal(hits.side, 2);
    assert.equal(hits.tabs, 2);

    // Lineage strip reacts to `subagentsHeld` and `view.conversation.spend` (plus `peekSeen` above).
    const beforeStrips = hits.strips;

    store.set((s: { view: Record<string, unknown> }) => ({
        view: { ...s.view, subagentsHeld: 1, conversation: { id: 1, spend: 0.25 } },
    }));
    assert.equal(hits.strips, beforeStrips + 1);

    // `openBeside` with `drawer` already `false` still notifies `selectAppShell` via `paneLayoutRev`.
    assert.equal(hits.shell, 0);
    panesMod.openBeside(2);
    assert.equal(hits.shell, 1);

    offs.forEach((off) => off());
});

test("reconcileSessions preserves unchanged refs, detects nested edits, and caches indexes", () => {
    const bot = { id: "om", name: "Om", main: true };
    const before = [
        makeSession(1, { bot, worktree: { branch: "main" } }),
        makeSession(2, { approval: { id: "a1", tool: "bash" }, forkedFrom: { id: 1 } }),
        makeSession(3, { delegatedFrom: { id: 1 } }),
    ];

    assert.equal(reconcileSessions(before, structuredClone(before)), before);
    const incoming = structuredClone(before);

    (incoming[1]!.approval as { id: string }).id = "a2";
    const updated = reconcileSessions(before, incoming);

    assert.notEqual(updated, before);
    assert.equal(updated[0], before[0]);
    assert.notEqual(updated[1], before[1]);
    assert.equal(updated[2], before[2]);

    const idx = getSessionIndex(updated);

    assert.equal(idx, getSessionIndex(updated));
    assert.equal(idx.sessionsById.get(1), updated[0]);
    assert.equal(idx.botsById.get("om"), updated[0]);
    assert.equal(idx.botObjectsById.get("om"), bot);

    const groups = [{ id: "g1", name: "Core" }];

    assert.equal(getGroupIndex(groups), getGroupIndex(groups));
    assert.equal(getGroupIndex(groups).get("g1")?.name, "Core");

    const row = { session: updated[0], open: false, branches: [true, false], linkedBusy: false };

    assert.equal(sameRowProps(row, { ...row, branches: [true, false] }), true);
    assert.equal(sameRowProps(row, { ...row, branches: [true, true] }), false);
    assert.equal(sameRowProps(row, { ...row, linkedBusy: true }), false);
});

test("selective eviction drops removed session + subagents while preserving surviving IDB entries", async () => {
    connect();
    const es = FakeEventSource.latest!;

    es.emit("hello", hello("b1"));
    es.emit("sessions", [makeSession(1), makeSession(2), makeSession(3)]);

    for (const id of [1, 2, 3, 101, 201]) {
        await mockDisk.save(
            id,
            {
                format: 1,
                view: {
                    conversation: { id },
                    build: "b1",
                    run: "b1",
                    entries: new Map(),
                    order: [1],
                },
            },
            { owner: "o", build: "b1", size: 10 },
        );
    }

    store.set({ conversationId: 1 });
    es.emit("view", fullView(1, [{ conversationId: 101 }]));
    store.set({ conversationId: 2 });
    es.emit("view", fullView(2, [{ conversationId: 201 }]));
    diskLog.clears = 0;

    es.emit("sessions", [makeSession(2), makeSession(3)]);
    await flush();

    assert.deepEqual(
        [
            diskLog.clears,
            diskStore.has(1),
            diskStore.has(101),
            diskStore.has(2),
            diskStore.has(3),
            diskStore.has(201),
        ],
        [0, false, false, true, true, true],
    );
});

test("uncertain subagent linkage and bulk drops safely fall back to full forgetKept()", () => {
    const before = [1, 2, 3, 4, 5, 6].map((id) => makeSession(id));

    assert.equal(
        planSessionEviction(before, [before[0]], { parentMap: new Map(), memoryIds: new Set() })
            .mode,
        "forget",
    );
    assert.equal(
        planSessionEviction(before, before.slice(1), {
            parentMap: new Map(),
            memoryIds: new Set([999]),
        }).mode,
        "forget",
    );
    const linked = planSessionEviction(before, before.slice(1), {
        parentMap: new Map([
            [101, 1],
            [201, 2],
        ]),
        memoryIds: new Set([101, 201]),
    });

    assert.equal(linked.mode, "selective");
    assert.deepEqual(
        [...linked.evictIds].sort((a, b) => a - b),
        [1, 101],
    );
});

test("security invariant: in-flight IDB write cannot resurrect evicted session and active removal stays unsaved (3cabe340)", async () => {
    connect();
    FakeEventSource.latest!.emit("hello", hello("b1"));
    FakeEventSource.latest!.emit("sessions", [makeSession(10), makeSession(20), makeSession(30)]);

    store.set({ conversationId: 10 });
    FakeEventSource.latest!.emit("view", fullView(10));
    holdSaveId = 10;
    const writeStarted = new Promise<void>((r) => void (saveStarted = r));

    navigate(20);
    await flush();
    FakeEventSource.latest!.emit("view", fullView(20));
    await writeStarted;

    // Delete session 10 (in-flight write) and active session 20.
    FakeEventSource.latest!.emit("sessions", [makeSession(30)]);
    assert.equal(store.state.view.build, null);

    releaseSave!();
    await flush();
    assert.equal(diskStore.has(10), false);

    navigate(30);
    await flush(560);
    assert.equal(diskStore.has(20), false);

    // Another run of the server keeps the device's copies, for it to check (protocol 7); other rights wipe them all.
    diskLog.clears = 0;
    FakeEventSource.latest!.emit("hello", hello("b2"));
    assert.equal(diskLog.clears, 0);
    FakeEventSource.latest!.emit("hello", hello("b2", { id: "u1", role: "guest", sessions: [30] }));
    assert.equal(diskLog.clears, 1);
});

type Entry = { id: number; kind: string; text: string };

const OLD: Entry[] = [
    { id: 1, kind: "user", text: "kept one" },
    { id: 2, kind: "assistant", text: "kept two" },
];
const keyOf = (entries: Entry[], from = 0) =>
    prefixKey(
        entries.map((each) => each.id),
        from,
        entries.length,
        (at) => entries[at],
    );

/**
 * Open the page at session 10, kept on the device by run b1 for `owner`: its connection, and whether any of the kept
 * rows, or its old run and calls, were ever in the store.
 */
async function boot(t: { after(fn: () => void): void }, owner = ["u1", "owner", null]) {
    const kept = fingerprint(JSON.stringify(owner));

    localStorage.setItem("nadi.deviceOwner", JSON.stringify(kept));
    diskStore.set(10, {
        info: { id: 10, owner: kept, build: "b1", size: 10, usedAt: 1 },
        record: {
            format: 1,
            view: {
                conversation: { id: 10, title: "Chat 10" },
                build: "b1",
                run: "b1",
                order: [1, 2],
                entries: new Map(OLD.map((each) => [each.id, each])),
                live: { busy: true },
                approvals: [{ id: "stale" }],
                held: [{ key: "stale" }],
                inbox: [{ id: 9 }],
            },
        },
    });
    store.set({ me: undefined, server: null, conversationId: 10, view: emptyView() });
    asked.length = 0;
    const seen = { rows: false, stale: false };

    t.after(
        store.subscribe(({ view }: { view: ReturnType<typeof fullView> & Record<string, any> }) => {
            seen.rows ||= [...(view.entries as unknown as Map<number, Entry>).values()].some(
                (each) => each.text.startsWith("kept"),
            );
            seen.stale ||= view.live.busy || view.held.length > 0 || view.inbox.length > 0;
        }),
    );
    await start();

    return { es: FakeEventSource.latest!, seen };
}

const confirms = { orderFrom: 2, order: [], entries: [], approvals: [], agent: {} };
const texts = () => [...store.state.view.entries.values()].map((each: Entry) => each.text);

test("a restart: kept rows go by name, stay undrawn through hello, and show once the view confirms them", async (t) => {
    const { es, seen } = await boot(t);

    assert.match(es.url, /&p=7&c=10&have=/);
    assert.ok(es.url.endsWith(`have=0.2.${keyOf(OLD)}.b1`));
    es.emit("hello", hello("b2"));
    assert.deepEqual([asked.includes("/api/me"), seen.rows], [false, false]);
    es.emit("view", { ...fullView(10), ...confirms, kept: { from: 0, key: keyOf(OLD) } });
    assert.deepEqual(texts(), ["kept one", "kept two"]);
    assert.deepEqual([store.state.view.run, store.state.view.build], ["b2", "b2"]);
    assert.equal(seen.stale, false, "nothing of the old run, its calls, or its queue");
    assert.equal(FakeEventSource.latest, es, "in one connection");
});

test("a restart whose session changed, or a person whose rights did, never shows the kept rows", async (t) => {
    const changed = await boot(t);

    changed.es.emit("hello", hello("b2"));
    changed.es.emit("view", { ...fullView(10), approvals: [] });
    assert.deepEqual(texts(), ["hi"]);

    // The server's word for another content than the tab holds counts for nothing: it opens again, naming none.
    for (const [user, key] of [
        [{ id: "u1", role: "guest", sessions: [10] }, keyOf(OLD)],
        [{ id: "u1", role: "owner" }, "other"],
    ] as const) {
        const { es, seen } = await boot(t);

        es.emit("hello", hello("b2", user));
        es.emit("view", { ...fullView(10), ...confirms, kept: { from: 0, key } });
        assert.equal(seen.rows, false);
        assert.notEqual(FakeEventSource.latest, es);
        assert.doesNotMatch(FakeEventSource.latest!.url, /have=/);
        assert.equal(diskStore.has(10), false, "gone from the device");
    }

    // Nor is another person's named at all.
    localStorage.setItem("nadi.deviceOwner", '"someone else"');
    store.set({ me: undefined, server: null, conversationId: 10, view: emptyView() });
    await start();
    assert.doesNotMatch(FakeEventSource.latest!.url, /have=/);
    assert.equal(changed.seen.rows, false);
});

/** An update that brings one more entry after two, as the server sends it to a tab it knows has those. */
const append = {
    conversation: { id: 10, title: "Chat 10" },
    orderFrom: 2,
    order: [3],
    entries: [{ id: 3, kind: "user", text: "late" }],
    live: { busy: false },
    approvals: [],
    agent: {},
};

test("an update sent before the full view that confirms the kept rows neither shows nor promotes them", async (t) => {
    const { es, seen } = await boot(t);

    es.emit("hello", hello("b2"));
    es.emit("view", append);
    es.emit("view", { ...append, order: undefined, orderFrom: undefined, entries: [] });
    assert.deepEqual([seen, texts()], [{ rows: false, stale: false }, []]);
    assert.equal(store.state.view.build, null, "nothing to name or keep");
    assert.equal(FakeEventSource.latest, es, "its view is still to come");

    es.emit("view", { ...fullView(10), ...confirms, kept: { from: 0, key: keyOf(OLD) } });
    es.emit("view", append);
    assert.deepEqual(texts(), ["kept one", "kept two", "late"]);
    assert.equal(FakeEventSource.latest, es);
});

test("an update to a shown view that was forgotten, or of another run, opens the session again", async (t) => {
    for (const stale of [{ build: null }, { run: "b0", build: "b0" }]) {
        const { es } = await boot(t);

        es.emit("hello", hello("b1"));
        store.set({ view: { ...store.state.view, ...stale } });
        es.emit("view", append);
        const again = FakeEventSource.latest!;

        assert.notEqual(again, es);
        assert.deepEqual(texts(), []);
        again.emit("hello", hello("b1"));
        again.emit("view", { ...fullView(10), order: [1, 2], entries: OLD });
        again.emit("view", append);
        assert.deepEqual(texts(), ["kept one", "kept two", "late"]);
        assert.equal(FakeEventSource.latest, again, "once");
    }

    // A full view over a forgotten one takes none of its entries, and can be kept again.
    store.set({ view: { ...store.state.view, build: null } });
    FakeEventSource.latest!.emit("view", { ...fullView(10), order: [1, 3] });
    assert.deepEqual([texts(), store.state.view.build], [["hi"], "b1"]);
});

test("another person's hello, or other rights, leaves nothing of the chats on screen", () => {
    const secret = {
        order: [1],
        entries: [{ id: 1, kind: "user", text: "owner only" }],
        agent: { model: "m", instructions: "owner only" },
        approvals: [{ id: "owner only" }],
    };

    const shown = () => {
        const { view, rooms, chat } = store.state;
        const views = [view, ...Object.values(rooms as object).map((room) => room.view)];

        return JSON.stringify([chat, ...views.map((each) => [...each.entries, each])]);
    };

    storeMod.watchRoom(20);

    for (const user of [
        { id: "guest", role: "guest", sessions: [10, 20] },
        { id: "u1", role: "guest", sessions: [10, 20] },
    ]) {
        store.set({ me: { id: "u1", role: "owner" }, conversationId: 10, view: emptyView() });
        connect();
        const es = FakeEventSource.latest!;

        es.emit("hello", { ...hello("b1"), connection: "c1" });
        es.emit("view", { ...fullView(10), ...secret });
        es.emit("view", { ...fullView(20), ...secret, conversationId: 20 });
        es.emit("chat", {
            conversationId: 10,
            full: true,
            messages: [{ id: 1, text: "owner only" }],
        });
        assert.equal(shown().split("owner only").length, 8, "both chats show");

        // The same person's on the same connection (a setting changed) takes nothing away.
        const before = store.state.view;

        es.emit("hello", { ...hello("b1"), connection: "c1" });
        assert.equal(store.state.view, before);

        const mixed: unknown[] = [];
        const off = store.subscribe(
            ({ me }: { me: { role: string } }) =>
                me.role === "guest" && shown().includes("owner only") && mixed.push(shown()),
        );

        es.emit("hello", { ...hello("b1", user), connection: "c1" });
        off();
        assert.deepEqual([store.state.me, mixed], [user, []]);
        assert.doesNotMatch(shown(), /owner only/);
        assert.deepEqual(
            [store.state.view.order, store.state.view.approvals, store.state.view.agent],
            [[], [], null],
        );
        // No view follows a hello on a connection already open: a new one asks for it, naming nothing.
        assert.notEqual(FakeEventSource.latest, es);
        assert.doesNotMatch(FakeEventSource.latest!.url, /have=/);
        FakeEventSource.latest!.emit("hello", { ...hello("b1", user), connection: "c2" });
        FakeEventSource.latest!.emit("view", fullView(10));
        FakeEventSource.latest!.emit("view", { ...fullView(20), conversationId: 20 });
        assert.deepEqual(texts(), ["hi"]);
        assert.equal(store.state.rooms[20].view.order.length, 1, "the room is still followed");
    }

    storeMod.unwatchRoom(20);
});

test("earlier rows asked for before another person's hello stay out of the view after it", async (t) => {
    const { fetch } = globalThis;
    let answer = noop;

    t.after(() => Object.assign(globalThis, { fetch }));
    store.set({ conversationId: 10, view: emptyView() });
    connect();
    FakeEventSource.latest!.emit("hello", hello("b1"));
    FakeEventSource.latest!.emit("view", { ...fullView(10), order: [7, 1] });
    globalThis.fetch = () =>
        new Promise((resolve) => {
            answer = () => resolve(Response.json([{ id: 7, kind: "user", text: "owner only" }]));
        });
    const loaded = storeMod.loadEarlier();

    FakeEventSource.latest!.emit("hello", hello("b1", { id: "guest", role: "guest" }));
    FakeEventSource.latest!.emit("view", { ...fullView(10), order: [7, 1] });
    answer();
    await loaded;
    assert.deepEqual(texts(), ["hi"]);
});

test("the same run shows its kept rows at hello, without the run and calls they were saved with", async (t) => {
    const { es, seen } = await boot(t);

    assert.equal(seen.rows, false);
    es.emit("hello", hello("b1"));
    assert.deepEqual(texts(), ["kept one", "kept two"]);
    assert.deepEqual([store.state.view.approvals, seen.stale], [[], false]);
});

test("only what the server named stays of another run's view, and left-out instructions stay as they were", () => {
    const rows = [...OLD, { id: 3, kind: "user", text: "sent after the connection's `have`" }];
    const view = {
        ...emptyView(),
        conversation: { id: 10 },
        run: "b1",
        build: "b1",
        order: [1, 2, 3],
        entries: new Map(rows.map((each) => [each.id, each])),
    };
    const data = { full: true, orderFrom: 2, kept: { from: 1, key: keyOf(OLD, 1) } };
    const held = confirmedView(view, data, "b2");

    assert.deepEqual([held.order, [...held.entries.keys()], held.run], [[1, 2], [2], "b2"]);
    assert.equal(
        confirmedView({ ...view, build: null }, data, "b2").run,
        "b1",
        "forgotten stays so",
    );

    const said = { instructions: "Be brief." };
    const had = { model: "a", ...said };

    assert.deepEqual(mergeAgent(had, { model: "b" }, true), { model: "b", ...said });
    assert.equal(mergeAgent(had, { instructions: null }, true).instructions, null);
    assert.deepEqual(mergeAgent(had, { model: "b" }, false), { model: "b" }, "an older server");
});

test("a wake asks only for what changed since, and once the open chat shows", async () => {
    const wakes = async (revs: object | undefined, user = { id: "u1", role: "owner" }) => {
        asked.length = 0;
        connect();
        const es = FakeEventSource.latest!;

        es.emit("hello", { ...hello("b1", user), connection: `c${Math.random()}`, revs });
        await flush(150);
        const early = asked.filter((url) => /groups|ui-state$/.test(url));

        es.emit("view", fullView(10));
        await flush(200);
        assert.deepEqual(early, [], "nothing before the open chat's view");

        return asked.filter((url) => /groups|ui-state$/.test(url)).sort();
    };

    const both = ["/api/groups", "/api/ui-state"];

    store.set({ conversationId: 10, view: emptyView(), groupsLoaded: false });
    assert.deepEqual(await wakes({ groups: "g1", uiState: "s1" }), both, "a cold load");
    assert.deepEqual(await wakes({ groups: "g1", uiState: "s1" }), [], "nothing changed");
    assert.deepEqual(await wakes({ groups: "g2", uiState: "s1" }), ["/api/groups"]);
    assert.deepEqual(await wakes(undefined), both, "a server that sends no stamps");
    assert.deepEqual(
        await wakes({ groups: "g2", uiState: "s1" }, { id: "u2", role: "owner" }),
        both,
    );
});

test("a press on a row reads this device alone: no request, no connection, nothing shown", async () => {
    connect();
    const es = FakeEventSource.latest!;

    es.emit("hello", hello("b1"));
    es.emit("sessions", [makeSession(10), makeSession(77)]);
    await flush(150);
    asked.length = diskLog.reads = 0;
    const { view } = store.state;

    prefetchDevice(77);
    prefetchDevice(77);
    await flush();
    assert.deepEqual([diskLog.reads, asked], [1, []]);
    assert.equal(FakeEventSource.latest, es);
    assert.equal(store.state.view, view);
    navigate(77);
    await flush();
    assert.equal(diskLog.reads, 1, "the switch takes what the press read");
});

// Last: the page keeps nothing on the device after it.
test("a sign-in that expired: the stream's failure asks who this is, and 401 forgets what was kept", async (t) => {
    const { es, seen } = await boot(t);

    t.after(() => (signedOut = false));
    signedOut = true;
    es.onerror();
    await flush();
    assert.deepEqual([asked.at(-1), store.state.me, seen.rows], ["/api/me", null, false]);
    assert.equal(diskLog.clears > 0, true);
    assert.equal(localStorage.getItem("nadi.deviceOwner"), null, "nor whose it was");
});
