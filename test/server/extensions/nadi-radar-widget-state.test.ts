import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { createHandler } from "../../../src/server/http.ts";
import { RadarDoc } from "../../../src/server/extensions/nadi-radar.ts";
import { WidgetStateDoc } from "../../../src/server/extensions/nadi-radar/widget-state.ts";
import { rebased } from "../../../src/server/storage/docs.ts";
import {
    type App,
    cleanUp,
    context,
    lastText,
    loadTools,
    newSession,
    openApp,
    root,
    say,
    scriptedModel,
    until,
} from "../../helpers.ts";

after(cleanUp);

test("Radar documents write a base only now and then; a reopened app reads every change", async (t) => {
    const data = join(root, "radar-rebased");
    let app = await openApp(scriptedModel(), data);

    t.after(() => app.close());
    assert.equal(RadarDoc.definition.checkpointWhen, rebased.checkpointWhen);
    assert.equal(WidgetStateDoc.definition.checkpointWhen, rebased.checkpointWhen);

    for (let n = 1; n <= 70; n++) {
        await app.harness.commit(async (tx) => {
            (await tx.doc(RadarDoc)).calls![`c${n % 3}`] = n as never;
            (await tx.doc(WidgetStateDoc)).states[`w${n % 3}`] = { rev: n } as never;
        }, context);
    }

    await app.close();
    app = await openApp(scriptedModel(), data);
    const { calls } = (await app.harness.snapshot(RadarDoc, context))!;
    const { states } = (await app.harness.snapshot(WidgetStateDoc, context))!;

    assert.deepEqual(calls, { c0: 69, c1: 70, c2: 68 });
    assert.deepEqual(states, { w0: { rev: 69 }, w1: { rev: 70 }, w2: { rev: 68 } });
});

const results: string[] = [];
// "CALL <tool> <json>" calls that tool with that JSON; its receipt is kept in `results`.
const model = scriptedModel((request) => {
    const { role, text } = lastText(request as never);
    const call = /CALL (\S+) (.*)$/s.exec(text);

    if (role === "user" && call) {
        return fauxAssistantMessage([fauxToolCall(call[1]!, JSON.parse(call[2]!))], {
            stopReason: "toolUse",
        });
    }

    if (role === "toolResult") {
        results.push(text);
    }

    return fauxAssistantMessage("Done.");
});

async function call(app: App, id: ConversationId, tool: string, args: object) {
    await say(app, id, `CALL ${tool} ${JSON.stringify(args)}`);

    return results.at(-1)!;
}

