import assert from "node:assert/strict";
import { test } from "node:test";
import {
    advancePosted,
    observe,
    scanWatch,
    type WatchObserved,
    type WatchScan,
    type WatchSpec,
    type WatchState,
} from "../../../src/server/triggers/watch-diff.ts";

// Synthetic Plane-style open tickets. Monday 2026-12-14 09:00 UTC; Friday is 12-18.
type Ticket = {
    id: string;
    status: string;
    deadline: string | null;
    blocker: string | null;
    priority: string;
    assignee: string;
    fetchedAt: string;
    updatedAt: string;
};
const day = 86_400_000;
const monday = Date.UTC(2026, 11, 14, 9);
const spec: WatchSpec<Ticket> = {
    fields: ["status", "deadline", "blocker", "priority", "assignee"],
    urgent: (t, now) =>
        t.blocker !== null || (t.deadline !== null && Date.parse(t.deadline) - now <= 2 * day),
};
const ticket = (n: number, extra: Partial<Ticket> = {}): Ticket => ({
    id: `WEB-${n}`,
    status: "in_progress",
    deadline: n === 2 ? "2026-12-18" : n === 7 ? "2026-12-15" : null,
    blocker: n === 3 ? "Waiting on API keys" : null,
    priority: "medium",
    assignee: "dev",
    fetchedAt: "2026-12-14T09:00:00Z",
    updatedAt: "2026-12-10T12:00:00Z",
    ...extra,
});
const backlog = (patch: Record<string, Partial<Ticket> | null> = {}) =>
    Array.from({ length: 10 }, (_, i) => ticket(i + 1))
        .filter((t) => patch[t.id] !== null)
        .map((t) => ({ ...t, ...patch[t.id] }));
const scan = (state: WatchState, items: Ticket[], now = monday) =>
    scanWatch(state, { ok: true, items }, spec, now);

const good = (result: WatchScan): WatchObserved => {
    assert.notEqual(result.outcome, "source_error");

    return result as WatchObserved;
};

const summary = (result: WatchScan) =>
    good(result).changes.map((c) => (c.kind === "changed" ? [c.id, c.deltas] : [c.kind, c.id]));
const posted = advancePosted(good(scan({}, backlog())));

test("first scan baselines all ten tickets and surfaces only urgent ones until posted", () => {
    const first = good(scan({}, backlog()));

    assert.equal(first.baseline, true);
    assert.equal(Object.keys(first.snapshot).length, 10);
    assert.deepEqual(summary(first), [
        ["added", "WEB-3"],
        ["added", "WEB-7"],
    ]);

    // Delivery failed: observed only. The rescan repeats the urgent pair, never the backlog.
    const undelivered = observe({}, first);

    assert.equal(undelivered.lastPosted, undefined);
    assert.deepEqual(summary(scan(undelivered, backlog())), summary(first));

    // Posted: the non-urgent backlog was acknowledged, so an unchanged rescan stays silent.
    assert.deepEqual(posted, { lastObserved: first.snapshot, lastPosted: first.snapshot });
    assert.equal(scan(posted, backlog()).outcome, "no_change");
});

test("a calm first scan still sets the baseline, so later additions surface", () => {
    const calm = backlog({ "WEB-3": { blocker: null }, "WEB-7": { deadline: null } });
    const first = good(scan({}, calm));

    assert.deepEqual([first.outcome, first.baseline], ["no_change", true]);
    assert.deepEqual(summary(scan(advancePosted(first), [...calm, ticket(11)])), [
        ["added", "WEB-11"],
    ]);
});

test("reordered rows and bumped timestamps are not a change; a material field is", () => {
    const noisy = backlog()
        .reverse()
        .map((t) => ({
            ...t,
            fetchedAt: "2026-12-14T10:00:00Z",
            updatedAt: "2026-12-14T10:00:00Z",
        }));
    const quiet = good(scan(posted, noisy));

    assert.equal(quiet.outcome, "no_change");
    assert.deepEqual(quiet.changes, []);

    noisy[0] = { ...noisy[0]!, priority: "high" };
    assert.deepEqual(summary(scan(posted, noisy)), [
        ["WEB-10", [{ field: "priority", from: "medium", to: "high" }]],
    ]);
});

test("a deadline moved from Friday to tomorrow surfaces with its threshold crossing", () => {
    const moved = scan(posted, backlog({ "WEB-2": { deadline: "2026-12-15" } }));

    assert.equal(moved.outcome, "material_change");
    assert.deepEqual(summary(moved), [
        [
            "WEB-2",
            [
                { field: "deadline", from: "2026-12-18", to: "2026-12-15" },
                { field: "urgent", from: false, to: true },
            ],
        ],
    ]);

    // Time alone crosses the threshold for the unchanged Friday deadline.
    assert.deepEqual(summary(scan(posted, backlog(), monday + 3 * day)), [
        ["WEB-2", [{ field: "urgent", from: false, to: true }]],
    ]);
});

test("an already posted ticket surfaces again with a new blocker; new tickets are added", () => {
    const blocked = scan(posted, [
        ...backlog({ "WEB-3": { blocker: "Client review" } }),
        ticket(11),
    ]);

    assert.deepEqual(summary(blocked), [
        ["added", "WEB-11"],
        ["WEB-3", [{ field: "blocker", from: "Waiting on API keys", to: "Client review" }]],
    ]);
});

test("a suppressed delta stays pending until posted, and a ticket closed meanwhile only drops", () => {
    const moved = backlog({ "WEB-2": { deadline: "2026-12-15" } });
    const first = good(scan(posted, moved));
    const suppressed = observe(posted, first);

    assert.equal(suppressed.lastPosted, posted.lastPosted);
    assert.deepEqual(suppressed.lastObserved, first.snapshot);
    assert.deepEqual(summary(scan(suppressed, moved)), summary(first));

    // Closed before anyone was told: no stale deadline alert, just the removal.
    const closed = good(scan(suppressed, backlog({ "WEB-2": null })));

    assert.deepEqual(summary(closed), [["removed", "WEB-2"]]);
    assert.deepEqual(closed.changes[0], {
        kind: "removed",
        id: "WEB-2",
        item: posted.lastPosted!["WEB-2"],
    });
    assert.equal(scan(advancePosted(closed), backlog({ "WEB-2": null })).outcome, "no_change");
});

test("a source outage is explicit, keeps both snapshots, and recovery shows what changed", () => {
    const down = scanWatch(posted, { ok: false, error: "Plane API 503" }, spec, monday);

    assert.deepEqual(down, { outcome: "source_error", error: "Plane API 503" });
    assert.equal(observe(posted, down), posted);
    assert.deepEqual(scan(posted, [...backlog(), ticket(3)]), {
        outcome: "source_error",
        error: "Duplicate item id WEB-3.",
    });

    const recovered = scan(posted, backlog({ "WEB-5": { status: "in_review" } }));

    assert.deepEqual(summary(recovered), [
        ["WEB-5", [{ field: "status", from: "in_progress", to: "in_review" }]],
    ]);
});
