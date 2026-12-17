import type { ConversationId } from "@earendil-works/pi-durable";
import type { NadiApp } from "../app.ts";
import type { User } from "../runtime/config.ts";
import { HttpError } from "../runtime/errors.ts";
import { nextRepeat, parseCron, type Repeat } from "../runtime/when.ts";
import type { Schedule, ScheduleRun } from "../storage/docs.ts";
import { routineSchedules, type CronRoutineRow } from "./routines.ts";
import { skippedAs } from "./schedule-timing.ts";

type Window = { from: number; to: number };

function frequent(every?: Repeat) {
    if (!every || "at" in every) {
        return false;
    }

    if ("minutes" in every) {
        return every.minutes <= 60;
    }

    const { minutes, hours } = parseCron(every.cron);

    return minutes.length > 1 || hours.length === 24;
}

function details(row: CronRoutineRow, paused: boolean) {
    const { sessionId, scheduleId, title, botId, botName } = row;
    const { repeat, script, capReached, program } = row;

    return {
        sessionId,
        scheduleId,
        title,
        botId,
        botName,
        repeat,
        script,
        paused,
        capReached,
        held: row.held || program?.held,
        kind: row.routine ? "routine" : "schedule",
        canRun:
            !!row.routine &&
            !row.ended &&
            !row.finished &&
            row.times !== 0 &&
            !program?.pending &&
            !program?.held &&
            !(program && paused),
    };
}

type Event = ReturnType<typeof details> & {
    id: string;
    at: number;
    isPast: boolean;
    runSessionId?: number;
    outcome?: string;
    skipped?: boolean;
    ranEarly?: boolean;
};

function* future(schedule: Schedule, window: Window, now: number) {
    let left = schedule.times ?? Infinity;
    let at = schedule.next;
    const replaced = new Set(schedule.history?.map((run) => run.replaced));

    // Bound even the walk to a distant window, not just emitted ticks.
    for (let i = 0; i < 4096 && at <= window.to && left > 0; i++) {
        const skip = skippedAs(schedule, at);

        if (at >= window.from && at >= now) {
            yield {
                at,
                skipped: skip !== undefined,
                ranEarly: skip !== undefined && replaced.has(skip),
            };
        }

        if (!schedule.every) {
            break;
        }

        if (skip === undefined) {
            left--;
        }

        at = nextRepeat(schedule.every, at, schedule.zone);
    }
}

async function retained(
    app: NadiApp,
    row: CronRoutineRow,
    schedule: Schedule,
    { from, to }: Window,
) {
    const history = schedule.history?.slice(-10).filter((run) => run.at >= from && run.at <= to);

    if (!history?.length) {
        return [];
    }

    const runs = (await app.schedules.outcomes(row.sessionId as ConversationId))[row.scheduleId];

    return history.map((run) => {
        const outcome = runs?.find((item) => item.requestId === run.requestId);

        return {
            ...past(run, row, outcome?.status, outcome?.quiet !== undefined),
            id: `${row.sessionId}:${row.scheduleId}:${run.requestId}`,
        };
    });
}

/** `quiet`: its outcome settled quietly and cleanly (`Schedules` outcomes), so no chat to open, like a silent one. */
function past(run: ScheduleRun, row: CronRoutineRow, status?: string, quiet?: boolean) {
    const delivery = run.program?.delivery ?? run.scriptOutcome;
    const noChat = delivery === "silent" || delivery === "failed" || quiet;

    return {
        at: run.at,
        isPast: true,
        ranEarly: run.replaced !== undefined,
        outcome: delivery === "admitted" ? (status ?? delivery) : (delivery ?? status ?? "sent"),
        runSessionId: quiet ? undefined : (run.chat ?? (noChat ? undefined : row.sessionId)),
    };
}

function validate(window: Window) {
    const { from, to } = window;

    if (
        !Number.isSafeInteger(from) ||
        !Number.isSafeInteger(to) ||
        from >= to ||
        to - from > 62 * 86_400_000
    ) {
        throw new HttpError(400, "Expected a calendar window of at most 62 days.");
    }
}

export async function listRoutineCalendar(app: NadiApp, user: User, window: Window) {
    validate(window);
    const events: Event[] = [];
    const highFrequency = [];

    for await (const { row, schedule } of routineSchedules(app, user)) {
        if (schedule.program?.trigger) {
            continue;
        }

        const base = details(row, !!schedule.paused);
        const id = `${row.sessionId}:${row.scheduleId}`;
        const over = !!(row.ended || row.finished || row.times === 0);

        if (!over && schedule.next && frequent(schedule.every)) {
            highFrequency.push({ ...base, id, next: row.next, cadence: row.repeat });
            continue;
        }

        for (const run of await retained(app, row, schedule, window)) {
            events.push({ ...base, ...run });
        }

        if (over || !schedule.next || (row.capReached && !schedule.every)) {
            continue;
        }

        for (const tick of future(schedule, window, app.now())) {
            events.push({ ...base, ...tick, id: `${id}:${tick.at}`, isPast: false });
        }
    }

    return { ...window, events: events.sort((a, b) => a.at - b.at), highFrequency };
}
