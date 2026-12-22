// Eval trial flow: admit a task-owned conversation, collect evidence, release the workspace.
import { once } from "node:events";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
    BACKGROUND_CONTEXT as background,
    withAbortSignal,
    type Context,
} from "@earendil-works/chord/context";
import { attachmentImage } from "../../models/functions/tool-vision.ts";
import { tracksVisionAttachments } from "../../nadi/function-models/function-models.ts";
import type { ImageContent, Message, Models } from "@earendil-works/pi-ai";
import { lazyStream } from "@earendil-works/pi-ai/api/lazy";
import {
    estimateContextTokens,
    estimateTextAndImageContentTokens,
} from "@earendil-works/pi-ai/utils/estimate";
import {
    AssistantEntry,
    configure,
    GenerationTask,
    hook,
    InboxDoc,
    LiveDoc,
    ProviderDoc,
    type ConversationHandle,
    type ConversationId,
    type Cursor,
    type EntryRecord,
    type TaskId,
    type Tx,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { ConversationEnvOptions, NadiHost } from "../../extension-runtime/host.ts";
import { isolatedOutputCapProblem } from "../../models/providers/models.ts";
import { saveSpeed } from "../../models/providers/request-speed.ts";
import { CLAUDE_CLI_PROVIDER } from "../../nadi/function-models/claude-cli.ts";
import { formatDuration } from "../../nadi/tools/resource-signals.ts";
import { SubagentsDoc } from "../../storage/docs.ts";
import { saveEvidence, type TrialTraceTurn } from "./artifacts.ts";
import {
    changesSoFar,
    commandChecks,
    fileAssertions,
    finalChanges,
    textSnippet,
    traceChecks,
    VERIFICATION_TIMEOUT,
} from "./checks.ts";
import {
    answerChecks,
    EvalError,
    evalError,
    readFrozenConfig,
    trialToolNames,
    type FrozenConfig,
} from "./config.ts";
import { TOOL_EXTENSION_MAP } from "./trial-policy.ts";
import { assertGraderTree, checkPath } from "./inputs.ts";
import { traceCall, traceResult, type Receipt, type ToolTrace } from "./run-record.ts";
import type { Run, Runtime, Trial } from "./runner.ts";
import { SandboxCleanupError, type EvalSandbox } from "./sandbox.ts";
import {
    frozenFolder,
    prepareWorkspace,
    progressFile,
    runFolder,
    trialFolder,
} from "./workspace.ts";

export const TRIAL_EXTENSION_NAME = "noid-evals-trial";
const PROGRESS_MS = 60_000;

type Usage = NonNullable<Trial["usage"]>;
type Limits = FrozenConfig["effective"]["limits"];
// Generation and compaction both pass the conversation’s ProviderDoc session ID.
const budgets = new Map<string, TrialBudget>();
const total = (u: Usage) => u.input + u.output + u.cacheRead + u.cacheWrite;

type Active = Map<ConversationId, FrozenConfig>;
type Started = Map<ConversationId, number>;
type Generation = {
    answer: string;
    usage: Trial["usage"];
    rounds: number;
    turns: TrialTraceTurn[];
    trace: ToolTrace[] | undefined;
    failure?: Pick<Receipt, "outcome" | "detail">;
};
type Attempt = { run: Run; trial: Trial; api: Runtime; config: FrozenConfig; stop: AbortSignal };
const cellOf = ({ caseIndex, arm }: Trial) => `${caseIndex + 1}-${arm + 1}`;

function describeTools(message: Message, descriptions: Record<string, string>): Message {
    if (message.role !== "system" || message.toolsAdded === undefined) {
        return message;
    }

    const toolsAdded = message.toolsAdded.map((tool) => {
        const description = Object.hasOwn(descriptions, tool.name)
            ? descriptions[tool.name]
            : undefined;

        return description === undefined ? tool : { ...tool, description };
    });

    return { ...message, toolsAdded };
}

export function trialToolDescriptionsHook(active: Active) {
    return hook(GenerationTask, {
        beforeRequest({ messages }, { conversationId }) {
            const descriptions = active.get(conversationId)?.effective.toolDescriptions;

            if (descriptions !== undefined) {
                // Durable stores tool selection by name; edit the request's declarations, not the registry.
                return {
                    messages: messages.map((message) => describeTools(message, descriptions)),
                };
            }
        },
    });
}

function botSetup(api: Runtime, config: FrozenConfig) {
    const trial = config.botTrial;
    const { tools, modelTools, deferredTools, compaction } = config.effective;

    if (!trial?.runtime || !trial.bot || !trial.functionModels || !modelTools || !deferredTools) {
        return evalError("Incomplete bot trial. Preview again.");
    }

    const extensions = trial.extensions.map(
        (name) =>
            api.registry.extension(name) ?? evalError("Trial extension is not loaded: " + name),
    );
    const selected = tools.map((name) => {
        const owner = extensions.find((ext) => ext.name === TOOL_EXTENSION_MAP[name]);

        return (
            owner?.tools?.find((tool) => tool.name === name) ??
            evalError("Missing bot trial registration: " + name)
        );
    });
    const { reserveTokens, keepRecentTokens } = trial.runtime;

    return {
        extensions,
        effective: selected,
        modelTools: modelTools.map(
            (name) =>
                selected.find((t) => t.name === name) ?? evalError("Unknown model tool: " + name),
        ),
        compaction: {
            enabled: compaction ?? false,
            backgroundTokens: 0,
            reserveTokens,
            keepRecentTokens,
        },
    };
}

function minimalSetup(api: Runtime, config: FrozenConfig) {
    const { tools, codemode, subagents } = config.effective;
    const names = [
        "coding-tools",
        ...(subagents ? ["pocket-subagents", "pocket-agent-teams"] : []),
        ...(codemode ? ["pocket-codemode", "noid-codemode-budget"] : []),
        ...(tools.includes("vision_analyze") ? ["noid-vision"] : []),
        ...(tools.includes("classify") ? ["noid-classify"] : []),
        TRIAL_EXTENSION_NAME,
    ];
    const extensions = names.map(
        (name) =>
            api.registry.extension(name) ?? evalError(`Trial extension is not loaded: ${name}.`),
    );
    const selected = [...trialToolNames(config.effective), ...(subagents ? ["team"] : [])];
    const registrations = extensions.flatMap((extension) => extension.tools ?? []);
    const effective = selected.map(
        (name) =>
            registrations.find((tool) => tool.name === name) ??
            evalError(`Trial tool is not loaded: ${name}.`),
    );
    const compaction = { enabled: config.effective.compaction ?? false, backgroundTokens: 0 };

    return { extensions, effective, modelTools: null, compaction };
}

async function createTrial(
    api: Runtime,
    run: Run,
    trial: Trial,
    config: FrozenConfig,
    ctx: Context,
) {
    const { limits, harness } = config.effective;
    const { extensions, effective, modelTools, compaction } =
        harness === "bot" ? botSetup(api, config) : minimalSetup(api, config);
    const slash = config.model.indexOf("/");
    let id: ConversationId | undefined;

    await api.commit(async (tx) => {
        const child = await tx.createConversation({
            ownership: { kind: "task", taskId: api.taskId as TaskId },
        });

        id = child.id;

        await configure(tx, id, {
            cwd: `eval://${run.id}/${trial.id}`,
            model: {
                provider: config.model.slice(0, slash),
                modelId: config.model.slice(slash + 1),
            },
            thinkingLevel: config.thinking,
            maxTurns: limits.maxRounds,
            extensions,
            tools: effective,
            modelTools,
            // Keep summaries inside the trial, even if the harness has model-specific overrides.
            compaction: { ...compaction, modelOverrides: { [config.model]: compaction } },
            instructions: `Work only on this eval task. Use the isolated trial workspace and finish with your answer. Limits: ${formatDuration(limits.maxSeconds * 1000)}, ${limits.maxRounds} rounds, ${limits.maxTokens.toLocaleString("en-US")} tokens.`,
        });

        if (config.effective.requestSpeed !== undefined) {
            await saveSpeed(tx, id, config.effective.requestSpeed ? "fast" : "normal");
        }

        return undefined;
    }, ctx);

    return (
        (await api.conversation(id!, ctx)) ??
        evalError("Eval trial conversation could not be opened.")
    );
}

type ChatRequest = Parameters<Models["streamSimple"]>;
type ClassifierInput = Parameters<NonNullable<ConversationEnvOptions["admitClassifier"]>>[1];

export function trialSharedPromptCache(session?: string) {
    return session ? budgets.get(session)?.sharedPromptCache : undefined;
}

class TrialBudget {
    readonly sharedPromptCache?: boolean;
    readonly usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    readonly signal: AbortSignal;
    readonly sessions: Set<string>;
    readonly #abort = new AbortController();
    readonly #limits: Limits;
    readonly #cap: number;
    #released = new AbortController();
    #reason?: "turn_limit" | "token_limit";
    #used = 0;
    #reservedTokens = 0;
    #reservedOutput = 0;

    constructor(limits: Limits, root: string, lifetime: AbortSignal, sharedPromptCache?: boolean) {
        this.sharedPromptCache = sharedPromptCache;
        this.#limits = limits;
        this.#cap = limits.maxOutputTokens ?? limits.maxTokens;
        this.signal = AbortSignal.any([lifetime, this.#abort.signal]);
        this.sessions = new Set([root]);
    }

    get reason() {
        return this.#reason;
    }

    #hit(next: NonNullable<TrialBudget["reason"]>) {
        this.#reason ??= next;
        this.#abort.abort(new Error(next));
    }

    #checkRound() {
        if (!this.signal.aborted && this.#used >= this.#limits.maxRounds) {
            this.#hit("turn_limit");
        }
    }

    #room(input: number) {
        return Math.min(
            this.#limits.maxTokens - total(this.usage) - this.#reservedTokens - input,
            this.#cap - this.usage.output - this.#reservedOutput,
        );
    }

    async #acquire<T>(
        input: number,
        minimum: number,
        signal: AbortSignal,
        claim: (room: number) => T,
    ) {
        this.#checkRound();

        while (!signal.aborted) {
            const room = this.#room(input);

            if (room >= minimum) {
                return claim(room);
            }

            if (this.#reservedOutput === 0) {
                this.#hit("token_limit");

                return;
            }

            await once(AbortSignal.any([signal, this.#released.signal]), "abort");
            this.#checkRound();
        }
    }

    #reserve(input: number, output: number) {
        this.#used++;
        this.#reservedOutput += output;
        this.#reservedTokens += input + output;

        return (usage?: Usage) => {
            this.#reservedOutput -= output;
            this.#reservedTokens -= input + output;
            const spent = this.usage;

            if (usage !== undefined) {
                spent.input += usage.input;
                spent.output += usage.output;
                spent.cacheRead += usage.cacheRead;
                spent.cacheWrite += usage.cacheWrite;
            }

            if (total(spent) >= this.#limits.maxTokens || spent.output >= this.#cap) {
                this.#hit("token_limit");
            }

            this.#released.abort();
            this.#released = new AbortController();
        };
    }

    admitClassifier(
        contextWindow: number,
        { state, questions, images }: ClassifierInput,
        signal: AbortSignal,
    ) {
        const estimate = estimateTextAndImageContentTokens([
            { type: "text", text: JSON.stringify({ state, questions }) },
            ...(images ?? []),
        ]);
        const input = Math.min(contextWindow || Infinity, 2 * estimate + 32);

        // The classifier API has no output clamp. Peers wait while it holds the remaining room.
        return this.#acquire(input, 1, AbortSignal.any([this.signal, signal]), (output) => ({
            signal: this.signal,
            settle: this.#reserve(input, output),
        }));
    }

    admit([model, context, options]: ChatRequest, signal: AbortSignal) {
        const isClaudeCli =
            model.provider === CLAUDE_CLI_PROVIDER || model.api === CLAUDE_CLI_PROVIDER;
        const capProblem = !isClaudeCli && isolatedOutputCapProblem(model);

        if (capProblem) {
            throw new Error(capProblem);
        }

        const estimate = 2 * estimateContextTokens(context.messages).tokens + 32;
        const input = Math.min(model.contextWindow || Infinity, estimate);
        const thinking =
            options?.reasoning &&
            ["anthropic-messages", "bedrock-converse-stream"].includes(model.api);
        const minimum = thinking ? 2048 : model.api.endsWith("responses") ? 16 : 1;

        return this.#acquire(input, minimum, signal, (available) => {
            if (isClaudeCli) {
                // No output clamp: hold the remaining room until the CLI reports usage.
                return { maxTokens: undefined, model, settle: this.#reserve(input, available) };
            }

            const share = Math.max(minimum, Math.floor(available / this.sessions.size));
            const maxTokens = Math.min(share, options?.maxTokens ?? Infinity, model.maxTokens - 1);
            // Adaptive thinking honors maxTokens; legacy clamps answer + thinking to the model ceiling.
            const requestModel = thinking ? { ...model, maxTokens } : model;

            return { maxTokens, model: requestModel, settle: this.#reserve(input, maxTokens) };
        });
    }
}

