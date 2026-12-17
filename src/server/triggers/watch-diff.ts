/**
 * Deterministic watch diff (proactivity #9): compare the declared material fields of items keyed
 * by a stable `id` against what was last posted, never against generated prose. Row order and
 * undeclared fields (`fetchedAt`, `updatedAt`) are ignored. Pure: the caller passes `now`.
 *
 * State keeps two snapshots. `lastObserved` is the last good fetch; `lastPosted` is what the owner
 * was told. Changes are computed against `lastPosted`, so a suppressed or failed delivery keeps its
 * delta for the next scan. Only `advancePosted` moves `lastPosted`, and only after delivery.
 * Program routines cannot import this file: docs/product/watch-recipe.md mirrors it.
 */

export type WatchItem = { id: string; [field: string]: unknown };
/** Material fields plus the `urgent` verdict, so a threshold crossing is a field change. */
export type WatchEntry = Record<string, unknown>;
export type WatchSnapshot = Record<string, WatchEntry>;
export type WatchState = { lastObserved?: WatchSnapshot; lastPosted?: WatchSnapshot };

export type WatchSpec<T extends WatchItem = WatchItem> = {
    /** Material fields; anything else on the item is ignored. */
    fields: readonly string[];
    /** Urgent items are the only ones surfaced by a baseline scan. */
    urgent: (item: T, now: number) => boolean;
};

export type WatchFetch<T extends WatchItem = WatchItem> =
    { ok: true; items: readonly T[] } | { ok: false; error: string };

export type FieldDelta = { field: string; from: unknown; to: unknown };
export type WatchChange =
    | { kind: "added"; id: string; item: WatchEntry }
    | { kind: "changed"; id: string; deltas: FieldDelta[] }
    | { kind: "removed"; id: string; item: WatchEntry };

export type WatchObserved = {
    outcome: "no_change" | "material_change";
    /** No posted baseline yet: only urgent items are surfaced. */
    baseline: boolean;
    changes: WatchChange[];
    snapshot: WatchSnapshot;
};
export type WatchScan = WatchObserved | { outcome: "source_error"; error: string };

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

function entryOf<T extends WatchItem>(item: T, spec: WatchSpec<T>, now: number): WatchEntry {
    const entry: WatchEntry = { urgent: spec.urgent(item, now) };

    for (const field of spec.fields) {
        entry[field] = item[field] ?? null;
    }

    return entry;
}

function deltasOf(before: WatchEntry, after: WatchEntry): FieldDelta[] {
    const fields = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();

    return fields
        .filter((field) => !same(before[field], after[field]))
        .map((field) => ({ field, from: before[field] ?? null, to: after[field] ?? null }));
}

function snapshotOf<T extends WatchItem>(
    items: readonly T[],
    spec: WatchSpec<T>,
    now: number,
): WatchSnapshot | string {
    const snapshot: WatchSnapshot = {};

    for (const item of items) {
        if (typeof item.id !== "string" || item.id === "") {
            return "An item has no string id.";
        }

        if (Object.hasOwn(snapshot, item.id)) {
            return `Duplicate item id ${item.id}.`;
        }

        snapshot[item.id] = entryOf(item, spec, now);
    }

    return snapshot;
}

function changeOf(id: string, before?: WatchEntry, after?: WatchEntry): WatchChange | undefined {
    if (!before) {
        return after && { kind: "added", id, item: after };
    }

    if (!after) {
        return { kind: "removed", id, item: before };
    }

    const deltas = deltasOf(before, after);

    return deltas.length ? { kind: "changed", id, deltas } : undefined;
}

export function scanWatch<T extends WatchItem>(
    state: WatchState,
    fetched: WatchFetch<T>,
    spec: WatchSpec<T>,
    now: number,
): WatchScan {
    if (!fetched.ok) {
        return { outcome: "source_error", error: fetched.error };
    }

    if (spec.fields.some((field) => field === "id" || field === "urgent")) {
        throw new Error('Watch fields cannot be named "id" or "urgent".');
    }

    const snapshot = snapshotOf(fetched.items, spec, now);

    if (typeof snapshot === "string") {
        return { outcome: "source_error", error: snapshot };
    }

    const posted = state.lastPosted;
    const ids = Object.keys({ ...posted, ...snapshot }).sort();
    // Baseline: report only what is already urgent; the rest is acknowledged silently.
    const changes = posted
        ? ids.map((id) => changeOf(id, posted[id], snapshot[id]))
        : ids.map((id) =>
              snapshot[id]?.urgent === true ? changeOf(id, undefined, snapshot[id]) : undefined,
          );
    const found = changes.filter((change) => change !== undefined);

    return {
        outcome: found.length ? "material_change" : "no_change",
        baseline: !posted,
        changes: found,
        snapshot,
    };
}

/** Record a good fetch without telling the owner (no change, suppressed or undelivered). */
export function observe(state: WatchState, scan: WatchScan): WatchState {
    return scan.outcome === "source_error" ? state : { ...state, lastObserved: scan.snapshot };
}

/**
 * Call only after the changes were delivered, or on `no_change` (nothing to deliver). A baseline
 * also acknowledges the non-urgent items, which later scans then compare against.
 */
export function advancePosted(scan: WatchObserved): WatchState {
    return { lastObserved: scan.snapshot, lastPosted: scan.snapshot };
}
