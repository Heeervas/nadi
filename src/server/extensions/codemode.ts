/**
 * Codemode runs JavaScript in QuickJS to batch or chain tool calls and filter their output. Nested calls go through
 * the same checks as direct calls, and Pi Durable journals them so the script can resume after a restart.
 */
import type { Context } from "@earendil-works/chord/context";
import type { ImageContent } from "@earendil-works/pi-ai";
import {
    CODEMODE_TOOL_NAME,
    CodemodeStoreDoc,
    createCodemodeExtension,
    createCodemodeTool,
    namespacesOf,
    type CodemodeGlobal,
    type CodemodeNestedCall,
    type CodemodeToolDetails,
} from "@earendil-works/pi-durable/codemode";
import {
    defineExtension,
    LiveDoc,
    NestedCallDoc,
    type Agent,
    type ConversationId,
    type PromptSection,
    type TaskId,
    type ToolExecutionApi,
    type ToolExecutionResult,
    type ToolTaskInput,
    type ToolRegistration,
} from "@earendil-works/pi-durable";
import { CodemodeBudgetDoc } from "../storage/docs.ts";
import type { NadiHost } from "../extension-runtime/host.ts";
import {
    pausableSandbox,
    SCRIPT_CALLS,
    SCRIPT_CONCURRENCY,
    TIMEOUT_NOTE,
} from "../nadi/tools/codemode-budget.ts";
import { COMPUTER_ENV_ID } from "../nadi/computer/computer.ts";

import { projectTrialTools } from "./nadi-evals/trial-runtime.ts";
import { limitRow } from "../runtime/limits.ts";
import type { EvalCard } from "./nadi-evals/tool-views.ts";

type CodemodeHost = Pick<
    NadiHost,
    | "codemodeSandbox"
    | "toolsAllowed"
    | "inspectTurnTools"
    | "useComputerTool"
    | "limit"
    | "trialToolView"
    | "trialRuntime"
> & { approvals?: NadiHost["approvals"] };

const BATCHING_HINT =
    "Prefer codemode to batch independent tool calls (3+ reads or searches), chain calls, or filter large outputs.";

/** pi-codemode's `MAX_STORE_TOTAL_CHARS`: what `store()` may hold per session, in key plus JSON characters. */
const STORE_LIMIT_CHARS = 1024 * 1024;
const NADI_DESCRIPTION = `Use Promise.allSettled for independent calls in sequential batches of at most ${SCRIPT_CONCURRENCY} concurrent calls (${SCRIPT_CALLS} total per script).
Direct-only tools are unavailable on \`tools\`. No setTimeout. The owner's script time (shown in the codemode section) caps timeout_ms; approval waits don't count.
\`await storeStats()\`: { totalChars, limitChars, keyCount, keys: [{ key, chars }] }, largest first, of the committed store.`;

async function storeStats(api: ToolExecutionApi, context: Context) {
    const values =
        (await api.snapshot(CodemodeStoreDoc, api.conversationId, context))?.values ?? {};
    // Counted as pi-codemode's store() counts: key length plus JSON text length.
    const keys = Object.entries(values)
        .map(([key, value]) => ({ key, chars: key.length + JSON.stringify(value).length }))
        .sort((a, b) => b.chars - a.chars);
    const totalChars = keys.reduce((total, { chars }) => total + chars, 0);

    return { totalChars, limitChars: STORE_LIMIT_CHARS, keyCount: keys.length, keys };
}

/** Journaled like every global, so a replayed script reads the answer its first run got. */
const STORE_STATS: CodemodeGlobal = {
    name: "storeStats",
    execute: (_args, api, context) => storeStats(api, context),
};

/** A full or nearly full store: name the largest keys, which a script can prune. */
async function storeNote(text: string, api: ToolExecutionApi, context: Context) {
    const stats = await storeStats(api, context);

    if (!text.includes("store is full") && stats.totalChars <= STORE_LIMIT_CHARS * 0.8) {
        return undefined;
    }

    const top = stats.keys.slice(0, 5).map(({ key, chars }) => `${JSON.stringify(key)} ${chars}`);

    return `Codemode store: ${stats.totalChars} of ${STORE_LIMIT_CHARS} characters used. Largest keys: ${top.join(", ")}. Prune with store(key, undefined).`;
}

function scriptSeconds(host: CodemodeHost, id: ConversationId) {
    return (
        host.trialRuntime?.(id)?.codemodeTimeoutSeconds ??
        host.limit?.("codemodeTimeoutSeconds") ??
        limitRow("codemodeTimeoutSeconds").default
    );
}

