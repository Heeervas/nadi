// A commit to the sessions or the hand-offs updates only the open views that show what it changed.
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import { DelegationsDoc } from "../../../src/server/nadi/bots/coordination/delegations.ts";
import { SessionsDoc, SubagentsDoc } from "../../../src/server/storage/docs.ts";
import {
    cleanUp,
    context,
    fakeTab,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
} from "../../helpers.ts";

after(cleanUp);

/** Four sessions with open views. Each commit names the views it must update: no others. */
async function openViews(t: TestContext, name: string) {
    const app = await openApp(scriptedModel(), join(root, name));

    t.after(() => app.close());
    const ids: ConversationId[] = [];

    for (let made = 0; made < 4; made++) {
        ids.push(await newSession(app));
    }

    const rooms = await Promise.all(ids.map((id) => app.room(id)));
    const spies = rooms.map((room) => t.mock.method(room, "schedule"));

    const commit = async (change: (tx: Tx) => Promise<unknown>, updated: number[]) => {
        spies.forEach((spy) => spy.mock.resetCalls());
        await app.harness.commit(async (tx) => void (await change(tx)), context);
        await new Promise((resolve) => setImmediate(resolve));
        const woken = spies.flatMap((spy, index) => (spy.mock.callCount() > 0 ? [index] : []));

        assert.deepEqual(woken, updated);
    };

    const session = (index: number, meta: object, updated: number[]) =>
        commit(
            async (tx) =>
                Object.assign((await tx.doc(SessionsDoc)).items[String(ids[index])]!, meta),
            updated,
        );

    return { app, ids, rooms, commit, session };
}

test("a sessions commit updates the changed session's view and those that show it", async (t) => {
    const { ids, commit, session } = await openViews(t, "wake-sessions");
    const [a, b, c, d] = ids.map(Number);

    await session(0, { title: "New" }, [0]);
    // A link: the session that started it counts its spend, and so does the one above that, also as the link goes.
    await session(1, { linkedFrom: { id: a } }, [0, 1]);
    await session(2, { linkedFrom: { id: b } }, [0, 1, 2]);
    await commit(
        async (tx) => delete (await tx.doc(SessionsDoc)).items[String(c)]!.linkedFrom,
        [0, 1, 2],
    );
    // A Scratch: the chat it came from lists it.
    await session(2, { scratch: { of: d, at: 1 } }, [2, 3]);
    // Any view may name a bot, or a session that went.
    await session(3, { bot: { id: "bot", name: "Bot" } }, [0, 1, 2, 3]);
    await commit(async (tx) => delete (await tx.doc(SessionsDoc)).items[String(c)], [0, 1, 2, 3]);
});

test("a hand-offs commit updates both ends, and the view of a subagent's parent", async (t) => {
    const { app, ids, rooms, commit, session } = await openViews(t, "wake-delegations");
    const [a, b, c, d] = ids.map(Number) as [number, number, number, number];
    const handOff = (id: string, source: number, target: number, updated: number[]) =>
        commit(async (tx) => {
            (await tx.doc(DelegationsDoc)).items[id] = {
                source,
                owner: owner(app).id,
                deadline: app.now(),
                brief: "Look",
                outcome: "Completed",
                route: { target, bot: "bot", name: "Bot", cwd: "/", place: "host" },
            } as never;
        }, updated);

    // Nothing to compare the first one with.
    await handOff("x", c, d, [0, 1, 2, 3]);
    await handOff("y", a, b, [0, 1]);
    await commit(async (tx) => ((await tx.doc(DelegationsDoc)).items.y!.queued = true), [0, 1]);
    const tab = fakeTab(ids[0], owner(app), 6);

    rooms[0]!.push(tab.client, true);
    assert.equal((tab.last("view")!.delegations as unknown[]).length, 1);
    // C's subagent handed on to B.
    rooms[2]!.setDoc(SubagentsDoc.definition.kind, { agents: { w: { conversationId: 999 } } });
    await handOff("z", 999, b, [1, 2]);
    // A chat a hand-off made: its later changes reach the chat that asked.
    await commit(
        async (tx) => ((await tx.doc(DelegationsDoc)).chats = { [d]: { source: a } }),
        [0, 3],
    );
    await session(3, { title: "Done" }, [0, 3]);
});