export async function inheritTrialBudget(tx: Tx, source: ConversationId, child: ConversationId) {
    const budget = budgets.get((await tx.doc(ProviderDoc, source)).sessionId);

    if (budget) {
        const id = (await tx.doc(ProviderDoc, child)).sessionId;

        budget.sessions.add(id);
        budgets.set(id, budget);
    }
}

export function installTrialBudget(models: Pick<Models, "streamSimple">) {
    const stream = models.streamSimple.bind(models);

    models.streamSimple = (model, input, opts) => {
        const budget = opts?.sessionId ? budgets.get(opts.sessionId) : undefined;

        if (!budget) {
            return stream(model, input, opts);
        }

        const { maxTokens: _requested, signal: caller, ...rest } = opts ?? {};
        const signal = caller ? AbortSignal.any([budget.signal, caller]) : budget.signal;
        const base = { ...rest, signal, deferred: false, maxRetries: 0 };
        let admitted: Awaited<ReturnType<TrialBudget["admit"]>>;

        const start = async () => {
            admitted = await budget.admit([model, input, opts], signal);
            signal.throwIfAborted();
            const { model: target, maxTokens } = admitted!;

            return stream(target, input, maxTokens === undefined ? base : { ...base, maxTokens });
        };

        return lazyStream(model, start, { onResult: (r) => admitted?.settle(r?.usage) }, signal);
    };
}

