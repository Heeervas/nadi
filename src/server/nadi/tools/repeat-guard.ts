/**
 * Nadi's repeat guard: a bot that calls the same tool the same way, getting nothing new, is stuck, and with
 * nobody watching (a routine, a webhook, mail from another bot) it would go on until its run timed out. Ported from
 * rakazo's tool-loop guard (26f284c8d, 29cd6da25, af36999b7, eb6613c5c).
 *
 * Within one run, each call is keyed by its tool and its arguments (in a set order), and shaped with the digits of its
 * text blanked (`echo noop-1`, `echo noop-2`; numbers such as a read's `offset` stay). The third identical call after
 * two failing answers in a row is stuck, and so is the 25th call in a row of one shape. An answer the run has not had
 * before starts the count over: polling a page or a build that changes is progress. So does the model's own text: it
 * said what it is doing. Calls of one shape from one model answer are one step: reading 30 files at once is not a
 * loop. One tool that keeps getting the same answer whatever its input (clicks at new spots on a screen that never
 * changes, reworded calls) is stuck at its 25th step too (rakazo cb4d79662): only model answers that call that tool
 * alone count, its answers are compared whole, images included, and a short answer ("Saved.", nothing) ends the run,
 * as edits of one file and quiet commands make progress that looks the same. A stuck call is refused with a line that
 * says so, and that tool alone stays refused for the run (one owner notice per tool). Answers that keep calling stopped
 * tools (`MAX_BLOCKED_IN_ROW` in a row, `MAX_BLOCKED` in all) stop the run: one request without tools to explain.
 *
 * Only bots' runs: a person's own session has them watching. Calls a codemode script makes (`parent`) are a program's,
 * not the model going round, and are not counted. State is memory only: a restart starts each count over.
 */
import { createHash } from "node:crypto";
import type { Message } from "@earendil-works/pi-ai";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { awaitWithContext, BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
    type ConversationId,
    defineExtension,
    GenerationTask,
    hook,
    type HookApi,
    LiveDoc,
    type TaskId,
    ToolTask,
} from "@earendil-works/pi-durable";
import type { NadiApp } from "../../app.ts";
import { describe } from "../../runtime/errors.ts";

/** Identical calls whose answers keep failing: the third is stuck (two failures before it). */
export const MAX_IDENTICAL_FAILING = 3;
/** Calls in a row of one shape (or identical ones that keep getting answers seen before): the 25th is stuck. */
export const MAX_SIMILAR = 25;
/** Model answers that call a stopped tool, in a row or in all, after which the whole run stops. */
export const MAX_BLOCKED_IN_ROW = 3;
export const MAX_BLOCKED = 6;

type Streak = {
    run: number;
    key?: string;
    shape?: string;
    count: number;
    shapeCount: number;
    /** The distinct answers the identical calls had, newest last. */
    results: string[];
    /** Identical calls in a row whose answer failed. */
    failures: number;
    /** The streak's last counted call, whose answer `afterTool` reads, and the model answer it came from. */
    toolTaskId?: TaskId;
    response?: number;
    /** The tool of the last step, the answer it keeps getting, and its steps in a row that got it, whatever the input. */
    tool?: string;
    sameResult?: string;
    sameCount: number;
    /** Each stuck tool, refused for the rest of the run, with its refusal. */
    blocked: Map<string, string>;
    /** Answers that called tools; those that called a stopped tool too, in a row and in all. */
    step: number;
    stepResponse?: number;
    blockedInRow: number;
    blockedTotal: number;
    blockedStep?: number;
    /** What every call is refused with once the whole run stops, and whether the explanation was requested. */
    stopped?: string;
    askedToExplain?: true;
    stopping?: Promise<void>;
};

/** JSON with object keys in order, so `{a, b}` and `{b, a}` are the same call. */
function stable(value: unknown): string {
    if (Array.isArray(value)) {
        return `[${value.map(stable).join(",")}]`;
    }

    if (value !== null && typeof value === "object") {
        return `{${Object.keys(value)
            .sort()
            .map(
                (key) =>
                    `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`,
            )
            .join(",")}}`;
    }

    return JSON.stringify(value) ?? "null";
}

/** The call with the digits in its text arguments blanked: numbered calls are one shape, pages of a read are not. */
const keyOf = (name: string, args: unknown) => `${name}:${stable(normalizeArgs(name, args))}`;
const shapeOf = (name: string, args: unknown) =>
    `${name}:${stable(blankDigits(normalizeArgs(name, args)))}`;

