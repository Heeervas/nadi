import type { Context } from "@earendil-works/chord/context";
import type { ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import {
    NestedCallDoc,
    ToolTask,
    type EntryRecord,
    type ToolExecutionApi,
    type ToolTaskInput,
} from "@earendil-works/pi-durable";
import type { NadiHost } from "../../extension-runtime/host.ts";
import { SCRIPT_CALLS } from "../tools/codemode-budget.ts";
import type { FeedbackRoute, SanitizedFeedbackInput } from "./feedback-classifier.ts";
import {
    CALL_ID,
    TOOL_NAME,
    safeFeedbackIdentifier,
    sanitizeFeedbackText,
} from "./feedback-redact.ts";

export const REFERENCE_ERROR =
    "Referenced tool call could not be verified in this session. Omit callId for a manual report.";
const MISSING_RECENT_ERROR =
    "No recent failed call found for this tool. Pass callId if known, or omit attachRecentFailure for a manual report.";
const MAX_AMBIGUOUS_CALL_IDS = 5;

type FeedbackArguments = {
    tool: string;
    error: string;
    context: string;
    callId?: string;
    attachRecentFailure?: boolean;
    route?: FeedbackRoute;
    fieldNames?: string[];
    sessionId?: string;
};

type Call = {
    id: string;
    tool: string;
    route: "direct" | "codemode";
    failed: boolean;
    keys: string[];
};

function settledCodemodeCalls(result: ToolResultMessage): Call[] {
    const details = result.details;

    if (
        typeof details !== "object" ||
        details === null ||
        !("calls" in details) ||
        !Array.isArray(details.calls)
    ) {
        return [];
    }

    return details.calls.flatMap((row) => {
        if (row === null || typeof row !== "object" || Array.isArray(row)) {
            return [];
        }

        const { id, name, status } = row;

        if (
            typeof name !== "string" ||
            typeof id !== "number" ||
            !Number.isInteger(id) ||
            id < 1 ||
            id > SCRIPT_CALLS
        ) {
            return [];
        }

        if (status !== "ok" && status !== "error") {
            return [];
        }

        // Argument previews are opaque and may contain secrets. Do not read them, even for keys.
        return [
            {
                id: `${result.toolCallId}/c${id}`,
                tool: name,
                route: "codemode",
                failed: status === "error",
                keys: [],
            },
        ];
    });
}

function isCancelledDiagnostics(diagnostics: unknown): boolean {
    return (
        Array.isArray(diagnostics) &&
        diagnostics.some(
            (item) =>
                item !== null &&
                typeof item === "object" &&
                "code" in item &&
                (item.code === "aborted" || item.code === "interrupted"),
        )
    );
}

function pairToolResult(entry: EntryRecord, calls: readonly ToolCall[]): Call[] {
    const message = entry.model?.[0];

    if (entry.kind !== "pi.tool-result" || message?.role !== "toolResult") {
        return [];
    }

    const call = calls.find(
        ({ id, name }) => id === message.toolCallId && name === message.toolName,
    );

    if (call === undefined) {
        return [];
    }

    const data = entry.data as { diagnostics?: unknown } | undefined;
    const direct: Call = {
        id: call.id,
        tool: call.name,
        route: "direct",
        failed: message.isError && !isCancelledDiagnostics(data?.diagnostics),
        keys: Object.keys(call.arguments),
    };

    return call.name === "codemode" ? [direct, ...settledCodemodeCalls(message)] : [direct];
}

/** Pair results with calls in the same assistant round, keeping user turn boundaries intact. */
function settledHistory(entries: EntryRecord[]): { all: Call[]; turns: Call[][][] } {
    const all: Call[] = [];
    const turns: Call[][][] = [[]];
    let calls: ToolCall[] = [];

    for (const entry of entries.toReversed()) {
        const message = entry.model?.[0];

        if (message?.role === "user") {
            calls = [];
            turns.push([]);
            continue;
        }

        if (entry.kind === "pi.assistant" && message?.role === "assistant") {
            calls = message.content.filter((part) => part.type === "toolCall");

            if (calls.length !== 0) {
                turns.at(-1)!.push([]);
            }

            continue;
        }

        const paired = pairToolResult(entry, calls);

        if (paired.length > 0) {
            turns
                .at(-1)!
                .at(-1)!
                .push(...paired);
            all.push(...paired);
        }
    }

    return { all, turns };
}

function isOwnedSibling(
    task: Awaited<ReturnType<ToolExecutionApi["getTask"]>>,
    conversationId: ToolExecutionApi["conversationId"],
    parent: Extract<ToolTaskInput, { kind: "nested" }>,
    key: string,
): task is NonNullable<typeof task> & { input: Extract<ToolTaskInput, { kind: "nested" }> } {
    const input = task?.input as ToolTaskInput | undefined;

    return (
        task?.kind === ToolTask.definition.name &&
        task.conversationId === conversationId &&
        input?.kind === "nested" &&
        input.parent === parent.parent &&
        input.parentCallId === parent.parentCallId &&
        input.key === key
    );
}

async function liveSibling(
    api: ToolExecutionApi,
    parent: Extract<ToolTaskInput, { kind: "nested" }>,
    key: string,
    context: Context,
) {
    const slot = await api.snapshot(NestedCallDoc, parent.parent, key, context);

    if (!slot?.result || slot.taskId === undefined) {
        return undefined;
    }

    const task = await api.getTask(slot.taskId, context);

    if (!isOwnedSibling(task, api.conversationId, parent, key)) {
        return undefined;
    }

    const cancelled =
        (task.state.status === "terminal" && task.state.outcome.status === "aborted") ||
        isCancelledDiagnostics(slot.result.diagnostics);

    return {
        id: `${parent.parentCallId}/${key}`,
        tool: task.input.call.name,
        route: "codemode" as const,
        failed: slot.result.isError && !cancelled,
        keys: Object.keys(task.input.call.arguments),
    };
}

// The host has already proved that any nested invocation belongs to a live model-issued Codemode call.
async function liveCalls(api: ToolExecutionApi, reference: string | undefined, context: Context) {
    const task = await api.getTask(api.taskId, context);
    const input = task?.input as ToolTaskInput | undefined;

    if (input?.kind !== "nested") {
        return [];
    }

    if (reference !== undefined) {
        const prefix = `${input.parentCallId}/`;
        const key = reference.startsWith(prefix) ? reference.slice(prefix.length) : reference;

        if (!/^c[1-9]\d{0,2}$/.test(key)) {
            return [];
        }

        const call = await liveSibling(api, input, key, context);

        return call === undefined ? [] : [call];
    }

    const own = /^c([1-9]\d{0,2})$/.exec(input.key);
    const max = own === null ? SCRIPT_CALLS : Math.min(Number(own[1]) - 1, SCRIPT_CALLS);
    const calls: Call[] = [];

    for (let n = 1; n <= max; n++) {
        const call = await liveSibling(api, input, `c${n}`, context);

        if (call !== undefined) {
            calls.push(call);
        }
    }

    return calls;
}

function validVerifiedCall(call: Call | undefined): call is Call {
    return call !== undefined && CALL_ID.test(call.id) && safeFeedbackIdentifier(call.id, 261);
}

function selectExplicitCall(args: FeedbackArguments, all: Call[], live: Call[]): Call {
    const matches = all.filter(({ id }) => id === args.callId).concat(live);
    const call = matches.length === 1 ? matches[0] : undefined;

    if (!validVerifiedCall(call) || call.tool !== args.tool) {
        throw new Error(REFERENCE_ERROR);
    }

    return call;
}

function ambiguousRecentError(calls: readonly Call[]): string {
    const ids = [...new Set(calls.filter(validVerifiedCall).map(({ id }) => id))];

    if (ids.length === 0) {
        return MISSING_RECENT_ERROR;
    }

    const shown = ids.slice(0, MAX_AMBIGUOUS_CALL_IDS).join(", ");
    const more =
        ids.length > MAX_AMBIGUOUS_CALL_IDS ? `, +${ids.length - MAX_AMBIGUOUS_CALL_IDS} more` : "";

    return `Multiple recent failed calls found for this tool (${shown}${more}). Pass the exact callId, or omit attachRecentFailure for a manual report.`;
}

function selectRecentFailure(args: FeedbackArguments, turns: Call[][][], live: Call[]): Call {
    const currentTurn = turns.at(-1) ?? [];
    const previousTurn = turns.at(-2) ?? [];
    const currentRounds = currentTurn.toReversed();
    const windows = [
        [...(currentRounds[0] ?? []), ...live],
        ...currentRounds.slice(1),
        ...previousTurn.toReversed(),
    ];
    const matches = windows
        .map((round) => round.filter((call) => call.failed && call.tool === args.tool))
        .find((calls) => calls.length > 0);

    if (!matches?.length) {
        throw new Error(MISSING_RECENT_ERROR);
    }

    if (matches.length > 1) {
        throw new Error(ambiguousRecentError(matches));
    }

    const call = matches[0];

    if (!validVerifiedCall(call)) {
        throw new Error(MISSING_RECENT_ERROR);
    }

    return call;
}

function selectCall(
    args: FeedbackArguments,
    history: { all: Call[]; turns: Call[][][] },
    live: Call[],
): Call {
    return args.callId !== undefined
        ? selectExplicitCall(args, history.all, live)
        : selectRecentFailure(args, history.turns, live);
}

async function fieldNames(api: ToolExecutionApi, name: string, names: string[], context: Context) {
    if (names.length === 0) {
        return [];
    }

    const agent = await api.agent(context);
    const tool = [...agent.tools, ...agent.callable, ...agent.deferred].find(
        (tool) => tool.name === name,
    );
    const parameters = tool?.parameters;
    const keys = parameters && "properties" in parameters ? parameters.properties : undefined;

    if (keys === null || typeof keys !== "object") {
        return [];
    }

    return [...new Set(names)]
        .filter(
            (name) =>
                name.length > 0 && Object.hasOwn(keys, name) && safeFeedbackIdentifier(name, 128),
        )
        .slice(0, 64);
}

export async function prepareFeedback(
    host: Pick<NadiHost, "recentConversationEntries">,
    api: ToolExecutionApi,
    args: FeedbackArguments,
    context: Context,
): Promise<SanitizedFeedbackInput> {
    const sessionId = String(api.conversationId);
    const requestedSession = args.sessionId?.trim() || undefined;
    const requestedCallId = args.callId?.trim() || undefined;
    const normalized = { ...args, callId: requestedCallId, sessionId: requestedSession };

    if (requestedSession !== undefined && requestedSession !== sessionId) {
        throw new Error("sessionId does not match the current session.");
    }

    if (requestedCallId !== undefined && args.attachRecentFailure) {
        throw new Error("Pass callId or attachRecentFailure, not both.");
    }

    if (!TOOL_NAME.test(args.tool) || !safeFeedbackIdentifier(args.tool, 128)) {
        throw new Error(
            requestedCallId === undefined
                ? "Expected one canonical tool name (file one report per tool)."
                : REFERENCE_ERROR,
        );
    }

    const evidence = {
        sessionId,
        tool: args.tool,
        error: sanitizeFeedbackText(args.error, 4_000),
        context: sanitizeFeedbackText(args.context, 1_000),
    };
    const names = args.fieldNames ?? [];

    if (requestedCallId === undefined && !args.attachRecentFailure) {
        return {
            ...evidence,
            manual: true,
            verifiedCall: false,
            route: args.route ?? "unknown",
            fieldNames: await fieldNames(api, args.tool, names, context),
        };
    }

    const entries = await host.recentConversationEntries(
        api.conversationId,
        args.attachRecentFailure ? 40 : 250,
        context,
    );
    const live = await liveCalls(api, requestedCallId, context);
    const call = selectCall(normalized, settledHistory(entries), live);

    return {
        ...evidence,
        manual: false,
        verifiedCall: true,
        callId: call.id,
        route: call.route,
        fieldNames: await fieldNames(api, args.tool, [...call.keys, ...names], context),
    };
}