type SubState = { reporters: Record<string, TaskId>; courier?: TaskId } | undefined;

async function pendingTasks(api: Runtime, sub: SubState, ctx: Context) {
    const ids = sub ? [...Object.values(sub.reporters), ...(sub.courier ? [sub.courier] : [])] : [];
    const tasks = await Promise.all(ids.map((id) => api.getTask(id, ctx)));

    return ids.filter((_, i) => tasks[i]?.state.status !== "terminal");
}

const isSettled = (sub: SubState, next: SubState, idle: boolean) =>
    idle &&
    sub?.courier === next?.courier &&
    Object.keys(sub?.reporters ?? {}).length === Object.keys(next?.reporters ?? {}).length;

async function waitUntilSettled(api: Runtime, child: ConversationHandle, ctx: Context) {
    for (;;) {
        await child.waitForIdle(ctx);
        const sub = await api.snapshot(SubagentsDoc, child.id, ctx);
        const live = await api.snapshot(LiveDoc, child.id, ctx);

        if (live?.runFailure !== undefined) {
            return live.runFailure.reason;
        }

        const pending = await pendingTasks(api, sub, ctx);

        if (pending.length) {
            await Promise.all(pending.map((id) => api.waitForTask(id, ctx)));
            continue;
        }

        const next = await api.snapshot(SubagentsDoc, child.id, ctx);
        const after = await api.snapshot(LiveDoc, child.id, ctx);
        const inbox = await api.snapshot(InboxDoc, child.id, ctx);

        if (isSettled(sub, next, after?.run === undefined && !inbox?.items.length)) {
            return after?.runFailure?.reason;
        }
    }
}