function blankDigits(value: unknown): unknown {
    if (typeof value === "string") {
        return value.replace(/\d+/g, "#");
    }

    if (Array.isArray(value)) {
        return value.map(blankDigits);
    }

    if (value !== null && typeof value === "object") {
        return Object.fromEntries(
            Object.entries(value).map(([key, each]) => [key, blankDigits(each)]),
        );
    }

    return value;
}

const OBS_TOOLS = new Set(["browser", "desktop"]);
const OBS_TRAILING =
    /(^|\n)Observation: [bd]\d+(?=$|\n(?:Console errors and dialogs during this call:[\s\S]*\n)?Page: )/;
const OBS_BARRIER =
    /(Stale observation: previous state change \()Observation: [bd]\d+(\) requires a fresh (?:snapshot or screenshot|screenshot) or explicit )obsId: [bd]\d+/g;
const OBS_INSPECT = /^(Inspect )Observation: [bd]\d+( or take a fresh )/gm;

/** Strip server-generated observation IDs so rotating obsId values do not defeat repeat detection. */
function normalizeArgs(tool: string, args: unknown): unknown {
    if (!OBS_TOOLS.has(tool) || args === null || typeof args !== "object" || Array.isArray(args)) {
        return args ?? {};
    }

    const record = args as Record<string, unknown>;

    if (!Object.hasOwn(record, "obsId")) {
        return record;
    }

    const copy = { ...record };

    delete copy.obsId;

    return copy;
}

function normalizeObsText(text: string): string {
    return text
        .replace(OBS_TRAILING, "$1Observation: <obs>")
        .replace(OBS_BARRIER, "$1Observation: <obs>$2obsId: <obs>")
        .replace(OBS_INSPECT, "$1Observation: <obs>$2");
}

function normalizeOutput(tool: string, output: unknown): unknown {
    if (!OBS_TOOLS.has(tool) || !Array.isArray(output)) {
        return output ?? null;
    }

    return output.map((block) =>
        block !== null &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string"
            ? { ...block, text: normalizeObsText((block as { text: string }).text) }
            : block,
    );
}

/**
 * What the model got back: failed or not, and its content (`written`, the output as JSON), hashed (details can carry
 * timings).
 */
function fingerprint(written: string, failed: boolean): string {
    const hash = createHash("sha256").update(written).digest("hex");

    return `${failed ? "failed:" : ""}${hash}`;
}

/**
 * Answers shorter than this, written out, are acknowledgements ("Saved.", a silent command's empty output): the same for
 * every input because they say little, not because nothing changes, so they never make a same-answer run. A screenshot
 * or a page's text is well over it. A failure counts whatever its length: the same short error for every input is stuck.
 */
const SUBSTANTIAL = 200;

export type StuckKind = "failing" | "similar" | "sameResult";

export function stuckText(tool: string, count: number, kind: StuckKind): string {
    return `${stuckReason(tool, count, kind)} ${tool} is stopped for the rest of this run: finish with your other tools, or tell your person what is stuck.`;
}

function stuckReason(tool: string, count: number, kind: StuckKind): string {
    switch (kind) {
        case "failing":
            return `Stopped: you called ${tool} with the same input ${count} times in a row, and it failed each time.`;
        case "similar":
            return `Stopped: you called ${tool} ${count} times in a row with nearly the same input, without getting anything new.`;
        case "sameResult":
            return `Stopped: you called ${tool} ${count} times in a row and got the same result each time, whatever you passed it.`;
    }
}

/** Let the refusal reach the model once, with the tool set removed for this request only. */
async function explainOnce(
    app: NadiApp,
    streak: Streak | undefined,
    messages: readonly Message[],
    api: HookApi,
    context: Context,
) {
    if (streak?.stopped === undefined) {
        return undefined;
    }

    const id = api.conversationId;
    const live = await api.snapshot(LiveDoc, id, context);

    if (Number(live?.run?.inputs[0] ?? 0) !== streak.run) {
        return undefined;
    }

    if (streak.askedToExplain) {
        // Tool refusals are committed by now, even for calls that didn't reach beforeTool.
        streak.stopping ??= app
            .conversation(id)
            .then((conversation) => conversation.abort(BACKGROUND_CONTEXT))
            .then(
                () => undefined,
                (error: unknown) => app.log(`repeat guard: stop failed: ${describe(error)}`),
            );
        await awaitWithContext(streak.stopping, context);

        return undefined;
    }

    streak.askedToExplain = true;

    return {
        messages: [
            ...messages,
            {
                role: "system" as const,
                content:
                    "The repeat guard stopped tool calls. Explain what is stuck without calling any tools.",
                toolsRemoved: getCurrentTools(messages).map(({ name }) => ({ name })),
                timestamp: api.now(),
            },
        ],
    };
}

