/**
 * Owner-only API routes for B1-pilot routines and Host gate scripts:
 * - `GET /api/gates` — list gate scripts in `<dataDir>/gates`
 * - `GET /api/routines` — Cron routines + Hooks summary for the sidebar Routines section
 * - `GET /api/routines/:home[/:scheduleId]` — that one routine, as its row in the list
 * - `POST /api/routines` — create a repeating routine in its own session (idempotent by `attemptId`)
 * - `PUT /api/hooks/:id/gate` — attach, change or detach a gate on an unsigned owner webhook
 * - `PUT /api/c/:id/schedules/:scheduleId/gate` — attach, change or detach a gate on a repeating schedule
 * - `PUT /api/c/:id/schedules/:scheduleId/run-in` — the chat a routine runs in (`runIn`, null for its own)
 * - `PATCH /api/c/:id/schedules/:scheduleId` — a routine's time, prompt, name and spend cap, saved together
 * - `POST /api/c/:id/schedules/:scheduleId/pause` — `{ paused }`
 * - `POST /api/c/:id/schedules/:scheduleId/skip` — `{ at, skip }`: one of its next times
 * - `POST /api/c/:id/schedules/:scheduleId/run-early` — `{ at }`: run now instead of that next time
 * - `POST /api/c/:id/schedules/:scheduleId/move` — `{ bot }`: the routine moves to that bot's new routine chat
 */
import type { ConversationId } from "@earendil-works/pi-durable";
import type { NadiApp } from "../app.ts";
import { HttpError } from "../runtime/errors.ts";
import type { Schedule } from "../storage/docs.ts";
import { listRoutineCalendar } from "../triggers/routine-calendar.ts";
import { listGates } from "../access/gates.ts";
import { retainedRoutineModel, saveRoutineModel } from "../triggers/routine-model.ts";
import { testInputs } from "../triggers/program-test.ts";
import { MAX_PROGRAM_DECISION_BYTES } from "../triggers/routine-program.ts";
import {
    type CronRoutineRow,
    createRoutine,
    editRoutine,
    listRoutines,
    moveRoutine,
    ownerScheduleView,
    readRoutine,
} from "../triggers/routines.ts";
import { type ApiRequest, json, readJson } from "./io.ts";

function requireUnscopedOwner({ app, user }: ApiRequest, message: string): void {
    const current = app.config.userById(user.id);

    if (
        user.role !== "owner" ||
        user.sessions !== undefined ||
        current?.role !== "owner" ||
        current.sessions !== undefined
    ) {
        throw new HttpError(403, message);
    }
}

function parseGateBody(body: { gate?: unknown }): string | null {
    if (body.gate === null || body.gate === "") {
        return null;
    }

    if (typeof body.gate === "string") {
        return body.gate;
    }

    throw new HttpError(400, "gate must be a gate name string or null.");
}

export async function gateApiRoutes(route: ApiRequest, parts: string[], method: string) {
    requireUnscopedOwner(route, "Only the owner can see or manage gates.");

    if (method === "GET" && parts[1] === undefined) {
        return json(route.response, 200, listGates(route.app.schedules.gateCheckOptions()));
    }

    throw new HttpError(404, "Unknown API route");
}

/** What the routine's page and list show of its model, or of what its program may read. */
async function addOwnerFields(app: NadiApp, row: CronRoutineRow, schedule: Schedule) {
    row.modelChoice = schedule.modelChoice;

    if (!row.program) {
        row.retainedModel = await retainedRoutineModel(
            app,
            row.sessionId as ConversationId,
            schedule,
        );

        return;
    }

    const input = await testInputs(app, schedule).catch(() => undefined);

    const fields = input?.grant.reads.map((r) =>
        "path" in r ? "Read · " + r.path : `${r.server} · ${r.operation} ${JSON.stringify(r.args)}`,
    );

    if (input?.grant.classify) {
        fields?.push('Classifier fixture (only for ambiguity), e.g. {"priority": 0.9}');
    }

    row.program.fields = fields;
}

export async function routineApiRoutes(route: ApiRequest, parts: string[], method: string) {
    requireUnscopedOwner(route, "Only the owner can manage routines.");

    if (method === "GET" && parts[1] === "calendar" && parts.length === 2) {
        const stamp = (name: string) => {
            const values = route.url.searchParams.getAll(name);

            return values.length === 1 && /^-?\d+$/.test(values[0]!) ? Number(values[0]) : NaN;
        };

        const result = await listRoutineCalendar(route.app, route.user, {
            from: stamp("from"),
            to: stamp("to"),
        });

        return json(route.response, 200, result);
    }

    if (method === "GET" && /^\d+$/.test(parts[1] ?? "") && parts.length <= 3) {
        const row = await readRoutine(
            route.app,
            route.user,
            { home: Number(parts[1]) as unknown as ConversationId, scheduleId: parts[2] },
            (row, schedule) => addOwnerFields(route.app, row, schedule),
        );

        return json(route.response, 200, row);
    }

    if (parts[1] !== undefined) {
        throw new HttpError(404, "Unknown API route");
    }

    if (method === "GET") {
        const list = await listRoutines(route.app, route.user, (row, schedule) =>
            addOwnerFields(route.app, row, schedule),
        );

        return json(route.response, 200, list);
    }

    if (method === "POST") {
        const body = await readJson<Record<string, unknown>>(route.request);

        const created = await createRoutine(route.app, route.user, body, { ownerChose: true });

        return json(route.response, 200, created);
    }

    throw new HttpError(404, "Unknown API route");
}

