import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { createHandler } from "../../../src/server/http.ts";
import {
    ScheduleDoc,
    SessionsDoc,
    type Schedule,
    type SessionMeta,
} from "../../../src/server/storage/docs.ts";
import { listRoutineCalendar } from "../../../src/server/triggers/routine-calendar.ts";
import {
    createRoutine,
    listRoutines,
    type CronRoutineRow,
} from "../../../src/server/triggers/routines.ts";
import {
    type App,
    cleanUp,
    context,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    work,
} from "../../helpers.ts";

let app: App;
let anchor: ConversationId;
const day = 86_400_000;
const next = Date.UTC(2035, 2, 10, 14);
const from = next - day;
const to = next + 4 * day;
const calendar = () => listRoutineCalendar(app, owner(app), { from, to });

const planner = async (on: App) =>
    (
        await on.bots.create(owner(on), {
            name: "Planner",
            instructions: "Plan",
            kind: "host",
            folder: work,
        })
    ).id;

/** GET under `/api/routines`, as the owner unless told. */
async function serveRoutines(t: TestContext) {
    const listen = { host: "127.0.0.1", port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));

    server.listen(0, listen.host);
    t.after(() => {
        server.close();
    });
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;

    return (path: string, token = app.config.ownerToken) =>
        fetch(`http://${listen.host}:${port}/api/routines${path}`, {
            headers: { authorization: `Bearer ${token}`, "X-Nadi": "1", connection: "close" },
        });
}

before(async () => {
    app = await openApp(scriptedModel());
    await newSession(app);
    anchor = await planner(app);
});
after(async () => {
    await app?.close();
    cleanUp();
});

async function fixture(title: string, patch: Partial<Schedule>, on = app, bot = anchor) {
    const { sessionId, schedule } = await createRoutine(on, owner(on), {
        title,
        attemptId: `calendar-${title}`,
        bot,
        when: "every day 08:00",
        zone: "America/Chicago",
        text: "Read calendar",
    });

    await on.harness.commit(async (tx) => {
        Object.assign(
            (await tx.doc(ScheduleDoc, sessionId as ConversationId)).items[schedule.id]!,
            { next },
            patch,
        );
    }, context);

    return sessionId;
}

test("calendar GET requires an unscoped owner and a bounded integer range", async (t) => {
    const serve = await serveRoutines(t);
    const get = (query: string, token?: string) => serve(`/calendar?${query}`, token);
    const valid = `from=0&to=${62 * day}`;
    const response = await get(valid);

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
        from: 0,
        to: 62 * day,
        events: [],
        highFrequency: [],
    });

    for (const user of [
        app.config.addUser("Viewer", "viewer"),
        app.config.addUser("Scoped", "owner", [String(anchor)]),
    ]) {
        assert.equal((await get(valid, user.token)).status, 403);
    }

    for (const query of [
        "to=2",
        "from=&to=1",
        "from=1.5&to=2",
        "from=0&to=2e3",
        "from=1&to=1",
        "from=5&to=1",
        "from=0&to=9007199254740992",
        `from=0&to=${62 * day + 1}`,
    ]) {
        assert.equal((await get(query)).status, 400, query);
    }
});

test("cron stays on local time across DST; skips and early replacements don't spend remaining sends", async () => {
    const early = next + day - 3600000;
    const home = await fixture("Chicago", {
        every: { cron: "0 8 * * *" },
        times: 2,
        ownerSkips: [next, early],
        history: [{ at: from, requestId: "early", replaced: early, chat: 42 }],
    });
    const rows = (await calendar()).events.filter((e) => e.sessionId === home);

    assert.deepEqual(
        rows.map((e) => e.at),
        [from, next, early, early + day, early + 2 * day],
    );
    assert.equal(rows[1]?.skipped, true);
    assert.equal(rows[1]?.ranEarly, false);
    assert.equal(rows[2]?.ranEarly, true);
    assert.equal(rows[0]?.runSessionId, 42);
    assert.equal(
        (await listRoutines(app, owner(app))).cron.find((r) => r.sessionId === home)?.lastRunAt,
        from,
    );
});

test("ended, finished and finalizing retain history but no future; silent checks have no target", async () => {
    for (const patch of [
        { times: 0 },
        { finished: { at: from, outcome: "done" } },
        { ended: { at: from, outcome: "silent" } },
    ] as const) {
        const home = await fixture(Object.keys(patch)[0]!, {
            ...patch,
            history: [
                { at: from, requestId: "note", scriptOutcome: "delivered", chat: 73 },
                { at: from + 1, requestId: "quiet", scriptOutcome: "silent" },
            ],
        });
        const rows = (await calendar()).events.filter((e) => e.sessionId === home);

        assert.deepEqual(
            rows.map((r) => [r.isPast, r.outcome, r.runSessionId]),
            [
                [true, "delivered", 73],
                [true, "silent", undefined],
            ],
        );
    }
});

