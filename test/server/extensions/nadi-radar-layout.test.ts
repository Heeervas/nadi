import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { RadarDoc } from "../../../src/server/extensions/nadi-radar.ts";
import { upsertCard } from "../../../src/server/extensions/nadi-radar/cards.ts";
import { createHandler } from "../../../src/server/http.ts";
import {
    type App,
    cleanUp,
    context,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
} from "../../helpers.ts";

after(cleanUp);

async function routes(t: TestContext, app: App) {
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    t.after(() => server.close());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };

    return (path: string, body?: unknown, token = app.config.ownerToken) =>
        fetch(`http://127.0.0.1:${port}/api/${path}`, {
            method: body === undefined ? "GET" : "POST",
            headers: {
                authorization: `Bearer ${token}`,
                "x-nadi": "1",
                "content-type": "application/json",
            },
            body: JSON.stringify(body),
        });
}

const cards = "x/nadi-radar/cards";
const layout = `${cards}/layout`;
const header = { type: "header", title: "Ready" } as const;

async function seed(app: App) {
    const one = Number(await newSession(app));
    const two = Number(await newSession(app));

    await app.harness.commit(async (tx) => {
        const doc = await tx.doc(RadarDoc);

        for (const id of ["A", "B", "C"]) {
            const { card } = upsertCard(
                doc,
                {
                    title: id,
                    summary: "Status",
                    pin: true,
                    blocks: [
                        header,
                        {
                            type: "action-bar",
                            actions: [
                                { id: "secret", label: "Run", kind: "custom", payload: "private" },
                            ],
                        },
                    ],
                },
                { sessionId: id === "C" ? two : one },
                id,
                100,
            );

            Object.assign(card, {
                data: { private: true },
                widgetState: { private: true },
                refreshRef: { home: one, scheduleId: "private" },
            });
        }
    }, context);

    return { one, two };
}

test("layout deltas are atomic and preserve content, holes and mobile order on restart", async (t) => {
    const dir = join(root, "layout");
    const model = scriptedModel();
    let app = await openApp(model, dir);

    t.after(() => app.close());
    await seed(app);
    const call = await routes(t, app);
    const before = (await app.harness.snapshot(RadarDoc, context))!.cards.A;
    const post = (...updates: object[]) => call(layout, { updates });

    assert.equal((await post({ id: "A", col: 1, row: 99, w: 2 })).status, 200);
    assert.equal((await post({ id: "A", order: 999 }, { id: "B", order: 0 })).status, 200);

    for (const invalid of [
        { col: 3 },
        { row: 100 },
        { w: 0 },
        { order: 1000 },
        { row: -1 },
        { col: 0.5 },
        { order: "0" },
        { title: "replace" },
    ]) {
        assert.equal((await post({ id: "A", row: 0 }, { id: "B", ...invalid })).status, 400);
    }

    for (const invalid of [{ col: 2, w: 2 }, { col: 2 }, { w: 3 }]) {
        const result = await post({ id: "B", row: 8, col: 0 }, { id: "A", ...invalid });

        assert.equal(result.status, 400);
    }

    // A legacy desktop overhang must not prevent an independent phone reorder.
    await app.harness.commit(async (tx) => {
        (await tx.doc(RadarDoc)).cards.C!.layout = { col: 2, row: 4, w: 2, h: 5 };
    }, context);
    assert.equal((await post({ id: "C", order: 1 })).status, 200);
    assert.equal((await post({ id: "A", row: 0 }, { id: "missing", order: 1 })).status, 404);
    await app.close();
    app = await openApp(model, dir);
    const saved = (await app.harness.snapshot(RadarDoc, context))!.cards;

    assert.deepEqual(saved.A, { ...before, layout: { col: 1, row: 99, w: 2, order: 999 } });
    assert.deepEqual(saved.B!.layout, { order: 0 });
    assert.deepEqual(saved.C!.layout, { col: 2, row: 4, w: 2, h: 5, order: 1 });
});

test("a room invitation reads only its explicit, frozen snapshot; only the owner can move, share or revoke", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "sharing"));

    t.after(() => app.close());
    const { one, two } = await seed(app);
    const guest = app.config.addUser("Guest", "guest", [String(one)]).token;
    const call = await routes(t, app);
    const room = `c/${one}/shared-cards`;
    const share = `${cards}/A/share`;
    const body = { roomId: one, shared: true };

    assert.equal((await call(share, { ...body, rev: 0 })).status, 409);
    assert.deepEqual(await (await call(room, undefined, guest)).json(), { cards: [] });
    assert.equal((await call(share, body)).status, 200);
    assert.equal((await call(`${cards}/C/share`, { roomId: two, shared: true })).status, 200);
    assert.equal((await call(`${cards}/B/share`, { roomId: 99999, shared: true })).status, 404);
    const other = app.config.addUser("Guest 2", "guest", [String(two)]).token;

    const otherRoom = await call(`c/${two}/shared-cards`, undefined, other);

    assert.deepEqual(
        ((await otherRoom.json()) as { cards: { id: string }[] }).cards.map((c) => c.id),
        ["C"],
    );
    await app.harness.commit(async (tx) => {
        const card = (await tx.doc(RadarDoc)).cards.A!;

        card.title = "Private revision";
        card.blocks = [];
    }, context);

    for (const response of [
        await call(cards, undefined, guest),
        await call(share, { ...body, shared: false }, guest),
        await call(layout, { updates: [{ id: "A", order: 1 }] }, guest),
        await call(`c/${two}/shared-cards`, undefined, guest),
    ]) {
        assert.ok([403, 404].includes(response.status));
    }

    assert.deepEqual(await (await call(room, undefined, guest)).json(), {
        cards: [
            {
                id: "A",
                title: "A",
                summary: "Status",
                category: "info",
                blocks: [header],
                contentUpdatedAt: 100,
                sharedBy: owner(app).id,
            },
        ],
    });
    assert.equal((await call(share, { ...body, shared: false })).status, 200);
    assert.deepEqual(await (await call(room, undefined, guest)).json(), { cards: [] });
});
