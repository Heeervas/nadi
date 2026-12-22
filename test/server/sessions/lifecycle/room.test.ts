// A room follows its conversation's view: it keeps the active transcript from the view's window, and one that fails to
// open follows nothing, so retries do not pile up watches.
import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { join } from "node:path";
import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import type { NadiApp } from "../../../../src/server/app.ts";
import { Room } from "../../../../src/server/sessions/room.ts";
import { NOTE_ENTRY } from "../../../../src/server/sessions/records/entry-format.ts";
import {
    ArtifactsDoc,
    AuthorsDoc,
    DecisionsDoc,
    GoalDoc,
    HeldDoc,
    PinsDoc,
    ReactionsDoc,
    RequestSpeedDoc,
    ScheduleDoc,
    SubagentsDoc,
    TurnsDoc,
    WatchDoc,
} from "../../../../src/server/storage/docs.ts";
import {
    cleanUp,
    context,
    fakeTab,
    newSession,
    openApp,
    owner,
    recordCost,
    root,
    scriptedModel,
    until,
} from "../../../helpers.ts";

after(cleanUp);

test("room pushes reuse unchanged stats and keep diagnostics out of guest projections", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "room-projection"));

    t.after(() => app.close());
    const id = await newSession(app);
    const me = owner(app);
    const guest = app.config.addUser("Guest", "guest").user;
    const chat = await app.conversation(id);
    const note = (text: string) =>
        chat.submit(
            {
                type: "write",
                entry: {
                    kind: NOTE_ENTRY,
                    data: {
                        name: "Runner",
                        text,
                        gateOutput: { stdout: "private output", stderr: "" },
                    },
                },
                requestId: crypto.randomUUID(),
            },
            context,
        );

    await note("first");
    await recordCost(app, id, 0.5);
    const head = t.mock.method(app.workspace, "head");
    const room = await app.room(id);
    const ownerTab = fakeTab(id, me, 6);
    const guestTab = fakeTab(id, guest, 6);

    room.push(ownerTab.client, true);
    room.push(guestTab.client, true);
    assert.match(JSON.stringify(ownerTab.last("view")!.entries), /private output/);
    assert.doesNotMatch(JSON.stringify(guestTab.last("view")!.entries), /private output/);
    const { order, stats } = guestTab.last("view")!;

    assert.deepEqual(ownerTab.last("view")!.order, order);
    assert.deepEqual(stats, { cost: 0.5 });
    room.push(guestTab.client, false);
    assert.deepEqual(guestTab.last("view")!.entries, []);
    assert.equal(guestTab.last("view")!.order, undefined);
    assert.equal(guestTab.last("view")!.stats, stats);
    assert.equal(head.mock.callCount(), 1, "only the room's opening read, not one per push");

    const length = room.value!.entries.length;

    await note("appended");
    await until(() => room.value!.entries.length > length, "the room follows the append");
    room.push(ownerTab.client, false);
    room.push(guestTab.client, false);
    assert.equal(guestTab.last("view")!.orderFrom, (order as number[]).length);
    assert.deepEqual(guestTab.last("view")!.order, ownerTab.last("view")!.order);
    assert.match(JSON.stringify(guestTab.last("view")!.entries), /appended/);
    assert.doesNotMatch(JSON.stringify(guestTab.last("view")!.entries), /private output/);
});

test("the branch poll does not ask an awake Computer for a cold room's HEAD", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "room-computer-branch"));

    t.after(() => app.close());
    const id = await newSession(app);
    const onHost = app.onHost.bind(app);
    let awake = false;

    t.mock.method(app, "onHost", (each: ConversationId) => each !== id && onHost(each));
    t.mock.getter(app.computer, "awake", () => awake);
    const remote = t.mock.method(app, "envFor", () => {
        throw new Error("unexpected branch lookup");
    });

    t.mock.timers.enable({ apis: ["setInterval"] });
    await app.room(id);
    awake = true;
    t.mock.timers.tick(3000);
    assert.equal(remote.mock.callCount(), 0);
});

test("a room that fails to open stops following its view (pi-pocket ca9fe5ac)", async () => {
    let following = 0;
    // Pi Durable 1.5's watch: started, it follows the view until stopped.
    const conversation = {
        watch: async () => {
            following++;

            return {
                value: { conversation: {}, docs: {}, entries: [] },
                start: () => {},
                stop: async () => {
                    following--;
                },
            };
        },
        context: async () => ({ entries: [] }),
    } as unknown as Conversation;
    // A storage read that fails after the view is followed.
    const app = {
        harness: {
            snapshot: async () => {
                throw new Error("the disk is gone");
            },
        },
    } as unknown as NadiApp;
    const room = new Room(app, 1 as unknown as ConversationId);

    await assert.rejects(room.open(conversation), /the disk is gone/);
    await assert.rejects(room.open(conversation), /the disk is gone/);
    assert.equal(following, 0, "nothing follows the view after the failed opens");
});