test("hourly and faster go to strip, signal programs stay out, 90 minutes and chat schedules stay timed", async () => {
    const hourly = await fixture("Hourly", { every: { minutes: 60 }, paused: { at: from } });
    const fast = await fixture("Frequent", { every: { cron: "*/30 * * * *" } });
    const normal = await fixture("Normal", { every: { minutes: 90 } });
    const signal = await fixture("Signal", {
        next: 0,
        program: {
            id: "h",
            anchor: Number(anchor),
            version: "1",
            revision: 1,
            sourceHash: "hash",
            grantHash: "grant",
            trigger: "webhook",
        },
    });
    const chat = await newSession(app);
    const item = await app.commands.schedule(chat, owner(app), {
        when: "every day 9:00 read news",
    });

    await app.harness.commit(async (tx) => {
        const entry = (await tx.doc(ScheduleDoc, chat)).items[item.id]!;

        entry.next = next;
        entry.history = [{ at: from, requestId: "chat" }];
    }, context);
    const twiceDaily = await fixture("Twice", { every: { cron: "0 9,10 * * *" }, next });
    const runInTarget = await newSession(app);
    const runInRoutine = await fixture("Target", {
        every: { at: "09:00" },
        next,
        runIn: { kind: "chat", chat: Number(runInTarget), shared: true },
        history: [{ at: from, requestId: "r-in", chat: Number(runInTarget) }],
    });
    const { events, highFrequency } = await calendar();

    assert.deepEqual(
        highFrequency.map((r) => r.sessionId),
        [hourly, fast],
    );
    assert.equal(highFrequency[0]?.paused, true);
    assert.ok(!events.some((r) => [hourly, fast, signal].includes(r.sessionId)));
    assert.ok(events.some((r) => r.sessionId === twiceDaily && !r.isPast));
    assert.equal(
        events.find((r) => r.sessionId === runInRoutine && r.isPast)?.runSessionId,
        Number(runInTarget),
    );
    assert.equal(events.filter((r) => r.sessionId === normal).length, 65);
    const scheduled = events.filter((r) => r.kind === "schedule" && r.sessionId === Number(chat));

    assert.equal(scheduled[0]?.runSessionId, Number(chat));
    assert.equal(scheduled[1]?.at, next);
    assert.equal((await listRoutines(app, owner(app))).schedules[0]?.lastRunAt, from);
});

test("one routine's GET is its row in the list, for the unscoped owner only", async (t) => {
    const home = await fixture("Detail", {});
    const other = await fixture("Other", {});
    const serve = await serveRoutines(t);

    await app.harness.commit(async (tx) => {
        const { items } = await tx.doc(SessionsDoc);
        const schedule = items[String(home)]!.routine!;

        // Seven runs of it, the last never admitted; one of another routine.
        for (let n = 1; n <= 8; n++) {
            const { routine: _, ...meta } = items[String(n === 8 ? other : home)]!;

            items[String(900_000 + n)] = {
                ...meta,
                title: `Run ${n}`,
                createdAt: n,
                routineRun: {
                    home: Number(n === 8 ? other : home),
                    schedule: n === 8 ? items[String(other)]!.routine! : schedule,
                    ...(n === 7 ? {} : { admitted: true }),
                },
            } as SessionMeta;
        }
    }, context);

    const { cron } = (await (await serve("")).json()) as { cron: CronRoutineRow[] };
    const row = cron.find((each) => each.sessionId === Number(home))!;

    assert.deepEqual(
        row.runChats?.map(({ title }) => title),
        ["Run 6", "Run 5", "Run 4", "Run 3", "Run 2"],
    );
    assert.deepEqual(await (await serve(`/${home}/${row.scheduleId}`)).json(), row);
    // Opened from its link, the page knows only the session.
    assert.deepEqual(await (await serve(`/${home}`)).json(), row);

    for (const path of [
        `/${home}/nope`,
        `/${other}/${row.scheduleId}`,
        `/${anchor}`,
        "/999999",
        `/${home}/${row.scheduleId}/more`,
    ]) {
        assert.equal((await serve(path)).status, 404, path);
    }

    for (const user of [
        app.config.addUser("Detail viewer", "viewer"),
        app.config.addUser("Detail scoped", "owner", [String(home)]),
    ]) {
        assert.equal((await serve(`/${home}/${row.scheduleId}`, user.token)).status, 403);
    }
});

test("the list reads only sessions with schedules, through add, removal and a restart", async (t) => {
    const directory = join(root, "routine-homes");
    let own = await openApp(scriptedModel(), directory);

    t.after(() => own.close());
    const plain = await newSession(own);
    const bot = await planner(own);

    const reads = async () => {
        const spy = t.mock.method(own.harness, "snapshot");
        const { cron, schedules } = await listRoutines(own, owner(own));
        const homes = spy.mock.calls
            .filter((call) => (call.arguments[0] as unknown) === ScheduleDoc)
            .map((call) => Number(call.arguments[1]));

        spy.mock.restore();

        return { homes, listed: [...cron, ...schedules].map((row) => row.sessionId) };
    };

    const only = (...ids: number[]) => ({ homes: ids, listed: ids });

    const restart = async () => {
        await own.close();
        own = await openApp(scriptedModel(), directory);
    };

    assert.deepEqual(await reads(), only());
    const home = (await fixture("Kept", {}, own, bot)) as ConversationId;

    assert.deepEqual(await reads(), only(Number(home)));
    const reminder = await own.schedules.add(plain, {
        when: "every day 09:00",
        text: "Hello",
        zone: "UTC",
    });

    assert.deepEqual((await reads()).homes, [plain, home].map(Number));
    await restart();
    assert.deepEqual((await reads()).homes, [plain, home].map(Number));
    await own.schedules.cancel(plain, reminder.id);
    assert.deepEqual(await reads(), only(Number(home)));
    await own.schedules.cancel(home, own.sessionMeta(home)!.routine!);
    assert.deepEqual(await reads(), only());
    await restart();
    assert.deepEqual(await reads(), only());
});
