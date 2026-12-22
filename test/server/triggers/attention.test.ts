import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { createHandler } from "../../../src/server/http.ts";
import { nextClockTime } from "../../../src/server/runtime/when.ts";
import { AuthorsDoc, ScheduleDoc, SessionsDoc } from "../../../src/server/storage/docs.ts";
import { AttentionDoc } from "../../../src/server/triggers/attention-doc.ts";
import { botProactivityLevel } from "../../../src/server/triggers/attention.ts";
import {
    botPulse,
    type PulseEntry,
    PulseLogDoc,
    recordPulse,
} from "../../../src/server/triggers/pulse-log.ts";
import type { PushMessage } from "../../../src/server/triggers/push.ts";
import { createRoutine } from "../../../src/server/triggers/routines.ts";
import { startProfileSession } from "../../../src/server/nadi/bots/coordination/profile-sessions.ts";
import { requestFor } from "../../../src/server/sessions/submissions/requests.ts";
import {
    cleanUp,
    context,
    lastText,
    newSession,
    openApp,
    owner,
    quickTimers,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "../../helpers.ts";

quickTimers({ "triggers/alerts.ts": [3000] });

let replyMode: "ok" | "error" | "length" = "ok";
const model = scriptedModel((request) => {
    const { text } = lastText(request as never);

    if (replyMode === "error" || text.includes("FAIL_NOW")) {
        return fauxAssistantMessage([], { stopReason: "error", errorMessage: "upstream down" });
    }

    if (replyMode === "length" || text.includes("TRUNC_NOW")) {
        return fauxAssistantMessage([fauxText(`cut:${text.slice(0, 60)}`)], {
            stopReason: "length",
        });
    }

    if (text.startsWith("[via Daily summary] ")) {
        summaryInputs.push(text);

        // The shape that opens a warm thread after an owner's turn: the summary's answer must not.
        return fauxAssistantMessage([fauxText("Summary of the day. Do you want me to open one?")]);
    }

    return fauxAssistantMessage([fauxText(`reply:${text.slice(0, 120)}`)]);
});
const summaryInputs: string[] = [];

const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
const clockAt = (base: number, hhmm: string) => nextClockTime(base, hhmm, undefined, tz);

let app: Awaited<ReturnType<typeof openApp>>;
let server: Server;
let baseUrl: string;
let dataDir: string;
let nowMs: number;
const sent: PushMessage[] = [];

let withMainBot = false;

async function open() {
    app = await openApp(model, dataDir, () => nowMs, { mainBot: withMainBot });
    app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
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

async function restart() {
    await closeAll();
    await open();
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

async function advanceTo(ms: number) {
    nowMs = ms;
    app.harness.resume();
    await new Promise((r) => setTimeout(r, 90));
}

async function makeRoutine(
    botId: ConversationId,
    attemptId: string,
    extra: Record<string, unknown> = {},
) {
    const r = await createRoutine(app, owner(app), {
        attemptId,
        bot: botId,
        title: `Routine ${attemptId}`,
        text: `Check ${attemptId}`,
        when: "every day 9:00",
        zone: tz,
        ...extra,
    });

    return { home: r.sessionId as unknown as ConversationId, id: r.schedule.id };
}

/** The stored shape of a bot saved while Test mode existed: `shadow` is an old value nothing reads. */
async function storeOldTestMode(id: ConversationId, proactivity: Record<string, unknown>) {
    await app.harness.commit(async (tx) => {
        (await tx.doc(SessionsDoc)).items[String(id)]!.bot!.proactivity = proactivity as never;
    }, context);
}

beforeEach(async () => {
    withMainBot = false;
    replyMode = "ok";
    sent.length = 0;
    summaryInputs.length = 0;
    nowMs = clockAt(Date.now() - 2 * 86_400_000, "10:00");
    dataDir = mkdtempSync(join(root, "attention-"));
    await open();
});
afterEach(closeAll);
after(cleanUp);

test("a bot stored with the old Test mode pushes like any other; requested reply, reminder (even inside routine chat), approval, and failure bypass", async () => {
    const me = owner(app);
    const bot = await app.bots.create(me, { name: "OldTestBot", kind: "host", folder: work });

    await storeOldTestMode(bot.id, { trust: "balanced", shadow: true });
    assert.deepEqual((await apiReq(`bots/${bot.id}/proactivity`)).body, {
        proactivity: { level: "off", trust: "balanced", model: null, thinking: null, speed: null },
    });
    const r = await makeRoutine(bot.id, "old-test-mode");

    await app.alerts.pushScriptOutput(r.home, "LiveFeed", "live news", {
        home: r.home,
        scheduleId: r.id,
    });
    await advanceTo(nowMs + 61_000);
    await until(() => sent.some((m) => /LiveFeed/.test(m.title)), "routine output pushed");

    // Now stack dailyCap=0 + quiet hours; all 4 bypass classes must STILL push immediately.
    nowMs = clockAt(nowMs, "10:00");
    await apiReq("push/attention", "PUT", {
        dailyCap: 0,
        quietHours: { enabled: true, start: "09:00", end: "18:00" },
        eveningDigest: { enabled: false, time: "20:00" },
    });

    // 1) Requested reply.
    await say(app, bot.id, "hi there");
    await until(() => sent.some((m) => /reply:hi there/.test(m.body)), "requested reply push");

    // 2) Explicit reminder added INSIDE the routine's own chat (MAJOR #2) bypasses budget!
    const rem = await app.commands.schedule(r.home, me, { when: "in 10m remind me milk" });

    await app.commands.runSchedule(r.home, me, rem.id);
    await until(
        () => sent.some((m) => /remind me milk/.test(m.body)),
        "reminder inside routine chat",
    );

    // 3) Approval bypasses immediately.
    const approvalReq = {
        id: "approval-hb-1",
        conversationId: bot.id,
        taskId: 1 as never,
        callId: "call-hb-1",
        tool: "bash",
        subject: "ls -la",
        reason: "inspect",
        createdAt: nowMs,
    };
    const answered = app.approvals.request(approvalReq, context);

    app.alerts.announceApprovals();
    await until(() => sent.some((m) => /Pi needs approval/.test(m.title)), "approval push");
    app.approvals.answer(approvalReq.id, { allow: false, by: me.id });
    await answered;

    // 4) Routine failure bypasses immediately.
    replyMode = "error";
    await app.schedules.runNow(r.home, r.id, { owner: true });
    await until(() => sent.some((m) => /Routine failed/.test(m.title)), "routine failure push");
});

test("daily cap, coalescing, digest, quiet hours, active deferral, Radar disabled, validation, and guest 403s", async () => {
    const me = owner(app);

    // SP-25: explicitly disable nadi-radar.ts and verify Core attention works standalone.
    await app.setExtensionEnabled(me, "nadi-radar.ts", false);
    const bot = await app.bots.create(me, { name: "ApiBot", kind: "host", folder: work });
    const initial = await apiReq("push");

    assert.equal(initial.status, 200);
    assert.deepEqual(initial.body.attention.settings, {
        dailyCap: 3,
        quietHours: { enabled: false, start: "22:00", end: "08:00" },
        eveningDigest: { enabled: true, time: "20:00" },
    });

    // Strict validation (including dailyCap: null & inherited key) + guest 403 negative controls.
    assert.equal((await apiReq("push/attention", "PUT", { dailyCap: null })).status, 400);
    assert.equal((await apiReq("push/attention", "PUT", { dailyCap: 99 })).status, 400);
    assert.equal((await apiReq("push/attention", "PUT", { toString: 1 })).status, 400);
    assert.equal(
        (await apiReq("push/attention", "PUT", { eveningDigest: { time: "99:99" } })).status,
        400,
    );
    const guest = app.config.addUser("Guest", "guest");

    assert.equal((await apiReq("push/attention", "GET", undefined, guest.token)).status, 403);
    assert.equal((await apiReq("push/attention", "PUT", { dailyCap: 1 }, guest.token)).status, 403);
    assert.equal(
        (await apiReq("push/dismiss", "POST", { source: "1:a" }, guest.token)).status,
        403,
    );
    assert.equal(
        (await apiReq(`bots/${bot.id}/proactivity`, "GET", undefined, guest.token)).status,
        403,
    );
    assert.equal(
        (await apiReq(`bots/${bot.id}/proactivity`, "POST", { pulse: true }, guest.token)).status,
        403,
    );

    await apiReq("push/attention", "PUT", {
        dailyCap: 2,
        quietHours: { enabled: true, start: "22:00", end: "08:00" },
        eveningDigest: { enabled: true, time: "20:00" },
    });
    const c1 = await newSession(app);
    const c2 = await newSession(app);

    // Burst coalescing: 2 alerts 20s apart coalesce into 1 push (counts 1 against cap).
    await app.alerts.pushScriptOutput(c1, "Feed A", "item 1");
    nowMs += 20_000;
    await app.alerts.pushScriptOutput(c2, "Feed B", "item 2");
    await advanceTo(nowMs + 45_000);
    await until(() => sent.length === 1, "coalesced burst push");
    assert.match(sent[0]!.title, /2 updates · Feed B/);

    // Active-client deferral.
    const looking = app.looking.bind(app);
    let active = true;

    app.looking = () => active;
    await app.alerts.pushScriptOutput(c1, "While Active", "wait");
    await advanceTo(nowMs + 61_000);
    assert.equal(sent.length, 1, "deferred while owner looking");
    active = false;
    await advanceTo(nowMs + 5 * 60_000 + 1000);
    await until(() => sent.length === 2, "delivered once idle");
    app.looking = looking;

    // Daily cap (2) reached: overflow goes to evening digest, wakes at 20:00.
    await app.alerts.pushScriptOutput(c1, "Overflow 1", "body 1");
    await advanceTo(nowMs + 61_000);
    await app.alerts.pushScriptOutput(c2, "Overflow 2", "body 2");
    await advanceTo(nowMs + 61_000);
    assert.equal(sent.length, 2, "overflow held for the summary");
    // No main bot to write the summary: nothing is pushed or consumed, and the sleeper waits for the next time.
    await advanceTo(clockAt(nowMs, "20:00") + 1000);
    const waiting = (await app.harness.snapshot(AttentionDoc, context))!;
    const nextTime = clockAt(nowMs, "20:00");

    assert.equal(sent.length, 2, "no Daily summary push");
    assert.deepEqual(
        waiting.items.map((i) => [i.message?.title, i.stage, i.due]),
        [
            ["Overflow 1", "digest", nextTime],
            ["Overflow 2", "digest", nextTime],
        ],
    );
    assert.equal(waiting.wakeAt, nextTime, "the sleeper does not spin");

    // Quiet hours: alert at 23:00 held until 08:00 next day.
    nowMs = clockAt(nowMs, "23:00");
    await app.alerts.pushScriptOutput(c1, "Night Alert", "shh");
    await advanceTo(nowMs + 61_000);
    assert.equal(sent.length, 2, "held during quiet hours");
    await advanceTo(clockAt(nowMs, "08:00") + 1000);
    await until(() => sent.length === 3, "delivered after quiet hours");
});

test("MAJOR #1/#3/#4: runIn provenance, digest live quiet hours, and owner follow-up not double-pushed", async () => {
    const me = owner(app);
    const bot = await app.bots.create(me, { name: "OriginBot", kind: "host", folder: work });
    const ordinary = await newSession(app);

    // MAJOR #1: routine targeting an existing ordinary chat (`runIn`) uses originating routine's bot policy & mute key.
    // Low holds back only the bot's own notices (below, beside Off): a routine's goes out like any other bot's.
    await apiReq(`bots/${bot.id}/proactivity`, "POST", { pulse: true, trust: "cautious" });
    const runInR = await makeRoutine(bot.id, "runin-1", { runIn: Number(ordinary) });

    await app.schedules.runNow(runInR.home, runInR.id, { owner: true });
    await until(
        async () => (await app.attention.pending()).length === 1,
        "runIn model alert queued",
    );
    assert.equal((await app.attention.pending())[0]?.source, `${runInR.home}:${runInR.id}`);
    await advanceTo(nowMs + 61_000);
    await until(() => sent.length === 1, "a Low bot's routine notice is pushed, runIn too");
    // Out of the way of what follows: it would run again, and push, when the day changes below.
    await app.commands.cancelSchedule(runInR.home, me, runInR.id);
    sent.length = 0;

    // MAJOR #3: digest respects active quietHours at digest time.
    const bot2 = await app.bots.create(me, { name: "DigestBot", kind: "host", folder: work });
    const r2 = await makeRoutine(bot2.id, "dig-live");

    await apiReq("push/attention", "PUT", {
        dailyCap: 0,
        quietHours: { enabled: true, start: "19:30", end: "20:30" },
        eveningDigest: { enabled: true, time: "20:00" },
    });
    await app.alerts.pushScriptOutput(r2.home, "Digest Quiet", "defer", {
        home: r2.home,
        scheduleId: r2.id,
    });
    await advanceTo(nowMs + 61_000);
    // At 20:00 quietHours (19:30-20:30) is active -> digest MUST defer until 20:30!
    await advanceTo(clockAt(nowMs, "20:00") + 1000);
    assert.equal(
        (await app.attention.pending()).find((i) => i.title === "Digest Quiet")?.due,
        clockAt(nowMs - 60_000, "20:30"),
        "summary item deferred during quiet hours",
    );

    // MAJOR #4: owner follow-up during 60s burst window pushes once immediately and is NOT double-pushed at wake.
    nowMs = clockAt(nowMs, "10:00");
    await apiReq("push/attention", "PUT", {
        dailyCap: 5,
        quietHours: { enabled: false, start: "22:00", end: "08:00" },
    });
    const bot3 = await app.bots.create(me, { name: "FollowBot", kind: "host", folder: work });
    const r3 = await makeRoutine(bot3.id, "follow-win", { runIn: null });

    await app.schedules.runNow(r3.home, r3.id, { owner: true });
    await until(
        async () => (await app.attention.pending()).some((i) => i.chat === Number(r3.home)),
        "routine completion queued",
    );
    await say(app, r3.home, "follow up question");
    await until(
        () => sent.some((m) => /follow up question/.test(m.body)),
        "owner follow-up pushed",
    );
    assert.equal(sent.length, 1);
    await advanceTo(nowMs + 61_000);
    // The day changed above, so DigestBot's daily routine also ran: the wake sends that one, alone.
    await until(() => sent.length > 1, "the wake sent the rest");
    assert.deepEqual(
        sent.map((m) => m.title),
        ["Pi finished · Routine follow-win", "Pi finished · DigestBot"],
        "wake does not double-push owner follow-up",
    );
});

test("MAJOR #5 & MINOR #6: crash-safe flush retry, single sleeper, and restart re-check", async () => {
    const cKeep = await newSession(app);
    const cRead = await newSession(app);

    // Restart survival + re-check skips read chat + single active sleeper across settings reschedules.
    await app.alerts.pushScriptOutput(cKeep, "Survives Restart", "kept");
    await app.alerts.pushScriptOutput(cRead, "Read Before Wake", "drop");
    const taskId1 = (await app.harness.snapshot(AttentionDoc, context))?.wakeTaskId;

    await apiReq("push/attention", "PUT", { eveningDigest: { enabled: true, time: "19:00" } });
    const taskId2 = (await app.harness.snapshot(AttentionDoc, context))?.wakeTaskId;

    assert.ok(taskId1 && taskId1 === taskId2, "MINOR #6: single active sleeper reused");
    await restart();
    await app.userAttention.update(owner(app), { sessions: { [String(cRead)]: Date.now() } });

    // MAJOR #5: failing push on first flush does NOT lose item or charge dailyCap; retries durably & succeeds.
    let failPush = true;
    const origNotify = app.pushStore!.notify;

    app.pushStore!.notify = async (u: string, msg: PushMessage) => {
        if (failPush) {
            failPush = false;

            throw new Error("transient push error");
        }

        return origNotify(u, msg);
    };

    await advanceTo(nowMs + 61_000);
    assert.equal(sent.length, 0, "first attempt threw");
    assert.equal((await apiReq("push/attention")).body.sentToday, 0, "cap not charged before send");
    assert.ok(
        (await app.harness.snapshot(AttentionDoc, context))?.dispatching,
        "dispatching preserved",
    );
    await advanceTo(nowMs + 15_000);
    await until(() => sent.length === 1, "durable retry delivered push");
    assert.match(sent[0]!.title, /Survives Restart/);
    assert.equal((await apiReq("push/attention")).body.sentToday, 1, "cap charged after send");

    // A batch stored before the summary became the main bot's message still drains as it was stored.
    const old = {
        title: "Daily summary · 1 update",
        body: "Old",
        url: "/",
        tag: "attention-digest",
    };

    await app.alerts.pushScriptOutput(cKeep, "Old", "staged");
    await app.harness.commit(async (tx) => {
        const doc = await tx.doc(AttentionDoc);

        doc.dispatching = {
            sends: [{ chat: Number(cKeep), message: old, countCap: false }],
            itemIds: doc.items.map((i) => i.id),
        };
    }, context);
    await restart();
    await app.attention.flush();
    assert.deepEqual(sent.at(-1), old);
    assert.deepEqual(await app.attention.pending(), []);
    assert.equal((await app.harness.snapshot(AttentionDoc, context))?.dispatching, undefined);
});

test("MAJOR #6 & MINOR #8: program length bypass and idempotent dismiss auto-mute", async () => {
    const me = owner(app);
    const bot = await app.bots.create(me, { name: "ProgBot", kind: "host", folder: work });
    const cKeep = await newSession(app);
    const source = `${cKeep}:chat`;

    // Passive ignoring never auto-mutes; explicit dismiss with actionId dedupes retries & auto-mutes at 3.
    assert.deepEqual(
        (await apiReq("push/dismiss", "POST", { source, actionId: "d1" })).body.muted,
        [],
    );
    assert.deepEqual(
        (await apiReq("push/dismiss", "POST", { source, actionId: "d1" })).body.muted,
        [],
    );
    assert.deepEqual(
        (await apiReq("push/dismiss", "POST", { source, actionId: "d2" })).body.muted,
        [],
    );
    assert.deepEqual(
        (await apiReq("push/dismiss", "POST", { source, actionId: "d3" })).body.muted,
        [source],
    );
    assert.deepEqual((await apiReq("push/unmute", "POST", { source })).body.muted, []);

    // MAJOR #6: program wake stopReason:"length" hard-bypasses the budget; non-program length stays budgeted.
    await apiReq("push/attention", "PUT", {
        dailyCap: 0,
        eveningDigest: { enabled: false, time: "20:00" },
    });
    const plainR = await makeRoutine(bot.id, "plain-len", { runIn: null });
    const progR = await makeRoutine(bot.id, "prog-len", { runIn: null });

    replyMode = "length";
    await app.schedules.runNow(plainR.home, plainR.id, { owner: true });
    await until(
        async () => (await app.attention.pending()).some((i) => i.chat === Number(plainR.home)),
        "non-program length stays budgeted",
    );
    await advanceTo(nowMs + 61_000);
    assert.equal(sent.length, 0, "non-program length held by the budget");

    await app.schedules.runNow(progR.home, progR.id, { owner: true });
    await until(
        async () => (await app.attention.pending()).some((i) => i.chat === Number(progR.home)),
        "progR length run completed",
    );
    await app.harness.commit(async (tx) => {
        (await tx.doc(ScheduleDoc, progR.home)).items[progR.id]!.program = {
            id: "p",
            anchor: Number(bot.id),
            version: "1",
            revision: 1,
            sourceHash: "h",
            grantHash: "g",
        };
    }, context);
    await until(
        () => app.attention.resolveRoutine(progR.home)?.program === true,
        "schedule program provenance noted",
    );
    app.alerts.runChanged(progR.home, false);
    await until(
        () => sent.some((m) => /Pi stopped with an error/.test(m.title)),
        "program length bypassed",
    );
});

test("Proactivity is Off until pulse is on, keeps stored trust, ignores a stored Test mode, and survives a restart", async () => {
    const bot = await app.bots.create(owner(app), { name: "PulseBot", kind: "host", folder: work });
    const path = `bots/${bot.id}/proactivity`;
    const get = async () => (await apiReq(path)).body.proactivity;
    const stored = () => app.sessionMeta(bot.id)?.bot?.proactivity;

    assert.deepEqual(await get(), {
        level: "off",
        trust: "balanced",
        model: null,
        thinking: null,
        speed: null,
    });
    // A stored trust from before `pulse` (the old Trust picker) is still Off.
    assert.equal((await apiReq(path, "POST", { trust: "autonomous" })).status, 200);
    assert.equal((await get()).level, "off");
    assert.equal(botProactivityLevel(app.sessionMeta(bot.id)?.bot), "off");
    assert.equal((await apiReq(path, "POST", { pulse: true })).status, 200);
    assert.equal((await get()).level, "high");
    await storeOldTestMode(bot.id, { trust: "cautious", shadow: true, pulse: true });
    await restart();
    assert.deepEqual(await get(), {
        level: "low",
        trust: "cautious",
        model: null,
        thinking: null,
        speed: null,
    });
    // Low: the bot's own notice (a pulse's, in a chat shaped like its pulse chat) waits for the Daily summary.
    const pulseChat = (await startProfileSession(app, owner(app), bot.id, "pulse-like")).id;
    const spoke = { title: "Pulse · PulseBot", body: "found", url: "/s/1", tag: "pulse-1" };

    await app.attention.offer(pulseChat, spoke);
    await advanceTo(nowMs + 61_000);
    assert.equal(sent.length, 0, "Low holds the bot's own notice");
    // A client from before the removal still posts `shadow`: refused, nothing changes.
    const stale = await apiReq(path, "POST", { trust: "balanced", shadow: false });

    assert.equal(stale.status, 400);
    assert.match(JSON.stringify(stale.body), /Invalid update/);
    assert.deepEqual(stored(), { trust: "cautious", shadow: true, pulse: true });
    // Off keeps trust for later; the save rewrites the stored value without the old `shadow`.
    assert.equal((await apiReq(path, "POST", { pulse: false })).status, 200);
    assert.deepEqual(stored(), { trust: "cautious" });
    // Off with the stored `cautious`: the level holds nothing back.
    await app.attention.offer(pulseChat, { ...spoke, body: "again" });
    await advanceTo(nowMs + 61_000);
    await until(() => sent.some((m) => m.body === "again"), "Off holds nothing back");
    assert.equal(sent.length, 1, "the one Low held still waits");
    assert.equal((await apiReq(path, "POST", { pulse: "yes" })).status, 400);
    assert.equal((await apiReq(path, "POST", { level: "high" })).status, 400);
});

test("Proactivity model validates specs, preserves across level edits, clears cleanly, and survives restart", async () => {
    const bot = await app.bots.create(owner(app), { name: "ModelBot", kind: "host", folder: work });
    const path = `bots/${bot.id}/proactivity`;
    const get = async () => (await apiReq(path)).body.proactivity;
    const stored = () => app.sessionMeta(bot.id)?.bot?.proactivity;
    const nested = "spartan-route/codex/gpt-6.3-astra-412kcontext";

    assert.equal((await apiReq(path, "POST", { model: nested })).status, 200);
    assert.deepEqual(await get(), {
        level: "off",
        trust: "balanced",
        model: nested,
        thinking: null,
        speed: null,
    });
    assert.equal((await apiReq(path, "POST", { pulse: true, trust: "autonomous" })).status, 200);
    assert.deepEqual(await get(), {
        level: "high",
        trust: "autonomous",
        model: nested,
        thinking: null,
        speed: null,
    });
    await restart();
    assert.deepEqual(await get(), {
        level: "high",
        trust: "autonomous",
        model: nested,
        thinking: null,
        speed: null,
    });

    for (const bad of [
        "inherit",
        "no-slash",
        "faux/bad model",
        "   ",
        42,
        `a/${"x".repeat(512)}`,
    ]) {
        assert.equal((await apiReq(path, "POST", { model: bad })).status, 400, String(bad));
    }

    assert.equal(stored()?.model, nested, "rejected updates leave stored model intact");
    assert.equal((await apiReq(path, "POST", { model: null })).status, 200);
    assert.equal("model" in (stored() ?? {}), false, "null deletes model key");
    assert.deepEqual(await get(), {
        level: "high",
        trust: "autonomous",
        model: null,
        thinking: null,
        speed: null,
    });
    assert.equal((await apiReq(path, "POST", { model: "faux/faux-2" })).status, 200);
    assert.equal((await apiReq(path, "POST", { model: "" })).status, 200);
    assert.equal("model" in (stored() ?? {}), false, "empty string deletes model key");
});

test("Proactivity thinking and speed validate atomically, store explicit normal, clear cleanly, and survive restart", async () => {
    const bot = await app.bots.create(owner(app), { name: "SpeedBot", kind: "host", folder: work });
    const path = `bots/${bot.id}/proactivity`;
    const get = async () => (await apiReq(path)).body.proactivity;
    const stored = () => app.sessionMeta(bot.id)?.bot?.proactivity;

    assert.equal(
        (
            await apiReq(path, "POST", {
                pulse: true,
                trust: "autonomous",
                model: "faux/faux-2",
                thinking: "high",
                speed: "fast",
            })
        ).status,
        200,
    );
    // Omitted keys preserve model & thinking; explicit "normal" is stored to override global "fast".
    assert.equal((await apiReq(path, "POST", { speed: "normal" })).status, 200);
    assert.equal(stored()?.speed, "normal");
    await restart();
    assert.deepEqual(await get(), {
        level: "high",
        trust: "autonomous",
        model: "faux/faux-2",
        thinking: "high",
        speed: "normal",
    });

    // Atomic rejection: valid model + invalid thinking or speed rejects with 400 and zero partial mutation.
    assert.equal(
        (await apiReq(path, "POST", { model: "faux/faux-1", thinking: "bogus" })).status,
        400,
    );
    assert.equal(
        (await apiReq(path, "POST", { model: "faux/faux-1", speed: "turbo" })).status,
        400,
    );
    assert.deepEqual(
        [stored()?.model, stored()?.thinking, stored()?.speed],
        ["faux/faux-2", "high", "normal"],
    );

    // Both null and "" delete keys without leaving undefined.
    assert.equal((await apiReq(path, "POST", { thinking: null, speed: null })).status, 200);
    assert.deepEqual(
        ["thinking", "speed"].map((k) => k in (stored() ?? {})),
        [false, false],
    );
    assert.equal((await apiReq(path, "POST", { thinking: "low", speed: "fast" })).status, 200);
    assert.equal((await apiReq(path, "POST", { thinking: "", speed: "" })).status, 200);
    assert.deepEqual(
        ["thinking", "speed"].map((k) => k in (stored() ?? {})),
        [false, false],
    );
});

test("Subagents & Delegations: a linked session finishing is off by default; its failures and owner replies push", async () => {
    const me = owner(app);
    const parent = await newSession(app);
    const pushed = (title: string) => sent.some((m) => m.title === `Pi finished · ${title}`);

    const start = async (message: string) => {
        const { session } = await app.linkedSessions.start(parent, { message }, message);

        await until(() => app.sessionMeta(session)?.lastEndedAt !== undefined, "linked run");

        return session;
    };

    await say(app, parent, "lead");
    assert.equal(app.pushStore!.prefs(me.id).subagent, false);
    const child = await start("child quiet");

    assert.equal(app.sessionMeta(child)?.linkedFrom?.id, Number(parent));
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(pushed("child quiet"), false, "handed-off finish is muted by default");
    // The owner writing in that same chat gets the reply: it is theirs, not handed-off work.
    await say(app, child, "owner asks");
    await until(
        () => sent.some((m) => m.body === "reply:owner asks"),
        "owner reply in a linked chat",
    );
    // A failure is never muted with handed-off work.
    await start("FAIL_NOW child");
    await until(() => sent.some((m) => /Pi stopped with an error/.test(m.title)), "failure push");
    // A delegation's brief into a bot's own existing chat (`keyOf`): its answer is handed-off work too.
    const bot = await app.bots.create(me, { name: "Worker", kind: "host", folder: work });

    await say(app, bot.id, "owner first");
    await until(() => sent.some((m) => m.body === "reply:owner first"), "owner reply in bot chat");
    const ended = app.sessionMeta(bot.id)?.lastEndedAt;
    const brief = { type: "input" as const, content: "brief text" };

    await (
        await app.conversation(bot.id)
    ).submit({ ...brief, requestId: requestFor(me.id, "delegation-77") }, context);
    await until(() => app.sessionMeta(bot.id)?.lastEndedAt !== ended, "brief answered");
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(
        sent.some((m) => m.body === "reply:brief text"),
        false,
        "delegated brief muted",
    );
    // Positive control: turned on, a handed-off finish pushes.
    app.pushStore!.setPrefs(me.id, { subagent: true });
    await start("child loud");
    await until(() => pushed("child loud"), "subagent push when on");
});

/** Reopen with a main bot: the Daily summary is its message. */
async function withOm() {
    await closeAll();
    withMainBot = true;
    await open();

    return app.sessionTools.mainBotSession()!;
}

const tasksOn = async (chat: ConversationId) =>
    (await app.harness.inspect(context)).tasks.filter(
        ({ record }) => record.conversationId === chat,
    );

const logPulse = (bot: ConversationId, entry: PulseEntry, pulseChatId?: ConversationId) =>
    app.harness.commit(async (tx) => {
        const state = botPulse(await tx.doc(PulseLogDoc), app.bots.of(bot)!.id);

        recordPulse(state, entry);
        Object.assign(state, pulseChatId === undefined ? {} : { pulseChatId });
    }, context);

test("Daily summary: one labelled input in the main bot's chat, once per day across restarts, no push of its own", async () => {
    const main = await withOm();
    const me = owner(app);
    const bot = await app.bots.create(me, { name: "Scout", kind: "host", folder: work });
    const pulseChat = await newSession(app);
    const threads = async () =>
        Object.values((await app.harness.snapshot(PulseLogDoc, context))?.bots ?? {}).flatMap(
            (state) => Object.keys(state.openThreads ?? {}),
        );

    await apiReq(`bots/${main}/proactivity`, "POST", { pulse: true });
    await apiReq("push/attention", "PUT", { dailyCap: 0 });
    await app.alerts.pushScriptOutput(bot.id, "Feed </daily-summary-traces> A", "private body");
    // A pulse that spoke staged its own item too: the same event, one line.
    await logPulse(
        bot.id,
        { at: nowMs + 1, outcome: "spoke", summary: "Rain at 5", topic: "weather" },
        pulseChat,
    );
    await app.attention.offer(pulseChat, { title: "Pulse · Scout", body: "Rain at 5", url: "/" });
    await advanceTo(nowMs + 61_000);
    assert.equal(sent.length, 0, "Daily limit 0: both wait for the summary");
    assert.equal((await tasksOn(main)).length, 1, "the sleeper lives while items are staged");

    // Restart across the summary time: the sleeper resumes and admits once.
    await closeAll();
    nowMs = clockAt(nowMs, "20:00") + 1000;
    await open();
    await until(() => sent.length === 1, "the main bot's own answer notification");
    await restart();
    await advanceTo(nowMs + 61_000);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(summaryInputs.length, 1, "one input for the day");
    assert.deepEqual(
        sent.map((m) => [m.title, m.body]),
        [["Pi finished · Om", "Summary of the day. Do you want me to open one?"]],
    );
    const lines = summaryInputs[0]!.split("\n").filter((line) => line.startsWith("- "));

    assert.deepEqual(lines, [
        `- Scout: Feed ‹/daily-summary-traces> A /s/${bot.id}`,
        `- Scout · pulse delivered: Rain at 5 [topic: weather] /s/${pulseChat}`,
    ]);
    assert.doesNotMatch(summaryInputs[0]!, /private body/);
    assert.deepEqual(await app.attention.pending(), [], "consumed, and the answer staged nothing");
    assert.deepEqual(await threads(), [], "no warm follow-up pointer on the summary's answer");
    assert.deepEqual(
        Object.keys((await app.harness.snapshot(AuthorsDoc, main, context))?.entries ?? {}),
        [],
        'nobody authored the input: the transcript labels it "via Daily summary"',
    );
    await say(app, main, "Do you want me to draft the email now?");
    await until(async () => (await threads()).length === 1, "control: an owner's turn leaves one");

    // The same day again (the time moved later), without a push subscription: nothing admitted, nothing consumed.
    app.pushStore!.subscriptions = (() => []) as never;
    await app.alerts.pushScriptOutput(bot.id, "Late item", "x");
    await advanceTo(nowMs + 61_000);
    await apiReq("push/attention", "PUT", { eveningDigest: { enabled: true, time: "21:00" } });
    await advanceTo(clockAt(nowMs, "21:00") + 1000);
    assert.equal(summaryInputs.length, 1, "a second pass the same day admits nothing");
    assert.equal((await app.attention.pending())[0]?.title, "Late item");
    // Stop all at the next time: it waits again; then it reaches the chat with no push subscription.
    await app.pauseAll.stopAll(me);
    await advanceTo(clockAt(nowMs, "21:00") + 1000);
    assert.equal((await app.attention.pending()).length, 1, "Stop all: nothing consumed");
    app.pauseAll.resumeAll();
    await advanceTo(clockAt(nowMs, "21:00") + 1000);
    await until(() => summaryInputs.length === 2, "the next day's summary");
    assert.match(summaryInputs[1]!, /- Scout: Late item/);
    assert.deepEqual(await app.attention.pending(), []);
});

test("Daily summary: quiet days send nothing; a pulse that spoke with nothing staged does, from the pulse tick", async () => {
    const main = await withOm();
    const bot = await app.bots.create(owner(app), { name: "Scout", kind: "host", folder: work });

    await logPulse(bot.id, { at: nowMs, outcome: "quiet" });
    nowMs = clockAt(nowMs, "20:00") + 1000;
    await restart();
    await app.pulses.tick();
    assert.equal(summaryInputs.length, 0, "only quiet pulses: no input");
    assert.deepEqual(await tasksOn(main), [], "no durable task waits on the main bot's chat");
    nowMs = clockAt(nowMs, "15:00");
    await logPulse(bot.id, { at: nowMs, outcome: "radar", summary: "Flight price dropped" });
    await app.pulses.tick();
    assert.equal(summaryInputs.length, 0, "not before the summary time");
    nowMs = clockAt(nowMs, "20:00") + 1000;
    await app.pulses.tick();
    await until(() => summaryInputs.length === 1, "a pulse that published a card");
    assert.match(summaryInputs[0]!, /- Scout · pulse published a Radar card: Flight price dropped/);
    await app.pulses.tick();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(summaryInputs.length, 1, "once for that day");

    // Do not disturb across the summary time and midnight: nothing until it ends, then that day's summary.
    await apiReq("push/attention", "PUT", {
        quietHours: { enabled: true, start: "19:30", end: "00:30" },
    });
    nowMs = clockAt(nowMs, "15:00");
    await logPulse(bot.id, { at: nowMs, outcome: "spoke", summary: "Second day" });
    nowMs = clockAt(nowMs, "20:00") + 1000;
    await app.pulses.tick();
    assert.equal(summaryInputs.length, 1, "waits out Do not disturb");
    nowMs = clockAt(nowMs, "00:30") + 1000;
    await app.pulses.tick();
    await until(() => summaryInputs.length === 2, "after Do not disturb");
    assert.match(summaryInputs[1]!, /Second day/);
});

test("Daily summary from the tick while the sleeper waits on another item; the 23-hour day", async () => {
    const main = await withOm();
    const bot = await app.bots.create(owner(app), { name: "Scout", kind: "host", folder: work });

    // A Tier 2 pulse that delivered is logged as escalated.
    await logPulse(bot.id, { at: nowMs, outcome: "escalated", summary: "Deep dive" });
    nowMs = clockAt(nowMs, "20:00") + 1000;
    // The open app holds an item back across the summary time: its sleeper is not the tick's.
    app.looking = () => true;
    await app.alerts.pushScriptOutput(bot.id, "Evening item", "x");
    await advanceTo(nowMs + 61_000);
    app.looking = () => false;
    await app.pulses.tick();
    await until(() => summaryInputs.length === 1, "admitted beside a stored sleeper");
    assert.match(summaryInputs[0]!, /pulse delivered: Deep dive/);
    assert.deepEqual(
        (await app.attention.pending()).map((i) => i.title),
        ["Evening item"],
    );
    await until(async () => (await tasksOn(main)).length === 1, "only the sleeper is left");
    assert.equal(
        String((await tasksOn(main))[0]!.record.id),
        (await app.harness.snapshot(AttentionDoc, context))!.wakeTaskId,
        "the sleeper still waits for that item",
    );

    // Europe/Madrid, 2027-03-28: half an hour after the summary time, 24 hours ago is before yesterday's.
    const zone = process.env.TZ;

    process.env.TZ = "Europe/Madrid";
    nowMs = Date.parse("2027-03-28T13:00:00Z");
    await logPulse(bot.id, { at: nowMs, outcome: "spoke", summary: "Clock change day" });
    nowMs = Date.parse("2027-03-28T18:30:00Z");
    await restart();
    await app.pulses.tick();
    Object.assign(process.env, { TZ: zone ?? tz });
    await until(() => /Clock change day/.test(summaryInputs.at(-1) ?? ""), "the 23-hour day");
});