/** The module's routes over real HTTP, and everything its event stream sent since. */
async function serve(t: TestContext, app: App) {
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    const stream = new AbortController();

    t.after(() => {
        stream.abort();
        server.closeAllConnections();
        server.close();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
    const headers = (token: string) => ({
        authorization: `Bearer ${token}`,
        "x-nadi": "1",
        "content-type": "application/json",
    });
    let events = "";
    const events$ = await fetch(`${base}/events?tab=t`, {
        headers: headers(app.config.ownerToken),
        signal: stream.signal,
    });

    void (async () => {
        const decoder = new TextDecoder();

        for await (const chunk of events$.body!) {
            events += decoder.decode(chunk as Uint8Array, { stream: true });
        }
    })().catch(() => {});

    const route = async (path: string, method = "GET", body?: unknown, token?: string) => {
        const response = await fetch(`${base}/x/nadi-radar/${path}`, {
            method,
            headers: headers(token ?? app.config.ownerToken),
            body: body === undefined ? undefined : JSON.stringify(body),
        });

        return { status: response.status, json: (await response.json()) as Record<string, any> };
    };

    return { route, events: () => events };
}

const MARK = "saved-ñ-input";
const widgetCard = (sourceKey: string) => ({
    op: "upsert",
    sourceKey,
    title: sourceKey,
    renderMode: "widget",
    artifactId: "bolsa",
});

type Route = Awaited<ReturnType<typeof serve>>["route"];

/** Only its own route carries the saved value: not the card list, the tool's receipts or the event stream. */
async function ridesOnNothing(
    app: App,
    chat: ConversationId,
    route: Route,
    events: () => string,
    cardId: string,
) {
    const state = `cards/${cardId}/widget-state`;

    assert.match(JSON.stringify((await route(state)).json), new RegExp(MARK));
    await call(app, chat, "radar_card", { ...widgetCard("bolsa"), summary: "fresh" });
    const listed = await call(app, chat, "radar_card", { op: "list" });

    assert.match(listed, new RegExp(cardId));
    assert.match(JSON.stringify((await route("cards")).json), new RegExp(cardId));
    await until(
        () =>
            events().includes(
                `"widget-state","data":{"cardId":"${cardId}","rev":2,"artifactVersion":1}}`,
            ) && events().includes("fresh"),
        "events seen",
    );

    for (const text of [
        JSON.stringify((await route("cards")).json),
        listed,
        results.join("\n"),
        events(),
    ]) {
        assert.doesNotMatch(text, new RegExp(MARK));
    }
}

/** Dismissed, then dropped from the Radar (past the closed cards it keeps): the card's value goes too, no other. */
async function goesWithItsCard(
    app: App,
    route: Route,
    [cardId, keep, plain]: [string, string, string],
) {
    const state = `cards/${cardId}/widget-state`;

    await route(`cards/${cardId}/action`, "POST", { action: "dismiss" });
    await app.harness.commit(async (tx) => {
        const doc = await tx.doc(RadarDoc);

        for (let at = 0; at < 100; at++) {
            const id = `rc-filler-${at}`;

            doc.cards[id] = {
                ...doc.cards[plain]!,
                id,
                status: "dismissed",
                updatedAt: Date.now() + 1000,
            };
        }
    }, context);
    await route(`cards/${plain}/action`, "POST", { action: "pin" });
    assert.equal((await route(state)).status, 404);
    assert.equal((await route(`cards/${keep}/widget-state`)).json.state.rev, 1);
    const stored = await app.harness.snapshot(WidgetStateDoc, context);

    assert.deepEqual(Object.keys(stored!.states), [keep]);
}

/** Switching a card to another artifact or version resets state without leaking A's value and rejects stale saves. */
async function isolatesArtifactIdentity(
    app: App,
    chat: ConversationId,
    route: Route,
    put: (body: object, id?: string) => ReturnType<Route>,
    cardId: string,
) {
    const state = `cards/${cardId}/widget-state`;

    await call(app, chat, "artifact", { id: "other", title: "Other", content: "<p>o</p>" });
    await call(app, chat, "radar_card", { ...widgetCard("bolsa"), artifactId: "other" });
    const switched = await route(state);

    assert.deepEqual(switched, { status: 200, json: { state: null, rev: 2, reset: true } });
    assert.doesNotMatch(JSON.stringify(switched), new RegExp(MARK));
    assert.deepEqual(await put({ value: { leaked: 1 }, artifactVersion: 1, expectedRev: 2 }), {
        status: 409,
        json: { error: "stale" },
    });
    assert.deepEqual(
        await put({
            value: { leaked: 1 },
            conversationId: Number(chat) + 999,
            artifactId: "other",
            artifactVersion: 1,
            expectedRev: 2,
        }),
        { status: 409, json: { error: "stale" } },
    );
    const onOther = await put({
        value: { b: 7 },
        artifactId: "other",
        artifactVersion: 1,
        expectedRev: 2,
    });

    assert.equal(onOther.status, 200);
    assert.equal(onOther.json.rev, 3);
    assert.deepEqual((await route(state)).json.state.value, { b: 7 });

    // Upgrading artifact B to v2 rejects B@v1's stale save and resets on load while keeping the revision fence.
    await call(app, chat, "artifact", { id: "other", title: "Other v2", content: "<p>o2</p>" });
    assert.deepEqual(await route(state), {
        status: 200,
        json: { state: null, rev: 3, reset: true },
    });
    assert.deepEqual(
        await put({ value: { old: 1 }, artifactId: "other", artifactVersion: 1, expectedRev: 3 }),
        { status: 409, json: { error: "stale" } },
    );
    const onOtherV2 = await put({
        value: { v: 36, note: MARK },
        artifactId: "other",
        artifactVersion: 2,
        expectedRev: 3,
    });

    assert.equal(onOtherV2.status, 200);
    assert.equal(onOtherV2.json.rev, 4);
}

test("a widget's saved value is the owner's alone, survives a restart, refuses stale and oversized saves, never rides on cards, and goes with its card", async function widgetStateRoundTrip(t) {
    const dir = join(root, "radar-widget-state");
    let app = await openApp(model, dir);
    const chat = await newSession(app);

    await loadTools(app, chat, "radar_card", "artifact");
    await call(app, chat, "artifact", { id: "bolsa", title: "Bolsa", content: "<p>b</p>" });
    const { cardId } = JSON.parse(await call(app, chat, "radar_card", widgetCard("bolsa")));
    const keep = JSON.parse(await call(app, chat, "radar_card", widgetCard("keep"))).cardId;
    const plain = JSON.parse(
        await call(app, chat, "radar_card", { op: "upsert", title: "Plain", artifactId: "bolsa" }),
    ).cardId;
    let { route, events } = await serve(t, app);
    const state = `cards/${cardId}/widget-state`;
    const put = (body: object, id = cardId) =>
        route(`cards/${id}/widget-state`, "PUT", {
            conversationId: Number(chat),
            artifactId: "bolsa",
            ...body,
        });
    const before = (await route(`cards/${cardId}`)).json.card;

    assert.deepEqual(await route(state), { status: 200, json: { state: null } });
    assert.equal(
        (await put({ value: { v: 35, c: 15, note: MARK }, artifactVersion: 1 })).json.rev,
        1,
    );
    assert.equal((await put({ value: { k: 1 }, artifactVersion: 1 }, keep)).status, 200);

    // Saving never moves the card: not its content time, nor its place in a list.
    const card = (await route(`cards/${cardId}`)).json.card;

    assert.deepEqual(
        [card.rev, card.updatedAt, card.contentUpdatedAt],
        [before.rev, before.updatedAt, before.contentUpdatedAt],
    );

    // An old device's save (rev 0) never overwrites; the latest state stays intact; rev 1 succeeds.
    assert.deepEqual(await put({ value: { v: 1 }, artifactVersion: 1, expectedRev: 0 }), {
        status: 409,
        json: { error: "stale" },
    });
    assert.equal((await route(state)).json.state.rev, 1);
    assert.deepEqual((await route(state)).json.state.value, { v: 35, c: 15, note: MARK });
    assert.equal(
        (await put({ value: "ñ".repeat(8200), artifactVersion: 1, expectedRev: 1 })).status,
        413,
    );
    assert.equal((await put({ artifactVersion: 1, expectedRev: 1 })).status, 400);
    assert.equal(
        (await route(`cards/${cardId}/widget-state`, "PUT", { value: 1, artifactVersion: 1 }))
            .status,
        400,
    );
    assert.equal((await put({ value: { v: 1 }, artifactVersion: 1 }, plain)).status, 404);
    assert.equal((await put({ value: { v: 1 }, artifactVersion: 1 }, "rc-missing")).status, 404);
    assert.equal(
        (await put({ value: { v: 36, note: MARK }, artifactVersion: 1, expectedRev: 1 })).json.rev,
        2,
    );

    await ridesOnNothing(app, chat, route, events, cardId);
    await isolatesArtifactIdentity(app, chat, route, put, cardId);

    // A guest who sees its chat never reads or writes it.
    const guest = app.config.addUser(`Guest ${crypto.randomUUID()}`, "guest", [String(chat)]);
    const guestPut = {
        value: 1,
        conversationId: Number(chat),
        artifactId: "other",
        artifactVersion: 2,
        expectedRev: 4,
    };

    assert.equal((await route(state, "GET", undefined, guest.token)).status, 404);
    assert.equal((await route(state, "PUT", guestPut, guest.token)).status, 404);

    // A restart keeps it.
    await app.close();
    app = await openApp(model, dir);
    ({ route, events } = await serve(t, app));
    assert.deepEqual((await route(state)).json.state.value, { v: 36, note: MARK });
    assert.equal((await route(state)).json.state.rev, 4);

    await goesWithItsCard(app, route, [cardId, keep, plain]);
    await app.close();
});
