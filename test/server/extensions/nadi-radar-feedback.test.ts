import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { RadarDoc } from "../../../src/server/extensions/nadi-radar.ts";
import {
    nextLocalMidnight,
    topicOf,
    upsertCard,
    type UpsertInput,
} from "../../../src/server/extensions/nadi-radar/cards.ts";
import { createHandler } from "../../../src/server/http.ts";
import { AttentionDoc } from "../../../src/server/triggers/attention-doc.ts";
import {
    botPulse,
    coolingTopics,
    PulseLogDoc,
    recentEngagement,
    recordPulse,
} from "../../../src/server/triggers/pulse-log.ts";
import { pulsePrompt } from "../../../src/server/triggers/pulse-prompt.ts";
import { type App, cleanUp, context, openApp, root, scriptedModel } from "../../helpers.ts";

after(cleanUp);

const model = scriptedModel(() => fauxAssistantMessage("Done."));
const BUZZ = { botId: "buzz", bot: "Buzz", sessionId: 1 };
// A routine-refreshed card names its Attention source `home:scheduleId`: three dismissals mute it.
const routine = (scheduleId: string) => ({ refreshRef: { home: 5, scheduleId } });

test("topics are short pulse-log slugs and Not today ends at the next local midnight", () => {
    assert.equal(topicOf("Facturación, Weekly Digest\n"), "facturacion-weekly-digest");
    assert.equal(topicOf("plane.deadlines"), "plane.deadlines");
    assert.equal(topicOf("!!!"), undefined);
    assert.equal(topicOf("x".repeat(90))?.length, 60);

    const now = Date.now();
    const midnight = new Date(nextLocalMidnight(now));

    assert.deepEqual(
        [midnight.getHours(), midnight.getMinutes(), midnight.getSeconds()],
        [0, 0, 0],
    );
    assert.ok(midnight.getTime() > now && midnight.getTime() - now <= 25 * 3_600_000);
});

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

    return async (path: string, body?: unknown) => {
        const response = await fetch(`http://127.0.0.1:${port}/api/x/nadi-radar/${path}`, {
            method: body === undefined ? "GET" : "POST",
            headers: {
                authorization: `Bearer ${app.config.ownerToken}`,
                "x-nadi": "1",
                "content-type": "application/json",
            },
            body: JSON.stringify(body),
        });

        return { status: response.status, json: (await response.json()) as Record<string, any> };
    };
}

async function seed(app: App, cards: Record<string, UpsertInput & { by?: typeof BUZZ }>) {
    await app.harness.commit(async (tx) => {
        const doc = await tx.doc(RadarDoc);

        for (const [id, { by = BUZZ, ...input }] of Object.entries(cards)) {
            upsertCard(doc, { role: "inbox", category: "alert", ...input }, by, id, Date.now());
        }
    }, context);
}

test("Useful, Not today and Stop these write the bot's pulse log with the card and never mute its routine", async (t) => {
    const dataDir = join(root, "radar-feedback");
    let app = await openApp(model, dataDir);

    t.after(() => app.close());
    await seed(app, {
        billing: { title: "Invoice due", topic: "billing.check", ...routine("s1") },
        digest: { title: "Weekly digest", topic: "weekly-digest", ...routine("s1") },
        plane: { title: "Deadlines", sourceKey: "Plane Deadlines", ...routine("s1") },
        control: { title: "Control", ...routine("s2") },
    });
    const call = await routes(t, app);

    const act = async (id: string, action: string) => {
        const done = await call(`cards/${id}/action`, { action });

        assert.equal(done.status, 200, JSON.stringify(done.json));

        return done.json.card;
    };

    const pulse = async () => (await app.harness.snapshot(PulseLogDoc, context))!.bots.buzz!;
    const attention = async () => (await app.harness.snapshot(AttentionDoc, context))!;

    // Positive control: three plain dismissals of a routine card do mute its routine.
    for (const _ of [1, 2, 3]) {
        await act("control", "dismiss");
        await act("control", "restore");
    }

    assert.ok((await attention()).muted["5:s2"]);

    // Useful: the card stays active and the log has it once, however often it is tapped.
    assert.deepEqual(
        [(await act("billing", "useful")).status, (await act("billing", "useful")).feedback],
        ["active", "useful"],
    );
    assert.deepEqual(
        (await pulse()).feedback?.map(({ topic, reaction }) => [topic, reaction]),
        [["billing.check", "useful"]],
    );

    // Not today, tapped again and again: a snooze to midnight, never a dismissal of the routine.
    for (const _ of [1, 2, 3]) {
        const card = await act("billing", "not-today");

        assert.deepEqual(
            [card.status, card.feedback, card.snoozedUntil],
            ["snoozed", "not_today", nextLocalMidnight(Date.now())],
        );
    }

    assert.deepEqual((await pulse()).snoozedUntil, {
        "billing.check": nextLocalMidnight(Date.now()),
    });
    assert.equal((await pulse()).feedback?.length, 4);
    assert.deepEqual(
        [(await attention()).dismissed["5:s1"], (await attention()).muted["5:s1"]],
        [undefined, undefined],
    );

    // Stop these: that topic only (the source key when there is none), the card closed, the routine untouched.
    assert.equal((await act("digest", "stop-these")).status, "dismissed");
    assert.equal((await act("plane", "stop-these")).feedback, "stop_these");
    assert.deepEqual((await pulse()).mutedTopics, ["weekly-digest", "plane-deadlines"]);
    assert.deepEqual(
        [(await attention()).dismissed["5:s1"], (await attention()).muted["5:s1"]],
        [undefined, undefined],
    );

    // The next pulse reads it; Useful on a snoozed topic lifts the snooze, card and log alike.
    const prompt = pulsePrompt("low", await pulse(), Date.now(), false);

    assert.match(prompt, /Muted topics: weekly-digest, plane-deadlines/);
    assert.match(prompt, /Snoozed today: billing\.check/);
    assert.equal((await act("billing", "useful")).status, "active");
    assert.deepEqual((await pulse()).snoozedUntil, {});

    // A restart keeps both.
    await act("billing", "not-today");
    await app.close();
    app = await openApp(model, dataDir);
    assert.equal((await app.harness.snapshot(RadarDoc, context))!.cards.billing!.status, "snoozed");
    assert.deepEqual(Object.keys((await pulse()).snoozedUntil!), ["billing.check"]);
    assert.equal((await pulse()).feedback?.length, 8);
});

