import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import {
    applyAction,
    LIMITS,
    listCards,
    type RadarState,
    resolveArtifactRef,
    resolveRefreshRef,
    toolChange,
} from "../../../src/server/extensions/nadi-radar/cards.ts";
import { AttentionDoc } from "../../../src/server/triggers/attention-doc.ts";
import { createHandler } from "../../../src/server/http.ts";
import {
    type App,
    cleanUp,
    context,
    lastText,
    loadTools,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
} from "../../helpers.ts";

after(cleanUp);

const BLOCKS = [
    { type: "header", title: "Deploy", badge: "2 open", tone: "warn" },
    { type: "key-value", rows: [{ label: "Branch", value: "main", mono: true }] },
    { type: "kpi-row", items: [{ label: "Errors", value: "3", delta: "+1", tone: "danger" }] },
    {
        type: "checklist",
        items: [
            { id: "tests", label: "Tests pass", done: false },
            { id: "notes", label: "Release notes", done: true },
        ],
    },
    {
        type: "action-bar",
        actions: [{ id: "ack", label: "Acknowledge", kind: "custom", tone: "primary" }],
    },
];
const results: string[] = [];
// "RADAR <json>" calls the tool with that JSON; its receipt is kept in `results`.
const model = scriptedModel((request) => {
    const { role, text } = lastText(request as never);

    // Once a guest exists, the owner's messages carry a "[from: …]" prefix.
    if (role === "user" && text.includes("RADAR ")) {
        const args = JSON.parse(text.slice(text.indexOf("RADAR ") + 6));

        return fauxAssistantMessage([fauxToolCall("radar_card", args)], {
            stopReason: "toolUse",
        });
    }

    if (role === "toolResult") {
        results.push(text);
    }

    return fauxAssistantMessage("Done.");
});

async function radar(app: App, id: ConversationId, args: Record<string, unknown>) {
    await say(app, id, `RADAR ${JSON.stringify(args)}`);

    return results.at(-1)!;
}

async function routes(t: TestContext, app: App) {
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const guest = app.config.addUser(`Guest ${crypto.randomUUID()}`, "guest", []);

    return async (path: string, body?: unknown, asGuest = false) => {
        const response = await fetch(`http://127.0.0.1:${port}/api/x/nadi-radar/${path}`, {
            method: body === undefined ? "GET" : "POST",
            headers: {
                authorization: `Bearer ${asGuest ? guest.token : app.config.ownerToken}`,
                "x-nadi": "1",
                "content-type": "application/json",
            },
            body: JSON.stringify(body),
        });

        return { status: response.status, json: (await response.json()) as Record<string, any> };
    };
}

/** The owner's actions on a card: checklist toggle, custom acknowledgment, and refusals of bad input. */
async function ownerActions(call: Awaited<ReturnType<typeof routes>>, id: string) {
    const act = (body: unknown) => call(`cards/${id}/action`, body);

    assert.equal(
        (await act({ action: "toggle-check", blockIndex: 3, itemId: "tests" })).json.card.blocks[3]
            .items[0].done,
        true,
    );
    assert.equal((await act({ action: "custom", actionId: "ack" })).json.acknowledged, "ack");

    for (const body of [
        { action: "custom", actionId: "x" },
        { action: "toggle-check", blockIndex: 0, itemId: "tests" },
        { action: "explode" },
    ]) {
        assert.equal((await act(body)).status, 400, JSON.stringify(body));
    }

    assert.equal((await call("cards/rc-missing/action", { action: "pin" })).status, 404);
    assert.equal((await call("cards?pinned=maybe")).status, 400);
    assert.equal((await call("cards?pinned=false")).json.cards.length, 0);
}