async function stopTrialTree(child: ConversationHandle) {
    await child.abort(withAbortSignal(AbortSignal.timeout(3000), background), { background: true });
}

function outcomeFor(reason: string | undefined, length: boolean): Generation["failure"] {
    if (reason === "turn_limit") {
        return { outcome: "limit", detail: "Trial reached maxRounds." };
    }

    if (reason === "time_limit") {
        return { outcome: "limit", detail: "Trial reached its wall-clock limit." };
    }

    if (reason === "token_limit" || length) {
        return { outcome: "limit", detail: "Trial reached its token or provider output limit." };
    }

    if (reason) {
        return {
            outcome: "model error",
            detail: "The model did not complete. Check model and provider status.",
        };
    }
}

const textOf = (c?: readonly { type: string; text?: string }[]) =>
    c?.flatMap((i) => (i.type === "text" && i.text ? [i.text] : [])).join("\n") ?? "";

type Peer = { agent: string; id: ConversationId };

function traceEntry(
    message: Message,
    turn: TrialTraceTurn | undefined,
    pending: Map<string, ToolTrace>,
) {
    if (turn?.stopReason === "toolUse" && message.role === "assistant") {
        return message.content.flatMap((block) => {
            if (block.type !== "toolCall") {
                return [];
            }

            const call = traceCall(block, 0);

            pending.set(block.id, call);

            return [call];
        });
    }

    if (message.role === "toolResult") {
        traceResult(pending.get(message.toolCallId), message);
        pending.delete(message.toolCallId);
    }
}

