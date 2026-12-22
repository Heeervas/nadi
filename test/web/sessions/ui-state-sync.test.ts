import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

// Minimal localStorage stub installed before importing the browser module.
const backing = new Map<string, string>();
const storageStub = new Proxy(
    {
        getItem: (k: string) => backing.get(k) ?? null,
        setItem: (k: string, v: string) => {
            backing.set(k, String(v));
        },
        removeItem: (k: string) => {
            backing.delete(k);
        },
        clear: () => backing.clear(),
    },
    {
        ownKeys: () => [...backing.keys()],
        getOwnPropertyDescriptor: (_, k) =>
            typeof k === "string" && backing.has(k)
                ? { enumerable: true, configurable: true, value: backing.get(k) }
                : undefined,
    },
);

Object.defineProperty(globalThis, "localStorage", { value: storageStub, configurable: true });

// @ts-expect-error: browser module without types.
import * as uiSync from "../../../web/sessions/stream/ui-state-sync.js";

const { drafts, readDiffViewed, setDiffViewed, uiState, writeDiffViewed } = uiSync;

type Call = { path: string; body: Record<string, unknown> | undefined };
const tick = () => new Promise<void>((done) => setTimeout(done, 10));

function setupApi(handler: (path: string, body?: Record<string, unknown>) => unknown) {
    const calls: Call[] = [];

    uiState.configure({
        api: async (path: string, body?: Record<string, unknown>) => {
            calls.push({ path, body });

            return handler(path, body);
        },
        readPreference: (k: string) => localStorage.getItem(k),
    });

    return calls;
}

beforeEach(() => {
    uiState.reset(true);
    backing.clear();
});

test("B1: direct account switch A -> B clears pending queues and prevents uploading A's edits as B", async () => {
    const calls = setupApi((path) =>
        path === "ui-state" ? { drafts: {}, diffViewed: {} } : { ok: true, drafts: {}, marks: {} },
    );

    uiState.hello({ id: "owner-a", role: "owner" });
    await tick();
    // Queue a debounced draft & viewed mark for owner-a (not yet flushed).
    drafts.set(1, "owner-a secret draft");
    writeDiffViewed(1, { "secret.ts": "p1" });

    // Switch directly to user-b WITHOUT logout.
    uiState.hello({ id: "user-b", role: "guest" });
    await tick();
    uiState.flush(false);
    await tick();

    assert.equal(drafts.get(1), "");
    assert.deepEqual(readDiffViewed(1), {});
    const leaked = calls.filter(
        (c) =>
            (c.path === "ui-state/drafts" || c.path === "ui-state/diff-viewed") &&
            c.body?.user === "user-b",
    );

    assert.equal(leaked.length, 0, "user-b must never upload owner-a's pending edits");
});

test("B1: switching to a scoped guest or viewer wipes owner cached drafts, pastes, and diff marks", async () => {
    setupApi((path) =>
        path === "ui-state" ? { drafts: {}, diffViewed: {} } : { ok: true, drafts: {}, marks: {} },
    );

    uiState.hello({ id: "owner-a", role: "owner" });
    await tick();
    localStorage.setItem("pocket.pastes.1", JSON.stringify({ 1: "private paste" }));
    drafts.set(1, "owner private draft");
    writeDiffViewed(1, { "a.ts": "p1" });

    // Direct switch to scoped steering guest (sync-ineligible).
    uiState.identify({ id: "scoped-guest", role: "guest", sessions: ["1"] });
    assert.equal(drafts.get(1), "");
    assert.equal(localStorage.getItem("pocket.pastes.1"), null);
    assert.deepEqual(readDiffViewed(1), {});
});