async function filterCodemodeAgent(
    host: CodemodeHost,
    id: ConversationId,
    original: Agent,
    context: Context,
    turn?: { taskId: TaskId; phase: "tool" | "generation" },
): Promise<Agent> {
    const agent = projectTrialTools(original, host.trialToolView?.(id));
    const candidates = [
        ...new Set([
            ...agent.tools.map(({ name }) => name),
            ...agent.callable.map(({ name }) => name),
        ]),
    ];
    const allowed =
        turn !== undefined && host.inspectTurnTools !== undefined
            ? (await host.inspectTurnTools(id, turn.taskId, turn.phase, candidates, context))
                  .allowed
            : await host.toolsAllowed(id, context);
    const callable = agent.callable.filter(
        ({ name }) => name !== CODEMODE_TOOL_NAME && allowed(name),
    );
    const namespaces = namespacesOf(agent.extensions);
    const available = new Set(callable.map(({ name }) => namespaces.get(name)?.name));

    return {
        ...agent,
        tools: agent.tools.filter(({ name }) => allowed(name)),
        callable,
        extensions: agent.extensions.filter(
            ({ namespace }) => namespace === undefined || available.has(namespace.name),
        ),
    };
}

function isEditor(name: string): boolean {
    return name === "write" || name === "edit";
}

type NestedArtifact = {
    id: string;
    title: string;
    version: number;
};

function artifactDetails(value: unknown): NestedArtifact | undefined {
    if (value === null || typeof value !== "object") {
        return undefined;
    }

    const { id, title, version } = value as Record<string, unknown>;

    const valid =
        typeof id === "string" &&
        id !== "" &&
        typeof title === "string" &&
        typeof version === "number" &&
        Number.isInteger(version) &&
        version > 0;

    return valid ? { id, title, version } : undefined;
}

function evalCardDetails(details: unknown): EvalCard | undefined {
    const card = (details as { evalCard?: EvalCard } | undefined)?.evalCard;

    // eval_run already projects the receipt; never copy its whole result into the parent.
    return typeof card?.runId === "string" && typeof card.manifestHash === "string"
        ? card
        : undefined;
}

function nestedReceipt(name: string, details: unknown) {
    if (name === "artifact") {
        const artifact = artifactDetails(details);

        return artifact && { artifact };
    }

    if (name === "eval_run") {
        const evalCard = evalCardDetails(details);

        return evalCard && { evalCard };
    }
}

type RecoveredCall = CodemodeNestedCall & {
    path?: string;
    artifact?: NestedArtifact;
    evalCard?: EvalCard;
};

function recoveredRow(
    id: number,
    input: ToolTaskInput,
    durationMs: number | undefined,
    details: unknown,
): RecoveredCall | undefined {
    if (input.kind !== "nested") {
        return undefined;
    }

    const {
        name,
        arguments: { path },
    } = input.call;

    if (isEditor(name) && typeof path === "string") {
        return { id, name, args: "", status: "ok", path, durationMs };
    }

    return { id, name, args: "", status: "ok", ...nestedReceipt(name, details), durationMs };
}

/** An expired replay returns before the VM can rebuild its rows. Recover every completed call, with edits and receipts. */
async function recoverNestedCalls(api: ToolExecutionApi, context: Context) {
    const calls: RecoveredCall[] = [];
    const budget = await api.snapshot(CodemodeBudgetDoc, api.taskId, context);

    if (budget !== undefined) {
        for (const rawId of Object.keys(budget.calls)) {
            const taskId = Number(rawId) as TaskId;

            if (!Number.isInteger(taskId)) {
                continue;
            }

            const task = await api.getTask(taskId, context);

            if (task?.state.status !== "terminal" || task.state.outcome.status !== "completed") {
                continue;
            }

            const input = task.input as ToolTaskInput;

            if (input.kind !== "nested") {
                continue;
            }

            const slot = await api.snapshot(NestedCallDoc, api.taskId, input.key, context);

            // The task receipt alone does not distinguish a tool error from a successful result.
            if (slot?.result?.isError !== false) {
                continue;
            }

            const match = /^c(\d+)$/.exec(input.key);
            const id = match ? Number(match[1]) : calls.length + 1;
            const row = recoveredRow(id, input, slot.result.durationMs, slot.result.details);

            if (row !== undefined) {
                calls.push(row);
            }
        }

        return calls.sort((a, b) => a.id - b.id);
    }

    for (let id = 1; id <= SCRIPT_CALLS; id++) {
        const slot = await api.snapshot(NestedCallDoc, api.taskId, `c${id}`, context);

        if (slot === undefined) {
            break;
        }

        if (slot.taskId === undefined || slot.result?.isError !== false) {
            continue;
        }

        const task = await api.getTask(slot.taskId, context);

        if (task?.state.status !== "terminal" || task.state.outcome.status !== "completed") {
            continue;
        }

        const row = recoveredRow(
            id,
            task.input as ToolTaskInput,
            slot.result.durationMs,
            slot.result.details,
        );

        if (row !== undefined) {
            calls.push(row);
        }
    }

    return calls;
}

