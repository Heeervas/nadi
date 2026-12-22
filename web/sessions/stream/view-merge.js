// A session's view after an update from the server, for the store (`store.js`): nothing here keeps or sends anything.
import { liveMessage } from "./live.js";
import { emptyView, mergeAgent } from "./store-reactivity.js";

// View deltas omit unchanged lists; an explicitly empty list replaces the previous value.
function retainedViewLists(base, data, keys) {
    return Object.fromEntries(keys.map((key) => [key, data[key] ?? base[key]]));
}

/** Nothing of a view this tab forgot (`forgetKept`) goes into the next one: this person may no longer see it. */
const remembered = (view) => (view.build === null ? emptyView() : view);

/** The run of the server a view came from: a full one is this run's, an update leaves it as it was. */
const runOf = (base, data, build) =>
    data.full ? { run: build, build } : { run: base.run, build: base.build };

/**
 * A view after an update from the server: the full view, or what changed since the last one. A full view of the same
 * conversation, as after a reconnect, keeps the entries loaded before (`loadEarlier`): it brings only the newest.
 * Its hello said which run of the server this is (`build`) and the `protocol` it speaks; `onMismatch` asks for a full
 * view again.
 */
export function mergeView(had, data, { build, protocol }, onMismatch) {
    const current = remembered(had);
    const same = current.conversation?.id === data.conversation.id;
    const base = data.full || !same ? emptyView() : current;
    // Another run of the server may hold other entries under the same ids (another data folder, a restored backup): a
    // full view from it keeps none of the entries the tab had.
    const sameRun = same && current.run === build;

    // Nothing came after what this tab kept (`have`): the same order and Map, as for an update that brings none.
    const nothingNew =
        data.full &&
        same &&
        data.orderFrom === current.order.length &&
        data.order.length === 0 &&
        data.entries.length === 0;
    // Most updates while Pi writes bring no entries: the same Map then, so what is built from it (the transcript's rows)
    // is not built again for each of them.
    const unchanged =
        nothingNew || (!data.full && same && data.entries.length === 0 && !data.order);
    const entries = unchanged
        ? current.entries
        : new Map(data.full && sameRun ? current.entries : base.entries);

    // A light one held from before (the tab left before the whole one came) goes: past the newest rows, the server
    // counts it as sent, so only `loadEarlier` brings it whole, and it asks for what is missing.
    if (data.full && sameRun && !unchanged) {
        for (const [id, entry] of entries) {
            if (entry.partial) {
                entries.delete(id);
            }
        }
    }

    for (const entry of data.entries) {
        // A light one (`partial`) does not replace the whole one this tab has, as after a reconnect: it is sent whole
        // again right after.
        const had = entries.get(entry.id);

        if (entry.partial && had !== undefined && !had.partial) {
            continue;
        }

        entries.set(entry.id, entry);
    }

    // Only the end of the order comes after what this tab kept (`have`): it goes on from `orderFrom`.
    const order = nothingNew
        ? current.order
        : data.order === undefined
          ? base.order
          : data.orderFrom === undefined
            ? data.order
            : current.order.slice(0, data.orderFrom).concat(data.order);

    if (data.order && !nothingNew) {
        const keep = new Set(order);

        for (const id of entries.keys()) {
            if (!keep.has(id)) {
                entries.delete(id);
            }
        }
    }

    return {
        ...base,
        conversation: data.conversation,
        entries,
        order,
        ...runOf(base, data, build),
        live: mergeLive(base.live, data.live, onMismatch),
        agent: mergeAgent(base.agent, data.agent, protocol >= 7),
        stats: data.stats,
        approvals: data.approvals,
        // The server sends these again only when they change: a missing one keeps its last value.
        inbox: data.inbox ?? base.inbox,
        artifacts: data.artifacts ?? base.artifacts,
        subagents: data.subagents ?? base.subagents,
        authors: data.authors ?? base.authors,
        reactions: data.reactions ?? base.reactions,
        pins: data.pins ?? base.pins,
        turns: data.turns ?? base.turns,
        decisions: data.decisions ?? base.decisions,
        schedules: data.schedules ?? base.schedules,
        // Its Scratches, for the owner's button; null for anyone else and when there are none.
        scratches: data.scratches === undefined ? base.scratches : data.scratches,
        // No goal is null, which the server sends too: only a missing field keeps the last value.
        goal: data.goal === undefined ? base.goal : data.goal,
        // The session's PR watch, or null: the same.
        watch: data.watch === undefined ? base.watch : data.watch,
        ...activityStatus(base, data),
        // What a Stop held out of the queue: it waits until someone sends it.
        held: data.held ?? base.held,
        // What the folder has checked out: `{ branch }` or `{ detached }`, and null outside a repository.
        branch: data.branch === undefined ? base.branch : data.branch,
    };
}

function activityStatus(base, data) {
    return {
        subagentsHeld: data.subagentsHeld === undefined ? base.subagentsHeld : data.subagentsHeld,
        ...retainedViewLists(base, data, ["delegations", "preloadedSkills"]),
    };
}

let reconnecting = false;

/**
 * The live run from an update, whose message may come as what changed (`liveMessage`). One that does not fit what this
 * tab has, which should not happen, keeps the message as it was and connects again for a full view.
 */
function mergeLive(current, live, onMismatch) {
    if (live.generation?.message?.keep === undefined) {
        return live;
    }

    const had = current.generation?.message;
    let message = liveMessage(had, live.generation.message);

    if (message === null) {
        message = had;

        // One batch of events may hold several such updates: connect once.
        if (!reconnecting) {
            reconnecting = true;
            setTimeout(() => {
                reconnecting = false;
                onMismatch();
            });
        }
    }

    return { ...live, generation: { ...live.generation, message } };
}
