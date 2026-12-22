/** Server-only admission. A routine observation never posts a submission or admits its reserved chat. */
import type { Context } from "@earendil-works/chord/context";
import { compile, lit, obj, opt, str, union, arr } from "@earendil-works/pi-schema";
import {
    AgentDoc,
    defineExtension,
    defineTask,
    hook,
    NestedCallDoc,
    ToolTask,
    wrapTool,
    type ConversationId,
    type TaskId,
    type ToolRegistration,
    type JsonObject,
    type NestedCallState,
} from "@earendil-works/pi-durable";
import type { NadiApp } from "../app.ts";
import type { Schedule } from "../storage/docs.ts";
import { HttpError } from "../runtime/errors.ts";
import { startProfileSession } from "../nadi/bots/coordination/profile-sessions.ts";
import {
    refreshContent,
    refreshTarget,
    type RefreshContent,
} from "../extensions/nadi-radar/refresh.ts";
import { planActions } from "./program-actions.ts";
import { ownerOf } from "../nadi/bots/owner.ts";
import { CodemodeBudgetDoc, ProgramGrantDoc, SessionsDoc, ToolOutputDoc } from "../storage/docs.ts";
import {
    activeProgram,
    hashProgram,
    programAccess,
    programReader,
    PROGRAM_EXTENSION,
} from "./program-access.ts";

import { parseAmbiguity, type Ambiguity } from "./program-classify.ts";

export type ProgramRequest = {
    target?: { home: number; schedule: string };
    program: string;
    revision: number;
    occurrence: string;
    source: string;
    event: JsonObject;
    state: JsonObject;
};
export type OrdinaryDecision = {
    reason: string;
    state?: JsonObject;
    /** A wake's state when the woken bot settles quietly: advance what was seen, not what was posted. */
    quietState?: JsonObject;
    actions?: string[];
    operation?: string;
} & ({ kind: "skip"; card?: RefreshContent } | { kind: "wake" | "report"; text: string });
export type ProgramDecision = OrdinaryDecision | { kind: "error"; reason: string };
export type Observation = ProgramDecision | Ambiguity;
const failure = (reason: string): ProgramDecision => ({ kind: "error", reason });
const bounded = (value: unknown, max: number) => Buffer.byteLength(JSON.stringify(value)) <= max;

/** Program routine size limits, in UTF-8 bytes (JSON text for objects). The only copy: callers import these. */
export const MAX_PROGRAM_STATE_BYTES = 524_288;
export const MAX_PROGRAM_TEXT_BYTES = 524_288;
export const MAX_PROGRAM_EVENT_BYTES = 262_144;
export const MAX_PROGRAM_SOURCE_BYTES = 131_072;
export const MAX_PROGRAM_DECISION_BYTES = 1_048_576;
export const MAX_PROGRAM_GRANT_BYTES = 16_384;
/** Pi Durable's codemode keeps min(tokens × 4, 1 MiB) characters before it truncates, so this is its ceiling. */
export const PROGRAM_MAX_OUTPUT_TOKENS = 262_144;

/** A program input or answer over its limit, named with its size so the owner can act on it. */
export class ProgramLimitError extends HttpError {
    constructor(field: string, bytes: number, limit: number) {
        super(413, `Program ${field} is ${bytes} bytes (limit ${limit} bytes)`);
    }
}

/** Throws a `ProgramLimitError` when `value` (a string, or JSON) is over `limit` bytes. */
export function checkProgramSize(field: string, value: unknown, limit: number): void {
    const bytes = Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value));

    if (bytes > limit) {
        throw new ProgramLimitError(field, bytes, limit);
    }
}

const common = {
    actions: opt(arr(str())),
    operation: opt(str({ minLength: 1, maxLength: 128 })),
    reason: str({ minLength: 1, maxLength: 512 }),
    state: opt(obj({}, { open: true })),
    quietState: opt(obj({}, { open: true })),
};
const schema = compile(
    union([
        obj({ ...common, kind: lit("skip"), card: opt(obj({}, { open: true })) }),
        obj({
            ...common,
            kind: union([lit("report"), lit("wake")]),
            text: str({ minLength: 1 }),
        }),
    ]),
);

function decision(value: unknown): OrdinaryDecision {
    const fields = (value ?? {}) as { text?: unknown; state?: unknown; quietState?: unknown };

    if (typeof fields.text === "string") {
        checkProgramSize("text", fields.text, MAX_PROGRAM_TEXT_BYTES);
    }

    for (const field of ["state", "quietState"] as const) {
        if (fields[field] !== undefined) {
            checkProgramSize(field, fields[field], MAX_PROGRAM_STATE_BYTES);
        }
    }

    if (!schema.check(value) || !value.reason.trim()) {
        throw new Error("Invalid program decision: expected {kind, reason, text?, state?}");
    }

    if (value.kind !== "skip") {
        if (!value.text.trim()) {
            throw new Error("Invalid program decision: report or wake needs text");
        }

        return value;
    }

    const { card, ...skip } = value;

    if (card === undefined) {
        return skip;
    }

    if (skip.actions || skip.operation) {
        throw new Error("A Radar refresh must be read-only");
    }

    checkProgramSize("card", card, 128 * 1024);

    return { ...skip, card: refreshContent(card) };
}