/**
 * Changes needs the actual edit path; the transcript needs bounded artifact and eval receipts.
 */
async function enrichNestedCalls(
    details: CodemodeToolDetails,
    api: ToolExecutionApi,
    context: Context,
) {
    if (details.calls.length === 0) {
        const recovered = await recoverNestedCalls(api, context);

        const tagged = await historyTag(recovered, api, context);

        return { ...details, calls: recovered, ...(tagged ? { sessionHistory: true } : {}) };
    }

    const calls = await Promise.all(
        details.calls.map(async (row) => {
            if (isEditor(row.name)) {
                const key = `c${row.id}`;
                const taskId = (await api.snapshot(NestedCallDoc, api.taskId, key, context))
                    ?.taskId;
                const task = taskId === undefined ? undefined : await api.getTask(taskId, context);
                const input = task?.input as ToolTaskInput | undefined;
                const path = input?.kind === "nested" ? input.call.arguments.path : undefined;

                return typeof path === "string" ? { ...row, path } : row;
            }

            if (row.status === "ok" && (row.name === "artifact" || row.name === "eval_run")) {
                const slot = await api.snapshot(NestedCallDoc, api.taskId, `c${row.id}`, context);

                if (slot?.result?.isError !== false) {
                    return row;
                }

                return { ...row, ...nestedReceipt(row.name, slot.result.details) };
            }

            return row;
        }),
    );
    const tagged = await historyTag(details.calls, api, context);

    return { ...details, calls, ...(tagged ? { sessionHistory: true } : {}) };
}

/**
 * A nested result with Session history (a `session_read` read, or a `chat_search` page showing one) tags the whole
 * result, as those tools do: `chat_search` shows it back only to an owner's turn.
 */
async function historyTag(rows: { id: number }[], api: ToolExecutionApi, context: Context) {
    const slots = await Promise.all(
        rows.map((row) => api.snapshot(NestedCallDoc, api.taskId, `c${row.id}`, context)),
    );

    return slots.some(
        (slot) =>
            (slot?.result?.details as { sessionHistory?: unknown } | undefined)?.sessionHistory ===
            true,
    );
}

function isImage(value: unknown): value is ImageContent {
    return (
        value !== null &&
        typeof value === "object" &&
        "type" in value &&
        value.type === "image" &&
        "data" in value &&
        typeof value.data === "string" &&
        "mimeType" in value &&
        typeof value.mimeType === "string"
    );
}

type OutputBlock = NonNullable<ToolExecutionResult["output"]>[number];

function outputBytes(block: OutputBlock): number {
    return block.type === "image"
        ? Buffer.byteLength(block.data) + Buffer.byteLength(block.mimeType)
        : Buffer.byteLength(block.text);
}

/** Durable stores bounded content in each schema-less call's receipt, including on replay. */
async function* nestedImages(
    calls: readonly CodemodeNestedCall[],
    agent: Agent,
    api: ToolExecutionApi,
    context: Context,
) {
    for (const call of calls) {
        const registration = agent.callable.find(({ name }) => name === call.name);

        // Structured tool values are ordinary script data, not the tool's output blocks.
        if (call.status === "cancelled" || !registration || registration.structuredOutputSchema) {
            continue;
        }

        const slot = await api.snapshot(NestedCallDoc, api.taskId, `c${call.id}`, context);
        const value = slot?.result?.structuredOutput;

        for (const part of Array.isArray(value) ? value : [value]) {
            if (isImage(part)) {
                yield { type: part.type, data: part.data, mimeType: part.mimeType };
            }
        }
    }
}

async function appendNestedImages(
    output: readonly OutputBlock[],
    images: AsyncIterable<ImageContent>,
    maxBytes: number,
) {
    const content = [...output];
    const seen = new Set(output.flatMap((part) => (part.type === "image" ? [part.data] : [])));
    let remaining = maxBytes - output.reduce((total, part) => total + outputBytes(part), 0);

    for await (const image of images) {
        const bytes = outputBytes(image);

        if (seen.has(image.data) || bytes > remaining) {
            continue;
        }

        seen.add(image.data);
        remaining -= bytes;
        content.push(image);
    }

    return content;
}