/** An entry of the active transcript; `head` marks a compaction that heads at that entry. */
const entry = (id: number, head?: number) => ({ id, ...(head === undefined ? {} : { head }) });

test("a room follows appends, and reads the transcript again on a gap or a compaction", async () => {
    let listener: ((call: unknown) => Promise<void>) | undefined;
    let active = [entry(1), entry(2), entry(3)];
    let reads = 0;
    const conversation = {
        watch: async () => ({
            value: { conversation: {}, docs: {}, entries: active },
            start: (started: typeof listener) => {
                listener = started;
            },
            stop: async () => {},
        }),
        context: async () => {
            reads++;

            return { entries: active };
        },
    } as unknown as Conversation;
    const app = {
        harness: { snapshot: async () => undefined },
        rootOf: () => 1,
        log: () => {},
    } as unknown as NadiApp;
    const room = new Room(app, 1 as unknown as ConversationId);
    /** The view's window: its newest entries, after entry `before`. */
    const view = (entries: ReturnType<typeof entry>[], before: number) =>
        listener!({ kind: "value", value: { conversation: {}, docs: {}, entries, before } });
    const ids = () => room.value!.entries.map((each) => each.id);

    room.schedule = () => {};

    await room.open(conversation).catch(() => {});
    assert.ok(listener);

    // An append: the window overlaps what the room has.
    await view([entry(2), entry(3), entry(4)], 1);
    assert.deepEqual(ids(), [1, 2, 3, 4]);

    // A gap: the window starts after what the room has, so it reads the transcript again.
    active = [entry(1), entry(2), entry(3), entry(4), entry(5), entry(6), entry(7)];
    await view([entry(6), entry(7)], 5);
    assert.deepEqual(ids(), [1, 2, 3, 4, 5, 6, 7]);

    // A compaction: entry 8 heads at 6, so the active transcript starts over from it.
    active = [entry(8, 6), entry(6), entry(7)];
    await view([entry(7), entry(8, 6)], 6);
    assert.deepEqual(ids(), [8, 6, 7]);

    // Then an append after it.
    await view([entry(7), entry(8, 6), entry(9)], 6);
    assert.deepEqual(ids(), [8, 6, 7, 9]);
    assert.equal(reads, 3, "the open, the gap, and the compaction");

    // What was projected of the entries it dropped went with them; what it keeps is not projected again.
    const projected = () => new Map(room.entriesBefore(13).map((each) => [each.id, each]));
    const note = (id: number, head?: number) => ({
        ...entry(id, head),
        kind: NOTE_ENTRY,
        data: { name: "Runner", text: String(id) },
    });

    active = [note(20, 11), note(11), note(12), note(13)];
    await view([note(20, 11)], 19);
    const before = projected();

    active = [note(21, 12), note(12), note(13)];
    await view([note(21, 12)], 20);
    active = [note(22, 11), note(11), note(12), note(13)];
    await view([note(22, 11)], 21);
    const after = projected();

    assert.ok(after.has(11) && after.get(11) !== before.get(11));
    assert.equal(after.get(12), before.get(12));
});

/** A room with one tab that has everything, on a clock that stands still until the test moves it. */
async function watchedRoom(t: TestContext, name: string) {
    const app = await openApp(scriptedModel(), join(root, name));

    t.after(() => app.close());
    const id = await newSession(app);

    await (await app.conversation(id)).configure({ instructions: "Be brief." }, context);
    const room = await app.room(id);
    const tab = fakeTab(id, owner(app), 6);
    const clock = { now: performance.now() };
    const updates = () => tab.events.filter((each) => each.event === "view").length;

    /** Run `change` and wait for the update it brings. */
    const update = async (change: () => unknown) => {
        const before = updates();

        await change();
        await until(() => updates() > before, "an update");
    };

    t.mock.method(performance, "now", () => clock.now);
    room.clients.add(tab.client);
    room.push(tab.client, true);
    await update(() => room.schedule());

    return { app, id, room, tab, clock, update };
}