// Pi emits the execution header then one text block. Truncated output has a warning prefix,
// never valid JSON. Do not recover a decision from a partial result or a caught tool refusal.
function decode(result: NestedCallState["result"]): Observation {
    const details = result?.details as { calls?: { status: string }[] } | undefined;

    if (cutAnswer(result)) {
        return failure(
            `Program decision is over the ${MAX_PROGRAM_DECISION_BYTES}-byte output limit`,
        );
    }

    if (
        result?.isError !== false ||
        result.diagnostics.length ||
        !details?.calls ||
        details.calls.some((call) => call.status !== "ok")
    ) {
        return failure("Program or tool call failed");
    }

    const blocks = result.structuredOutput;

    if (!Array.isArray(blocks) || blocks.length !== 2) {
        return failure("Expected one program decision");
    }

    const output = blocks[1] as JsonObject;

    if (output.type !== "text" || typeof output.text !== "string") {
        return failure("Expected a text decision");
    }

    return parseDecision(output.text);
}

/** Codemode kept only the head and tail of an answer over its limit, after a warning (pi-durable `codemode/output.js`). */
function cutAnswer(result: NestedCallState["result"]): boolean {
    const blocks = result?.structuredOutput;
    const last = Array.isArray(blocks) ? (blocks.at(-1) as JsonObject | undefined) : undefined;
    const saved = (result?.details as { fullOutputPath?: string } | undefined)?.fullOutputPath;

    return (
        saved !== undefined ||
        (result?.isError === false &&
            String(last?.text ?? "").startsWith("Warning: truncated output"))
    );
}

export function parseDecision(raw: string): Observation {
    try {
        checkProgramSize("decision", raw, MAX_PROGRAM_DECISION_BYTES);
        const value: unknown = JSON.parse(raw);

        return parseAmbiguity(value, decision) ?? decision(value);
    } catch (error) {
        return failure(
            error instanceof SyntaxError || !(error as Error).message
                ? "Invalid program decision"
                : (error as Error).message,
        );
    }
}

export function programEvent(
    item: Schedule,
    at: number,
    manual: boolean,
    payload?: unknown,
): JsonObject {
    const name = item.text;

    if (!item.program?.trigger) {
        return { kind: "schedule", name, at, manual };
    }

    if (typeof payload !== "string" || !payload.trim()) {
        throw new HttpError(400, "Enter a simulated payload.");
    }

    const event = { kind: "webhook", name, at, payload };

    checkProgramSize("event", event, MAX_PROGRAM_EVENT_BYTES);

    return event;
}

export function programBody({
    source,
    event,
    state,
}: Pick<ProgramRequest, "source" | "event" | "state">) {
    const data = JSON.stringify(JSON.stringify({ event, state }));

    return (
        `// @options: {"max_output_tokens":${PROGRAM_MAX_OUTPUT_TOKENS}}\nconst {event,state}=JSON.parse(` +
        data +
        ");\n" +
        source
    );
}

function observation(app: NadiApp) {
    return defineTask<ProgramRequest, { phase: "observe" }, Observation>({
        name: PROGRAM_EXTENSION,
        version: 1,
        initial: () => ({ phase: "observe" }),
        phases: {
            async observe(task, runtime, ctx) {
                const parent = runtime.taskId;
                const key = "program";
                const parentCallId = "observe-" + parent;

                await runtime.commit(async (tx) => {
                    const slot = await tx.doc(NestedCallDoc, parent, key, null);

                    slot.kind = "nested";
                    slot.taskId ??= await tx.createTask(
                        ToolTask,
                        {
                            kind: "nested",
                            parent,
                            parentCallId,
                            key,
                            call: {
                                type: "toolCall",
                                name: "codemode",
                                id: parentCallId + "/program",
                                arguments: { code: programBody(task.input) },
                            },
                        },
                        { ownership: { kind: "task", taskId: parent } },
                    );

                    return undefined;
                }, ctx);
                const member = () => runtime.snapshot(NestedCallDoc, parent, key, ctx);
                const vm = (await member())!.taskId!;
                const settled = await runtime.waitForTask(vm, ctx);
                let result: Observation;

                try {
                    const grant = await activeProgram(app, runtime.conversationId, ctx);

                    result = decode(
                        settled.state.outcome.status === "completed"
                            ? (await member())?.result
                            : undefined,
                    );

                    // A Radar tap cannot run a normal skip's actions, choose a paid branch, report or wake.
                    if (
                        result.kind !== "error" &&
                        refreshTarget(task.input.occurrence) &&
                        !(result.kind === "skip" && result.card)
                    ) {
                        result = failure("Expected a read-only Radar card");
                    } else if (result.kind !== "classify") {
                        await planActions(app, runtime, task.input, grant, result, ctx);
                    }
                } catch {
                    result = failure("Program authorization changed or action refused");
                }

                await runtime.commit(
                    () => ({ status: "terminal", outcome: { status: "completed", result } }),
                    ctx,
                );
            },
        },
        abort: (_task, runtime, ctx) =>
            runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
    });
}

