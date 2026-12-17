# Recipe: watch a list for material changes

A [program routine](routines.md#program-routines-private-bots) can watch a list of open items (tickets, orders, tasks) and speak only when something that matters changed. It compares chosen fields of each item with what it last told you, never with text a model wrote. When nothing changed it stays silent and calls no model.

## The rules

- **Key items by a stable ID.** Row order does not matter.
- **Compare only the fields you name** (for example status, deadline, blocker, priority). Timestamps such as `fetchedAt` or `updatedAt` change on every fetch, so leave them out.
- **Keep two snapshots in `state`.** `lastObserved` is the last good fetch. `lastPosted` is what you were last told. Changes are measured against `lastPosted`, so a change that was held back or not delivered is still there on the next run.
- **First run:** there is nothing posted yet. It records the whole list but reports only items that are already urgent (for example blocked, or due within two days), not the whole backlog.
- **Later runs report:** new items, items that left the list (closed or resolved), and changed fields. An item you were already told about comes back when it gets a new blocker or a closer deadline. Store whether each item is urgent, so an item that becomes urgent as time passes is reported too.
- **A failed fetch is not "nothing changed".** Let the run fail instead of returning `skip`: **Runs** shows the error, and both snapshots stay as they were. Do not catch the error; a failed read fails the run anyway.

## Program

This sketch reads open tickets through a registered MCP read that answers with a JSON list (the name is an example; use your own approved read). It starts in **shadow mode**: `report` posts a passive note in the routine's chat, with no model. Once the notes look right, change `report` to `wake`. The posted snapshot then saves only after the bot's answer ends cleanly.

```js
const FIELDS = ["status", "deadline", "blocker", "priority"];
const now = event.at;
const urgent = (t) =>
    t.blocker != null || (t.deadline != null && Date.parse(t.deadline) - now <= 2 * 86400000);
// A failed read or unreadable answer fails the run: Runs shows the error and state is kept.
const items = JSON.parse(await tools.mcp__tickets__list_open({ project: "WEB" }));
const snap = {};
for (const t of items) {
    if (typeof t.id !== "string" || Object.hasOwn(snap, t.id)) {
        throw new Error("Missing or repeated ticket id");
    }
    snap[t.id] = { urgent: urgent(t) };
    for (const f of FIELDS) snap[t.id][f] = t[f] ?? null;
}
const posted = state.lastPosted;
const lines = [];
for (const id of Object.keys({ ...posted, ...snap }).sort()) {
    const before = posted?.[id];
    const after = snap[id];
    if (!posted) {
        if (after.urgent)
            lines.push(
                `${id}: ${after.status}, due ${after.deadline}, ${after.blocker ?? "not blocked"}`,
            );
    } else if (!before) {
        lines.push(`${id}: new`);
    } else if (!after) {
        lines.push(`${id}: closed`);
    } else {
        for (const f of Object.keys(after)) {
            const [a, b] = [before[f] ?? null, after[f]];
            if (JSON.stringify(a) !== JSON.stringify(b)) lines.push(`${id}: ${f} ${a} → ${b}`);
        }
    }
}
if (!lines.length) {
    // Nothing to tell, so this also ends the first run on a calm list.
    return { kind: "skip", reason: "no change", state: { lastObserved: snap, lastPosted: snap } };
}
return {
    kind: "report",
    reason: `${lines.length} change(s)`,
    text: lines.join("\n"),
    state: { lastObserved: snap, lastPosted: snap },
};
```

To hold a change back (for example at night), return `skip` with `state: { ...state, lastObserved: snap }`: `lastPosted` stays put, so the change is reported on the next run that does post.

A `wake` can add `quietState: { ...state, lastObserved: snap }`. If the woken bot settles quietly (`routine_quiet`), that commits instead of `state`, so `lastPosted` stays put. Each later scan still finds the same change against `lastPosted` and wakes again; to wake only on news, skip while `snap` equals `state.lastObserved`.

## Limits

- `state` holds at most 512 KiB and keeps two snapshots, about 220 bytes per item with four short fields: roughly 2,300 items. The whole decision (report text plus state) must fit in 1 MiB. A larger answer fails the run, nothing is saved, and **Runs** names the field, its size and the limit.
- Nadi's tested version of these rules is `src/server/triggers/watch-diff.ts`. A program cannot import it, so the sketch above repeats it.