test("B2: concurrent diff marks merge per path and clearing last mark does not resurrect on reconnect", async () => {
    let serverMarks: Record<string, { print: string; updatedAt: number }> = {};

    setupApi((path, body) => {
        if (path === "ui-state") {
            return {
                drafts: {},
                diffViewed: Object.keys(serverMarks).length ? { 7: serverMarks } : {},
            };
        }

        if (path === "ui-state/diff-viewed") {
            const marks = body?.marks as Record<string, { print: string; updatedAt: number }>;

            serverMarks = { ...serverMarks, ...marks };

            return { ok: true, marks };
        }

        return { ok: true };
    });

    uiState.hello({ id: "owner-a", role: "owner" });
    await tick();

    // Local single-path mark via setDiffViewed preserves concurrently arrived SSE marks (never generates false tombstone).
    uiState.receive({ diffViewed: { 7: { "b.ts": { print: "pb", updatedAt: Date.now() } } } });
    const merged = setDiffViewed(7, "a.ts", "pa");

    assert.deepEqual(merged, { "a.ts": "pa", "b.ts": "pb" });
    assert.deepEqual(readDiffViewed(7), { "a.ts": "pa", "b.ts": "pb" });

    // Flush a.ts, then clear BOTH marks (leaving empty active set with tombstones on server).
    uiState.flush(false);
    await tick();
    writeDiffViewed(7, {});
    uiState.flush(false);
    await tick();
    assert.deepEqual(readDiffViewed(7), {});
    assert.equal(serverMarks["a.ts"]?.print, "");
    assert.equal(serverMarks["b.ts"]?.print, "");

    // Reconnecting on hello receives tombstones and must NOT resurrect cleared marks.
    uiState.hello({ id: "owner-a", role: "owner" });
    await tick();
    assert.deepEqual(readDiffViewed(7), {});
});

test("B3: server-clamped draft timestamp is reconciled so remote clear at clamped time wins", async () => {
    const serverClamped = Date.now() - 10_000;

    setupApi((path, body) => {
        if (path === "ui-state") {
            return { drafts: {}, diffViewed: {} };
        }

        if (path === "ui-state/drafts") {
            const entries = body?.drafts as Record<string, { text: string; updatedAt: number }>;
            const clamped = Object.fromEntries(
                Object.entries(entries).map(([k, e]) => [
                    k,
                    { text: e.text, updatedAt: serverClamped },
                ]),
            );

            return { ok: true, drafts: clamped };
        }

        return { ok: true };
    });

    uiState.hello({ id: "owner-a", role: "owner" });
    await tick();
    drafts.set(3, "from fast clock PC");
    uiState.flush(false);
    await tick();

    // Phone clears at the clamped timestamp -> PC reconciles and clears without resurrecting.
    uiState.receive({ drafts: { 3: { text: "", updatedAt: serverClamped } } });
    assert.equal(drafts.get(3), "");
});

test("B4: paste placeholders expand before sync, huge pastes skip sync, remote draft clears stale pastes", async () => {
    const sentDrafts: Record<string, { text: string; updatedAt: number }>[] = [];

    setupApi((path, body) => {
        if (path === "ui-state") {
            return { drafts: {}, diffViewed: {} };
        }

        if (path === "ui-state/drafts") {
            const d = body?.drafts as Record<string, { text: string; updatedAt: number }>;

            sentDrafts.push(d);

            return { ok: true, drafts: d };
        }

        return { ok: true };
    });

    uiState.hello({ id: "owner-a", role: "owner" });
    await tick();

    // Small paste (<= 16 KiB) expands to real text on sync while keeping local placeholder intact.
    localStorage.setItem("pocket.pastes.5", JSON.stringify({ 1: "expanded paste body" }));
    drafts.set(5, "prefix [Pasted text #1 · 25 lines] suffix");
    uiState.flush(false);
    await tick();
    assert.equal(sentDrafts.at(-1)?.["5"]?.text, "prefix expanded paste body suffix");
    assert.equal(drafts.get(5), "prefix [Pasted text #1 · 25 lines] suffix");

    // Huge paste (> 16 KiB) is NOT synced as a broken placeholder.
    const beforeCount = sentDrafts.length;

    localStorage.setItem("pocket.pastes.6", JSON.stringify({ 1: "x".repeat(20_000) }));
    drafts.set(6, "[Pasted text #1 · 400 lines]");
    uiState.flush(false);
    await tick();
    assert.equal(sentDrafts.length, beforeCount);

    // Receiving a remote draft clears stale local pocket.pastes.<id> so unrelated pastes cannot collide.
    uiState.receive({ drafts: { 5: { text: "remote fresh text", updatedAt: Date.now() + 5000 } } });
    assert.equal(localStorage.getItem("pocket.pastes.5"), null);
    assert.equal(drafts.get(5), "remote fresh text");
});