export function programExtension(app: NadiApp) {
    return defineExtension({
        name: PROGRAM_EXTENSION,
        tasks: [observation(app)],
        wraps: [
            wrapTool({ name: "codemode" } as ToolRegistration, (tool) => ({
                ...tool,
                callers: ["tools"],
                async execute(args, api, ctx) {
                    if (
                        !programReader(api.env) ||
                        !(await api.snapshot(CodemodeBudgetDoc, api.taskId, ctx))?.enabled
                    ) {
                        throw new Error("Missing observation boundary");
                    }

                    return tool.execute(args, api, ctx);
                },
            })),
        ],
        hooks: [
            hook(ToolTask, {
                async beforeTool(call, api, ctx) {
                    await programAccess(app, api, call.name, call.arguments, ctx);
                },
                async afterTool(call, result, api, ctx) {
                    if (result.isError || call.name === "codemode") {
                        return;
                    }

                    const clipped = await api.snapshot(
                        ToolOutputDoc,
                        api.conversationId,
                        String(api.taskId),
                        ctx,
                    );

                    if (
                        clipped ||
                        result.diagnostics?.length ||
                        result.output?.some((b) => b.type !== "text")
                    ) {
                        return { isError: true };
                    }

                    await activeProgram(app, api.conversationId, ctx);
                },
            }),
        ],
    });
}

const selected = new Set([
    "coding-tools",
    "pocket-core",
    "noid-tool-policy",
    "noid-codemode-budget",
    "noid-repeat-guard",
    "pocket-guard",
    "pocket-codemode",
]);

function checkRequest(input: ProgramRequest) {
    if (
        !/^[a-zA-Z0-9_-]{1,128}$/.test(input.program) ||
        !input.occurrence ||
        input.occurrence.length > 256 ||
        !Number.isSafeInteger(input.revision)
    ) {
        throw new Error("Invalid program identity");
    }

    if (!input.source.trim()) {
        throw new Error("Program source is empty");
    }

    checkProgramSize("source", input.source, MAX_PROGRAM_SOURCE_BYTES);
    checkProgramSize("event", input.event, MAX_PROGRAM_EVENT_BYTES);
    checkProgramSize("state", input.state, MAX_PROGRAM_STATE_BYTES);
}

/** Resolves to the original task on retry. The caller waits for its typed result separately. */
export async function startProgram(
    app: NadiApp,
    anchor: ConversationId,
    request: ProgramRequest,
    ctx: Context,
) {
    const input = structuredClone(request);

    checkRequest(input);
    const owner = ownerOf(app);

    if (!owner || !app.isOwnerPrivateSession(owner, anchor)) {
        throw new Error("A private bot is required");
    }

    const key = "observe-" + hashProgram(JSON.stringify([anchor, input.program, input.occurrence]));
    const inputHash = hashProgram(JSON.stringify(input));
    const { id } = await startProfileSession(app, owner, anchor, key, {
        origin: "routine-run",
        routineRun: { home: Number(anchor), schedule: input.program, key },
    });
    const agent = await (await app.conversation(id)).agent(ctx);
    const extensions = agent.extensions
        .map((e) => e.name)
        .filter((name) => selected.has(name) || name.startsWith("noid-mcp-"));
    const taskId = await app.harness.commit(async (tx) => {
        const meta = (await tx.doc(SessionsDoc)).items[String(id)];

        if (meta?.routineRun?.key !== key || meta.routineRun.admitted || meta.archived) {
            throw new Error("Invalid reservation");
        }

        if (meta.program) {
            if (meta.program.inputHash !== inputHash) {
                throw new Error("Occurrence inputs changed");
            }

            return meta.program.root as TaskId<Observation>;
        }

        const { grant } = await tx.doc(ProgramGrantDoc, anchor, input.program, null);

        if (
            !grant ||
            grant.revision !== input.revision ||
            grant.sourceHash !== hashProgram(input.source) ||
            grant.reads.length > 16 ||
            !bounded(grant, MAX_PROGRAM_GRANT_BYTES)
        ) {
            throw new Error("Unapproved program revision");
        }

        const state = await tx.doc(AgentDoc, id);
        const wanted = new Set(["codemode", ...grant.reads.map((r) => r.tool)]);
        const existing = new Set(
            [...agent.tools, ...agent.callable, ...agent.deferred].map((t) => t.name),
        );

        state.tools = [...wanted].filter((name) => existing.has(name));
        state.modelTools = [];
        state.extensions = [...extensions, PROGRAM_EXTENSION];
        delete state.model;
        const root = await tx.createTask(observation(app), input, {
            conversationId: id,
            ownership: { kind: "conversation" },
        });

        meta.program = { root, inputHash, grantHash: hashProgram(JSON.stringify(grant)) };

        return root;
    }, ctx);

    return { id, taskId };
}