test("muting a non-routine card with spaces does not touch Attention", async (t) => {
    const app = await openApp(model, join(root, "radar-mute"));

    t.after(() => app.close());
    const chat = await newSession(app);

    await loadTools(app, chat, "radar_card");
    const { cardId } = JSON.parse(
        await radar(app, chat, { op: "upsert", title: "CI", sourceKey: "ci deploy" }),
    );
    const call = await routes(t, app);
    const result = await call(`cards/${cardId}/action`, { action: "mute" });

    assert.equal(result.status, 200);
    assert.equal(result.json.card.muted, true);
    assert.deepEqual((await app.harness.snapshot(AttentionDoc, context))?.muted ?? {}, {});
});

test("radar_card upserts by source key, validates blocks, and the owner's routes act on cards across a restart", async function radarCardRoundTrip(t) {
    const dataDir = join(root, "radar");
    let app = await openApp(model, dataDir);
    const chat = await newSession(app);
    const other = await newSession(app);

    await loadTools(app, chat, "radar_card");
    await loadTools(app, other, "radar_card");
    let call = await routes(t, app);

    const made = JSON.parse(
        await radar(app, chat, {
            op: "upsert",
            sourceKey: "ci:deploy",
            category: "status",
            title: "Deploy",
            blocks: BLOCKS,
            artifactId: "deploy-log",
            data: { secret: "kept out of the receipt" },
        }),
    );

    assert.equal(made.action, "created");
    assert.equal((await call("cards", undefined, true)).status, 404, "owner-only");
    const [card] = (await call("cards")).json.cards;

    assert.equal(card.id, made.cardId);
    assert.equal(card.role, "reference");
    assert.equal(card.sessionId, chat);
    assert.equal(card.bot, undefined);
    assert.deepEqual(card.blocks, BLOCKS);
    assert.deepEqual(card.artifactRef, { conversationId: chat, artifactId: "deploy-log" });
    assert.deepEqual(card.data, { secret: "kept out of the receipt" });
    const view = await (await app.harness.conversation(chat, context))!.context(context);
    const stored = JSON.stringify(
        view.messages.filter((message) => message.role === "toolResult").map((m) => m.details),
    );

    assert.match(stored, /deploy-log/, "the receipt keeps the card");
    assert.doesNotMatch(stored, /kept out of the receipt/, "but not its data");

    // Pin it, then upsert the same source key: one card, same id, still pinned, new title.
    assert.equal((await call(`cards/${card.id}/action`, { action: "pin" })).json.card.pinned, true);
    const again = JSON.parse(
        await radar(app, chat, { op: "upsert", sourceKey: "ci:deploy", title: "Deploy v2" }),
    );

    assert.deepEqual([again.action, again.cardId, again.pinned], ["updated", card.id, true]);

    // A malformed block is refused with its place, and nothing is written.
    const refused = await radar(app, chat, {
        op: "upsert",
        title: "Bad",
        blocks: [{ type: "kpi-row", items: [{ label: "x" }] }],
    });

    assert.match(refused, /blocks\[0\]\.items\[0\]\.value must be nonempty text/);
    assert.equal((await call("cards")).json.cards.length, 1);

    await ownerActions(call, card.id);

    // Another session's tool cannot touch this card; the session that made it lists and dismisses it.
    assert.match(await radar(app, other, { op: "dismiss", id: card.id }), /no card .* of yours/);
    assert.equal(JSON.parse(await radar(app, chat, { op: "list" })).cards[0].id, card.id);
    const dismissed = JSON.parse(await radar(app, chat, { op: "dismiss", sourceKey: "ci:deploy" }));

    assert.deepEqual(
        [dismissed.action, dismissed.status, dismissed.pinned],
        ["dismissed", "dismissed", false],
    );

    // The stored card survives a restart, toggled, dismissed and retitled.
    await app.close();
    app = await openApp(model, dataDir);
    t.after(() => app.close());
    call = await routes(t, app);
    const kept = (await call(`cards/${card.id}`)).json.card;

    assert.deepEqual(
        [kept.title, kept.status, kept.blocks[3].items[0].done, kept.createdAt <= kept.updatedAt],
        ["Deploy v2", "dismissed", true, true],
    );
    assert.equal(
        (await call(`cards/${card.id}/action`, { action: "restore" })).json.card.status,
        "active",
    );
});

