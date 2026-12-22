// A routine's woken bot settles its run quietly (`routine_quiet`): a successful quiet run in Runs, with no push,
// unread mark or chat link, and no state of what was posted; a loud run beside it still notifies.
import {
    cleanUp,
    context,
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
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { chatIsArchived, RunFailureDoc, ScheduleDoc } from "../../../src/server/storage/docs.ts";
import type { PushMessage } from "../../../src/server/triggers/push.ts";
import { createRoutine, listRoutines } from "../../../src/server/triggers/routines.ts";

quickTimers({ "triggers/alerts.ts": [3000] });

let mode: "quiet" | "loud" | "fail" | "follow" = "quiet";
let followed: ConversationId;
/** The tools each model request offered. */
const offered: string[][] = [];
const model = scriptedModel(async (request) => {
    const { role } = lastText(request as never);

    const { messages } = request as { messages: { toolsAdded?: { name: string }[] }[] };

    offered.push(messages.flatMap((message) => message.toolsAdded?.map((t) => t.name) ?? []));

    // "fail": the model gives up after routine_quiet, so the run is not quiet.
    if (role === "toolResult") {
        return mode === "fail"
            ? fauxAssistantMessage([], { stopReason: "error", errorMessage: "Provider down" })
            : fauxAssistantMessage([]);
    }

    // The owner writes while the quiet run is finishing: Pi starts their turn as the run ends.
    const follow = mode === "follow";

    if (follow) {
        mode = "loud";
        followed = busyRun();
        await app.commands.submit(followed, owner(app), { text: "And?", requestId: "follow" });
    }

    return follow || mode !== "loud"
        ? fauxAssistantMessage([fauxToolCall("routine_quiet", { reason: "Inbox empty" })], {
              stopReason: "toolUse",
          })
        : fauxAssistantMessage([fauxText("Two new mails.")]);
});

/** The routine run chat whose turn is going now. */
const busyRun = () =>
    Object.keys(app.sessionCatalogue())
        .map((key) => Number(key) as unknown as ConversationId)
        .find((key) => app.sessionMeta(key)?.routineRun && app.isBusy(key))!;

let app: Awaited<ReturnType<typeof openApp>>;
let dataDir: string;
let offset = 0;
const sent: PushMessage[] = [];

async function open() {
    app = await openApp(model, dataDir, () => Date.now() + offset);
    app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };

    app.pushStore!.notify = async (_userId: string, message: PushMessage) => {
        sent.push(message);

        return 1;
    };

    app.pushStore!.subscriptions = (() => [{}]) as never;
}

beforeEach(async () => {
    mode = "quiet";
    offset = 0;
    sent.length = 0;
    offered.length = 0;
    dataDir = mkdtempSync(join(root, "routine-quiet-"));
    await open();
});
afterEach(() => app?.close());
after(cleanUp);

async function restart() {
    await app.close();
    await open();
}

async function newRoutine(attemptId: string, extra: Record<string, unknown> = {}) {
    const me = owner(app);
    const bot = await app.bots.create(me, { name: `Bot ${attemptId}`, kind: "host", folder: work });
    const created = await createRoutine(app, me, {
        attemptId,
        bot: bot.id,
        title: `Routine ${attemptId}`,
        text: "Check the inbox.",
        when: "every day 9:00",
        zone: "Europe/Madrid",
        ...extra,
    });

    return { home: created.sessionId as unknown as ConversationId, id: created.schedule.id };
}

/** Run it now (or at its next due time, through its gate) and wait for its outcome in Runs and any push timer. */
async function runOnce(home: ConversationId, id: string, count: number, due = false) {
    if (due) {
        offset += 61 * 60_000;
        app.harness.resume();
    } else {
        await app.schedules.runNow(home, id, { owner: true });
    }

    await until(async () => {
        const runs = (await app.commands.scheduleRuns(home, owner(app)))[id] ?? [];

        return runs.length === count && runs[0]!.status !== "running";
    }, `run ${count} settled`);
    await new Promise((resolve) => setTimeout(resolve, 200));

    return (await app.commands.scheduleRuns(home, owner(app)))[id]![0]!;
}