function botOf(app: NadiApp, id: ConversationId) {
    return app.isEvalConversation(id) ? app.trialEnvOptions(id)?.bot : app.bots.of(id);
}

function warnOfRepeat(app: NadiApp, id: ConversationId, tool: string): void {
    if (app.isEvalConversation(id)) {
        return;
    }

    app.notice(
        "warning",
        `${app.bots.of(id)?.name ?? "A bot"} kept calling ${tool} without getting anywhere: its ${tool} calls were stopped.`,
        id,
    );
}

/** The refusal for a call the streak shows is stuck; undefined while it is not. */
function stuckCall(streak: Streak, tool: string): string | undefined {
    if (streak.failures >= MAX_IDENTICAL_FAILING - 1) {
        return stuckText(tool, streak.count, "failing");
    }

    if (streak.shapeCount >= MAX_SIMILAR) {
        return stuckText(tool, streak.shapeCount, "similar");
    }

    return streak.sameCount < MAX_SIMILAR
        ? undefined
        : stuckText(tool, streak.sameCount, "sameResult");
}

/** The refusal for a call to a stopped tool. An answer is one step, whatever its calls' order. */
function refuseBlocked(streak: Streak, tool: string, response?: number) {
    if (response === undefined || response !== streak.stepResponse) {
        Object.assign(streak, { step: streak.step + 1, stepResponse: response });
    }

    const refusal = streak.blocked.get(tool);

    if (refusal === undefined) {
        return undefined;
    }

    if (streak.blockedStep !== streak.step) {
        const follows = streak.blockedStep === streak.step - 1;

        Object.assign(streak, {
            blockedInRow: follows ? streak.blockedInRow + 1 : 1,
            blockedTotal: streak.blockedTotal + 1,
            blockedStep: streak.step,
        });
    }

    if (streak.blockedInRow >= MAX_BLOCKED_IN_ROW || streak.blockedTotal >= MAX_BLOCKED) {
        streak.stopped = `Stopped: you kept calling ${tool} after it was stopped. Do not call any more tools: tell your person what you were trying to do, and what is in the way.`;

        return streak.stopped;
    }

    return refusal;
}

/** Only this tool stops; its answer's other calls to it are this same step, which the stop in a row starts after. */
function stopTool(streak: Streak, tool: string, refusal: string) {
    streak.toolTaskId = undefined;
    streak.blocked.set(tool, refusal);

    if (streak.blockedStep !== streak.step) {
        Object.assign(streak, { blockedStep: streak.step, blockedInRow: 0 });
    }
}

function newStreak(run: number): Streak {
    return {
        run,
        count: 0,
        shapeCount: 0,
        results: [],
        failures: 0,
        sameCount: 0,
        blocked: new Map(),
        step: 0,
        blockedInRow: 0,
        blockedTotal: 0,
    };
}

