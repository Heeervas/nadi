/**
 * Scheduled messages: tell Pi to message itself at a time or on a repeat ("remind me in an hour", "every weekday at
 * 8:00 check the deploys"). They go out even while nobody is connected, and a repeating one stops when cancelled.
 * Also registers the owner-turn `gate` and `routine` tools.
 */

import { StringEnum } from "@earendil-works/pi-ai";
import {
    type ConversationId,
    defineExtension,
    defineTool,
    section,
} from "@earendil-works/pi-durable";
import type { Schedule } from "../storage/docs.ts";
import { bool, num, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import { blankAsUndefined, preserveEmpty } from "../runtime/optional-args.ts";
import type { GateEvent, GateState } from "../access/gates.ts";
import { hasExposedTool, toolSection, type NadiHost } from "../extension-runtime/host.ts";
import { ROUTINE_QUIET_TOOL } from "../triggers/program-access.ts";
import { snippet } from "../sessions/records/projection.ts";
import { STILL_QUEUED } from "../triggers/schedule-skip.ts";
import { SCHEDULED_PREFIX, SCHEDULES_EXTENSION } from "../triggers/schedules.ts";
import { describeMoment, describeRepeat, WHEN_HELP } from "../runtime/when.ts";

const GUIDE = `Messages that start with "${SCHEDULED_PREFIX.trim()}" were set up earlier, by a person or by you with the schedule tool, and arrive at their time. Nobody may be watching when one arrives: do the work, then end with a short summary that stands on its own. Each one is a single scheduled run: do its work now, and do not schedule it again.`;

const QUIET_GUIDE = `A routine run that finds nothing the owner needs to hear: call ${ROUTINE_QUIET_TOOL} with a short reason instead of a summary, then stop. Runs records it as a quiet run; no notification, unread mark or chat goes out. Never call it when something needs the owner.`;

const reply = (text: string) => ({ output: [{ type: "text" as const, text }] });

const turnOf = (api: { conversationId: never; taskId: never; callId: string }) => ({
    conversationId: api.conversationId,
    taskId: api.taskId,
    callId: api.callId,
});

function scheduleTime(item: Schedule): string {
    if (item.program?.trigger) {
        return "webhook";
    }

    if (item.ended !== undefined) {
        return `already ran ${describeMoment(item.ended.at, item.zone)}: ${item.ended.outcome}`;
    }

    const next = describeMoment(item.next, item.zone);

    return item.every === undefined ? next : `${describeRepeat(item.every)}, next ${next}`;
}

const scheduleLine = (item: Schedule) =>
    `${item.id}: ${scheduleTime(item)}${(item.skipped ?? 0) > 0 ? `, skipped ${String(item.skipped)}× (last ${describeMoment(item.skippedAt ?? item.next, item.zone)}): ${item.skipReason ?? STILL_QUEUED}` : ""} · ${item.text}`;

async function listSchedules(host: NadiHost, conversationId: ConversationId) {
    const items = await host.schedules.list(conversationId);

    if (items.length === 0) {
        return reply("Nothing is scheduled.");
    }

    // This extension can reload before the server providing these methods restarts.
    if (
        typeof host.schedules.outcomes !== "function" ||
        typeof host.schedules.quotaHold !== "function"
    ) {
        return reply(items.map(scheduleLine).join("\n"));
    }

    const outcomes = await host.schedules.outcomes(conversationId);
    const lines = await Promise.all(
        items.map(async (item) => {
            const last = outcomes[item.id]?.[0];

            if (last?.status !== "failed") {
                return scheduleLine(item);
            }

            const held = await host.schedules.quotaHold(conversationId, item);
            const why = `last run failed: ${snippet(last.error ?? "", 120)}`;

            if (held === undefined) {
                return `${scheduleLine(item)} (${why})`;
            }

            const provider = held.provider === undefined ? "" : ` (${held.provider})`;

            return `${scheduleLine(item)} (${why}; held until its quota resets${provider}, ${describeMoment(held.until, item.zone)})`;
        }),
    );

    return reply(lines.join("\n"));
}

type Turn = ReturnType<typeof turnOf>;
type RoutineArgs = {
    bot?: string;
    title?: string;
    when?: string;
    prompt?: string;
    gate?: string;
    script?: boolean;
    chat?: string;
    budgetUnit?: "cost" | "tokens";
    budgetLimit?: number;
    times?: number;
    drop?: boolean;
    session?: number;
    scheduleId?: string;
};
type RoutineRow = Awaited<ReturnType<NadiHost["automation"]["listRoutines"]>>[number];

function budgetLabel(budget: RoutineRow["budget"]): string | undefined {
    if (budget === undefined) {
        return undefined;
    }

    return budget.unit === "tokens"
        ? `${String(budget.limit)} tok cap`
        : `$${budget.limit.toFixed(2)} cap`;
}

function runInLabel(runIn: RoutineRow["runIn"]): string | undefined {
    if (runIn === undefined) {
        return undefined;
    }

    const gone = runIn.gone ? " (unavailable, using its own chat)" : "";

    return `runs in /s/${String(runIn.sessionId)}${gone}`;
}

function nextRun(item: RoutineRow) {
    if (item.program?.hook) {
        return "on post";
    }

    if (item.ended) {
        return `already ran ${describeMoment(item.ended.at, item.zone)}: ${item.ended.outcome}`;
    }

    return item.finished
        ? `ran all its times: ${item.finished.outcome}`
        : `next ${describeMoment(item.next, item.zone)}`;
}

function routineLine(item: RoutineRow): string {
    const last = item.lastOutcome;
    const parts = [
        `${item.title} (${item.sessionLink}, schedule ${item.scheduleId})`,
        item.botName,
        item.repeat ?? "once",
        nextRun(item),
        item.times === undefined || item.finished !== undefined
            ? undefined
            : `${String(item.times)} ${item.times === 1 ? "run" : "runs"} left${item.drop === true ? ", then removed" : ""}`,
        item.capReached === true
            ? "cap reached: its times pass until the cap is raised"
            : undefined,
        item.script === true ? "script only" : undefined,
        item.program ? `program r${item.program.revision} ${item.program.path}` : undefined,
        item.gate === undefined ? undefined : `gate ${item.gate}`,
        runInLabel(item.runIn),
        budgetLabel(item.budget),
        last === undefined
            ? undefined
            : `last ${last.outcome}${last.reason ? `: ${last.reason}` : ""}`,
        item.held === undefined ? undefined : `held: ${item.held}`,
    ];

    return parts.filter(Boolean).join(" · ");
}

async function listRoutineLines(host: NadiHost, turn: Turn) {
    const items = await host.automation.listRoutines(turn);

    return reply(items.length === 0 ? "No routines." : items.map(routineLine).join("\n"));
}

async function createRoutineAction(host: NadiHost, turn: Turn, args: RoutineArgs) {
    const created = await host.automation.createRoutine(turn, {
        bot: args.bot,
        title: args.title,
        when: args.when,
        prompt: args.prompt,
        gate: blankAsUndefined(args.gate),
        budgetUnit: args.budgetUnit,
        budgetLimit: args.budgetLimit,
        script: args.script,
        chat: args.chat,
        ...(args.times === undefined ? {} : { times: args.times }),
        ...(args.drop === undefined ? {} : { drop: args.drop }),
    });
    const { schedule } = created;
    const script = schedule.script === true ? ", script only" : "";
    const gate = schedule.gate ? `, gate ${schedule.gate}` : "";
    const times =
        (schedule.repeat === undefined || schedule.times === undefined
            ? ""
            : `, ${String(schedule.times)} times`) +
        (schedule.drop === true ? ", removed from Routines when done" : "");
    const where =
        schedule.runIn === undefined
            ? schedule.perRun === true
                ? ", starts a new chat each run"
                : ""
            : `, runs in /s/${String(schedule.runIn)}`;

    return reply(
        `Created routine “${created.title}” (${created.sessionLink}, schedule ${schedule.id}) for ${created.bot.name}: ${schedule.repeat ?? `once, ${describeMoment(schedule.next, schedule.zone)}`}${times}${script}${gate}${where}.`,
    );
}

async function setChatAction(host: NadiHost, turn: Turn, args: RoutineArgs) {
    if (args.chat === undefined) {
        throw new Error("set_chat needs chat: fresh, own, here or a session id.");
    }

    const updated = await host.automation.setRoutineChat(
        turn,
        args.session,
        args.scheduleId,
        args.chat,
    );

    return reply(
        updated.perRun === true
            ? `Schedule ${updated.scheduleId} now runs in a new chat each run.`
            : updated.runIn === undefined
              ? `Schedule ${updated.scheduleId} now runs in its own chat, /s/${String(updated.sessionId)}.`
              : `Schedule ${updated.scheduleId} now runs in /s/${String(updated.runIn)}.`,
    );
}

async function setGateAction(host: NadiHost, turn: Turn, args: RoutineArgs) {
    const updated = await host.automation.setRoutineGate(
        turn,
        args.session,
        args.scheduleId,
        args.gate ?? null,
    );

    return reply(
        updated.gate === undefined
            ? `Detached gate from /s/${String(updated.sessionId)} schedule ${updated.scheduleId}.`
            : `Attached gate “${updated.gate}” to /s/${String(updated.sessionId)} schedule ${updated.scheduleId}.`,
    );
}

const SCRIPT_RAN = {
    delivered: () => " The output was delivered.",
    silent: () => " The script had no output.",
    failed: (reason: string) => ` The script failed: ${reason}.`,
};

async function runRoutineAction(host: NadiHost, turn: Turn, args: RoutineArgs) {
    const started = await host.automation.runRoutine(turn, args.session, args.scheduleId);
    const { ran } = started;
    const what =
        ran === undefined
            ? ""
            : SCRIPT_RAN[ran.outcome](ran.outcome === "failed" ? ran.reason : "");

    return reply(
        `Triggered manual run for /s/${String(started.sessionId)} schedule ${started.scheduleId}.${what}`,
    );
}

async function cancelRoutineAction(host: NadiHost, turn: Turn, args: RoutineArgs) {
    const cancelled = await host.automation.cancelRoutine(turn, args.session, args.scheduleId);

    return reply(
        cancelled.cancelled
            ? `Cancelled /s/${String(cancelled.sessionId)} schedule ${cancelled.scheduleId}.`
            : `No schedule ${cancelled.scheduleId} on /s/${String(cancelled.sessionId)}.`,
    );
}

function prepareRoutineArguments<T>(input: unknown): T {
    // A model naturally sends a session id as a number, as it does for `session`.
    const chat = (input as { chat?: unknown } | null | undefined)?.chat;

    if (typeof chat === "number") {
        return prepareRoutineArguments({ ...(input as object), chat: String(chat) });
    }

    const args = input as { budgetUnit?: unknown; budgetLimit?: unknown } | null | undefined;

    if (
        typeof args?.budgetUnit === "string" &&
        args.budgetUnit.trim() === "" &&
        (args.budgetLimit === undefined || args.budgetLimit === 0)
    ) {
        const { budgetUnit: _unit, budgetLimit: _limit, ...rest } = args;

        return rest as T;
    }

    return input as T;
}

const GATE_PAYLOAD = opt(
    preserveEmpty(unknown({ description: "test: optional webhook payload value" }), "with-null"),
);
const GATE_STATE = opt(
    preserveEmpty(unknown({ description: "test: optional prior gate state object" })),
);

const routineSchema = obj(
    {
        action: StringEnum(
            ["list", "create", "set_program", "set_gate", "set_chat", "run", "cancel"] as const,
            {
                description:
                    "List, create, run, cancel, or change the script or chat of a routine.",
            },
        ),
        program: opt(
            preserveEmpty(
                unknown({
                    description:
                        "Direct owner chat only, call routine directly: create with bot, title, when, optional prompt, or set_program with session, scheduleId, revision. Pass {source, reads:[{tool:'read',path} or {tool:'mcp__...',args}]} using exact inputs. With webhook permission, when='webhook' (generic) or 'github' (signed) instead of a time creates an external trigger; owner copies credentials in Hooks. event.payload is untrusted screened text. QuickJS body has event/state and tools, returns {kind:'skip'|'report'|'wake',reason,text?,state?}. Report/wake require text. A wake may add quietState: kept instead of state if the woken bot settles with routine_quiet. Optional program.actions: exact {id,tool,args} entries within the approval scope (write an existing regular file at a relative workspace path with exact path/content, or an MCP tool explicitly marked write). Return actions:[id,...] with operation: a stable logical event key, distinct for new work. Optional program.classify:true requires persistent classify access and owner approval for paid provider calls. Only return {kind:'classify',state,questions:{name:'yes/no question'},yes,no} for explicit ambiguity. Send only minimal non-sensitive state; neither yes nor no may contain actions or operation. Pending or uncertain selects neither. Never show source in chat.",
                }),
                "with-null",
            ),
        ),
        revision: opt(num({ description: "set_program: current program revision" })),
        bot: opt(str({ description: "create: target non-main bot name or id" })),
        title: opt(str({ description: "create: short routine title" })),
        when: opt(
            str({
                description:
                    "create: when it runs. Repeating (every 30m, every day 9:00, cron 0 8 * * 1-5), or once (in 7d, tomorrow 9:00) without a gate or with script=true",
            }),
        ),
        prompt: opt(str({ description: "create: self-contained prompt sent on each run" })),
        times: opt(
            num({
                description:
                    "create: runs this many times, then stops (1-1000). A reminder is times=1. Omit to go on until cancelled.",
            }),
        ),
        drop: opt(
            bool({
                description:
                    "create: when done, it leaves Routines. Default true when times is set.",
            }),
        ),
        script: opt(
            bool({
                description: "create: true for a script-only routine (no model, needs gate)",
            }),
        ),
        chat: opt(
            str({
                description:
                    "create/set_chat: fresh (new chat each run), own (one continuing routine chat), here (this chat) or a session id. Omit on create for a new chat each run.",
            }),
        ),
        gate: opt(
            str({
                description:
                    "create/set_gate: gate script name in <dataDir>/gates/ (empty string detaches on set_gate)",
            }),
        ),
        budgetUnit: opt(
            StringEnum(["cost", "tokens"] as const, {
                description: "create: optional spend cap unit",
            }),
        ),
        budgetLimit: opt(num({ description: "create: positive dollar or token spend cap" })),
        session: opt(
            num({
                description: "set_gate/set_chat/run/cancel: routine session id (number)",
            }),
        ),
        scheduleId: opt(
            str({ description: "set_gate/set_chat/run/cancel: schedule id from list" }),
        ),
    },
    { open: true },
);

/** The schedule tool's guide, while the chat can call it (directly, or deferred but allowed). */
function scheduleGuide(host: NadiHost) {
    return section("schedules", async ({ agent, conversationId }, context) => {
        if (hasExposedTool(agent, "schedule") || hasExposedTool(agent, "session_schedule")) {
            return GUIDE;
        }

        const deferred = agent.deferred.some(
            ({ name }) => name === "schedule" || name === "session_schedule",
        );

        if (!deferred) {
            return undefined;
        }

        const allowed = await host.toolsAllowed(conversationId, context);

        return allowed("schedule") || allowed("session_schedule") ? GUIDE : undefined;
    });
}

/** The woken bot settles its routine run quietly (`Schedules.settleQuietly`). */
function quietTool(host: NadiHost) {
    return defineTool({
        name: ROUTINE_QUIET_TOOL,
        description:
            "End this routine run without telling the owner, when it found nothing they need to hear. Runs records a quiet run with your reason; no notification, unread mark or chat goes out. Only in a turn a routine started.",
        parameters: obj(
            {
                reason: str({
                    description: "Why nothing needs the owner, in a few words (shown in Runs)",
                    minLength: 1,
                    maxLength: 200,
                }),
            },
            { open: true },
        ),
        // Settling twice marks the same run.
        replay: "safe",
        execute: async (args, api, ctx) =>
            reply(
                (await host.schedules.settleQuietly(
                    api.conversationId,
                    args.reason.trim() || "Nothing to report",
                    ctx,
                ))
                    ? "Settled quietly: the owner is not notified. End your turn without a summary."
                    : "This turn is not a routine run: answer as usual.",
            ),
    });
}

export default function createSchedules(host: NadiHost) {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const schedule = defineTool({
        name: "schedule",
        description:
            "Send yourself a message in this conversation later, or on repeat: to check back on something slow, or for a regular job. " +
            `Actions: add (when, message), list, cancel (id). A message wakes you when it goes out; for a check that needs no model (a script decides and its output is the message), use the routine tool with script=true instead. ${WHEN_HELP} Clock times are in ${zone}.`,
        parameters: obj(
            {
                action: StringEnum(["add", "list", "cancel"] as const, {
                    description: "Add, list, or cancel scheduled messages.",
                }),
                when: opt(
                    str({
                        description:
                            "add: when it goes out, such as in 30m, tomorrow 9:00, or every weekday 8:00",
                    }),
                ),
                message: opt(
                    str({
                        description: "add: what you get then; write it so it stands on its own",
                    }),
                ),
                id: opt(str({ description: "cancel: the schedule's id, from add or list" })),
            },
            { open: true },
        ),
        // Safe to run again: an add finds the schedule this very call made, list only reads, and a cancel of a schedule
        // that is gone changes nothing.
        replay: "safe",
        execute: async (args, api) => {
            if (Object.keys(args).some((key) => key.startsWith("gate"))) {
                throw new Error("Tools cannot set or modify schedule gates.");
            }

            if (args.action === "list") {
                return listSchedules(host, api.conversationId);
            }

            if (args.action === "cancel") {
                if (args.id === undefined) {
                    throw new Error("cancel needs the schedule's id.");
                }

                return reply(
                    (await host.schedules.cancel(api.conversationId, args.id, { fromTool: true }))
                        ? `Cancelled ${args.id}.`
                        : `There is no schedule ${args.id}.`,
                );
            }

            if (args.when === undefined || args.message === undefined) {
                throw new Error("add needs when and message.");
            }

            const requestedBy = host.requesterOf(api.conversationId);
            const key = `${api.taskId}:${api.callId}`;
            const request = {
                when: args.when,
                text: args.message,
                key,
                ...(requestedBy === undefined ? {} : { requestedBy }),
            };
            const make = () => host.schedules.add(api.conversationId, request, api.conversationId);
            // A bot's own schedules count toward its hourly actions.
            const added = await host.sessionTools.countSchedule(api.conversationId, key, make);

            return reply(`Scheduled ${scheduleLine(added)}`);
        },
    });

    const gate = defineTool({
        name: "gate",
        description:
            "Manage Host gate scripts in <dataDir>/gates/<name> that decide whether a routine or generic webhook wakes a bot (reads JSON {state, event} from stdin; writes JSON {wake, context?, state?} to stdout; never pass webhook payloads to a shell). " +
            "Actions: list, read (name), write (name, content), test (name; optional eventKind, eventName, payload, state), delete (name). Blocked during external webhook turns, guest/shared sessions, and eval trials.",
        parameters: obj(
            {
                action: StringEnum(["list", "read", "write", "test", "delete"] as const, {
                    description: "List, read, write, test, or delete gate scripts.",
                }),
                name: opt(
                    str({
                        description: "Gate script name: 1–40 lowercase letters, digits or hyphens",
                    }),
                ),
                content: opt(
                    str({
                        description:
                            "write: full script starting with a shebang (e.g. #!/usr/bin/env node), <= 64 KiB",
                    }),
                ),
                eventKind: opt(
                    StringEnum(["schedule", "webhook"] as const, {
                        description: "test: event kind (default schedule)",
                    }),
                ),
                eventName: opt(str({ description: "test: event name (default test)" })),
                payload: GATE_PAYLOAD,
                state: GATE_STATE,
            },
            { open: true },
        ),
        replay: "unsafe",
        execute: async (args, api) => {
            const turn = turnOf(api as never);

            if (args.action === "list") {
                const listed = await host.automation.listGates(turn);

                if (listed.gates.length === 0) {
                    return reply(`No gate scripts in ${listed.dir}.`);
                }

                return reply(
                    listed.gates
                        .map((item) =>
                            item.runnable
                                ? `${item.name}: runnable`
                                : `${item.name}: ${item.reason ?? "not runnable"}`,
                        )
                        .join("\n"),
                );
            }

            if (args.name === undefined) {
                throw new Error(`${args.action} needs name.`);
            }

            if (args.action === "read") {
                const read = await host.automation.readGate(turn, args.name);

                return reply(read.content);
            }

            if (args.action === "write") {
                if (args.content === undefined) {
                    throw new Error("write needs content.");
                }

                const written = await host.automation.writeGate(turn, args.name, args.content);

                return reply(`Saved runnable gate “${written.name}” (${written.path}).`);
            }

            if (args.action === "test") {
                const event: Partial<GateEvent> = {
                    ...(args.eventKind === undefined ? {} : { kind: args.eventKind }),
                    ...(args.eventName === undefined ? {} : { name: args.eventName }),
                    ...(args.payload === undefined ? {} : { payload: args.payload }),
                };
                const result = await host.automation.testGate(turn, args.name, {
                    event,
                    state: (args.state as GateState | null | undefined) ?? null,
                });

                return reply(JSON.stringify(result, null, 2));
            }

            const removed = await host.automation.deleteGate(turn, args.name);

            return reply(
                removed.deleted
                    ? `Deleted gate “${removed.name}”.`
                    : `Gate “${removed.name}” did not exist.`,
            );
        },
    });

    const routine = defineTool({
        name: "routine",
        description:
            "Manage dedicated bot routines the owner sees in Routines. Use it only for something the owner wants to see there; for a one-off reminder you answer in this chat, use the schedule tool. " +
            "Before create, list: change or cancel a routine that already exists instead of making a similar one (a second live one with the same bot and title is refused). " +
            `Actions: list, create (bot, when, prompt; optional title, times, drop, gate, budgetUnit, budgetLimit, chat), set_gate (session, scheduleId, gate), set_chat (session, scheduleId, chat), run (session, scheduleId), cancel (session, scheduleId). ` +
            `create with script=true makes a script-only routine with no model (bot, when, gate; write the script with the gate tool first): each run delivers the script's context as the message, and wake=false or an empty context stays silent. For "check X in a week and tell me here" without a model: gate write, then create with script=true, when="in 7d", chat="here". ${WHEN_HELP} Clock times are in ${zone}. ` +
            "For a one-off reminder or check-in where you answer in this chat, use the schedule tool instead.",
        parameters: routineSchema,
        replay: "unsafe",
        prepareArguments: prepareRoutineArguments,
        execute: async (args, api, ctx) => {
            const turn = turnOf(api as never);

            if (args.program !== undefined || args.action === "set_program") {
                return reply(await host.automation.configureProgram(turn, args, ctx));
            }

            switch (args.action) {
                case "list":
                    return listRoutineLines(host, turn);
                case "create":
                    return createRoutineAction(host, turn, args);
                case "set_chat":
                    return setChatAction(host, turn, args);
                case "set_gate":
                    return setGateAction(host, turn, args);
                case "run":
                    return runRoutineAction(host, turn, args);
                default:
                    return cancelRoutineAction(host, turn, args);
            }
        },
    });

    return defineExtension({
        name: SCHEDULES_EXTENSION,
        tasks: [host.schedules.task],
        tools: [schedule, gate, routine, quietTool(host)],
        sections: [
            toolSection("routine-quiet", ROUTINE_QUIET_TOOL, () => QUIET_GUIDE),
            scheduleGuide(host),
        ],
    });
}