function committedTurn(agent: string, entry: EntryRecord) {
    const msg = AssistantEntry.is(entry) ? entry.model?.[0] : undefined;

    if (msg?.role !== "assistant") {
        return;
    }

    const text = textOf(msg.content);
    const tools = msg.content.flatMap((i) => (i.type === "toolCall" ? [i.name] : []));

    return {
        agent,
        conversationId: Number(entry.conversationId),
        entryId: Number(entry.id),
        stopReason: msg.stopReason,
        timestamp: msg.timestamp,
        ...(text ? { text: textSnippet(text, 4096) } : {}),
        ...(tools.length ? { tools } : {}),
    } satisfies TrialTraceTurn;
}

function scanActivity() {
    const turns: TrialTraceTurn[] = [];
    let callsByTurn: Map<number, ToolTrace[]> | undefined = new Map();

    return {
        turns,
        get callsByTurn() {
            return callsByTurn;
        },
        recorder(agent: string) {
            const pending = new Map<string, ToolTrace>();

            return (entry: EntryRecord) => {
                const turn = committedTurn(agent, entry);
                const message = entry.model?.[0];

                if (turn) {
                    turns.push(turn);
                }

                if (!callsByTurn || !message) {
                    return;
                }

                try {
                    const calls = traceEntry(message, turn, pending);

                    if (turn && calls) {
                        callsByTurn.set(turn.entryId, calls);
                    }
                } catch {
                    callsByTurn = undefined;
                    pending.clear();
                }
            };
        },
    };
}

async function collectTurns(api: Runtime, peers: readonly Peer[], ctx: Context) {
    const activity = scanActivity();

    for (const { agent, id } of peers) {
        const record = activity.recorder(agent);
        let cursor: Cursor | undefined;

        do {
            await api.commit(async (tx) => {
                const page = await tx.scanEntries(
                    { conversationId: id, order: "ascending" },
                    128,
                    cursor,
                );

                page.items.forEach(record);
                cursor = page.next;
            }, ctx);
        } while (cursor !== undefined);
    }

    const { turns, callsByTurn } = activity;
    let rounds = 0;
    const trace: ToolTrace[] = [];

    for (const turn of turns.sort((a, b) => a.entryId - b.entryId)) {
        rounds += Number(turn.stopReason === "toolUse");

        for (const call of callsByTurn?.get(turn.entryId) ?? []) {
            call.turn = rounds;
            trace.push(call);
        }
    }

    return { rounds, turns, trace: callsByTurn ? trace : undefined };
}