test("radar_card enforces private owner turns, Host main-bot placement, and stable botId ownership across renames", async function radarAuthorityAndBots(t) {
    const dataDir = join(root, "radar-bots");
    const work = join(root, "radar-work");

    mkdirSync(work, { recursive: true });
    const app = await openApp(model, dataDir, undefined, { mainBot: true });

    t.after(() => app.close());
    app.config.defaultModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    const me = owner(app);
    const call = await routes(t, app);

    // 1. Shared/guest conversation is refused; private owner session succeeds.
    const shared = await newSession(app);

    await loadTools(app, shared, "radar_card");
    app.config.addUser("Shared Guest", "guest", [String(shared)]);
    assert.match(
        await radar(app, shared, { op: "upsert", title: "Leaked" }),
        /only available in private owner turns/,
    );
    assert.equal((await call("cards")).json.cards.length, 0);

    // 2. Configured Host main bot (Om) can call radar_card when granted the tool.
    const main = app.bots.list().find(({ bot }) => bot.main)!;

    await app.commands.configure(main.conversationId, me, {
        model: { provider: "faux", modelId: "faux-1" },
    });
    await app.toolPolicies.save(me, main.conversationId, { tools: ["radar_card"] });
    const omCard = JSON.parse(
        await radar(app, main.conversationId, {
            op: "upsert",
            sourceKey: "om:pulse",
            category: "alert",
            title: "Host Om alert",
        }),
    );

    assert.equal(omCard.action, "created");

    // 3. Stable botId ownership survives rename and blocks a new bot reusing the old name.
    const first = await app.bots.create(me, { name: "Scout", kind: "host", folder: work });

    await app.toolPolicies.save(me, first.id, { tools: ["radar_card"] });
    const made = JSON.parse(
        await radar(app, first.id, {
            op: "upsert",
            sourceKey: "watch:1",
            title: "Scout card",
        }),
    );

    await app.bots.update(me, first.id, { name: "Scout Renamed" });
    const second = await app.bots.create(me, { name: "Scout", kind: "host", folder: work });

    await app.toolPolicies.save(me, second.id, { tools: ["radar_card"] });

    // New "Scout" sees nothing of the old bot's cards and cannot dismiss them.
    assert.equal(JSON.parse(await radar(app, second.id, { op: "list" })).cards.length, 0);
    assert.match(
        await radar(app, second.id, { op: "dismiss", id: made.cardId }),
        /no card .* of yours/,
    );

    // Renamed original bot still owns and updates its card in place (and refreshes display name).
    const updated = JSON.parse(
        await radar(app, first.id, {
            op: "upsert",
            sourceKey: "watch:1",
            title: "Scout card v2",
        }),
    );

    assert.deepEqual([updated.action, updated.cardId], ["updated", made.cardId]);
    const stored = (await call(`cards/${made.cardId}`)).json.card;

    assert.deepEqual(
        [stored.botId, stored.bot, stored.title],
        [first.bot.id, "Scout Renamed", "Scout card v2"],
    );
});

