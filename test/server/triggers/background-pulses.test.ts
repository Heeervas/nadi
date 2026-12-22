// Background pulses (Proactivity v2 PR 2): the durable log, the one quiet check, hidden cadence, Tier 1 → Tier 2,
// what reaches the phone, and the owner-only Vitals API.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, type ConversationId } from "@earendil-works/pi-durable";
import { createHandler } from "../../../src/server/http.ts";
import { DelegationsDoc } from "../../../src/server/nadi/bots/coordination/delegation-provenance.ts";
import { admitWake } from "../../../src/server/nadi/context/cold-resume.ts";
import { nextClockTime } from "../../../src/server/runtime/when.ts";
import { requestFor } from "../../../src/server/sessions/submissions/requests.ts";
import { RequestSpeedDoc, SessionsDoc } from "../../../src/server/storage/docs.ts";
import { pulseDue } from "../../../src/server/triggers/background-pulses.ts";
import {
    type BotPulseState,
    botPulse,
    coolingTopics,
    pulseCostSummary,
    pulseLocalDay,
    PulseLogDoc,
    recentEngagement,
    recordPulse,
    topicCooldownGapMs,
} from "../../../src/server/triggers/pulse-log.ts";
import { pulsePrompt } from "../../../src/server/triggers/pulse-prompt.ts";
import {
    isBotQuietForPulse,
    OWNER_ACTIVE_COOLDOWN_MS,
} from "../../../src/server/triggers/pulse-quiet.ts";
import type { PushMessage } from "../../../src/server/triggers/push.ts";
import {
    cleanUp,
    context,
    fakeTab,
    lastText,
    newSession,
    openApp,
    owner,
    quickTimers,
    recordCost,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "../../helpers.ts";

quickTimers({ "triggers/alerts.ts": [3000] });

/** What the next pulse turn answers, by the model it runs on. */
let reply: (
    model: string,
    text: string,
) =>
    | string
    | "FAIL"
    | ReturnType<typeof fauxAssistantMessage>
    | Promise<string | "FAIL" | ReturnType<typeof fauxAssistantMessage>> = () =>
    "[PULSE_QUIET] nothing new";
let hold: Promise<void> | undefined;
const calls: { model: string; text: string }[] = [];
const model = scriptedModel(async (request, _options, _state, picked) => {
    const { text } = lastText(request as never);

    calls.push({ model: picked.id, text });
    await hold;
    const answer = await reply(picked.id, text);

    if (typeof answer !== "string") {
        return answer;
    }

    return answer === "FAIL"
        ? fauxAssistantMessage([], { stopReason: "error", errorMessage: "upstream down" })
        : fauxAssistantMessage([fauxText(answer)]);
});

Object.assign(model.getModel("faux-1")!, { reasoning: true });
Object.assign(model.getModel("faux-2")!, { reasoning: true });

const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
let app: Awaited<ReturnType<typeof openApp>>;
let server: Server;
let baseUrl: string;
let dataDir: string;
let nowMs: number;
const sent: PushMessage[] = [];

async function open() {
    app = await openApp(model, dataDir, () => nowMs);
    app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    app.config.setFunctionModel("proactivityModel", "faux/faux-2");
    app.pushStore!.subscriptions = (() => [{ endpoint: "https://push.example/1" }]) as never;
    app.pushStore!.notify = async (_userId: string, msg: PushMessage) => (sent.push(msg), 1);
    server = createServer(
        createHandler({
            app,
            localOwner: true,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
        }),
    );
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function closeAll() {
    server?.closeAllConnections();
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    await app?.close();
}

async function apiReq(path: string, method = "GET", body?: unknown, token?: string) {
    const res = await fetch(`${baseUrl}/api/${path}`, {
        method,
        headers: {
            "x-nadi": "1",
            ...(token ? { cookie: `pocket_auth=${encodeURIComponent(token)}` } : {}),
            origin: baseUrl,
            ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

    return { status: res.status, body: await res.json().catch(() => null) };
}

/** Move the clock, wake durable sleepers, and wait out `DONE_DELAY_MS` (quickened) so a "no push" means something. */
async function advanceTo(ms: number) {
    nowMs = ms;
    app.harness.resume();
    await new Promise((r) => setTimeout(r, 150));
}

async function makeBot(name: string, proactivity: Record<string, unknown> | undefined) {
    const bot = await app.bots.create(owner(app), { name, kind: "host", folder: work });

    if (proactivity) {
        assert.equal((await apiReq(`bots/${bot.id}/proactivity`, "POST", proactivity)).status, 200);
    }

    return { anchor: bot.id, botId: app.bots.of(bot.id)!.id };
}

function target(botId: string) {
    const found = app.pulses.enabled().find((each) => each.bot.id === botId);

    assert.ok(found, `bot ${botId} has Proactivity on`);

    return found;
}

const log = async (botId: string) =>
    (await app.harness.snapshot(PulseLogDoc, context))?.bots[botId];

beforeEach(async () => {
    reply = () => "[PULSE_QUIET] nothing new";
    hold = undefined;
    calls.length = 0;
    sent.length = 0;
    nowMs = nextClockTime(Date.now() - 2 * 86_400_000, "10:00", undefined, tz);
    dataDir = mkdtempSync(join(root, "pulses-"));
    await open();
});
afterEach(closeAll);
after(cleanUp);

test("a quiet pulse runs in the bot's own real chat on the Proactivity model, pushes nothing, and survives a restart", async () => {
    const { anchor, botId } = await makeBot("Buzz", { pulse: true, trust: "balanced" });
    const entry = await app.pulses.pulse(target(botId), false);
    const state = await log(botId);
    const chat = state!.pulseChatId!;

    assert.equal(entry.outcome, "quiet");
    assert.deepEqual(
        calls.map((call) => call.model),
        ["faux-2"],
    );
    assert.match(
        calls[0]!.text,
        /Background pulse[\s\S]*PROACTIVITY LEVEL: MEDIUM[\s\S]*Chief of Staff/,
    );
    assert.equal(
        app.sessionMeta(chat)?.profileSession?.anchor,
        Number(anchor),
        "a real chat of the bot",
    );
    assert.equal(app.bots.of(chat)?.id, botId);
    assert.equal(app.sessionMeta(chat)?.title, "Pulse");
    assert.equal(app.sessionMeta(chat)?.archived, true, "out of the bot's chat list");
    assert.equal(state?.inFlight, undefined);
    await advanceTo(nowMs + 61_000);
    assert.equal(sent.length, 0, "quiet: no push");

    // Restart round-trip: the log and the chat survive, and the next pulse reuses that chat.
    await closeAll();
    await open();
    assert.equal((await log(botId))?.recent.length, 1);
    nowMs += 9 * 3_600_000;
    await app.pulses.pulse(target(botId), false);
    assert.equal((await log(botId))?.pulseChatId, chat);
    assert.deepEqual(
        (await log(botId))?.recent.map((each) => each.outcome),
        ["quiet", "quiet"],
    );
});

test("cadence: Off bots never pulse; one bot per tick; a 20 minute global gap; Do not disturb defers once", async () => {
    const low = await makeBot("Lowly", { pulse: true, trust: "cautious" });
    const high = await makeBot("Highly", { pulse: true, trust: "autonomous" });
    const off = await makeBot("Offish", { trust: "autonomous" });
    const h = 3_600_000;

    assert.equal(pulseDue("low", undefined, 0), true);
    assert.equal(
        pulseDue("low", { lastPulseAt: 0, recent: [{ at: 0, outcome: "quiet" }] }, 7 * h),
        false,
    );
    assert.equal(
        pulseDue("low", { lastPulseAt: 0, recent: [{ at: 0, outcome: "quiet" }] }, 9 * h),
        true,
    );
    assert.equal(
        pulseDue(
            "low",
            {
                lastPulseAt: 9 * h,
                recent: [
                    { at: 0, outcome: "quiet" },
                    { at: 9 * h, outcome: "quiet" },
                ],
            },
            18 * h,
        ),
        false,
        "Low: two a day at most",
    );
    assert.equal(
        pulseDue("high", { lastPulseAt: 0, recent: [{ at: 0, outcome: "quiet" }] }, 2.6 * h),
        true,
    );

    await app.pulses.tick();
    assert.equal(calls.length, 1, "one pulse per tick");
    await app.pulses.tick();
    nowMs += 10 * 60_000;
    await app.pulses.tick();
    assert.equal(calls.length, 1, "nothing inside the global gap");
    nowMs += 11 * 60_000;
    await app.pulses.tick();
    assert.equal(calls.length, 2, "the other bot after the gap");
    assert.ok(await log(low.botId));
    assert.ok(await log(high.botId));
    assert.equal(await log(off.botId), undefined, "Off never pulses");
    assert.equal(app.pulses.enabled().length, 2);

    // Do not disturb covering now: the due bot defers, logged once however many ticks.
    await apiReq("push/attention", "PUT", {
        quietHours: { enabled: true, start: "00:00", end: "23:59" },
    });
    nowMs += 3 * h;
    await app.pulses.tick();
    nowMs += 30 * 60_000;
    await app.pulses.tick();
    assert.equal(calls.length, 2);
    assert.deepEqual(
        (await log(high.botId))?.recent.map((each) => each.outcome),
        ["quiet", "deferred"],
    );
});

test("manual pulses leave the oldest automatic slot due; failed automatic pulses count", async () => {
    const first = await makeBot("First", { pulse: true, trust: "cautious" });
    const second = await makeBot("Second", { pulse: true, trust: "cautious" });
    const h = 3_600_000;

    reply = () => "FAIL";
    await app.pulses.pulse(target(first.botId), false);
    nowMs += h;
    await app.pulses.pulse(target(second.botId), false);
    await app.pulses.pulse(target(first.botId), true);
    const state = (await log(first.botId))!;

    assert.equal(state.lastPulseAt, nowMs);
    assert.equal(state.lastAutoPulseAt, nowMs - h);
    assert.equal(pulseDue("low", state, nowMs), false, "automatic failure holds gap");
    nowMs += 8 * h;
    await app.pulses.pulse(target(first.botId), true);
    await app.pulses.tick();
    const after = (await log(first.botId))!;

    assert.equal(after.lastAutoPulseAt, nowMs, "manual runs used no gap, priority or daily slots");
    assert.equal(pulseDue("low", after, nowMs + 8 * h), false, "two automatic failures today");
});

test("spoke and failed pulses reach the phone with no raw done push; Tier 2 runs at most once", async () => {
    const live = await makeBot("Live", { pulse: true, trust: "autonomous" });

    const run = async (botId: string, script: typeof reply) => {
        reply = script;
        nowMs += 3 * 3_600_000;

        return app.pulses.pulse(target(botId), true);
    };

    assert.equal((await run(live.botId, () => "A finding [PULSE_SPOKE]")).outcome, "spoke");
    await advanceTo(nowMs + 61_000);
    await until(() => sent.some((m) => m.title === "Pulse · Live"), "spoke via the Noise filter");
    assert.equal((await run(live.botId, () => "Card posted [PULSE_RADAR]")).outcome, "radar");
    assert.equal((await run(live.botId, () => "FAIL")).outcome, "failed");
    await until(() => sent.some((m) => m.title === "Pulse failed · Live"), "failure push");

    // Tier 1 → Tier 2: one pass on the default model, even when Tier 2 asks again.
    calls.length = 0;
    const escalated = await run(live.botId, () => "[ESCALATE_DELIVERABLE: write the plan]");

    assert.equal(escalated.outcome, "escalated");
    assert.equal(escalated.escalated, true);
    assert.equal(escalated.model, "faux/faux-1");
    assert.deepEqual(
        calls.map((call) => call.model),
        ["faux-2", "faux-1"],
        "at most one Tier 2 pass",
    );
    assert.ok(!sent.some((m) => /^Pi finished/.test(m.title)), "no raw done push for a pulse");
});

test("a waiting bot does not hold up the next; one model offers no escalation", async () => {
    const waiting = await makeBot("Waiting", { pulse: true, trust: "autonomous" });
    const next = await makeBot("Next", { pulse: true, trust: "autonomous" });
    const ask = {
        id: "w-ask",
        conversationId: waiting.anchor,
        taskId: 1 as never,
        callId: "c",
        tool: "bash",
        subject: "ls",
        reason: "r",
        createdAt: nowMs,
    };
    const answered = app.approvals.request(ask, context);

    app.config.setFunctionModel("proactivityModel", undefined);
    await app.pulses.tick();
    assert.equal((await log(waiting.botId))?.lastOutcome, "deferred");
    assert.equal((await log(next.botId))?.lastOutcome, "quiet", "the next due bot ran");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.model, "faux-1", "blank Proactivity model: the bot's own");
    assert.doesNotMatch(calls[0]!.text, /ESCALATE_DELIVERABLE/);
    app.approvals.answer(ask.id, { allow: false, by: owner(app).id });
    await answered;
});

test("restart mid-pulse, on a bot stored with the old Test mode: recorded once and pushed once", async () => {
    const { anchor, botId } = await makeBot("Resumer", { pulse: true, trust: "balanced" });

    // The stored shape of a bot saved while Test mode existed: nothing reads `shadow` any more.
    await app.harness.commit(async (tx) => {
        (await tx.doc(SessionsDoc)).items[String(anchor)]!.bot!.proactivity!.shadow = true;
    }, context);
    let release!: () => void;

    hold = new Promise((r) => (release = r));
    reply = () => "Found it [PULSE_SPOKE]";
    const running = app.pulses.pulse(target(botId), true).catch(() => undefined);

    await until(async () => (await log(botId))?.inFlight !== undefined, "pulse admitted");
    const chat = (await log(botId))!.pulseChatId!;

    await until(() => app.isBusy(chat), "pulse turn running");
    const closing = closeAll();

    hold = undefined;
    setTimeout(release, 200);
    await closing;
    assert.notEqual((await running)?.outcome, "spoke", "the closing process did not settle it");
    await open();
    await until(
        async () => (await log(botId))?.inFlight === undefined,
        "resumed pulse settled",
        20_000,
    );
    await advanceTo(nowMs + 61_000);
    await until(() => sent.length > 0, "resumed pulse pushed");
    await advanceTo(nowMs + 61_000);
    assert.deepEqual(
        sent.map((m) => m.title),
        ["Pulse · Resumer"],
    );
    assert.deepEqual(app.sessionMeta(anchor)?.bot?.proactivity, {
        trust: "balanced",
        pulse: true,
        shadow: true,
    });
    assert.deepEqual(
        (await log(botId))?.recent.map((each) => [each.outcome, each.manual]),
        [["spoke", true]],
        "settled once, from the resumed turn's answer",
    );
});

test("Proactivity turned Off during Tier 1 admits no Tier 2 and records no failure", async () => {
    const { anchor, botId } = await makeBot("Offmid", { pulse: true, trust: "autonomous" });
    let release!: () => void;

    hold = new Promise((r) => (release = r));
    reply = () => "[ESCALATE_DELIVERABLE: write the plan]";
    const running = app.pulses.pulse(target(botId), true);

    await until(() => calls.length === 1, "Tier 1 running");
    await apiReq(`bots/${anchor}/proactivity`, "POST", { pulse: false, trust: "autonomous" });
    release();
    const entry = await running;

    assert.deepEqual(
        calls.map((call) => call.model),
        ["faux-2"],
        "no Tier 2 once Off",
    );
    assert.notEqual(entry.outcome, "failed");
    assert.equal(entry.escalated, undefined);
    assert.equal((await log(botId))?.inFlight, undefined);
});

test("an automatic tick and Pulse now share one per-bot claim", async () => {
    const { botId } = await makeBot("Racer", { pulse: true, trust: "autonomous" });
    let release!: () => void;

    hold = new Promise((r) => (release = r));
    const ticking = app.pulses.tick();

    // Lands in the tick's first await: the tick must not take or free this bot's slot.
    await app.pulses.pulseNow(botId);
    await ticking;
    assert.equal(app.pulses.running(botId), true, "the manual pulse still holds the slot");
    await assert.rejects(app.pulses.pulse(target(botId), false), /already running/);
    release();
    await until(() => !app.pulses.running(botId), "manual pulse settled");
    assert.deepEqual(
        (await log(botId))?.recent.map((each) => each.outcome),
        ["quiet"],
    );
    assert.equal(calls.length, 1);
});

const priced = async (botId: string, text: string, dollars: number) => {
    await recordCost(app, (await log(botId))!.pulseChatId!, dollars);

    return text;
};

test("restart during Tier 2: recorded as escalated, preserves spendBefore across restart, and restores Tier 1", async () => {
    const { botId } = await makeBot("Deep", { pulse: true, trust: "autonomous" });
    let release!: () => void;

    reply = async (picked) => {
        if (picked === "faux-2") {
            hold = new Promise((r) => (release = r));

            return priced(botId, "[ESCALATE_DELIVERABLE: write the plan]", 0.12);
        }

        return priced(botId, "Plan written [PULSE_SPOKE]", 0.38);
    };

    const running = app.pulses.pulse(target(botId), true).catch(() => undefined);

    await until(async () => (await log(botId))?.inFlight?.tier === 2, "Tier 2 admitted");
    const chat = (await log(botId))!.pulseChatId!;
    const pinned = async () =>
        (await app.harness.snapshot(AgentDoc, chat, context))?.model?.modelId;

    assert.equal((await log(botId))?.inFlight?.spendBefore, 0, "Tier 2 keeps Tier 1 spendBefore");
    await until(() => app.isBusy(chat), "Tier 2 running");
    assert.equal(await pinned(), "faux-1", "Tier 2 runs on the bot's own model");
    const closing = closeAll();

    hold = undefined;
    setTimeout(release, 200);
    await closing;
    await running;
    await open();
    await until(
        async () => (await log(botId))?.inFlight === undefined,
        "resumed pulse settled",
        20_000,
    );
    const state = (await log(botId))!;
    const [entry] = state.recent;

    assert.equal(entry?.outcome, "escalated");
    assert.equal(entry?.escalated, true);
    assert.equal(entry?.manual, true);
    assert.ok(Math.abs((entry?.cost ?? -1) - 0.5) < 1e-9, "Tier 1 + Tier 2 cost survives restart");
    assert.equal(state.dailyCost?.[pulseLocalDay(entry!.at)]?.count, 1);
    assert.equal(state.lastAutoPulseAt, undefined);
    assert.equal(await pinned(), "faux-2", "back on Tier 1");
    const vital = (await apiReq("proactivity/vitals")).body.bots.find(
        (each: { botId: string }) => each.botId === botId,
    );

    assert.deepEqual(vital.cost, { last: 0.5, today: 0.5, todayCount: 1, week: 0.5, avg: 0.5 });
});

test("per-bot proactivity.model overrides global proactivityModel on normal run and Tier 2 restart recovery", async () => {
    const { anchor, botId } = await makeBot("CustomTier1", {
        pulse: true,
        trust: "autonomous",
        model: "faux/faux-native",
    });

    await app.pulses.pulse(target(botId), true);
    assert.deepEqual(
        calls.map((call) => call.model),
        ["faux-native"],
        "per-bot override beats global faux/faux-2",
    );

    // Tier 2 restart recovery restores the per-bot override, not the global model.
    nowMs += 60_000;
    let release!: () => void;

    reply = (picked) => {
        if (picked === "faux-native") {
            hold = new Promise((r) => (release = r));

            return "[ESCALATE_DELIVERABLE: deep check]";
        }

        return "Done [PULSE_SPOKE]";
    };

    const running = app.pulses.pulse(target(botId), true).catch(() => undefined);

    await until(async () => (await log(botId))?.inFlight?.tier === 2, "Tier 2 admitted");
    const chat = (await log(botId))!.pulseChatId!;
    const pinned = async () =>
        (await app.harness.snapshot(AgentDoc, chat, context))?.model?.modelId;

    await until(() => app.isBusy(chat), "Tier 2 running");
    assert.equal(await pinned(), "faux-1", "Tier 2 runs on the bot's own model");
    const closing = closeAll();

    hold = undefined;
    setTimeout(release, 200);
    await closing;
    await running;
    await open();
    await until(
        async () => (await log(botId))?.inFlight === undefined,
        "resumed pulse settled",
        20_000,
    );
    assert.equal(
        await pinned(),
        "faux-native",
        "restart recovery restores per-bot Tier 1 override",
    );

    // Clearing the per-bot override falls back to the global proactivityModel (faux/faux-2).
    nowMs += 60_000;
    calls.length = 0;
    reply = () => "[PULSE_QUIET] calm";
    assert.equal((await apiReq(`bots/${anchor}/proactivity`, "POST", { model: null })).status, 200);
    await app.pulses.pulse(target(botId), true);
    assert.deepEqual(
        calls.map((call) => call.model),
        ["faux-2"],
        "cleared override falls back to global proactivityModel",
    );
});

test("Proactivity thinking and speed resolve independently with blank model, keep Tier 2 speed, and clear fast → normal on reused pulse chat", async () => {
    const { anchor, botId } = await makeBot("SpeedBot", { pulse: true, trust: "autonomous" });

    const pinState = async () => {
        const chat = (await log(botId))!.pulseChatId!;
        const agent = await app.harness.snapshot(AgentDoc, chat, context);
        const speed = await app.harness.snapshot(RequestSpeedDoc, chat, context);

        return {
            model: agent?.model?.modelId,
            thinking: agent?.thinkingLevel,
            speed: speed?.speed ?? "normal",
        };
    };

    // Blank model (bot's own faux-1): global proactivityThinking + proactivitySpeed still apply!
    app.config.setFunctionModel("proactivityModel", undefined);
    app.config.setFunctionModel("proactivityThinking", "high");
    app.config.setFunctionModel("proactivitySpeed", "fast");
    await app.pulses.pulse(target(botId), true);
    assert.deepEqual(await pinState(), { model: "faux-1", thinking: "high", speed: "fast" });

    // Reused pulse chat switching fast → normal with UNCHANGED model and thinking clears RequestSpeedDoc!
    nowMs += 60_000;
    assert.equal(
        (await apiReq(`bots/${anchor}/proactivity`, "POST", { speed: "normal" })).status,
        200,
    );
    await app.pulses.pulse(target(botId), true);
    assert.deepEqual(
        await pinState(),
        { model: "faux-1", thinking: "high", speed: "normal" },
        "per-bot explicit normal overrides global fast on reused pulse chat",
    );

    // Tier 2 restores bot's own model and thinking while keeping resolved Proactivity speed, and restart restores Tier 1.
    nowMs += 60_000;
    app.config.setFunctionModel("proactivityModel", "faux/faux-2");
    assert.equal(
        (await apiReq(`bots/${anchor}/proactivity`, "POST", { thinking: "low", speed: "fast" }))
            .status,
        200,
    );
    let release!: () => void;

    reply = (picked) => {
        if (picked === "faux-2") {
            hold = new Promise((r) => (release = r));

            return "[ESCALATE_DELIVERABLE: deep check]";
        }

        return "Done [PULSE_SPOKE]";
    };

    const running = app.pulses.pulse(target(botId), true).catch(() => undefined);

    await until(async () => (await log(botId))?.inFlight?.tier === 2, "Tier 2 admitted");
    const chat = (await log(botId))!.pulseChatId!;

    await until(() => app.isBusy(chat), "Tier 2 running");
    assert.deepEqual(
        await pinState(),
        { model: "faux-1", thinking: "off", speed: "fast" },
        "Tier 2 restores bot model+thinking and keeps resolved Proactivity speed",
    );
    const closing = closeAll();

    hold = undefined;
    setTimeout(release, 200);
    await closing;
    await running;
    await open();
    await until(
        async () => (await log(botId))?.inFlight === undefined,
        "resumed pulse settled",
        20_000,
    );
    assert.deepEqual(
        await pinState(),
        { model: "faux-2", thinking: "low", speed: "fast" },
        "restart recovery restores Tier 1 model, thinking and speed",
    );
});

test("isBotQuietForPulse: busy chat, subagent, live hand-off, an ask and owner activity each defer", async (t) => {
    const { anchor, botId } = await makeBot("Quietly", undefined);
    const other = await newSession(app);

    assert.deepEqual(await isBotQuietForPulse(app, botId, anchor), { quiet: true });

    let release!: () => void;

    hold = new Promise((r) => (release = r));
    const { submissionId } = await app.commands.submit(anchor, owner(app), {
        text: "work",
        requestId: "q1",
    });

    await until(() => app.isBusy(anchor), "bot busy");
    assert.match((await isBotQuietForPulse(app, botId)).reason!, /working/);
    release();
    await (await app.harness.submission(submissionId, context))!.wait(context);
    hold = undefined;
    assert.equal((await isBotQuietForPulse(app, botId)).quiet, true);

    const subagents = t.mock.method(
        app,
        "subagents",
        () => [{ id: Number(anchor), busy: true }] as never,
    );

    assert.match((await isBotQuietForPulse(app, botId)).reason!, /subagent/);
    subagents.mock.restore();

    const ask = {
        id: "q-ask",
        conversationId: anchor,
        taskId: 1 as never,
        callId: "c",
        tool: "bash",
        subject: "ls",
        reason: "r",
        createdAt: nowMs,
    };
    const answered = app.approvals.request(ask, context);

    assert.match((await isBotQuietForPulse(app, botId)).reason!, /waits/);
    app.approvals.answer(ask.id, { allow: false, by: owner(app).id });
    await answered;

    await app.harness.commit(async (tx) => {
        (await tx.doc(DelegationsDoc)).items.fake = {
            source: other,
            route: { target: anchor, bot: botId },
        } as never;
    }, context);
    assert.match((await isBotQuietForPulse(app, botId)).reason!, /hand-off/);
    await app.harness.commit(async (tx) => {
        (await tx.doc(DelegationsDoc)).items.fake!.outcome = "Completed";
    }, context);

    const { client } = fakeTab(anchor, owner(app));

    await app.attach(client);
    app.setVisible(client.user, client.id, true, null, true);
    assert.match(
        (await isBotQuietForPulse(app, botId, anchor)).reason!,
        /actively using this chat/,
    );
    assert.equal((await isBotQuietForPulse(app, botId, other)).quiet, true, "positive control");
    app.detach(client);
});

test("Vitals API: owner only; lists enabled bots; Pulse now refuses Off bots", async () => {
    const on = await makeBot("Viewed", { pulse: true, trust: "cautious" });
    const off = await makeBot("Hidden", undefined);
    const vitals = await apiReq("proactivity/vitals");

    assert.equal(vitals.status, 200);
    assert.deepEqual(
        vitals.body.bots.map((bot: Record<string, unknown>) => [bot.name, bot.level]),
        [["Viewed", "low"]],
    );

    const guest = app.config.addUser("Guest", "guest");
    const scoped = app.config.addUser("Scoped", "owner", [String(on.anchor)]);

    for (const token of [guest.token, scoped.token]) {
        assert.equal((await apiReq("proactivity/vitals", "GET", undefined, token)).status, 403);
        assert.equal(
            (await apiReq(`proactivity/pulse/${on.botId}`, "POST", {}, token)).status,
            403,
        );
    }

    assert.equal((await apiReq(`proactivity/pulse/${off.botId}`, "POST", {})).status, 409);
    assert.equal((await apiReq(`proactivity/pulse/${on.botId}`, "POST", {})).status, 202);
    await until(async () => (await log(on.botId))?.lastOutcome === "quiet", "Pulse now ran");
    const after = (await apiReq("proactivity/vitals")).body.bots[0];

    assert.equal(after.lastOutcome, "quiet");
    assert.equal(typeof after.pulseChatId, "number");
    assert.equal(after.recent.length, 1);
});

function listHistoryOnce(finalAnswer: string) {
    let step = 0;

    return () =>
        step++ === 0
            ? fauxAssistantMessage([fauxToolCall("session_read", { mode: "list" })], {
                  stopReason: "toolUse",
              })
            : finalAnswer;
}

test("pulse turns may read own Session history when granted (never without grant, on mixed batches or plain wakes) and clip summaries on words", async () => {
    const { anchor, botId } = await makeBot("Buzz", {
        pulse: true,
        trust: "balanced",
    });

    await app.toolPolicies.save(owner(app), anchor, { system: { sessionHistory: true } });
    await say(app, anchor, "uploaded three new TikTok clips");
    const lastRead = async (chat: ConversationId) =>
        (await app.transcripts.allEntries(chat, true)).findLast(
            (each) => each.kind === "toolResult" && each.name === "session_read",
        );

    const longNote =
        "Checked recent Buzz chats and TikTok API metrics for the latest three clips: retention jumped after the opening hook and the next batch draft is ready in Radar with concrete timing recommendations for tomorrow morning.";

    reply = listHistoryOnce(`${longNote} [TOPIC: buzz.tiktok] [PULSE_SPOKE]`);
    await app.pulses.pulseNow(botId);
    await until(async () => (await log(botId))?.recent.length === 1, "first pulse settled");
    const firstState = (await log(botId))!;
    const first = firstState.recent[0]!;
    const pulseChat = firstState.pulseChatId!;
    const toolRes = await lastRead(pulseChat);

    assert.equal(toolRes?.kind, "toolResult");
    assert.equal(toolRes.isError, false, toolRes.text);
    assert.match(toolRes.text, new RegExp(`"id":\\s*${String(anchor)}`));
    assert.equal(first.outcome, "spoke");
    assert.ok(first.summary && first.summary.length <= 200 && first.summary.endsWith("…"));
    assert.equal(await app.pulses.isActivePulseTurn(pulseChat, []), false);
    assert.equal(await app.pulses.isActivePulseTurn(pulseChat, ["pulse:fake", "other"]), false);

    await app.toolPolicies.save(owner(app), anchor, { system: { sessionHistory: false } });
    nowMs += 60_000;
    reply = listHistoryOnce("[PULSE_QUIET] no history access");
    await app.pulses.pulseNow(botId);
    await until(async () => (await log(botId))?.recent.length === 2, "second pulse settled");
    const denied = await lastRead(pulseChat);

    assert.equal(denied?.kind, "toolResult");
    assert.equal(denied.isError, true, "revoked sessionHistory must block pulse session_read");

    await app.toolPolicies.save(owner(app), anchor, { system: { sessionHistory: true } });
    reply = listHistoryOnce("done");
    const rawAnchor = (await app.conversation(anchor))!;

    await app.harness.commit(
        (tx) =>
            admitWake(app, tx, rawAnchor, {
                type: "input",
                content: "[via webhook] ping",
                requestId: requestFor("wake", "non-pulse"),
            }),
        context,
    );
    await until(async () => (await lastRead(anchor)) !== undefined, "non-pulse wake ran");
    const wakeRes = await lastRead(anchor);

    assert.equal(wakeRes?.kind, "toolResult");
    assert.equal(wakeRes.isError, true, "non-pulse wake must not bypass historyCaller");
});

test("manual pulses bypass activity; automatic pulses wait for real activity on any bot chat", async () => {
    const { anchor, botId } = await makeBot("Work", {
        pulse: true,
        trust: "balanced",
    });
    const other = await newSession(app);
    const { client } = fakeTab(anchor, owner(app));
    const visible = { tab: client.id, visible: true };
    const quiet = () => isBotQuietForPulse(app, botId, anchor, { ownerCooldown: true });

    await app.attach(client);
    await apiReq("visibility", "POST", visible);
    assert.equal((await quiet()).quiet, true, "passive reconnect");
    await apiReq("visibility", "POST", { ...visible, active: true });
    assert.match((await quiet()).reason!, /actively using this bot/);
    await say(app, other, "working elsewhere");
    await app.pulses.pulseNow(botId);
    await until(() => !app.pulses.running(botId), "manual pulse ran");
    const state = (await log(botId))!;

    assert.equal(state.lastOutcome, "quiet");
    assert.match((await quiet()).reason!, /recently active/);
    nowMs += OWNER_ACTIVE_COOLDOWN_MS - 1;
    await apiReq("visibility", "POST", { ...visible, active: true });
    nowMs++;
    await app.pulses.tick();
    assert.match((await log(botId))!.lastSummary!, /actively using this bot/);
    await app.focus(client.user, client.connection, state.pulseChatId, undefined);
    nowMs += OWNER_ACTIVE_COOLDOWN_MS - 1;
    assert.match((await quiet()).reason!, /actively using this bot/);
    nowMs++;
    await app.pulses.tick();
    assert.equal((await log(botId))!.lastAutoPulseAt, nowMs, "visible but idle for 15 minutes");
    app.detach(client);
});

test("per-topic cooldown (2->24h, 3->48h, 4+->7d) never freezes the bot and ignores legacy entries", async () => {
    const h = 3_600_000;
    const { anchor, botId } = await makeBot("Buzz", { pulse: true, trust: "autonomous" });

    assert.deepEqual([0, 1, 2, 3, 4, 5].map(topicCooldownGapMs), [
        0,
        0,
        24 * h,
        48 * h,
        7 * 24 * h,
        7 * 24 * h,
    ]);

    // Legacy untagged offers (pre-rollout, spanning 3 days) never trigger cooldowns, engagement counts, or (ignored) tags.
    await app.harness.commit(async (tx) => {
        const s = botPulse(await tx.doc(PulseLogDoc), botId);

        s.recent = Array.from({ length: 7 }, (_, i) => ({
            at: nowMs - (7 - i) * 10 * h,
            outcome: "spoke" as const,
            topic: "legacy.topic",
            summary: `Old ${i}`,
        }));
    }, context);
    const legacyState = (await log(botId))!;

    assert.deepEqual(coolingTopics(legacyState, nowMs), []);
    assert.deepEqual(recentEngagement(legacyState), {
        total: 0,
        engaged: 0,
        ignored: 0,
        dismissed: 0,
    });
    assert.equal(pulseDue("high", legacyState, nowMs + 3 * h), true);
    assert.doesNotMatch(pulsePrompt("high", legacyState, nowMs, false), /\(ignored\)|Cooling down/);

    reply = () => "Pitch [TOPIC: news.check] [PULSE_SPOKE]";
    nowMs += 3 * h;
    await app.pulses.pulse(target(botId), false);
    assert.deepEqual(coolingTopics(await log(botId), nowMs), [], "1st offer does not cool down");

    nowMs += 3 * h;
    await app.pulses.pulse(target(botId), false);
    const cooled24 = (await log(botId))!;

    assert.deepEqual(coolingTopics(cooled24, nowMs), [
        { topic: "news.check", unanswered: 2, until: nowMs + 24 * h },
    ]);
    assert.equal(pulseDue("high", cooled24, nowMs + 3 * h), true, "bot cadence is never frozen");

    await say(app, anchor, "normal work message");
    assert.equal(coolingTopics(await log(botId), nowMs).length, 1);

    const vitals = (await apiReq("proactivity/vitals")).body.bots.find(
        (each: { botId: string }) => each.botId === botId,
    );

    assert.deepEqual(vitals.coolingTopics, [
        { topic: "news.check", unanswered: 2, until: nowMs + 24 * h },
    ]);
    assert.equal("backoffUntil" in vitals, false);
    assert.equal("unansweredOffers" in vitals, false);

    nowMs += 3 * h;
    await app.pulses.pulse(target(botId), false);
    assert.equal(coolingTopics(await log(botId), nowMs)[0]!.until, nowMs + 48 * h);
    nowMs += 3 * h;
    await app.pulses.pulse(target(botId), false);
    const until7d = nowMs + 7 * 24 * h;

    assert.equal(coolingTopics(await log(botId), nowMs)[0]!.until, until7d);
    assert.match(
        pulsePrompt("high", await log(botId), nowMs, false),
        new RegExp(`Cooling down topics.*news\\.check \\(until ${pulseLocalDay(until7d)}\\)`),
    );
});

test("pulse-chat replies clear only the newest topic cooldown, stale >30d resets, and topics lowercase", async () => {
    const h = 3_600_000;
    const { botId } = await makeBot("Buzz", { pulse: true, trust: "autonomous" });

    reply = () => "Upper [TOPIC: API.Status] [PULSE_RADAR]";
    nowMs += 3 * h;
    const first = await app.pulses.pulse(target(botId), false);

    assert.equal(first.topic, "api.status");

    await app.harness.commit(async (tx) => {
        const s = botPulse(await tx.doc(PulseLogDoc), botId);

        recordPulse(s, { at: nowMs + h, outcome: "radar", topic: "older.topic", tracked: true });
        recordPulse(s, {
            at: nowMs + 2 * h,
            outcome: "radar",
            topic: "older.topic",
            tracked: true,
        });
        recordPulse(s, { at: nowMs + 3 * h, outcome: "spoke", topic: "news.check", tracked: true });
        recordPulse(s, { at: nowMs + 4 * h, outcome: "spoke", topic: "news.check", tracked: true });
    }, context);
    nowMs += 4 * h;

    const pulseChatId = (await log(botId))!.pulseChatId!;

    await say(app, pulseChatId, "Thanks, let's do this one");
    await until(
        async () => !coolingTopics(await log(botId), nowMs).some((c) => c.topic === "news.check"),
        "1st pulse-chat reply clears newest topic cooldown",
    );
    await say(app, pulseChatId, "One more detail on news.check");
    assert.deepEqual(
        coolingTopics(await log(botId), nowMs).map((c) => c.topic),
        ["older.topic"],
        "2nd consecutive pulse-chat reply must not clear an earlier cooling topic",
    );

    // Stale >30d topic starts fresh at count=1 (no immediate cooldown) and prompt surfaces engagement + GOALS.md.
    await app.harness.commit(async (tx) => {
        const s = botPulse(await tx.doc(PulseLogDoc), botId);

        recordPulse(s, {
            at: nowMs + 31 * 24 * h,
            outcome: "radar",
            topic: "older.topic",
            tracked: true,
        });
        s.feedback = [{ at: nowMs, cardId: "c1", topic: "news.check", reaction: "useful" }];
    }, context);
    assert.deepEqual(coolingTopics(await log(botId), nowMs + 31 * 24 * h), []);

    const prompt = pulsePrompt("high", await log(botId), nowMs + 31 * 24 * h, false);

    assert.match(prompt, /Proactive engagement \(last 6 offers\): 1 engaged, 5 ignored/);
    assert.match(prompt, /Marked useful: news\.check/);
    assert.match(prompt, /GOALS\.md/);
    assert.doesNotMatch(prompt, /Cooling down topics:/);
});

test("pulse cost: genuine $0 valid; pre-admission failure, timeout, and legacy inFlight omit cost", async () => {
    const { botId } = await makeBot("Costly", { pulse: true, trust: "autonomous" });
    const day = pulseLocalDay(nowMs);
    const vitalsCost = async () =>
        (await apiReq("proactivity/vitals")).body.bots.find(
            (each: { botId: string }) => each.botId === botId,
        ).cost;

    // Genuine $0 completed pulse is recorded and counted.
    const free = await app.pulses.pulse(target(botId), true);
    const chat = (await log(botId))!.pulseChatId!;

    assert.equal(free.cost, 0);
    assert.deepEqual((await log(botId))?.dailyCost?.[day], { cost: 0, count: 1 });
    assert.deepEqual(await vitalsCost(), { last: 0, today: 0, todayCount: 1, week: 0, avg: 0 });

    // Paid pulse followed by pre-admission spend-limit failure: failure omits cost after chat exists.
    nowMs += 60_000;
    reply = () => priced(botId, "[PULSE_QUIET] paid", 0.25);
    assert.equal((await app.pulses.pulse(target(botId), true)).cost, 0.25);
    await app.spend.setSessionBudget(owner(app), chat, 0.1);
    nowMs += 60_000;
    const blocked = await app.pulses.pulse(target(botId), true);

    assert.equal(blocked.outcome, "failed");
    assert.equal("cost" in blocked, false, "pre-admission failure omits cost");
    assert.equal((await log(botId))?.dailyCost?.[day]?.count, 2);
    await app.spend.setSessionBudget(owner(app), chat, null);

    // Timeout while still running omits cost.
    let release!: () => void;

    nowMs += 60_000;
    hold = new Promise((r) => (release = r));
    reply = () => priced(botId, "[PULSE_QUIET] late", 0.4);
    const realTimeout = globalThis.setTimeout;

    globalThis.setTimeout = ((fn: () => void, ms?: number, ...args: unknown[]) =>
        realTimeout(fn, ms === 15 * 60_000 ? 40 : ms, ...args)) as typeof setTimeout;
    const timedOut = await app.pulses.pulse(target(botId), true).finally(() => {
        globalThis.setTimeout = realTimeout;
        release();
        hold = undefined;
    });

    assert.equal(timedOut.outcome, "failed");
    assert.equal("cost" in timedOut, false, "timed-out pulse omits cost");
    assert.equal((await log(botId))?.dailyCost?.[day]?.count, 2);
    await until(() => !app.isBusy(chat), "timed-out turn settled in background");

    // Restart recovery of an older inFlight lacking spendBefore omits cost.
    nowMs += 60_000;
    hold = new Promise((r) => (release = r));
    reply = () => priced(botId, "[PULSE_QUIET] legacy", 0.3);
    const running = app.pulses.pulse(target(botId), true).catch(() => undefined);

    await until(async () => (await log(botId))?.inFlight !== undefined, "inFlight persisted");
    await app.harness.commit(async (tx) => {
        delete botPulse(await tx.doc(PulseLogDoc), botId).inFlight!.spendBefore;
    }, context);
    await until(() => app.isBusy(chat), "legacy pulse running");
    const closing = closeAll();

    hold = undefined;
    setTimeout(release, 200);
    await closing;
    await running;
    await open();
    await until(
        async () => (await log(botId))?.inFlight === undefined,
        "legacy inFlight settled",
        20_000,
    );
    const afterLegacy = (await log(botId))!;

    assert.equal("cost" in afterLegacy.recent.at(-1)!, false, "legacy inFlight omits cost");
    assert.equal(afterLegacy.dailyCost?.[day]?.count, 2);
});

test("dailyCost & pulseCostSummary: >20 entries, midnight boundary, deferral exclusion, historical gaps & 14-day pruning", async () => {
    const dayMs = 86_400_000;
    const legacy: BotPulseState = { recent: [{ at: nowMs, outcome: "quiet" }] };

    assert.deepEqual(pulseCostSummary(legacy, nowMs), {
        last: null,
        today: 0,
        todayCount: 0,
        week: 0,
        avg: null,
    });

    // >20 entries in one day stay accurate in dailyCost after recent caps at 20; deferrals excluded.
    const busy: BotPulseState = { recent: [] };

    for (let i = 0; i < 25; i += 1) {
        recordPulse(busy, { at: nowMs + i * 1000, outcome: "quiet", cost: 0.1 });
    }

    recordPulse(busy, { at: nowMs + 30_000, outcome: "deferred", cost: 99 });
    assert.equal(busy.recent.length, 20);
    const busySummary = pulseCostSummary(busy, nowMs);

    assert.equal(busySummary.last, 0.1);
    assert.equal(busySummary.todayCount, 25);
    assert.ok(Math.abs(busySummary.today - 2.5) < 1e-9);
    assert.ok(Math.abs(busySummary.week - 2.5) < 1e-9);
    assert.ok(Math.abs((busySummary.avg ?? -1) - 0.1) < 1e-9);

    // Local midnight boundary: 23:55 yesterday is in week/last at 00:05 today, not today.
    const late = nextClockTime(nowMs, "23:55", undefined, tz);
    const afterMidnight = late + 10 * 60_000;
    const crossing: BotPulseState = { recent: [] };

    assert.notEqual(pulseLocalDay(late), pulseLocalDay(afterMidnight));
    recordPulse(crossing, { at: late, outcome: "spoke", cost: 0.4 });
    assert.deepEqual(pulseCostSummary(crossing, afterMidnight), {
        last: 0.4,
        today: 0,
        todayCount: 0,
        week: 0.4,
        avg: 0.4,
    });

    // 14-day retention & pruning + 7-day week window through GET /api/proactivity/vitals.
    const { botId } = await makeBot("Windowed", { pulse: true, trust: "balanced" });
    const windowed: BotPulseState = { recent: [] };

    recordPulse(windowed, { at: nowMs - 14 * dayMs, outcome: "quiet", cost: 5 });
    recordPulse(windowed, { at: nowMs - 13 * dayMs, outcome: "quiet", cost: 3 });
    recordPulse(windowed, { at: nowMs - 6 * dayMs, outcome: "quiet", cost: 0.6 });
    recordPulse(windowed, { at: nowMs, outcome: "spoke", cost: 0.2 });
    assert.equal(pulseLocalDay(nowMs - 14 * dayMs) in (windowed.dailyCost ?? {}), false);
    assert.equal(pulseLocalDay(nowMs - 13 * dayMs) in (windowed.dailyCost ?? {}), true);
    await app.harness.commit(async (tx) => {
        (await tx.doc(PulseLogDoc)).bots[botId] = windowed;
    }, context);
    const vital = (await apiReq("proactivity/vitals")).body.bots.find(
        (each: { botId: string }) => each.botId === botId,
    );

    assert.deepEqual(vital.cost, { last: 0.2, today: 0.2, todayCount: 1, week: 0.8, avg: 0.4 });
});
