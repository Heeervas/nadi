// Warm follow-ups: the pointer to the answer the owner has not replied to, one window for every level, the classifier's
// one verdict (faked at `app.classifier.classify`) after the quiet check, one visible turn on the chat's own model, its
// own log apart from the pulse cadence, own 1:1 chats only, Off / Stop all, and restart (mid turn, after its answer,
// after the turn limit): recorded once, delivered once.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { ConversationBusy, type ConversationId } from "@earendil-works/pi-durable";
import { createHandler } from "../../../src/server/http.ts";
import { DelegationsDoc } from "../../../src/server/nadi/bots/coordination/delegation-provenance.ts";
import { startProfileSession } from "../../../src/server/nadi/bots/coordination/profile-sessions.ts";
import type {
    ClassifyRequest,
    ClassifyResult,
} from "../../../src/server/nadi/function-models/classify.ts";
import { nextClockTime } from "../../../src/server/runtime/when.ts";
import { AuthorsDoc, BackgroundDoc, SessionsDoc } from "../../../src/server/storage/docs.ts";
import { AttentionDoc } from "../../../src/server/triggers/attention-doc.ts";
import { pulseDue } from "../../../src/server/triggers/background-pulses.ts";
import { PulseLogDoc } from "../../../src/server/triggers/pulse-log.ts";
import { isBotQuietForPulse } from "../../../src/server/triggers/pulse-quiet.ts";
import type { PushMessage } from "../../../src/server/triggers/push.ts";
import {
    cleanUp,
    context,
    fakeTab,
    lastText,
    openApp,
    owner,
    quickTimers,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "../../helpers.ts";

/** The 15-minute pulse turn limit, cut to this while a test sets it (installed under `quickTimers`' wrapper). */
let turnLimit: number | undefined;
const realTimeout = globalThis.setTimeout;

globalThis.setTimeout = ((handler: () => void, ms?: number, ...args: unknown[]) =>
    realTimeout(
        handler,
        ms === 15 * 60_000 && turnLimit !== undefined ? turnLimit : ms,
        ...args,
    )) as unknown as typeof setTimeout;
after(() => {
    globalThis.setTimeout = realTimeout;
});
quickTimers({ "triggers/alerts.ts": [3000] });

const OPEN = "I drafted the email to Ana. Want me to send it?";
const MIN = 60_000;
let reply: (text: string) => string = () => OPEN;
let hold: Promise<void> | undefined;
const calls: { model: string; text: string }[] = [];

const route: Parameters<typeof scriptedModel>[0] = async (request, _options, _state, picked) => {
    const { text } = lastText(request as never);

    calls.push({ model: picked.id, text });
    await hold;
    const answer = reply(text);

    if (answer === "FAIL") {
        return fauxAssistantMessage([], { stopReason: "error", errorMessage: "upstream down" });
    }

    return fauxAssistantMessage([fauxText(answer)]);
};

const model = scriptedModel(route);
const WARM = /^\[via Follow-up\] /;
const warmCalls = () => calls.filter((call) => WARM.test(call.text));
const said = (probability: number): ClassifyResult => ({
    status: "answered",
    model: "fake/classifier",
    answers: { remind: { type: "bool", probability } },
    refused: [],
});
/** The classifier, faked at its seam: every request it got, and its verdict (yes unless a test says otherwise). */
const asked: ClassifyRequest[] = [];
let verdict: (request: ClassifyRequest) => ClassifyResult | Promise<ClassifyResult>;
let realClassify: (request: ClassifyRequest) => Promise<ClassifyResult>;

const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
let app: Awaited<ReturnType<typeof openApp>>;
let dataDir: string;
let nowMs: number;
const sent: PushMessage[] = [];

/** Open (or reopen: a restart) the app; a fresh model starts with an empty prompt cache. */
async function open(m = model) {
    app = await openApp(m, dataDir, () => nowMs);
    app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    app.config.setFunctionModel("proactivityModel", "faux/faux-2");
    app.pushStore!.subscriptions = (() => [{ endpoint: "https://push.example/1" }]) as never;
    app.pushStore!.notify = async (_userId: string, msg: PushMessage) => (sent.push(msg), 1);
    realClassify = app.classifier.classify;

    app.classifier.classify = async (request) => {
        asked.push(request);

        return verdict(request);
    };
}

const log = async (botId: string) =>
    (await app.harness.snapshot(PulseLogDoc, context))?.bots[botId];
const thread = async (botId: string, chat: ConversationId) =>
    (await log(botId))?.openThreads?.[String(chat)];

/** What the Noise filter holds queued, by title. */
const offered = async () =>
    ((await app.harness.snapshot(AttentionDoc, context))?.items ?? []).map(
        (each) => each.message?.title,
    );
/** The ids of a chat's newest entries, newest first. */
const newest = async (chat: ConversationId, count: number) =>
    (
        await (await app.harness.conversation(chat, context))!.entries(
            {},
            count,
            undefined,
            context,
        )
    ).items.map((entry) => Number(entry.id));

/** Wait out `DONE_DELAY_MS` (quickened) so a "no push" means something. */
const settle = () => new Promise((r) => setTimeout(r, 150));

/** A bot whose chat ends on an answer waiting for the owner; no cold pulse is due for hours. */
async function openBot(name: string, proactivity?: Record<string, unknown>, role = "") {
    const bot = await app.bots.create(owner(app), { name, kind: "host", folder: work, role });
    const botId = app.bots.of(bot.id)!.id;

    if (proactivity) {
        await app.attention.botProactivity(owner(app), bot.id, proactivity);
        await app.harness.commit(async (tx) => {
            (await tx.doc(PulseLogDoc)).bots[botId] = { recent: [], lastPulseAt: nowMs };
        }, context);
    }

    reply = () => OPEN;
    await say(app, bot.id, "Draft the email to Ana");

    if (proactivity) {
        await until(async () => (await thread(botId, bot.id)) !== undefined, "pointer written");
    }

    return { chat: bot.id, botId };
}

beforeEach(async () => {
    reply = () => OPEN;
    hold = undefined;
    calls.length = 0;
    sent.length = 0;
    asked.length = 0;
    verdict = () => said(0.9);
    nowMs = nextClockTime(Date.now() - 2 * 86_400_000, "10:00", undefined, tz);
    dataDir = mkdtempSync(join(root, "warm-"));
    await open();
});
afterEach(() => app?.close());
after(cleanUp);

test("the pointer holds the answer of an owner's turn; a routine's input, a failed turn and Off bots leave none", async () => {
    const { chat, botId } = await openBot("Pointer", { pulse: true, trust: "balanced" });

    assert.deepEqual(await thread(botId, chat), {
        chatId: chat,
        updatedAt: nowMs,
        answer: (await newest(chat, 1))[0],
    });

    // The owner's own routine, sent into this ordinary chat under an owner-written request id.
    const routine = await app.schedules.add(chat, {
        when: "every 1h",
        text: "daily digest",
        by: owner(app),
    });

    await app.schedules.runNow(chat, routine.id, { attempt: "a1" });
    await until(async () => (await thread(botId, chat)) === undefined, "routine: pointer cleared");
    await settle();
    assert.match(app.attribution.scheduleSendingOf(chat)?.requestId ?? "", /^u:/);
    assert.ok(
        calls.some((call) => call.text.includes("daily digest")),
        "the routine ran",
    );
    assert.equal(await thread(botId, chat), undefined, "its answer leaves no pointer");

    // Positive control: the owner writes again; then a failed turn clears it.
    await say(app, chat, "And the invoice?");
    await until(async () => (await thread(botId, chat)) !== undefined, "pointer written again");
    assert.equal((await thread(botId, chat))?.answer, (await newest(chat, 1))[0]);
    reply = () => "FAIL";
    await say(app, chat, "Hello?");
    await until(async () => (await thread(botId, chat)) === undefined, "failed turn: cleared");

    const off = await openBot("Offish");

    await settle();
    assert.equal(await log(off.botId), undefined, "Off: no pointer, no log");
});

test("a yes at 25 minutes sends only the bounded tail and runs one visible follow-up turn, delivered once", async () => {
    const long = `${"A".repeat(600)}${"B".repeat(1000)} Want me to send it?`;
    const { chat, botId } = await openBot(
        "Warm",
        { pulse: true, trust: "autonomous" },
        "Keeps the inbox tidy and drafts replies ".repeat(4).trim(),
    );

    reply = () => long;
    await say(app, chat, `Second ask ${"x".repeat(1600)}`);
    const [answer] = await newest(chat, 1);

    await until(async () => (await thread(botId, chat))?.answer === answer, "pointer moved");
    const turns = calls.length;

    nowMs += 24 * MIN;
    await app.pulses.tick();
    assert.equal(asked.length, 0, "not before 25 minutes");

    reply = () => "Did you send it to Ana?";
    nowMs += MIN;
    await app.pulses.tick();

    // Only the bounded state the question needs.
    const [{ purpose, state, questions }] = asked as [ClassifyRequest];
    const { bot, messages } = state as {
        bot: { name: string; role: string };
        messages: { role: string; text: string }[];
    };

    assert.equal(asked.length, 1);
    assert.equal(purpose, "follow-up");
    assert.deepEqual(Object.keys(questions), ["remind"]);
    assert.equal(questions.remind!.type, "bool");
    assert.deepEqual(Object.keys(state), ["bot", "messages"]);
    assert.equal(bot.name, "Warm");
    assert.ok(bot.role.length <= 120 && bot.role.startsWith("Keeps the inbox"), bot.role);
    assert.deepEqual(
        messages.map((each) => [each.role, each.text.length]),
        [
            ["user", "Draft the email to Ana".length],
            ["assistant", OPEN.length],
            ["user", 1500],
            ["assistant", 1500],
        ],
    );
    assert.equal(messages[3]!.text, `${long.slice(0, 500)}\n[…]\n${long.slice(-995)}`);

    // One normal turn on the chat's own model, shown as an automatic input.
    assert.equal(warmCalls().length, 1);
    assert.equal(calls.length, turns + 1);
    assert.equal(warmCalls()[0]!.model, "faux-1", "the chat's own model");
    const [, input] = await newest(chat, 2);
    const authors = await app.harness.snapshot(AuthorsDoc, chat, context);

    assert.equal(authors?.entries[String(input)], undefined, "nobody wrote it: `[via …]` labels");
    assert.equal(authors?.requesters?.[String(input)], owner(app).id);

    assert.deepEqual(await offered(), ["Pulse · Warm"], "queued once in the Noise filter");
    assert.equal(await thread(botId, chat), undefined, "pointer consumed");

    // Never twice, and the follow-up's own question re-arms nothing.
    nowMs += 10 * MIN;
    await app.pulses.tick();
    assert.equal(asked.length, 1, "no second question");
    assert.equal(warmCalls().length, 1, "no double fire");
    await settle();
    assert.equal(sent.filter((m) => m.title === "Pulse · Warm").length, 1, "the Noise filter");
    assert.ok(!sent.some((m) => /^Pi finished/.test(m.title)), "no raw done push for it");

    // The owner's own next message in that chat pushes as usual.
    reply = () => "Hello back.";
    await say(app, chat, "hi");
    await until(() => sent.some((m) => /^Pi finished/.test(m.title)), "owner reply pushes");
});

test("a follow-up that ran is logged in its own list: the pulse cadence and Vitals do not change", async (t) => {
    const { botId } = await openBot("Apart", { pulse: true, trust: "autonomous" });
    const server = createServer(
        createHandler({
            app,
            localOwner: true,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
        }),
    );

    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as { port: number };

    const cadence = async () => {
        const state = (await log(botId))!;
        const res = await fetch(`http://127.0.0.1:${port}/api/proactivity/vitals`, {
            headers: { "x-nadi": "1", connection: "close" },
        });

        return {
            recent: state.recent,
            lastAutoPulseAt: state.lastAutoPulseAt,
            due: pulseDue("high", state, nowMs + 150 * MIN),
            vitals: (await res.json()).bots.find((bot: { botId: string }) => bot.botId === botId),
        };
    };

    const before = await cadence();

    assert.ok(before.vitals, "the bot is in Vitals");
    assert.equal(before.due, true, "a cold pulse is due 2.5 hours after the last one");
    reply = () => "Did you send it to Ana?";
    nowMs += 25 * MIN;
    await app.pulses.tick();
    const [entry, ...more] = (await log(botId))?.followUps ?? [];

    assert.deepEqual(more, []);
    assert.equal(entry?.outcome, "spoke");
    assert.equal(entry?.model, "faux/faux-1");
    assert.ok(entry!.cacheRead! > 0, "the chat's own prompt cache was read");
    nowMs -= 25 * MIN;
    assert.deepEqual(await cadence(), before);
});

test("a no and a missing classifier drop the pointer with no turn, row, push or log, at every level alike", async () => {
    const no = await openBot("No", { pulse: true, trust: "cautious" });
    const unset = await openBot("Unset", { pulse: true, trust: "balanced" });
    const yes = await openBot("Yes", { pulse: true, trust: "autonomous" });
    const turns = calls.length;
    const answers: Record<string, (request: ClassifyRequest) => Promise<ClassifyResult>> = {
        No: async () => said(0.2),
        // The real classifier with no classifier model configured: `pending`.
        Unset: (request) => realClassify(request),
        Yes: async () => said(0.9),
    };
    const results: ClassifyResult[] = [];

    verdict = async (request) => {
        const result = await answers[(request.state.bot as { name: string }).name]!(request);

        results.push(result);

        return result;
    };

    nowMs += 24 * MIN;
    await app.pulses.tick();
    assert.equal(asked.length, 0, "Low, Medium and High: none before 25 minutes");

    reply = () => "Did you send it to Ana?";
    nowMs += MIN;
    await app.pulses.tick();
    assert.deepEqual(
        asked.map((request) => (request.state.bot as { name: string }).name),
        ["No", "Unset", "Yes"],
        "Low, Medium and High are all due at 25 minutes, oldest first",
    );
    assert.deepEqual(results[1], { status: "pending", reason: "unconfigured" });
    await settle();

    for (const { chat, botId } of [no, unset]) {
        const state = await log(botId);

        assert.equal(state?.openThreads?.[String(chat)], undefined, "pointer gone");
        assert.deepEqual(state?.recent, [], "nothing logged as a pulse");
        assert.equal(state?.followUps, undefined);
    }

    // Positive control: the yes ran, and it is the only turn and the only push.
    assert.equal(warmCalls().length, 1);
    assert.equal(calls.length, turns + 1);
    assert.equal((await log(yes.botId))?.followUps?.length, 1);
    assert.deepEqual(await offered(), ["Pulse · Yes"]);
});

test("the owner replying before 25 minutes, or between the verdict and the admission, gets no follow-up", async () => {
    const { chat, botId } = await openBot("Replied", { pulse: true, trust: "autonomous" });

    nowMs += 10 * MIN;
    await say(app, chat, "Not yet, hold it");
    await until(async () => (await thread(botId, chat))?.updatedAt === nowMs, "new pointer");
    nowMs += 16 * MIN;
    await app.pulses.tick();
    assert.equal(
        asked.length,
        0,
        "the first answer's 25 minutes passed: the classifier is not asked",
    );

    // 25 minutes after the newer answer it is asked; the owner writes while it answers yes.
    nowMs += 9 * MIN;

    verdict = async () => {
        await say(app, chat, "Actually, send it");

        return said(0.9);
    };

    await app.pulses.tick();
    assert.equal(asked.length, 1, "positive control: asked once it was due");
    assert.equal(warmCalls().length, 0, "no turn after the owner wrote");
    await until(async () => (await thread(botId, chat))?.updatedAt === nowMs, "newer pointer");
    assert.equal((await log(botId))?.followUps, undefined);
});

test("the one quiet check defers a warm follow-up: other chat busy, subagent, hand-off, ask, owner activity", async (t) => {
    const { chat, botId } = await openBot("Quiet", { pulse: true, trust: "autonomous" });

    const quietTick = async (why: string) => {
        await app.pulses.tick();
        assert.equal(warmCalls().length, 0, why);
        assert.equal(
            asked.length,
            0,
            `${why}: the classifier is asked only once nothing must wait`,
        );
        assert.ok(await thread(botId, chat), `${why}: pointer kept`);
    };

    nowMs += 31 * MIN;

    // Another chat of the same bot works.
    const { id: other } = await startProfileSession(app, owner(app), chat, "second");
    let release!: () => void;

    hold = new Promise((r) => (release = r));
    reply = () => "Fine.";
    const { submissionId } = await app.commands.submit(other, owner(app), {
        text: "work",
        requestId: "q-other",
    });

    await until(() => app.isBusy(other), "other chat busy");
    await quietTick("other chat busy");
    release();
    await (await app.harness.submission(submissionId, context))!.wait(context);
    hold = undefined;
    // Clear the 15-minute owner-activity cooldown from submitting into `other` so each check below isolates its own gate.
    nowMs += 16 * MIN;

    const subagents = t.mock.method(
        app,
        "subagents",
        () => [{ id: Number(chat), busy: true }] as never,
    );

    await quietTick("subagent running");
    subagents.mock.restore();

    await app.harness.commit(async (tx) => {
        (await tx.doc(DelegationsDoc)).items.warm = {
            source: chat,
            route: { target: other, bot: botId },
        } as never;
    }, context);
    await quietTick("live hand-off");
    await app.harness.commit(async (tx) => {
        (await tx.doc(DelegationsDoc)).items.warm!.outcome = "Completed";
    }, context);

    const ask = {
        id: "warm-ask",
        conversationId: other,
        taskId: 1 as never,
        callId: "c",
        tool: "bash",
        subject: "ls",
        reason: "r",
        createdAt: nowMs,
    };
    const answered = app.approvals.request(ask, context);

    await quietTick("pending ask");
    app.approvals.answer(ask.id, { allow: false, by: owner(app).id });
    await answered;

    const { client } = fakeTab(chat, owner(app));

    await app.attach(client);
    app.setVisible(client.user, client.id, true, null, true);
    await quietTick("owner active");
    app.detach(client);

    // Positive control: all clear, it is asked and runs.
    reply = () => "Did you send it to Ana?";
    await app.pulses.tick();
    assert.equal(asked.length, 1);
    assert.equal(warmCalls().length, 1);
});

test("a background task running in another chat of the bot defers its warm follow-up", async () => {
    const { chat, botId } = await openBot("Worker", { pulse: true, trust: "autonomous" });
    const { id: other } = await startProfileSession(app, owner(app), chat, "second");

    nowMs += 31 * MIN;
    // A background command running in silence in another chat of the bot.
    const task = (status: string) =>
        app.harness.commit(async (tx) => {
            (await tx.doc(BackgroundDoc, other)).items.job = { status } as never;
        }, context);

    await task("running");
    await until(() => app.backgroundConversations().includes(other), "background noted");
    assert.equal(
        (await isBotQuietForPulse(app, botId)).reason,
        "A background task of this bot is running.",
    );
    await app.pulses.tick();
    assert.equal(warmCalls().length, 0, "background task running");
    assert.ok(await thread(botId, chat), "pointer kept");
    await task("exited");
    await until(() => app.backgroundConversations().length === 0, "background ended");

    // Positive control: the task ended, it runs.
    await app.pulses.tick();
    assert.equal(warmCalls().length, 1);
});

test("a thread that must wait does not hold up the next bot's", async () => {
    const first = await openBot("First", { pulse: true, trust: "autonomous" });
    const second = await openBot("Second", { pulse: true, trust: "autonomous" });
    const ask = {
        id: "first-ask",
        conversationId: first.chat,
        taskId: 1 as never,
        callId: "c",
        tool: "bash",
        subject: "ls",
        reason: "r",
        createdAt: nowMs,
    };
    const answered = app.approvals.request(ask, context);

    nowMs += 25 * MIN;
    await app.pulses.tick();
    assert.deepEqual(
        asked.map((request) => (request.state.bot as { name: string }).name),
        ["Second"],
        "only the bot that need not wait is asked",
    );
    assert.equal((await log(second.botId))?.followUps?.at(-1)?.outcome, "spoke");
    assert.ok(await thread(first.botId, first.chat), "the waiting one keeps its pointer");
    app.approvals.answer(ask.id, { allow: false, by: owner(app).id });
    await answered;
});

test("a chat busy before or at admission defers: nothing queued or steered, no failure", async (t) => {
    const { chat, botId } = await openBot("Racing", { pulse: true, trust: "autonomous" });
    let release!: () => void;

    nowMs += 31 * MIN;
    hold = new Promise((r) => (release = r));
    reply = () => OPEN;
    const { submissionId } = await app.commands.submit(chat, owner(app), {
        text: "actually, wait",
        requestId: "race",
    });

    await until(() => app.isBusy(chat), "owner turn running");
    await app.pulses.tick();
    assert.equal(warmCalls().length, 0, "the chat is busy: the quiet check defers");
    assert.ok(await thread(botId, chat), "pointer kept");

    // The busy check misses it (a race): the owner's newer message is seen before the classifier is asked.
    const busy = t.mock.method(app, "busyConversations", () => []);

    await app.pulses.tick();
    busy.mock.restore();
    release();
    await (await app.harness.submission(submissionId, context))!.wait(context);
    hold = undefined;
    // Clear the 15-minute owner-activity cooldown from submitting into `other` so each check below isolates its own gate.
    nowMs += 16 * MIN;
    assert.equal(warmCalls().length, 0, "no warm input reached the model");
    assert.equal(asked.length, 0);
    assert.equal(calls.filter((call) => call.text === "actually, wait").length, 1);

    // The admission itself refusing a busy chat (`whenBusy: "reject"`) defers too, pointer kept.
    await until(async () => (await thread(botId, chat))?.updatedAt === nowMs, "new pointer");
    nowMs += 31 * MIN;
    const real = app.harness.conversation.bind(app.harness);

    t.mock.method(app.harness, "conversation", async (id: ConversationId, ctx: never) => {
        const handle = (await real(id, ctx))!;

        return Object.create(handle, {
            entries: { value: handle.entries.bind(handle) },
            admit: {
                value: () => {
                    throw new ConversationBusy(id);
                },
            },
        });
    });
    await app.pulses.tick();
    assert.equal(warmCalls().length, 0);
    assert.ok(await thread(botId, chat), "pointer kept for a later tick");
    assert.equal(asked.length, 1, "it was a yes");
    assert.equal((await log(botId))?.followUps, undefined, "nothing ran, nothing failed");
});

test("Off bots and Stop all never fire a warm follow-up", async () => {
    const { chat, botId } = await openBot("Stopper", { pulse: true, trust: "autonomous" });

    nowMs += 31 * MIN;
    await app.pauseAll.stopAll(owner(app));
    await app.pulses.tick();
    assert.equal(warmCalls().length, 0, "Stop all");
    app.pauseAll.resumeAll();

    await app.attention.botProactivity(owner(app), chat, { pulse: false, trust: "autonomous" });
    await app.pulses.tick();
    assert.equal(warmCalls().length, 0, "Off");
    assert.ok(await thread(botId, chat), "the pointer waits; it fires only for an enabled bot");
});

test("restart mid warm follow-up: settled once from its answer, delivered once, no second fire", async () => {
    const { chat, botId } = await openBot("Restarter", { pulse: true, trust: "autonomous" });
    let release!: () => void;

    nowMs += 31 * MIN;
    hold = new Promise((r) => (release = r));
    reply = (text) => (WARM.test(text) ? "Did you send it?" : OPEN);
    const ticking = app.pulses.tick().catch(() => undefined);

    await until(() => warmCalls().length === 1 && app.isBusy(chat), "warm turn running");
    const closing = app.close();

    hold = undefined;
    setTimeout(release, 200);
    await closing;
    await ticking;
    sent.length = 0;
    await open();
    await until(
        async () => (await thread(botId, chat)) === undefined,
        "resumed and settled",
        20_000,
    );
    await app.pulses.tick();
    await settle();
    assert.deepEqual(
        (await log(botId))?.followUps?.map((each) => each.outcome),
        ["spoke"],
    );
    assert.deepEqual(await offered(), ["Pulse · Restarter"], "delivered once (queued)");
    assert.equal(sent.length, 0, `no raw done push: ${JSON.stringify(sent)}`);
});

test("routine and archived chats and pointers stored before this change lose them unasked; an own chat still runs", async () => {
    const routine = await openBot("Routined", { pulse: true, trust: "autonomous" });
    const archived = await openBot("Shelved", { pulse: true, trust: "autonomous" });
    const old = await openBot("Old", { pulse: true, trust: "autonomous" });
    const own = await openBot("Own", { pulse: true, trust: "autonomous" });

    await app.harness.commit(async (tx) => {
        const items = (await tx.doc(SessionsDoc)).items;
        const threads = (await tx.doc(PulseLogDoc)).bots[old.botId]!.openThreads!;

        // The stored shape the regex detector left: a summary, no answer.
        threads[String(old.chat)] = {
            chatId: old.chat,
            updatedAt: nowMs,
            summary: "Want me to send it?",
        };

        items[String(routine.chat)]!.routine = "daily";
        items[String(archived.chat)]!.chatArchived = true;
    }, context);
    await until(
        () =>
            app.sessionMeta(routine.chat)?.routine === "daily" &&
            app.sessionMeta(archived.chat)?.chatArchived === true,
        "meta changed",
    );
    nowMs += 31 * MIN;
    await app.pulses.tick();
    assert.equal(await thread(routine.botId, routine.chat), undefined, "routine pointer dropped");
    assert.equal(
        await thread(archived.botId, archived.chat),
        undefined,
        "archived pointer dropped",
    );
    assert.equal(await thread(old.botId, old.chat), undefined, "old pointer dropped");
    assert.deepEqual(
        asked.map((request) => (request.state.bot as { name: string }).name),
        ["Own"],
    );
    assert.equal(warmCalls().length, 1, "only the own chat's follow-up ran");
    assert.equal((await log(own.botId))?.followUps?.at(-1)?.outcome, "spoke");
});

test("restart after a warm turn answered but before it settled: recorded once, delivered once, no second fire", async (t) => {
    const { chat, botId } = await openBot("Crasher", { pulse: true, trust: "autonomous" });
    const real = app.harness.submission.bind(app.harness);

    // The engine never sees the answer: as if the process died right after it.
    t.mock.method(app.harness, "submission", async (id: never, ctx: never) =>
        Object.create((await real(id, ctx))!, { wait: { value: () => new Promise(() => {}) } }),
    );
    nowMs += 31 * MIN;
    reply = (text) => (WARM.test(text) ? "Did you send it to Ana?" : OPEN);
    void app.pulses.tick();
    await until(async () => (await log(botId))?.warmInFlight !== undefined, "flight persisted");
    const flight = (await log(botId))!.warmInFlight!;
    const status = async () =>
        (await app.harness.commit((tx) => tx.submissionByRequest(chat, flight.requestId), context))
            ?.status;

    await until(async () => (await status()) === "done", "warm turn answered");
    assert.equal(flight.chatId, chat);
    assert.ok(await thread(botId, chat), "not settled yet");
    await app.close();
    await open();
    await until(async () => (await log(botId))?.warmInFlight === undefined, "reconciled");
    await app.pulses.tick();
    const state = await log(botId);

    assert.deepEqual(
        state?.followUps?.map((each) => each.outcome),
        ["spoke"],
    );
    assert.ok(state!.followUps![0]!.cacheRead !== undefined, "telemetry kept");
    assert.equal(state?.openThreads?.[String(chat)], undefined, "pointer consumed");
    assert.equal(warmCalls().length, 1, "no second fire");
    assert.deepEqual(await offered(), ["Pulse · Crasher"], "delivered once (queued)");
});

test("restart after the turn limit while the warm turn still runs: recorded once, its late end pushes nothing", async () => {
    const { chat, botId } = await openBot("Slow", { pulse: true, trust: "autonomous" });
    let release!: () => void;

    nowMs += 31 * MIN;
    hold = new Promise((r) => (release = r));
    reply = (text) => (WARM.test(text) ? "Did you send it?" : OPEN);
    turnLimit = 300;
    await app.pulses.tick();
    turnLimit = undefined;
    const flight = (await log(botId))?.warmInFlight;

    assert.ok(app.isBusy(chat), "the warm turn still runs");
    assert.equal(flight?.recorded, true, "recorded, kept so its late end stays the engine's");
    assert.deepEqual(
        (await log(botId))?.followUps?.map((each) => each.outcome),
        ["failed"],
    );

    const closing = app.close();

    hold = undefined;
    setTimeout(release, 200);
    await closing;
    await settle();
    assert.deepEqual(
        sent.map((m) => m.title),
        ["Pulse failed · Slow"],
        "the turn limit's one failure push",
    );
    sent.length = 0;
    await open();
    await until(
        async () =>
            (
                await app.harness.commit(
                    (tx) => tx.submissionByRequest(chat, flight!.requestId),
                    context,
                )
            )?.status === "done",
        "resumed warm turn answered",
        20_000,
    );
    await app.pulses.tick();
    await settle();
    assert.equal(
        sent.length,
        0,
        `the late end is the engine's, not a done push: ${JSON.stringify(sent)}`,
    );
    assert.equal((await log(botId))?.followUps?.length, 1, "recorded once");
});

test("in-tx quiet check reads DelegationsDoc through tx on a cold DB without re-entering harness.snapshot", async () => {
    const { chat, botId } = await openBot("ColdQuiet", { pulse: true, trust: "autonomous" });

    // Reopen fresh so DelegationsDoc is cold/absent in Pi Durable's document cache.
    await app.close();
    await open();

    const quiet = await app.harness.commit(
        (tx) => isBotQuietForPulse(app, botId, chat, { ownerCooldown: false, tx }),
        context,
    );

    assert.equal(quiet.quiet, true);
    await assert.rejects(
        () =>
            app.harness.commit(
                () => isBotQuietForPulse(app, botId, chat, { ownerCooldown: false }),
                context,
            ),
        /Re-entrant harness\.snapshot/,
    );
});