test("a streaming update looks again only at what changed, and at everything once a second", async (t) => {
    const { app, id, room, tab, clock, update } = await watchedRoom(t, "room-dirty");
    const listed = t.mock.method(app.scratch, "listed");
    const delegations = t.mock.method(app.bots.delegations, "view");
    const { agent } = tab.last("view")!;

    assert.equal((agent as { instructions: string }).instructions, "Be brief.");
    await update(() => recordCost(app, id, 0.5));
    assert.deepEqual(tab.last("view")!.stats, { cost: 0.5 });
    assert.equal(tab.last("view")!.agent, agent, "sent whole, but not made again");
    assert.equal(listed.mock.callCount() + delegations.mock.callCount(), 0);

    // A part named while an update waits goes with it.
    await update(() => {
        room.schedule("live");
        room.schedule("delegations");
    });
    assert.equal(delegations.mock.callCount(), 1);
    assert.equal(listed.mock.callCount(), 0);

    // Something outside the room's documents changed, and nobody said so.
    listed.mock.mockImplementation(() => ({ allowed: false, parked: [] }));
    await update(() => room.schedule("live"));
    assert.equal("scratches" in tab.last("view")!, false);
    clock.now += 1001;
    await update(() => room.schedule("live"));
    assert.deepEqual(tab.last("view")!.scratches, { allowed: false, parked: [] });

    // `schedule()` alone always looks at everything.
    listed.mock.mockImplementation(() => null);
    await update(() => room.schedule());
    assert.equal(tab.last("view")!.scratches, null);

    // New instructions go at once.
    const chat = await app.conversation(id);

    await update(() => chat.configure({ instructions: "Be long." }, context));
    assert.equal((tab.last("view")!.agent as { instructions: string }).instructions, "Be long.");
});

test("protocol 7 gets the instructions in full and when they change; an older tab, each time", async (t) => {
    const { app, id, room, tab, update } = await watchedRoom(t, "room-instructions");
    const newer = fakeTab(id, owner(app), 7);
    const agentOf = (each: typeof tab) => each.last("view")!.agent as Record<string, unknown>;
    const chat = await app.conversation(id);

    room.clients.add(newer.client);
    room.push(newer.client, true);
    assert.equal(agentOf(newer).instructions, "Be brief.");
    await update(() => room.schedule());
    assert.equal("instructions" in agentOf(newer), false, "unchanged");
    assert.ok("model" in agentOf(newer), "the rest of it goes");
    assert.equal(agentOf(tab).instructions, "Be brief.", "protocol 6 has it whole");
    await update(() => chat.configure({ instructions: "Be long." }, context));
    assert.equal(agentOf(newer).instructions, "Be long.");
    await update(() => chat.configure({ instructions: null }, context));
    assert.equal(agentOf(newer).instructions, null, "cleared is said, not left out");
    room.push(newer.client, true);
    assert.equal(agentOf(newer).instructions, null);
});

test("after an update for each document, a tab has what a new one gets", async (t) => {
    const { app, id, room, tab, update } = await watchedRoom(t, "room-parts");
    const me = owner(app).id;
    const guest = app.config.addUser("Guest", "guest").user;
    const changes: [{ definition: { kind: string } }, object][] = [
        [ArtifactsDoc, { items: { a: { title: "A", type: "html", versions: [] } } }],
        [AuthorsDoc, { entries: { 1: me } }],
        [ReactionsDoc, { entries: { 1: { "+1": [me] } } }],
        [PinsDoc, { items: [{ entryId: 1, by: me, at: 1 }] }],
        [TurnsDoc, { on: true, driver: me, asks: [] }],
        [DecisionsDoc, { calls: { c: { by: me, allowed: true } } }],
        [
            ScheduleDoc,
            { items: { s: { id: "s", text: "Look", next: 9e12, runs: 0, gate: "private" } } },
        ],
        [HeldDoc, { items: [{ key: "h", mode: "steer", content: "Wait", by: me }] }],
        [GoalDoc, { goal: { command: "true", by: me, status: "on", tries: 0, max: 3 } }],
        [WatchDoc, { watch: { number: 1, url: "u", title: "PR", status: "open", errors: 0 } }],
        [
            SubagentsDoc,
            { agents: { w: { conversationId: 999 } }, outbox: [{ name: "w" }], held: "limit" },
        ],
        [RequestSpeedDoc, { speed: "fast" }],
    ];

    await update(() => room.schedule());

    for (const [doc, value] of changes) {
        await update(() => room.setDoc(doc.definition.kind, value as Record<string, unknown>));
    }

    const fresh = fakeTab(id, owner(app), 6);
    const theirs = fakeTab(id, guest, 6);

    room.push(fresh.client, true);
    room.push(theirs.client, true);
    const full = fresh.last("view")!;

    for (const [name, value] of Object.entries(full)) {
        if (!["full", "entries", "order"].includes(name)) {
            assert.deepEqual(tab.field(name), value, name);
        }
    }

    assert.equal(tab.last("view")!.artifacts, undefined, "not sent again");
    assert.equal(full.subagentsHeld, "limit");
    assert.equal((full.agent as { instructions: string }).instructions, "Be brief.");
    assert.match(JSON.stringify(full.schedules), /private/);
    assert.doesNotMatch(JSON.stringify(theirs.last("view")!.schedules), /private/);
});