export function createRepeatGuard(app: NadiApp) {
    const streaks = new Map<ConversationId, Streak>();
    /** The newest model answer of each bot's conversation, numbered: its tool calls are one step. */
    const responses = new Map<ConversationId, number>();
    let answered = 0;

    /** The run `id` is in now, as its live document says: the streak of an earlier run is over. */
    const streakOf = async (id: ConversationId, context: Context): Promise<Streak> => {
        // The run is its first input: the task that carries it changes from round to round.
        const run = Number((await app.harness.snapshot(LiveDoc, id, context))?.run?.inputs[0] ?? 0);
        let streak = streaks.get(id);

        if (streak === undefined || streak.run !== run) {
            streak = newStreak(run);
            streaks.set(id, streak);
        }

        return streak;
    };

    return defineExtension({
        name: "noid-repeat-guard",
        hooks: [
            hook(GenerationTask, {
                beforeRequest: ({ messages }, api, context) =>
                    explainOnce(app, streaks.get(api.conversationId), messages, api, context),
                afterResponse: (message, api) => {
                    const id = api.conversationId;

                    if (botOf(app, id) === undefined) {
                        return;
                    }

                    responses.set(id, ++answered);
                    const streak = streaks.get(id);
                    const wrote = message.content.some(
                        (part) => part.type === "text" && part.text.trim() !== "",
                    );

                    // The model said what it is doing: what it calls next is a new step, not more of the same.
                    if (streak !== undefined && wrote) {
                        Object.assign(streak, {
                            key: undefined,
                            shape: undefined,
                            count: 0,
                            shapeCount: 0,
                            results: [],
                            failures: 0,
                            toolTaskId: undefined,
                            tool: undefined,
                            sameResult: undefined,
                            sameCount: 0,
                        });
                    }
                },
            }),
            hook(ToolTask, {
                beforeTool: async (call, api, context) => {
                    const id = api.conversationId;

                    if (call.parent !== undefined || botOf(app, id) === undefined) {
                        return undefined;
                    }

                    const streak = await streakOf(id, context);

                    if (streak.stopped !== undefined) {
                        return { block: streak.stopped };
                    }

                    const response = responses.get(id);
                    const refusal = refuseBlocked(streak, call.name, response);

                    if (refusal !== undefined) {
                        return { block: refusal };
                    }

                    const key = keyOf(call.name, call.arguments);
                    const shape = shapeOf(call.name, call.arguments);

                    // Another call of the same shape from the same answer: one step, already counted.
                    if (
                        response !== undefined &&
                        response === streak.response &&
                        shape === streak.shape
                    ) {
                        return undefined;
                    }

                    const sameAnswer = response !== undefined && response === streak.response;

                    // One tool's run of steps: a new answer calling it alone is one more step; another tool starts over, at
                    // nothing when the answer called more than one tool.
                    if (call.name !== streak.tool) {
                        Object.assign(streak, {
                            tool: call.name,
                            sameResult: undefined,
                            sameCount: sameAnswer ? 0 : 1,
                        });
                    } else if (!sameAnswer && streak.sameCount > 0) {
                        streak.sameCount++;
                    } else if (!sameAnswer) {
                        streak.sameCount = 1;
                    }

                    streak.toolTaskId = api.taskId;
                    streak.response = response;

                    if (key === streak.key) {
                        streak.count++;
                    } else {
                        Object.assign(streak, { key, count: 1, results: [], failures: 0 });
                    }

                    streak.shapeCount = shape === streak.shape ? streak.shapeCount + 1 : 1;
                    streak.shape = shape;

                    const stuck = stuckCall(streak, call.name);

                    if (stuck === undefined) {
                        return undefined;
                    }

                    stopTool(streak, call.name, stuck);
                    warnOfRepeat(app, id, call.name);

                    return { block: stuck };
                },
                afterTool: async (call, result, api, context) => {
                    const id = api.conversationId;

                    if (call.parent !== undefined || botOf(app, id) === undefined) {
                        return undefined;
                    }

                    const streak = await streakOf(id, context);
                    const written = JSON.stringify(normalizeOutput(call.name, result.output));
                    const failed = result.isError === true;
                    const seen = fingerprint(written, failed);

                    // The tool's run of steps holds while its answer stays the same; a new answer starts it over at this step.
                    if (call.name === streak.tool && streak.sameCount > 0) {
                        if (!failed && written.length < SUBSTANTIAL) {
                            // Edits of one file, silent commands: progress that looks the same. Ends the run.
                            streak.sameCount = 0;
                            streak.sameResult = undefined;
                        } else {
                            if (streak.sameResult !== undefined && streak.sameResult !== seen) {
                                streak.sameCount = 1;
                            }

                            streak.sameResult = seen;
                        }
                    }

                    // Pi Durable gives beforeTool prepared arguments and afterTool the raw call.
                    if (streak.toolTaskId !== api.taskId) {
                        return undefined;
                    }

                    // Something new: whatever it waits on is moving, so the count starts over from this call.
                    if (!streak.results.includes(seen)) {
                        if (streak.results.length > 0) {
                            Object.assign(streak, { count: 1, shapeCount: 1, failures: 0 });
                        }

                        streak.results = [...streak.results, seen].slice(-MAX_SIMILAR);
                    }

                    streak.failures = result.isError === true ? streak.failures + 1 : 0;

                    return undefined;
                },
            }),
        ],
    });
}