async function renderCodemodeSection(
    host: CodemodeHost,
    sectionNow: (id: ConversationId) => PromptSection,
    input: Parameters<PromptSection["render"]>[0],
    context: Context,
) {
    if (!input.agent.tools.some(({ name }) => name === CODEMODE_TOOL_NAME)) {
        return undefined;
    }

    const live = await input.read?.snapshot?.(LiveDoc, input.conversationId, context);
    const taskId = live?.run?.taskId;
    const agent = await filterCodemodeAgent(
        host,
        input.conversationId,
        input.agent,
        context,
        taskId === undefined ? undefined : { taskId, phase: "generation" },
    );
    const offered = new Set(agent.tools.map(({ name }) => name));

    if (!offered.delete(CODEMODE_TOOL_NAME)) {
        return undefined;
    }

    const callable = agent.callable.filter(({ name }) => !offered.has(name));
    const catalog = await sectionNow(input.conversationId).render(
        { ...input, agent: { ...agent, callable } },
        context,
    );
    const hint = offered.size > 0 ? BATCHING_HINT : undefined;
    const limit = `Codemode script time here: ${scriptSeconds(host, input.conversationId)} s.`;

    return [hint, catalog, limit].filter(Boolean).join("\n\n");
}

export default function createCodemode(host: CodemodeHost) {
    // Native models.* bypasses the owner's classifier slot, caps and spend.
    // Keep it off; scripts use tools.classify.
    const nativeFor = (inlineBudget: number) =>
        createCodemodeExtension({ sandbox: host.codemodeSandbox, models: false, inlineBudget });
    const inlineTokens = () =>
        host.limit?.("codemodeInlineTokens") ?? limitRow("codemodeInlineTokens").default;
    let sectionBudget = inlineTokens();
    const native = nativeFor(sectionBudget);
    const tool = {
        ...native.tools![0]!,
        description: `${native.tools![0]!.description}\n\n${NADI_DESCRIPTION}`,
    };
    let section = native.sections![0]!;

    // The owner's budget for declarations listed up front (`codemodeInlineTokens`), read at each prompt.
    const sectionNow = (id: ConversationId) => {
        const budget = host.trialRuntime?.(id)?.codemodeInlineTokens ?? inlineTokens();

        if (budget !== sectionBudget) {
            section = nativeFor(budget).sections![0]!;
            sectionBudget = budget;
        }

        return section;
    };

    const wrapped: ToolRegistration = {
        ...tool,
        async execute(args, api, context) {
            const { agent, result } = await runScript(host, args, api, context);
            const notes = await notesFor(args, result, api, context);

            if (result.details === undefined) {
                return notes.length === 0 ? result : withNotes(result, result.output ?? [], notes);
            }

            const details = await enrichNestedCalls(
                result.details as CodemodeToolDetails,
                api,
                context,
            );
            const output = await appendNestedImages(
                result.output ?? [],
                nestedImages(details.calls, agent, api, context),
                tool.outputLimits?.maxBytes ?? 0,
            );

            return withNotes({ ...result, details }, output, notes);
        },
    };

    return defineExtension({
        ...native,
        name: "pocket-codemode",
        tools: [guardComputerCall(host, wrapped)],
        sections: [
            {
                ...native.sections![0]!,
                render: (input, context) => renderCodemodeSection(host, sectionNow, input, context),
            },
        ],
    });
}

/** Per call: the sandbox's clock pauses for this call's own approvals. */
async function runScript(
    host: CodemodeHost,
    args: unknown,
    api: ToolExecutionApi,
    context: Context,
) {
    const agent = await filterCodemodeAgent(
        host,
        api.conversationId,
        await api.agent(context),
        context,
        { taskId: api.taskId, phase: "tool" },
    );
    const run: ToolRegistration = createCodemodeTool({
        sandbox: pausableSandbox(host.codemodeSandbox, host.approvals, api, context),
        models: false,
        globals: [STORE_STATS],
    });
    const result = await run.execute(args, { ...api, agent: async () => agent }, context);

    return { agent, result };
}

/** The cap warning the budget hook left in the arguments, and a store note: one line each, after the output. */
async function notesFor(
    args: unknown,
    result: { output?: readonly OutputBlock[] },
    api: ToolExecutionApi,
    context: Context,
) {
    const note = (args as Record<string, unknown>)[TIMEOUT_NOTE];
    const capped = typeof note === "string" ? note : undefined;
    const text = (result.output ?? [])
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("\n");
    const store = await storeNote(text, api, context);

    return [capped, store].filter((note) => note !== undefined);
}

function withNotes<T extends object>(result: T, output: readonly OutputBlock[], notes: string[]) {
    return notes.length === 0
        ? { ...result, output: [...output] }
        : { ...result, output: [...output, { type: "text" as const, text: notes.join("\n") }] };
}

function guardComputerCall(host: CodemodeHost, tool: ToolRegistration): ToolRegistration {
    return {
        ...tool,
        execute(args, api, context) {
            const execute = () => tool.execute(args, api, context);

            return api.env?.id === COMPUTER_ENV_ID ? host.useComputerTool(execute) : execute();
        },
    };
}