test("a quiet run is a successful run with no push, unread mark or chat link, also after a restart", async () => {
    const { home, id } = await newRoutine("quiet-fresh");
    const quiet = await runOnce(home, id, 1);
    const quietChat = (await app.harness.snapshot(ScheduleDoc, home, context))!.items[id]!
        .history![0]!.chat as unknown as ConversationId;

    assert.ok(offered[0]!.includes("routine_quiet"), "offered in the run");
    assert.deepEqual(
        [quiet.status, quiet.quiet, quiet.chat],
        ["done", { reason: "Inbox empty" }, undefined],
    );
    await until(() => chatIsArchived(app.sessionMeta(quietChat)), "empty run chat archived");
    assert.equal(app.endedAt(quietChat), undefined, "no unread mark");
    assert.ok(app.isEmptyRoutineHome(home), "its home stays an empty container");
    offset += 61_000;
    app.harness.resume();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(sent.length, 0, "no push");

    // Positive control: a run with something to say still notifies and links its chat.
    mode = "loud";
    const loud = await runOnce(home, id, 2);

    assert.deepEqual([loud.status, loud.quiet], ["done", undefined]);
    assert.ok(loud.chat !== undefined && loud.chat !== Number(quietChat));
    offset += 61_000;
    app.harness.resume();
    await until(() => sent.length === 1, "loud push");
    assert.match(sent[0]!.body, /Two new mails\./);
    assert.ok(app.endedAt(loud.chat as unknown as ConversationId) !== undefined);

    await restart();
    const [loudAgain, quietAgain] = (await app.commands.scheduleRuns(home, owner(app)))[id]!;

    assert.deepEqual(quietAgain, quiet);
    assert.equal(loudAgain!.chat, loud.chat);
    assert.equal(app.endedAt(quietChat), undefined);
    assert.ok(app.isEmptyRoutineHome(home));

    // An ordinary chat with the same bot is not offered it.
    const anchor = app.sessionMeta(quietChat)!.profileSession!.anchor as unknown as ConversationId;

    offered.length = 0;
    await say(app, anchor, "Hello.");
    assert.ok(offered.length > 0 && !offered.some((tools) => tools.includes("routine_quiet")));

    // The owner's follow-up queued behind a quiet run is theirs: pushed, unread, its chat kept.
    mode = "follow";
    sent.length = 0;
    assert.deepEqual((await runOnce(home, id, 3)).quiet, { reason: "Inbox empty" });
    await until(() => sent.some(({ url }) => url === `/s/${followed}`), "the owner's reply pushed");
    assert.ok(app.endedAt(followed) !== undefined, "unread");
    assert.equal(chatIsArchived(app.sessionMeta(followed)), false);
    const { cron } = await listRoutines(app, owner(app));
    const ids = cron.find((r) => r.sessionId === Number(home))?.runChats?.map((c) => c.sessionId);

    assert.deepEqual(
        ids,
        [Number(followed), loud.chat],
        "the quiet run's empty chat is not listed",
    );
});

test("in its own chat: quiet keeps the gate's posted state, clears a failure durably, a loud run advances", async () => {
    const gates = join(dataDir, "gates");

    mkdirSync(gates, { recursive: true, mode: 0o700 });
    chmodSync(dataDir, 0o700);
    writeFileSync(
        join(gates, "count"),
        `#!/usr/bin/env node
const { state } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
process.stdout.write(JSON.stringify({ wake: true, context: "look", state: { n: (state?.n ?? 0) + 1 } }));`,
        { mode: 0o700 },
    );
    const { home, id } = await newRoutine("quiet-own", {
        runIn: null,
        gate: "count",
        when: "every 1h",
    });
    const gateState = async () =>
        (await app.harness.snapshot(ScheduleDoc, home, context))!.items[id]!.gateState;

    mode = "fail";
    const failed = await runOnce(home, id, 1, true);

    assert.deepEqual([failed.status, failed.quiet], ["failed", undefined]);
    await until(
        async () => (await app.harness.snapshot(RunFailureDoc, home, context))?.text !== undefined,
        "failure kept",
    );
    await restart();
    assert.ok(app.sessions(owner(app)).find((row) => row.id === Number(home))?.failure);

    mode = "quiet";
    const quiet = await runOnce(home, id, 2, true);

    assert.equal(quiet.status, "done");
    assert.deepEqual(quiet.quiet, { reason: "Inbox empty" });
    assert.equal(quiet.chat, undefined);
    assert.equal(await gateState(), undefined, "a quiet run posts nothing, so no state advances");
    await until(
        async () => (await app.harness.snapshot(RunFailureDoc, home, context))?.text === undefined,
        "failure cleared",
    );
    await restart();
    assert.equal(
        app.sessions(owner(app)).find((row) => row.id === Number(home))?.failure,
        undefined,
    );
    assert.equal(chatIsArchived(app.sessionMeta(home)), false, "its own chat stays");
    assert.deepEqual(
        sent.map((message) => message.title),
        ["Routine failed · Routine quiet-own"],
    );

    mode = "loud";
    await runOnce(home, id, 3, true);
    await until(async () => (await gateState())?.n === 1, "loud run promotes its state");
});