test("toolChange replay preserves intervening owner actions, rejects conflicting sourceKey, and enforces live capacity", () => {
    const state: RadarState = { cards: {}, calls: {} };
    const by = { botId: "bot-1", bot: "Scout", sessionId: 1 };

    const first = toolChange(
        state,
        {
            op: "upsert",
            sourceKey: "ci:1",
            title: "Deploy",
            blocks: [{ type: "checklist", items: [{ id: "a", label: "Check", done: false }] }],
        } as never,
        by,
        "task-1:call-1",
        "rc-one",
        100,
    );

    assert.equal(first.replayed, false);
    applyAction(state, first.card!, { action: "toggle-check", blockIndex: 0, itemId: "a" }, 200);
    assert.equal((first.card!.blocks[0] as { items: { done: boolean }[] }).items[0]!.done, true);
    assert.equal(first.card!.rev, 2);

    // Replaying the exact call returns the committed receipt without clobbering the owner's toggle.
    const replay = toolChange(
        state,
        {
            op: "upsert",
            sourceKey: "ci:1",
            title: "Deploy",
            blocks: [{ type: "checklist", items: [{ id: "a", label: "Check", done: false }] }],
        } as never,
        by,
        "task-1:call-1",
        "rc-one",
        300,
    );

    assert.deepEqual([replay.replayed, replay.action, replay.cardId], [true, "created", "rc-one"]);
    const one = state.cards["rc-one"]!;

    assert.equal((one.blocks[0] as { items: { done: boolean }[] }).items[0]!.done, true);
    assert.equal(one.rev, 2);

    // Updating card A by id with card B's sourceKey is rejected.
    toolChange(
        state,
        { op: "upsert", sourceKey: "ci:2", title: "Other" } as never,
        by,
        "task-1:call-2",
        "rc-two",
        400,
    );
    assert.throws(
        () =>
            toolChange(
                state,
                { op: "upsert", id: "rc-one", sourceKey: "ci:2", title: "Collide" } as never,
                by,
                "task-1:call-3",
                "rc-three",
                500,
            ),
        /sourceKey ci:2 already belongs to card rc-two/,
    );

    // Shared capacity check blocks restore and pin of a closed card once live cards hit LIMITS.live.
    const two = state.cards["rc-two"]!;

    applyAction(state, two, { action: "dismiss" }, 600);

    for (let i = 0; i < LIMITS.live - 1; i++) {
        toolChange(
            state,
            { op: "upsert", title: `Card ${i}` } as never,
            by,
            `fill:${i}`,
            `rc-fill-${i}`,
            700 + i,
        );
    }

    assert.throws(() => applyAction(state, two, { action: "restore" }, 999), /200 open cards/);
    assert.throws(() => applyAction(state, two, { action: "pin" }, 999), /200 open cards/);
});

const inA = { botId: "bot-1", bot: "Scout", sessionId: 11 };
const inB = { ...inA, sessionId: 22 };

/** A fresh Radar and an upsert into it, each call its own. */
function seam() {
    const state: RadarState = { cards: {}, calls: {} };
    let call = 0;
    const upsert = (
        by: typeof inA & { refreshHome?: number },
        args: Record<string, unknown>,
        now: number,
    ) =>
        toolChange(state, { op: "upsert", ...args } as never, by, `t:${++call}`, `rc-${call}`, now);

    return { state, upsert };
}

test("upserts bind artifacts and routines separately; owner actions keep content time and order", function radarSeamRefs() {
    const { state, upsert } = seam();

    // Chat A publishes the artifact; chat B updates the same source without one, then with its own.
    const { card } = upsert(inA, { sourceKey: "s", title: "T", artifactId: "report" }, 100);

    upsert(inB, { sourceKey: "s", title: "T2" }, 200);
    assert.deepEqual(resolveArtifactRef(card!), { conversationId: 11, artifactId: "report" });
    upsert(
        { ...inB, refreshHome: 33 },
        { sourceKey: "s", artifactId: "other", refreshScheduleId: "r1" },
        250,
    );
    assert.deepEqual(resolveArtifactRef(card!), { conversationId: 22, artifactId: "other" });
    assert.deepEqual(resolveRefreshRef(card!), { home: 33, scheduleId: "r1" });
    assert.throws(
        () =>
            upsert(
                inB,
                { sourceKey: "s", artifactRef: { conversationId: 1, artifactId: "x" } },
                260,
            ),
        /artifactRef is not a field here/,
    );
    assert.equal(card!.contentUpdatedAt, 250);

    // A stored legacy card resolves its references in the chat that made it.
    const legacy = { sessionId: 5, artifactId: "old", refreshScheduleId: "r0" } as never;

    assert.deepEqual(resolveArtifactRef(legacy), { conversationId: 5, artifactId: "old" });
    assert.deepEqual(resolveRefreshRef(legacy), { home: 5, scheduleId: "r0" });

    // Owner actions bump rev and updatedAt but never the content time, nor the order.
    const later = upsert(
        inA,
        {
            title: "Later",
            blocks: [{ type: "checklist", items: [{ id: "a", label: "A", done: false }] }],
        },
        300,
    ).card!;

    for (const request of [
        { action: "pin" },
        { action: "mute" },
        { action: "toggle-check", blockIndex: 0, itemId: "a" },
    ] as const) {
        applyAction(state, later, request, 400);
        applyAction(
            state,
            card!,
            request.action === "toggle-check" ? { action: "unmute" } : request,
            500,
        );
    }

    assert.deepEqual(
        [card!.updatedAt, card!.contentUpdatedAt, later.contentUpdatedAt],
        [500, 250, 300],
    );
    assert.deepEqual(
        listCards(state, {}).map((each) => each.id),
        [later.id, card!.id],
    );
});