test("a snoozed card shows again once its time has passed; a card without a bot writes no pulse log", async (t) => {
    const app = await openApp(model, join(root, "radar-feedback-wake"));

    t.after(() => app.close());
    await seed(app, {
        later: { title: "Later", topic: "later" },
        mine: { title: "Mine", topic: "mine", by: { sessionId: 1 } as typeof BUZZ },
    });
    await app.harness.commit(async (tx) => {
        Object.assign((await tx.doc(RadarDoc)).cards.later!, {
            status: "snoozed",
            feedback: "not_today",
            snoozedUntil: Date.now() - 1,
        });
    }, context);
    const call = await routes(t, app);
    const active = await call("cards?status=active");

    assert.deepEqual(active.json.cards.map((card: { id: string }) => card.id).sort(), [
        "later",
        "mine",
    ]);
    assert.deepEqual(
        [
            (await call("cards/later")).json.card.snoozedUntil,
            (await call("cards/later")).json.card.feedback,
        ],
        [undefined, undefined],
    );
    assert.equal((await call("cards/mine/action", { action: "stop-these" })).status, 200);
    assert.deepEqual(
        Object.keys((await app.harness.snapshot(PulseLogDoc, context))?.bots ?? {}),
        [],
    );
});

test("Radar card actions update engagement per topic: dismiss is neutral and never downgrades engaged", async (t) => {
    const app = await openApp(model, join(root, "radar-engagement"));

    t.after(() => app.close());
    await seed(app, {
        c1: { title: "Check 1", topic: "topic.one" },
        c2: { title: "Check 2", topic: "topic.two" },
        other: {
            title: "Other bot",
            topic: "other",
            by: { botId: "other", bot: "Other", sessionId: 2 },
        },
    });
    const now = Date.now();

    await app.harness.commit(async (tx) => {
        const s = botPulse(await tx.doc(PulseLogDoc), "buzz");

        // Legacy untagged offer is ignored by tracked engagement/cooldowns.
        s.recent.push({ at: now - 40_000, outcome: "radar", topic: "topic.legacy" });
        recordPulse(s, { at: now - 30_000, outcome: "radar", topic: "topic.one", tracked: true });
        recordPulse(s, { at: now - 20_000, outcome: "radar", topic: "topic.one", tracked: true });
        recordPulse(s, { at: now - 10_000, outcome: "radar", topic: "topic.two", tracked: true });
    }, context);
    const call = await routes(t, app);
    const readBuzz = async () => (await app.harness.snapshot(PulseLogDoc, context))!.bots.buzz!;

    assert.deepEqual(
        coolingTopics(await readBuzz(), now).map((c) => c.topic),
        ["topic.one"],
    );

    // Plain dismiss is neutral (seen/done): does not mark dismissed or clear cooldown.
    assert.equal((await call("cards/c2/action", { action: "dismiss" })).status, 200);
    assert.equal(recentEngagement(await readBuzz()).dismissed, 0);
    assert.equal((await call("cards/c2/action", { action: "restore" })).status, 200);

    // Explicit Not today marks dismissed.
    assert.equal((await call("cards/c2/action", { action: "not-today" })).status, 200);
    assert.equal(recentEngagement(await readBuzz()).dismissed, 1);

    // Positive action on c1 marks engaged and lifts topic.one's cooldown; later dismiss never downgrades engaged.
    assert.equal((await call("cards/c1/action", { action: "useful" })).status, 200);
    assert.deepEqual(coolingTopics(await readBuzz(), now), []);
    assert.equal((await call("cards/c1/action", { action: "dismiss" })).status, 200);
    assert.deepEqual(recentEngagement(await readBuzz()), {
        total: 3,
        engaged: 1,
        ignored: 1,
        dismissed: 1,
    });

    // Acting on a non-proactive bot's card does not create an empty PulseLogDoc entry.
    assert.equal((await call("cards/other/action", { action: "pin" })).status, 200);
    assert.equal((await app.harness.snapshot(PulseLogDoc, context))?.bots.other, undefined);
});