async function generation(
    api: Runtime,
    id: ConversationId,
    reason: string | undefined,
    usage: Trial["usage"],
    ctx: Context,
): Promise<Generation> {
    const view = await api.context(id, ctx);
    const sub = await api.snapshot(SubagentsDoc, id, ctx);
    const last = view.messages.findLast((message) => message.role === "assistant");
    const peers: Peer[] = [
        { agent: "trial", id },
        ...Object.entries(sub?.agents ?? {}).map(([agent, r]) => ({ agent, id: r.conversationId })),
    ];

    return {
        answer: textOf(last?.content),
        usage,
        ...(await collectTurns(api, peers, ctx)),
        failure: outcomeFor(reason, last?.stopReason === "length"),
    };
}

function trialLease({ botTrial, effective, minimalRuntime }: FrozenConfig): ConversationEnvOptions {
    if (!botTrial) {
        return { runtime: minimalRuntime };
    }

    const { extensions: _owners, ...lease } = botTrial;
    const { deferredTools, toolDescriptions } = effective;
    const { visionModel, classifyModel } = lease.functionModels;

    return {
        ...lease,
        visionModel,
        classifyModel,
        toolView: { deferredTools: deferredTools!, toolDescriptions },
    };
}

function trialInput({ prompt, botTrial, effective }: FrozenConfig, image?: ImageContent) {
    if (!image) {
        return prompt;
    }

    const track = tracksVisionAttachments(botTrial?.functionModels.visionMode);

    return [
        { type: "text" as const, text: prompt },
        track ? attachmentImage(image, effective.image!) : image,
    ];
}

async function askTrial(
    host: NadiHost,
    active: Active,
    started: Started,
    attempt: Attempt,
    env: ExecutionEnv,
    image?: ImageContent,
) {
    const { api, config, run, trial, stop } = attempt;
    const ctx = withAbortSignal(stop, background);
    const { limits } = config.effective;
    const left = remainingMs(api, trial, limits.maxSeconds);

    if (left <= 0) {
        return {
            answer: "",
            usage: null,
            rounds: 0,
            turns: [],
            trace: [],
            failure: outcomeFor("time_limit", false),
        } satisfies Generation;
    }

    const deadline = phaseSignal(stop, left);
    const child = await createTrial(api, run, trial, config, ctx);
    const session = (await api.snapshot(ProviderDoc, child.id, ctx))!.sessionId;
    const { visionModel, classifyModel } = config.effective;
    const sharedCache = config.botTrial?.runtime.sharedPromptCache;
    const budget = new TrialBudget(limits, session, deadline, sharedCache);
    const release = host.registerConversationEnv(child.id, env, {
        subagentProfiles: config.subagentProfiles?.map(({ tools, ...p }) => ({
            ...p,
            toolSelection: tools ? { tools } : {},
        })),
        visionModel,
        classifyModel,
        ...trialLease(config),
        admitClassifier: budget.admitClassifier.bind(budget),
    });

    budgets.set(session, budget);

    const revoke = () => {
        active.delete(child.id);
        started.delete(child.id);
        budget.sessions.forEach((id) => budgets.delete(id));
        release();
    };

    active.set(child.id, config);
    started.set(child.id, trial.startedAt ?? api.now());
    const waitCtx = withAbortSignal(budget.signal, background);
    let reason: string | undefined;

    try {
        const submission = await child.submit(
            {
                type: "input",
                content: trialInput(config, image),
                requestId: host.requestFor(run.ownerId, `eval-${run.id}-${trial.id}`),
            },
            waitCtx,
        );
        const result = await submission.wait(waitCtx);

        reason =
            result.reason ??
            (config.effective.subagents ? await waitUntilSettled(api, child, waitCtx) : undefined);
        budget.signal.throwIfAborted();
    } catch (error) {
        stop.throwIfAborted();

        if (!budget.signal.aborted) {
            throw error;
        }

        reason = budget.reason ?? "time_limit";
    } finally {
        await stopTrialTree(child).finally(revoke);
    }

    return generation(api, child.id, reason, budget.usage, ctx);
}