test("upserts bound data, pin on request, and validate the draft block", function radarSeamFields() {
    const { upsert } = seam();
    const { card } = upsert(inA, { sourceKey: "s", title: "T" }, 100);

    // data: a JSON object within 32 KiB of UTF-8, kept across a change without it; multibyte text counts as bytes.
    upsert(inA, { sourceKey: "s", data: { rows: [1, 2] } }, 600);
    upsert(inA, { sourceKey: "s", title: "T3" }, 700);
    assert.deepEqual(card!.data, { rows: [1, 2] });
    const wide = "é".repeat(LIMITS.dataBytes / 2);

    assert.ok(JSON.stringify({ x: wide }).length < LIMITS.dataBytes);
    assert.throws(
        () => upsert(inA, { sourceKey: "s", data: { x: wide } }, 800),
        /larger than 32768 bytes/,
    );
    assert.throws(() => upsert(inA, { sourceKey: "s", data: [1] }, 800), /must be a JSON object/);
    assert.deepEqual(card!.data, { rows: [1, 2] });

    // pin: off by default, on when asked, and default pin:false on update never undoes an existing pin.
    assert.equal(upsert(inA, { title: "Plain" }, 900).card!.pinned, false);
    const pinned = upsert(inA, { title: "Home", pin: true }, 900).card!;

    assert.deepEqual([pinned.pinned, "pin" in pinned], [true, false]);
    assert.equal(upsert(inA, { id: pinned.id, pin: false }, 950).card!.pinned, true);

    // The draft block: plain text, bounded; anything else is refused.
    const draft = {
        type: "draft",
        title: "Reply",
        text: "Hola,\nok.",
        meta: "email",
        expanded: true,
    };

    assert.deepEqual(upsert(inA, { title: "D", blocks: [draft] }, 1000).card!.blocks, [draft]);
    assert.throws(
        () => upsert(inA, { title: "D", blocks: [{ ...draft, text: "x".repeat(8001) }] }, 1000),
        /blocks\[0\]\.text is longer than 8000/,
    );
    assert.throws(
        () => upsert(inA, { title: "D", blocks: [{ ...draft, html: "<b>" }] }, 1000),
        /blocks\[0\]\.html is not a field here/,
    );

    // surface: valid values persist across updates without it; anything else is refused.
    const receipt = upsert(
        inA,
        { sourceKey: "inv:1", title: "Invoice", surface: "receipt" },
        1100,
    ).card!;

    upsert(inA, { sourceKey: "inv:1", title: "Invoice v2" }, 1200);
    assert.equal(receipt.surface, "receipt");
    assert.equal(upsert(inA, { title: "A", surface: "accent" }, 1200).card!.surface, "accent");
    assert.throws(
        () => upsert(inA, { title: "Bad surface", surface: "neon" }, 1200),
        /surface must be one of: default, accent, receipt/,
    );
});