test("B5 & minor: accepted remote clear notifies listeners even when shared storage is already empty; refused readPreference degrades cleanly", async () => {
    setupApi((path) =>
        path === "ui-state" ? { drafts: {}, diffViewed: {} } : { ok: true, drafts: {}, marks: {} },
    );

    uiState.hello({ id: "owner-a", role: "owner" });
    await tick();
    drafts.set(8, "hello from tab A and B");

    // Simulate Tab A already removing pocket.draft.8 from shared localStorage before SSE reaches Tab B.
    localStorage.removeItem("pocket.draft.8");
    const notified: string[] = [];
    const off = drafts.onChange((k: string) => notified.push(k));

    try {
        uiState.receive({ drafts: { 8: { text: "", updatedAt: Date.now() + 500 } } });
        assert.deepEqual(notified, ["8"]);
    } finally {
        off();
    }

    // Refused readPreference degrades to {} instead of throwing.
    uiState.configure({
        readPreference: () => {
            throw new Error("storage refused");
        },
    });
    assert.deepEqual(readDiffViewed(999), {});
});

test("PR4: typing a draft never reads or writes diff-viewed metadata", async () => {
    setupApi((p) =>
        p === "ui-state" ? { drafts: {}, diffViewed: {} } : { ok: true, drafts: {}, marks: {} },
    );
    uiState.hello({ id: "owner-a", role: "owner" });
    await tick();
    writeDiffViewed(11, { "a.ts": "p1", "b.ts": "p2" });
    const diffSnapshot = backing.get("nadi.diffViewedMeta");

    assert.ok(diffSnapshot?.includes("a.ts"));
    const touched: string[] = [];
    const [origGet, origSet] = [storageStub.getItem, storageStub.setItem];

    storageStub.getItem = (k: string) => (touched.push(`get:${k}`), origGet(k));
    storageStub.setItem = (k: string, v: string) => (touched.push(`set:${k}`), origSet(k, v));

    try {
        drafts.set(11, "typing fast");
        drafts.set(11, "typing faster");
    } finally {
        [storageStub.getItem, storageStub.setItem] = [origGet, origSet];
    }

    assert.equal(touched.filter((op) => /diffViewedMeta|nadi\.viewed\./.test(op)).length, 0);
    assert.equal(backing.get("nadi.diffViewedMeta"), diffSnapshot);
    assert.ok(backing.get("nadi.draftMeta.v2")?.includes('"11"'));
    assert.equal(backing.get("nadi.draftMeta"), undefined);
});

test("PR4: legacy nadi.draftMeta migrates losslessly and sign-out clears all keys", async () => {
    backing.clear();
    const [tDraft, tDiff] = [Date.now() - 5000, Date.now() - 4000];

    backing.set("pocket.draft.4", "legacy draft body");
    backing.set("nadi.viewed.4", JSON.stringify({ "src/a.ts": "hash-a" }));
    backing.set(
        "nadi.draftMeta",
        JSON.stringify({
            user: "owner-a",
            synced: true,
            times: { 4: tDraft },
            viewedTimes: { 4: { "src/a.ts": tDiff } },
        }),
    );

    // @ts-expect-error: cache-busted browser module import for one-time migration check.
    const fresh = await import("../../../web/sessions/stream/ui-state-sync.js?legacy-migrate=1");

    assert.equal(backing.get("nadi.draftMeta"), undefined);
    assert.ok(backing.get("nadi.draftMeta.v2")?.includes(String(tDraft)));
    assert.ok(backing.get("nadi.diffViewedMeta")?.includes(String(tDiff)));
    assert.equal(fresh.drafts.get(4), "legacy draft body");
    assert.deepEqual(fresh.readDiffViewed(4), { "src/a.ts": "hash-a" });

    fresh.uiState.configure({
        api: async () => ({
            drafts: { 4: { text: "stale remote", updatedAt: tDraft - 100 } },
            diffViewed: { 4: { "src/a.ts": { print: "", updatedAt: tDiff - 100 } } },
        }),
        readPreference: (k: string) => localStorage.getItem(k),
    });
    fresh.uiState.hello({ id: "owner-a", role: "owner" });
    await tick();
    assert.equal(fresh.drafts.get(4), "legacy draft body");
    assert.deepEqual(fresh.readDiffViewed(4), { "src/a.ts": "hash-a" });

    backing.set("nadi.draftMeta", '{"stale":true}');
    fresh.uiState.identify(null);
    assert.deepEqual(
        [
            "nadi.draftMeta",
            "nadi.draftMeta.v2",
            "nadi.diffViewedMeta",
            "pocket.draft.4",
            "nadi.viewed.4",
        ].map((k) => backing.get(k)),
        [undefined, undefined, undefined, undefined, undefined],
    );
});