function remainingMs(api: Runtime, trial: Trial, maxSeconds: number) {
    return maxSeconds * 1000 - (api.now() - trial.startedAt!);
}

function phaseSignal(stop: AbortSignal, leftMs: number) {
    return leftMs <= 0
        ? AbortSignal.abort(new Error("Trial wall-clock limit elapsed."))
        : AbortSignal.any([stop, AbortSignal.timeout(leftMs)]);
}

function trialOutcome(
    checks: { passed: boolean }[],
    assertions: Awaited<ReturnType<typeof fileAssertions>>,
    commands: Awaited<ReturnType<typeof commandChecks>>,
    expected?: string,
) {
    const timeout =
        commands.find((check) => check.executionError === "limit")?.error ??
        assertions.find(({ detail }) => detail === VERIFICATION_TIMEOUT)?.detail;
    const unavailable = commands.find(({ exitCode }) => exitCode === null);

    if (timeout) {
        return { outcome: "limit", detail: timeout } as const;
    }

    if (unavailable) {
        return { outcome: "tool call", detail: unavailable.error ?? "Verifier error." } as const;
    }

    if (!checks.length && !assertions.length && !commands.length) {
        return { outcome: "not_judged" } as const;
    }

    const failed =
        [...checks, ...assertions].some(({ passed }) => !passed) ||
        commands.some(({ exitCode }) => typeof exitCode === "number" && exitCode !== 0);

    return { outcome: failed ? (expected ? "expected" : "failed") : "passed" } as const;
}

/** Keep a copy of the trial's changes on the Host every minute. Returns how to end it. */
function keepProgress({ run, trial, stop }: Attempt, env: ExecutionEnv, baseRef: string) {
    const path = progressFile(run.runDir!, trial.id);
    let saving: Promise<void> | undefined;

    const save = async () => {
        const diff = await changesSoFar(env, baseRef, withAbortSignal(stop, background));

        if (diff !== "") {
            await checkPath(path);
            await mkdir(dirname(path), { mode: 0o700, recursive: true });
            await writeFile(`${path}.tmp`, diff, { mode: 0o600 });
            await rename(`${path}.tmp`, path);
        }
    };

    const timer = setInterval(() => {
        // A copy that fails leaves the one before it.
        saving ??= save()
            .catch(() => {})
            .finally(() => {
                saving = undefined;
            });
    }, PROGRESS_MS);

    return async () => {
        clearInterval(timer);
        await saving;
    };
}

async function collectTrial(
    attempt: Attempt,
    env: ExecutionEnv,
    baseRef: string,
    result: Generation,
): Promise<Receipt> {
    const { config, run, trial, api, stop } = attempt;
    const remainingSeconds = () =>
        remainingMs(api, trial, config.effective.limits.maxSeconds) / 1000;
    const verifyCtx = withAbortSignal(stop, background);
    const commands = await commandChecks(env, config, verifyCtx, remainingSeconds);
    const assertions = await fileAssertions(env, config, verifyCtx, remainingSeconds);
    const evidenceCtx = withAbortSignal(
        AbortSignal.any([stop, AbortSignal.timeout(60_000)]),
        background,
    );
    const { paths, diff, truncated } = await finalChanges(env, baseRef, evidenceCtx);
    const checks = answerChecks(config.answerChecks, result.answer);
    const traceGrades = traceChecks(run.spec.traceChecks, result.trace);
    const artifacts = await saveEvidence(
        env,
        trialFolder(run.runDir!, trial.id),
        {
            config,
            answer: result.answer,
            usage: result.usage,
            answerChecks: checks,
            commandChecks: commands,
            fileAssertions: assertions,
            diff,
            changed: paths,
            trace: result.turns,
        },
        evidenceCtx,
    );

    return {
        ...trialOutcome([...checks, ...traceGrades], assertions, commands, trial.expected),
        ...result.failure,
        answer: textSnippet(result.answer, 16 * 1024),
        checks,
        usage: result.usage,
        rounds: result.rounds,
        trace: result.trace,
        traceChecks: traceGrades.length ? traceGrades : undefined,
        seconds: Math.max(0, (api.now() - trial.startedAt!) / 1000),
        artifacts,
        commandChecks: commands.map((check) => ({
            ...check,
            log: textSnippet(check.log, 4096),
            truncated: check.truncated || Buffer.byteLength(check.log) > 4096,
        })),
        fileAssertions: assertions,
        diffSummary: {
            filesChanged: paths.length,
            preview: textSnippet(diff, 8192),
            truncated: truncated || Buffer.byteLength(diff) > 8192,
        },
    };
}