export async function setHookGateRoute(route: ApiRequest, hookId: string) {
    requireUnscopedOwner(route, "Only the owner can manage webhook gates.");
    const body = await readJson<{ gate?: unknown }>(route.request);
    const gate = parseGateBody(body);

    return json(route.response, 200, await route.app.hooks.setGate(route.user, hookId, gate));
}

export async function setScheduleGateRoute(
    route: ApiRequest,
    conversationId: ConversationId,
    scheduleId: string,
) {
    requireUnscopedOwner(route, "Only the owner can manage schedule gates.");
    route.app.requireSee(route.user, conversationId);
    const body = await readJson<{ gate?: unknown }>(route.request);
    const gate = parseGateBody(body);
    const updated = await route.app.schedules.setGate(conversationId, scheduleId, gate);

    return json(route.response, 200, ownerScheduleView(updated));
}

export async function setScheduleRunInRoute(
    route: ApiRequest,
    conversationId: ConversationId,
    scheduleId: string,
) {
    requireUnscopedOwner(route, "Only the owner can manage routines.");
    route.app.requireSee(route.user, conversationId);
    const body = await readJson<{ runIn?: unknown; perRun?: unknown }>(route.request);

    if (body.perRun === true) {
        const switched = await route.app.schedules.configureRun(conversationId, scheduleId);

        return json(route.response, 200, ownerScheduleView(switched));
    }

    const updated = await route.app.schedules.setRunIn(conversationId, scheduleId, body.runIn, {
        ownerChose: true,
    });

    return json(route.response, 200, ownerScheduleView(updated));
}

/** Owner, on a routine's own schedule only: a schedule of a plain chat is not changed from a routine page. */
function requireRoutine(route: ApiRequest, conversationId: ConversationId, scheduleId: string) {
    requireUnscopedOwner(route, "Only the owner can manage routines.");
    route.app.requireSee(route.user, conversationId);

    if (route.app.sessionMeta(conversationId)?.routine !== scheduleId) {
        throw new HttpError(404, "No such routine");
    }
}

export async function recoverRoutineRoute(route: ApiRequest, home: ConversationId, id: string) {
    const body = await readJson<{ requestId?: unknown; mode?: unknown }>(route.request, 1024);

    requireRoutine(route, home, id);
    await route.app.schedules.resolveActions(home, id, body?.requestId, body?.mode);

    return json(route.response, 200, { ok: true });
}

export async function testRoutineRoute(route: ApiRequest, home: ConversationId, id: string) {
    requireRoutine(route, home, id);
    // Simulated responses and payload, each checked against its own limit (`program-test.ts`), within 2 MiB.
    const body = await readJson<Record<string, unknown>>(
        route.request,
        2 * MAX_PROGRAM_DECISION_BYTES,
    );
    const result = await route.app.testProgram(home, id, body);

    requireRoutine(route, home, id);
    // What the program keeps stays on the server: the preview shows its decision.
    const { state: _, quietState: _quiet, ...view } = result;

    return json(route.response, 200, view);
}

function timeOf(value: unknown): number {
    if (typeof value !== "number" || !Number.isSafeInteger(value)) {
        throw new HttpError(400, "at must be one of the routine's next times, in milliseconds.");
    }

    return value;
}

export async function editRoutineRoute(
    route: ApiRequest,
    conversationId: ConversationId,
    scheduleId: string,
) {
    requireRoutine(route, conversationId, scheduleId);
    const body = await readJson<Record<string, unknown>>(route.request);
    const saved = Object.hasOwn(body, "modelChoice")
        ? ownerScheduleView(await saveRoutineModel(route.app, conversationId, scheduleId, body))
        : await editRoutine(route.app, route.user, conversationId, scheduleId, body);

    return json(route.response, 200, saved);
}

export async function moveRoutineRoute(
    route: ApiRequest,
    conversationId: ConversationId,
    scheduleId: string,
) {
    requireRoutine(route, conversationId, scheduleId);
    const body = await readJson<{ bot?: unknown }>(route.request);
    const moved = await moveRoutine(route.app, route.user, conversationId, scheduleId, body.bot);

    return json(route.response, 200, moved);
}

export async function routineTimeRoute(
    route: ApiRequest,
    conversationId: ConversationId,
    scheduleId: string,
    action: "pause" | "skip" | "run-early",
) {
    requireRoutine(route, conversationId, scheduleId);
    const { app, user } = route;
    const body = await readJson<{ paused?: unknown; at?: unknown; skip?: unknown }>(route.request);

    if (action === "pause") {
        if (typeof body.paused !== "boolean") {
            throw new HttpError(400, "paused must be true or false.");
        }

        await app.schedules.setPaused(conversationId, scheduleId, body.paused);
    } else if (action === "skip") {
        await app.schedules.setSkip(
            conversationId,
            scheduleId,
            timeOf(body.at),
            body.skip !== false,
        );
    } else {
        const ran = await app.commands.runSchedule(
            conversationId,
            user,
            scheduleId,
            timeOf(body.at),
            route.request.headers["idempotency-key"],
        );

        return json(route.response, 200, { ok: true, ...(ran === undefined ? {} : { ran }) });
    }

    return json(route.response, 200, { ok: true });
}
