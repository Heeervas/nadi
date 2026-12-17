// The owner's hold on a routine's times: moving when it goes out, Pause, Skip and Run it now. A moved, paused or
// skipped time never sends, the next one does, and neither a restart nor a retried request sends twice.
import {
    cleanUp,
    context,
    lastText,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { after, afterEach, beforeEach, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { ChatDoc, ScheduleDoc, SessionsDoc } from "../../../src/server/storage/docs.ts";
import {
    createRoutine,
    editRoutine,
    listRoutines,
    moveRoutine,
} from "../../../src/server/triggers/routines.ts";
import { dueNow } from "../../../src/server/triggers/schedule-timing.ts";

const sent: string[] = [];
const model = scriptedModel((request) => {
    const text = lastText(request as never).text;

    sent.push(text);

    if (text.includes("Report held-quota.")) {
        return fauxAssistantMessage([], {
            stopReason: "error",
            errorMessage: "Monthly usage limit reached. Try again in 3 hours.",
        });
    }

    return fauxAssistantMessage([fauxText("done")]);
});

let app: Awaited<ReturnType<typeof openApp>>;
let dataDir: string;
let offset = 0;

/** 01:00 in Madrid, December 10, 2026: 9:00 and 11:00 are both later that day. */
const START = Date.UTC(2026, 11, 10, 0, 0);

beforeEach(async () => {
    offset = START - Date.now();
    sent.length = 0;
    dataDir = mkdtempSync(join(root, "routine-timing-"));
    app = await openApp(model, dataDir, () => Date.now() + offset);
    app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
});

afterEach(async () => {
    await app?.close();
});
after(cleanUp);

async function newRoutine(
    attemptId: string,
    when = "every day 9:00",
    more: Record<string, unknown> = {},
) {
    const me = owner(app);
    const bot = await app.bots.create(me, {
        name: `Bot ${attemptId}`,
        instructions: "Work.",
        kind: "host",
        folder: work,
    });
    const created = await createRoutine(app, me, {
        attemptId,
        bot: bot.id,
        title: `Routine ${attemptId}`,
        text: `Report ${attemptId}.`,
        when,
        zone: "Europe/Madrid",
        ...more,
    });
    const home = created.sessionId as unknown as ConversationId;

    await until(async () => (await task(home))?.state.status === "sleeping", "its sleep");

    return { home, id: created.schedule.id };
}

const scheduleOf = async (home: ConversationId) =>
    Object.values((await app.harness.snapshot(ScheduleDoc, home, context))?.items ?? {})[0]!;
const gone = async (home: ConversationId) =>
    Object.keys((await app.harness.snapshot(ScheduleDoc, home, context))?.items ?? {}).length === 0;

const task = async (home: ConversationId) =>
    app.harness.getTask((await scheduleOf(home)).taskId, context);

const reports = (attemptId: string) => sent.filter((text) => text.includes(`Report ${attemptId}.`));
const submissionOf = (chat: ConversationId, requestId: string) =>
    app.harness.commit((tx) => tx.submissionByRequest(chat, requestId), context);
const runChatOf = (home: ConversationId, run: { chat?: number }) =>
    (run.chat as ConversationId | undefined) ?? home;

async function assertAdmittedOnce(home: ConversationId, attemptId: string) {
    await until(() => reports(attemptId).length === 1, `${attemptId} report once`);
    const item = await scheduleOf(home);
    const run = item.history?.[0];

    assert.equal(item.history?.length, 1, "one admitted sending remembered");
    assert.match(run!.requestId, new RegExp(`schedule-${String(item.taskId)}-0$`));
    assert.notEqual(await submissionOf(runChatOf(home, run!), run!.requestId), undefined);
    assert.equal(reports(attemptId).length, 1, "report delivered exactly once");

    return { item, run: run! };
}

/** Move the clock just past `at` and let due tasks run. */
async function passTime(at: number) {
    offset += at - app.now() + 1_000;
    app.harness.resume();
}

async function sleepsUntil(home: ConversationId, at: number) {
    await until(async () => {
        const state = (await task(home))?.state;

        return state?.status === "sleeping" && state.until === at;
    }, "the sleep for the new time");
}

test("a moved time wakes the sleep: nothing at the old time, the new one sends, after a restart too", async () => {
    const { home, id } = await newRoutine("move");
    const old = (await scheduleOf(home)).next;

    await editRoutine(app, owner(app), home, id, { when: "every day 11:00" });
    const moved = (await scheduleOf(home)).next;

    assert.equal(moved - old, 2 * 3_600_000);
    await sleepsUntil(home, moved);

    // A restart keeps the new time.
    await app.close();
    app = await openApp(model, dataDir, () => Date.now() + offset);
    await passTime(old);
    await sleepsUntil(home, moved);
    assert.equal(reports("move").length, 0, "nothing at the old time");

    // Earlier again, before 11:00: the new 10:00 sends once.
    await editRoutine(app, owner(app), home, id, { when: "every day 10:00" });
    const earlier = (await scheduleOf(home)).next;

    assert.ok(earlier < moved);
    await passTime(earlier);
    await until(async () => (await scheduleOf(home)).runs === 1, "the run at the new time");
    await until(() => reports("move").length === 1, "its report");
});

test("pause lets due times pass without sending; resume sends the next one; skip passes one time", async () => {
    const { home, id } = await newRoutine("pause");
    const first = (await scheduleOf(home)).next;

    await app.schedules.setPaused(home, id, true);
    await passTime(first);
    await until(async () => (await scheduleOf(home)).next > first, "the paused time to pass");
    assert.equal((await scheduleOf(home)).runs, 0);
    assert.equal((await scheduleOf(home)).skipped, undefined, "not a queue skip");
    assert.equal((await scheduleOf(home)).history, undefined, "paused tick recorded no sending");
    assert.equal(reports("pause").length, 0);

    await app.schedules.setPaused(home, id, false);
    const second = (await scheduleOf(home)).next;
    const third = (await listRoutines(app, owner(app))).cron[0]!.upcoming[1]!;

    await app.schedules.setSkip(home, id, second, true);
    await passTime(second);
    await until(async () => (await scheduleOf(home)).next === third, "the skipped time to pass");
    assert.equal((await scheduleOf(home)).ownerSkips, undefined, "a passed skip is pruned");
    assert.equal((await scheduleOf(home)).history, undefined, "skipped tick recorded no sending");
    assert.equal(reports("pause").length, 0);

    await passTime(third);
    await until(async () => (await scheduleOf(home)).runs === 1, "the next time to send");
    await assertAdmittedOnce(home, "pause");
});

test("a quota-held tick advances runs without admitting a second delivery or history entry", async () => {
    const { home } = await newRoutine("held-quota", "every 20m");
    const sessionCount = async () =>
        Object.keys((await app.harness.snapshot(SessionsDoc, context))!.items).length;

    await passTime((await scheduleOf(home)).next);
    await until(
        async () => (await scheduleOf(home)).runs === 1 && !app.isBusy(home),
        "first tick settled with quota error",
    );
    const { item: first, run } = await assertAdmittedOnce(home, "held-quota");
    const before = await sessionCount();

    // Inside the 3-hour quota hold: runs increments with sends: false, without admitting delivery.
    await passTime(first.next);
    await until(async () => (await scheduleOf(home)).runs === 2, "the quota-held tick to settle");
    const held = await scheduleOf(home);

    assert.deepEqual(
        [reports("held-quota").length, held.history?.length, held.history?.[0]?.requestId],
        [1, 1, run.requestId],
    );
    assert.equal(await sessionCount(), before, "held tick created no new run chat");
    assert.equal(
        await submissionOf(runChatOf(home, run), run.requestId.replace(/-0$/, "-1")),
        undefined,
    );
});

test("a pause that lands while its time is being sent: nothing goes out and the routine keeps its times", async () => {
    const { home, id } = await newRoutine("race");
    const first = (await scheduleOf(home)).next;
    const sessionMeta = app.sessionMeta.bind(app);
    let pausing: Promise<unknown> | undefined;

    // The send phase reads the routine's meta before it admits: the owner pauses right then.
    app.sessionMeta = (conversation) => {
        if (pausing === undefined && conversation === home && app.now() > first) {
            pausing = app.schedules.setPaused(home, id, true);
        }

        return sessionMeta(conversation);
    };

    await passTime(first);
    await until(() => pausing !== undefined, "the pause during the send");
    await pausing;
    await until(async () => (await scheduleOf(home)).next > first, "the paused time to pass");
    app.sessionMeta = sessionMeta;
    assert.equal((await task(home))?.state.status, "sleeping", "not faulted");
    assert.equal((await scheduleOf(home)).history, undefined, "paused tick recorded no sending");
    assert.equal(reports("race").length, 0);

    // Resumed at its next time, it sends.
    await app.schedules.setPaused(home, id, false);
    await passTime((await scheduleOf(home)).next);
    await until(async () => (await scheduleOf(home)).runs === 1, "the next time to send");
    await assertAdmittedOnce(home, "race");
});

test("a hold cannot overwrite a time moved while the task was checking the bot", async (t) => {
    const { home, id } = await newRoutine("hold-edit");
    const first = (await scheduleOf(home)).next;
    const moved = first + 2 * 3_600_000;
    let edit: Promise<unknown> | undefined;

    t.mock.method(app.bots, "pausedRoute", ({ routine }: { routine?: string }) => {
        if (routine !== `${String(home)}/${id}`) {
            return false;
        }

        edit ??= app.harness.commit(async (tx) => {
            const item = (await tx.doc(ScheduleDoc, home)).items[id]!;

            await app.schedules.moveTimeInTx(tx, item, { next: moved, every: item.every });
        }, context);

        return true;
    });
    await passTime(first);
    await until(() => edit !== undefined, "the move during the hold");
    await edit;
    await until(async () => (await task(home))?.state.status === "sleeping", "parked again");
    assert.equal((await scheduleOf(home)).next, moved);
    await sleepsUntil(home, moved);
});

test("an edit during a due send admits only the new prompt", async (t) => {
    const { home, id } = await newRoutine("prompt-edit");
    const first = (await scheduleOf(home)).next;
    const cap = app.spend.routineCapReached.bind(app.spend);
    let edit: Promise<unknown> | undefined;

    t.mock.method(app.spend, "routineCapReached", (chat: ConversationId) => {
        if (chat === home) {
            edit ??= editRoutine(app, owner(app), home, id, { text: "Report amended." });
        }

        return cap(chat);
    });
    await passTime(first);
    await until(() => edit !== undefined, "the edit during the send");
    await edit;
    await until(() => sent.length > 0, "the report");
    assert.equal(reports("prompt-edit").length, 0);
    assert.equal(reports("amended").length, 1);
    await until(async () => (await scheduleOf(home)).runs === 1, "one settled run");
});

test("at its own spend cap a routine holds: its times pass unsent, one note, and a raised cap runs it again", async () => {
    const me = owner(app);
    const { home, id } = await newRoutine("cap");

    await editRoutine(app, me, home, id, { budget: { unit: "cost", limit: 1 } });
    const spent = app.spend.sessionSpent.bind(app.spend);

    // What the routine spent counts in its own chat: past the cap.
    app.spend.sessionSpent = (chat) => (chat === home ? 5 : spent(chat));
    const first = (await scheduleOf(home)).next;

    await passTime(first);
    await until(async () => (await scheduleOf(home)).next > first, "the capped time to pass");
    const second = (await scheduleOf(home)).next;

    await passTime(second);
    await until(async () => (await scheduleOf(home)).next > second, "the next capped time");
    assert.equal(reports("cap").length, 0);
    assert.equal((await scheduleOf(home)).runs, 0, "no counter moved");
    assert.equal((await listRoutines(app, me)).cron[0]!.capReached, true);
    const notes = ((await app.harness.snapshot(ChatDoc, home, context))?.messages ?? []).filter(
        (each) => each.kind === "event" && each.text.includes("which waits"),
    );

    assert.equal(notes.length, 1, "told once");

    // The cap raised: the next time sends.
    app.spend.sessionSpent = spent;
    await passTime((await scheduleOf(home)).next);
    await until(async () => (await scheduleOf(home)).runs === 1, "the run after the cap");
    assert.equal((await scheduleOf(home)).capPass, undefined);
});

test("a cap reached while a time is being sent holds the routine, never cancels it", async (t) => {
    const me = owner(app);
    const { home, id } = await newRoutine("late-cap");

    await editRoutine(app, me, home, id, { budget: { unit: "cost", limit: 1 } });
    app.spend.sessionSpent = (chat) => (chat === home ? 5 : 0);
    const reached = app.spend.routineCapReached.bind(app.spend);
    let calls = 0;

    // Under the cap at the first look, over it by the stop check.
    t.mock.method(app.spend, "routineCapReached", (chat: ConversationId) =>
        calls++ === 0 ? undefined : reached(chat),
    );
    const first = (await scheduleOf(home)).next;

    await passTime(first);
    await until(async () => (await scheduleOf(home)).next > first, "the time to pass");
    assert.equal((await scheduleOf(home)).runs, 0);
    assert.equal(reports("late-cap").length, 0);
});

test("Run now on its last time: the routine settles from that run, not at its next time", async () => {
    const { home, id } = await newRoutine("last-now", "every day 9:00", { times: 1, drop: true });
    const next = (await scheduleOf(home)).next;

    await app.schedules.runNow(home, id, { owner: true });
    await until(() => reports("last-now").length === 1, "its report");
    await until(async () => {
        await passTime(Math.min(app.now() + 60_000, next - 60_000));

        return gone(home);
    }, "dropped before its next time");
    assert.ok(app.now() < next);
});

test("after a restart, a routine whose last run is out settles then, not at the time it slept to", async () => {
    const { home, id } = await newRoutine("restart-last", "every day 9:00", { times: 1 });
    const next = (await scheduleOf(home)).next;

    // As if Run now took its last time and the server stopped before waking its task.
    await app.harness.commit(async (tx) => {
        const item = (await tx.doc(ScheduleDoc, home)).items[id]!;

        item.times = 0;
        item.finalRun = { chat: Number(home), requestId: "gone-request" };
        item.next = app.now() + 60_000;
    }, context);
    await app.close();
    app = await openApp(model, dataDir, () => Date.now() + offset);
    await until(async () => {
        await passTime(Math.min(app.now() + 60_000, next - 60_000));

        return (await scheduleOf(home)).finished !== undefined;
    }, "settled after the restart");
    assert.equal((await scheduleOf(home)).finished?.outcome, "failed", "its run left no record");
    assert.ok(app.now() < next);
});

test("a one-time reminder whose run could not go waits; Run now sends it once and settles it", async () => {
    const { home, id } = await newRoutine("refused-once", "tomorrow 9:00");

    await app.harness.commit(async (tx) => {
        (await tx.doc(ScheduleDoc, home)).items[id]!.admissionError = "No model.";
    }, context);
    await app.schedules.runNow(home, id, { owner: true });
    await until(() => reports("refused-once").length === 1, "its report");
    await until(async () => {
        await passTime(app.now() + 60_000);

        return (await scheduleOf(home)).finished?.outcome === "done";
    }, "settled");
    assert.equal(reports("refused-once").length, 1);
});

test("a routine with times runs them, then drops once its last run answered: its chat archived", async () => {
    const { home } = await newRoutine("drop", "every day 9:00", { times: 2, drop: true });

    await passTime((await scheduleOf(home)).next);
    await until(async () => (await scheduleOf(home)).times === 1, "its first run");
    await passTime((await scheduleOf(home)).next);
    await until(async () => (await scheduleOf(home)).finalRun !== undefined, "its last run");
    await until(() => reports("drop").length === 2, "both reports");
    // Its last run is watched until it answered.
    await until(
        async () => (await gone(home)) || (await passTime(app.now() + 60_000), false),
        "dropped",
    );
    const meta = app.sessionMeta(home);

    assert.equal(meta?.chatArchived ?? meta?.archived, true);
    assert.equal((await listRoutines(app, owner(app))).cron.length, 0);
    assert.equal(reports("drop").length, 2, "no third run");
});

test("a one-time prompt routine runs once and stays listed as done; Run now is refused after", async () => {
    const { home, id } = await newRoutine("once", "2026-12-11 09:00");

    assert.equal((await scheduleOf(home)).next, Date.UTC(2026, 11, 11, 8));

    assert.equal((await scheduleOf(home)).times, 1);
    await passTime((await scheduleOf(home)).next);
    await until(async () => (await scheduleOf(home)).finalRun !== undefined, "its run");
    await until(() => reports("once").length === 1, "its report");
    await until(async () => {
        await passTime(app.now() + 60_000);

        return (await scheduleOf(home)).finished?.outcome === "done";
    }, "finished");
    const row = (await listRoutines(app, owner(app))).cron[0]!;

    assert.equal(row.finished?.outcome, "done");
    assert.deepEqual(row.upcoming, []);
    await assert.rejects(app.schedules.runNow(home, id, { owner: true }), /run all its times/);
    await assert.rejects(
        editRoutine(app, owner(app), home, id, { title: "x" }),
        /run all its times/,
    );
});

test("moving a routine to another bot keeps its times, skips and runs left; a retry moves it once", async () => {
    const me = owner(app);
    const { home, id } = await newRoutine("mv", "every day 9:00", { times: 3 });
    const first = (await scheduleOf(home)).next;

    await app.schedules.setSkip(home, id, first, true);
    const other = await app.bots.create(me, {
        name: "Other",
        instructions: "Work.",
        kind: "host",
        folder: work,
    });
    const moved = await moveRoutine(app, me, home, id, other.id);
    const again = await moveRoutine(app, me, home, id, other.id);
    const to = moved.sessionId as unknown as ConversationId;

    assert.equal(again.sessionId, moved.sessionId);
    assert.ok(await gone(home), "the old schedule is gone");
    assert.equal(app.sessionMeta(home)?.archived, true);
    assert.equal(app.sessionMeta(to)?.movedFrom?.session, Number(home));
    const copied = await scheduleOf(to);

    assert.deepEqual([copied.next, copied.ownerSkips, copied.times], [first, [first], 3]);
    const rows = (await listRoutines(app, me)).cron;

    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.movedFrom?.sessionId, Number(home));

    // The skipped time passes; the next one runs from the new chat.
    await passTime(first);
    await until(async () => (await scheduleOf(to)).next > first, "the skipped time");
    await passTime((await scheduleOf(to)).next);
    await until(async () => (await scheduleOf(to)).times === 2, "a run from the new chat");
    await until(() => reports("mv").length === 1, "its report");
});

test("run it now: one run in place of its next time; a retry never sends twice", async () => {
    const { home, id } = await newRoutine("early");
    const next = (await scheduleOf(home)).next;

    await app.commands.runSchedule(home, owner(app), id, next);
    const item = await scheduleOf(home);

    assert.deepEqual(item.ownerSkips, [next]);
    assert.equal(item.history?.at(-1)?.replaced, next);
    await assert.rejects(app.commands.runSchedule(home, owner(app), id, next), { status: 409 });
    assert.equal(
        (await scheduleOf(home)).history?.filter((run) => run.replaced === next).length,
        1,
    );

    await passTime(next);
    await until(async () => (await scheduleOf(home)).next > next, "the replaced time to pass");
    assert.equal((await scheduleOf(home)).runs, 0, "the scheduled time did not send");
});

test("only the owner edits a routine, its prompt reaches the next run, and a skip must be one of its times", async () => {
    const { home, id } = await newRoutine("owner");
    const viewer = app.config.addUser("Vic", "viewer").user;

    await assert.rejects(editRoutine(app, viewer, home, id, { title: "x" }), { status: 403 });
    await assert.rejects(app.schedules.setSkip(home, id, 12_345, true), { status: 409 });
    // Someone who cannot see it is not told it exists.
    await assert.rejects(app.commands.runSchedule(home, viewer, id, 12_345), { status: 404 });

    await editRoutine(app, owner(app), home, id, {
        text: "Report changed.",
        title: "New name",
        budget: { unit: "cost", limit: 2 },
    });
    const meta = (await app.harness.snapshot(SessionsDoc, context))!.items[String(home)]!;

    assert.equal(meta.title, "New name");
    assert.equal(meta.budget, 2);
    assert.match((await scheduleOf(home)).content, /\[scheduled\] Report changed\.$/);
    await editRoutine(app, owner(app), home, id, { budget: null });
    assert.equal(app.sessionMeta(home)?.budget, undefined);

    // A skip of a time the new repeat still has stays; one it lost goes.
    // Daily from Thursday: Thursday stays a weekday, Saturday does not.
    const [thursday, , saturday] = (await listRoutines(app, owner(app))).cron[0]!.upcoming;

    await app.schedules.setSkip(home, id, thursday!, true);
    await app.schedules.setSkip(home, id, saturday!, true);
    await editRoutine(app, owner(app), home, id, { when: "every weekday 9:00" });
    assert.deepEqual((await scheduleOf(home)).ownerSkips, [thursday]);
});

test("an interval's skipped time still matches after its runs drifted by seconds; clock times match exactly", () => {
    const base = { id: "a", text: "x", content: "x", zone: "UTC", createdAt: 0, runs: 0 };
    const at = Date.UTC(2026, 11, 10, 10, 20);
    const interval = { ...base, taskId: "t" as never, every: { minutes: 10 }, next: at + 1_500 };
    const clock = { ...base, taskId: "t" as never, every: { at: "10:20" }, next: at + 1_500 };

    assert.equal(dueNow({ ...interval, ownerSkips: [at] }, at + 2_000), false);
    assert.equal(dueNow({ ...clock, ownerSkips: [at] }, at + 2_000), true);
});