export class TrialWorker {
    readonly active: Active = new Map();
    readonly started: Started = new Map();
    readonly #host: NadiHost;
    readonly #sandbox: EvalSandbox;

    constructor(host: NadiHost, sandbox: EvalSandbox) {
        this.#host = host;
        this.#sandbox = sandbox;
    }

    async #execute(run: Run, trial: Trial, api: Runtime, stop: AbortSignal) {
        if (
            !run.settingsSnapshot ||
            !run.runDir ||
            !trial.configHash ||
            run.runDir !== runFolder(run.settingsSnapshot, run.templateId, run.id)
        ) {
            return evalError("Missing frozen trial configuration. Create a new preview.");
        }

        const folder = frozenFolder(run.runDir, cellOf(trial));

        await checkPath(folder);

        const config = await readFrozenConfig(folder, trial.configHash);
        const setupSignal = phaseSignal(
            stop,
            remainingMs(api, trial, config.effective.limits.maxSeconds),
        );
        const prepared = await prepareWorkspace(
            join(folder, "input"),
            config.inputHash,
            config.exclusions,
            config.start,
            setupSignal,
            config.effective.image,
        );

        try {
            const sandbox = await this.#sandbox.open(
                run.id,
                trial.id,
                config.effective,
                prepared.workspace,
                phaseSignal(stop, remainingMs(api, trial, config.effective.limits.maxSeconds)),
            );

            try {
                const attempt = { run, trial, api, config, stop };
                const endProgress = keepProgress(attempt, sandbox.env, sandbox.baseRef);
                const result = await askTrial(
                    this.#host,
                    this.active,
                    this.started,
                    attempt,
                    sandbox.env,
                    prepared.image,
                ).finally(endProgress);
                const grader = config.graderHash ? join(folder, "grader") : undefined;

                if (grader !== undefined) {
                    await assertGraderTree(grader, config.graderHash);
                }

                const verifier = await sandbox.verify(grader, stop);

                try {
                    const receipt = await collectTrial(
                        attempt,
                        verifier.env,
                        sandbox.baseRef,
                        result,
                    );

                    await rm(progressFile(run.runDir, trial.id), { force: true });

                    return receipt;
                } finally {
                    await verifier.close();
                }
            } finally {
                await sandbox.close();
            }
        } finally {
            await prepared.cleanup();
        }
    }

    async execute(run: Run, trial: Trial, api: Runtime, stop: AbortSignal): Promise<Receipt> {
        try {
            return await this.#execute(run, trial, api, stop);
        } catch (error) {
            if (error instanceof SandboxCleanupError) {
                throw error;
            }

            const elapsed =
                !stop.aborted &&
                trial.ev1b &&
                remainingMs(api, trial, trial.ev1b.limits.maxSeconds) <= 0;

            return {
                outcome: stop.aborted ? "interrupted" : elapsed ? "limit" : "model error",
                usage: null,
                detail: elapsed
                    ? "Trial wall-clock limit elapsed."
                    : error instanceof EvalError && !stop.aborted
                      ? error.message
                      : "Trial could not finish its setup, execution or evidence capture. Check Docker and the eval workspace.",
            };
        }
    }
}
