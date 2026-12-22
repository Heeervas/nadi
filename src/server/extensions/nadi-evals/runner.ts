import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import {
    defineDoc,
    defineTask,
    type ConversationId,
    type TaskId,
    type TaskRuntime,
    type Tx,
} from "@earendil-works/pi-durable";
import type { IsolatedCompletionResult, NadiHost } from "../../extension-runtime/host.ts";
import {
    asConversationId,
    checkConversation,
    EvalQueue,
    interrupt,
    interruptTrial,
    selectRun,
    RunConflict,
    RunNotFound,
    RunsDoc,
    TASK_KIND,
    rejectQueued,
} from "./queue.ts";
import { writeReport } from "./artifacts.ts";
import {
    DOCKER_EXECUTOR,
    EXECUTOR_VERSION,
    runSnapshot,
    type Rating,
    type Receipt,
    type Run,
    type Template,
    type Trial,
} from "./run-record.ts";
import { EvalSandbox, SandboxCleanupError } from "./sandbox.ts";
import { TrialWorker } from "./trial-worker.ts";
import {
    concurrencyOf,
    defaultSettings,
    freezeStart,
    makeRunFolder,
    type EvalSettings,
    type SettingsSnapshot,
} from "./workspace.ts";
import {
    answerChecks,
    freezeTrialConfiguration,
    materializeConfiguration,
    MAX_ANSWER_BYTES,
} from "./config.ts";
import { evalError, sha256 } from "./shared.ts";
import {
    caseConfiguration,
    costCard,
    detectEV1bRequirements,
    dockerExampleMarkdown,
    exampleMarkdown,
    parseEval,
    templateRecord,
    type EvalSpec,
} from "./template.ts";

const context = BACKGROUND_CONTEXT;

export { caseRatingLabels, verdicts } from "./run-record.ts";
export type { Outcome, Rating, Run, Template, Trial } from "./run-record.ts";

export const TemplatesDoc = defineDoc<{ templates: Template[] }>({
    kind: "x.noid-evals.templates",
    scope: "session",
    version: 1,
    initial: () => ({
        templates: [
            templateRecord("skill-text-ab", exampleMarkdown),
            templateRecord("docker-skill-deliverable", dockerExampleMarkdown),
        ],
    }),
    checkpointWhen: () => true,
});

export const SettingsDoc = defineDoc<EvalSettings>({
    kind: "x.noid-evals.settings",
    scope: "session",
    version: 1,
    initial: defaultSettings,
    checkpointWhen: () => true,
});

export async function templates(tx: Tx): Promise<Template[]> {
    return copyJson((await tx.doc(TemplatesDoc)).templates) as Template[];
}

export async function updateTemplateLifecycle(tx: Tx, id: string, archived?: boolean) {
    const { templates } = await tx.doc(TemplatesDoc);
    const index = templates.findIndex((template) => template.id === id);

    if (index === -1) {
        throw new RunNotFound("No such eval template.");
    }

    if (archived === undefined) {
        templates.splice(index, 1);
    } else {
        templates[index]!.archived = archived;
    }
}

export async function saveTemplate(
    tx: Tx,
    template: Template,
    expectedRevision?: string,
): Promise<void> {
    const doc = await tx.doc(TemplatesDoc);
    const index = doc.templates.findIndex(({ id }) => id === template.id);
    const expected = expectedRevision?.trim() || undefined;

    if (index === -1) {
        if (expected !== undefined) {
            throw new RunConflict("No existing template matches that revision.");
        }

        doc.templates.push(template);

        return;
    }

    const existing = doc.templates[index]!;

    if (expected === undefined) {
        throw new RunConflict(
            "A template with this name already exists. Supply expectedRevision to update it.",
        );
    }

    if (existing.revision !== expected) {
        throw new RunConflict("The template changed since it was loaded. Reload before saving.");
    }

    doc.templates[index] =
        existing.archived === undefined ? template : { ...template, archived: existing.archived };
}

function modelName(host: NadiHost, config: Trial["materialized"]["thinking"], model?: string) {
    if (model === undefined) {
        return evalError("Every EV1a trial needs an explicit model.");
    }

    let ref;

    try {
        ref = host.resolveModel(model);
    } catch (error) {
        return evalError(error instanceof Error ? error.message : "Model is unavailable.");
    }

    const exact = `${ref.provider}/${ref.modelId}`;
    const capProblem = host.isolatedModelProblem(exact);

    if (capProblem !== undefined) {
        return evalError(capProblem);
    }

    if (config !== undefined && !host.modelInfo(exact)?.thinkingLevels.includes(config)) {
        return evalError(`Model ${exact} does not support thinking ${config}.`);
    }

    return exact;
}

function freezeTrials(host: NadiHost, spec: EvalSpec): Trial[] {
    const trials: Trial[] = [];
    let bytes = 0;

    for (const [caseIndex, testCase] of spec.cases.entries()) {
        for (const [arm, armSpec] of spec.arms.entries()) {
            const { config, expected } = caseConfiguration(spec, armSpec, testCase);
            const model = modelName(host, config.thinking, config.model);
            const materialized = materializeConfiguration(
                config,
                testCase,
                model,
                spec.answerChecks ?? [],
            );

            for (let repetition = 1; repetition <= spec.runs; repetition++) {
                bytes += Buffer.byteLength(JSON.stringify(materialized));

                if (bytes > 4 * 1024 * 1024) {
                    evalError("Frozen trial inputs exceed 4 MiB; split this suite.");
                }

                trials.push({
                    id: `${caseIndex + 1}-${arm + 1}-${repetition}`,
                    arm,
                    caseIndex,
                    repetition,
                    materialized,
                    ...(expected === undefined ? {} : { expected }),
                    phase: "pending",
                    usage: null,
                });
            }
        }
    }

    return trials;
}

type Manifest = Pick<
    Run,
    | "executorVersion"
    | "templateId"
    | "templateRevision"
    | "conversationId"
    | "ownerId"
    | "spec"
    | "trials"
    | "cost"
    | "requiresEV1b"
>;

function hashManifest(manifest: Manifest): string {
    const {
        executorVersion,
        templateId,
        templateRevision,
        conversationId,
        ownerId,
        spec,
        trials,
        cost,
        requiresEV1b,
    } = manifest;
    const inputs = trials.map(({ id, arm, caseIndex, repetition, materialized, expected }) => ({
        id,
        arm,
        caseIndex,
        repetition,
        materialized,
        expected,
    }));

    return sha256(
        JSON.stringify({
            executorVersion,
            templateId,
            templateRevision,
            conversationId,
            ownerId,
            spec,
            inputs,
            cost,
            requiresEV1b,
        }),
    );
}

function previewIsolated(
    host: NadiHost,
    template: Template,
    ownerId: string,
    conversationId: ConversationId,
    spec: EvalSpec,
): Run {
    const requiresEV1b: string[] = [];
    const trials = freezeTrials(host, spec);
    const manifest = {
        executorVersion: EXECUTOR_VERSION,
        templateId: template.id,
        templateRevision: template.revision,
        conversationId: String(conversationId),
        ownerId,
        spec,
        trials,
        cost: costCard(trials.map(({ materialized }) => materialized)),
        requiresEV1b,
    } as const;

    return {
        ...manifest,
        id: randomUUID(),
        name: template.name,
        createdAt: Date.now(),
        manifestHash: hashManifest(manifest),
        state: "preview",
    };
}

function hashDockerManifest(run: Run): string {
    return sha256(
        JSON.stringify({
            id: run.id,
            executorVersion: run.executorVersion,
            templateId: run.templateId,
            templateRevision: run.templateRevision,
            conversationId: run.conversationId,
            ownerId: run.ownerId,
            spec: run.spec,
            concurrency: run.concurrency,
            settingsSnapshot: run.settingsSnapshot,
            runDir: run.runDir,
            cost: run.cost,
            requiresEV1b: run.requiresEV1b,
            inputs: run.trials.map(
                ({ id, arm, caseIndex, repetition, materialized, ev1b, configHash, expected }) => ({
                    id,
                    arm,
                    caseIndex,
                    repetition,
                    materialized,
                    ev1b,
                    configHash,
                    expected,
                }),
            ),
        }),
    );
}

async function freezeDockerTrials(
    host: NadiHost,
    runDir: string,
    settings: SettingsSnapshot,
    suite: string,
    spec: EvalSpec,
    signal: AbortSignal,
) {
    const trials: Trial[] = [];

    for (const [caseIndex, testCase] of spec.cases.entries()) {
        const start = await freezeStart(settings, suite, testCase.start, signal);

        for (const [arm, armSpec] of spec.arms.entries()) {
            signal.throwIfAborted();

            const { config, expected } = caseConfiguration(spec, armSpec, testCase);
            const cell = `${caseIndex + 1}-${arm + 1}`;
            const { effective, configHash, model } = await freezeTrialConfiguration(host, {
                runDir,
                cell,
                spec,
                testCase,
                start,
                config,
                signal,
            });
            const materialized = {
                ...model,
                prompt: "",
                answerChecks: [],
                maxOutputTokens: effective.limits.maxOutputTokens ?? effective.limits.maxTokens,
                perTrialSeconds: effective.limits.maxSeconds,
            };

            for (let repetition = 1; repetition <= spec.runs; repetition++) {
                trials.push({
                    id: `${cell}-${repetition}`,
                    arm,
                    caseIndex,
                    repetition,
                    materialized,
                    ev1b: effective,
                    configHash,
                    ...(expected === undefined ? {} : { expected }),
                    phase: "pending",
                    usage: null,
                });
            }
        }
    }

    return trials;
}

function dockerCost(trials: Trial[]) {
    return {
        ...costCard(trials.map(({ materialized }) => materialized)),
        maxCalls: trials.reduce((sum, trial) => sum + trial.ev1b!.limits.maxRounds, 0),
        caveat: "Docker trials charge the owner's spend totals, not the session budget. Limits apply cumulatively per trial (total tokens including cache, optional output tokens, rounds and wall-clock time). Opt-in compaction adds model calls and counts towards token and time limits. An in-flight response can exceed a token limit or still bill after Stop.",
    };
}

/** Display only: the stored cost and manifest inputs are unchanged. */
export function dockerApprovalBudget(run: Run) {
    if (run.executorVersion !== DOCKER_EXECUTOR) {
        return undefined;
    }

    const limits = run.trials.map(({ ev1b }) => ev1b!.limits);
    const outputCaps = limits.flatMap(({ maxOutputTokens }) =>
        maxOutputTokens === undefined ? [] : [maxOutputTokens],
    );

    return {
        maxRoundsAcrossTrials: run.cost.maxCalls,
        maxBudgetPerTrial: {
            maxRounds: Math.max(...limits.map(({ maxRounds }) => maxRounds)),
            maxTokens: Math.max(...limits.map(({ maxTokens }) => maxTokens)),
            maxOutputTokens: outputCaps.length ? Math.max(...outputCaps) : undefined,
            maxSeconds: run.cost.perTrialSeconds,
        },
    };
}

function requireSupported(spec: EvalSpec) {
    if (spec.judge) {
        return evalError(
            "A model judge is reserved for EV2; use deterministic answerChecks instead.",
        );
    }

    const configs = [
        spec.base,
        ...spec.arms.map((arm) => arm.overrides),
        ...spec.cases.map((c) => c.requirements),
    ];

    if (configs.some((config) => config?.tools?.declarations !== undefined)) {
        return evalError(
            "tools.declarations is not supported; use tools.agent to select built-in tools.",
        );
    }
}

export async function preview(
    host: NadiHost,
    template: Template,
    ownerId: string,
    conversationId: ConversationId,
    settings = defaultSettings(),
    override?: unknown,
    signal = new AbortController().signal,
): Promise<Run> {
    const spec = parseEval(template.markdown);
    const concurrency = concurrencyOf(override === undefined ? settings.concurrency : override);

    requireSupported(spec);

    if (!detectEV1bRequirements(spec).length) {
        return previewIsolated(host, template, ownerId, conversationId, spec);
    }

    const { evalsRoot, repoRoots } = settings;
    const settingsSnapshot = { evalsRoot, repoRoots };
    const id = randomUUID();
    const runDir = await makeRunFolder(settingsSnapshot, template.id, id);

    try {
        const trials = await freezeDockerTrials(
            host,
            runDir,
            settingsSnapshot,
            template.id,
            spec,
            signal,
        );
        const run: Run = {
            id,
            runDir,
            concurrency,
            settingsSnapshot,
            name: template.name,
            executorVersion: DOCKER_EXECUTOR,
            templateId: template.id,
            templateRevision: template.revision,
            conversationId: String(conversationId),
            ownerId,
            spec,
            manifestHash: "",
            state: "preview",
            createdAt: Date.now(),
            cost: dockerCost(trials),
            requiresEV1b: [],
            trials,
        };

        return { ...run, manifestHash: hashDockerManifest(run) };
    } catch (error) {
        await rm(runDir, { force: true, recursive: true });

        throw error;
    }
}

export async function savePreview(tx: Tx, run: Run): Promise<void> {
    await checkConversation(tx, run.conversationId);

    const suite = (await tx.doc(TemplatesDoc)).templates.find(({ id }) => id === run.templateId);

    if (suite?.revision !== run.templateRevision) {
        throw new RunConflict("The template changed. Preview its current revision.");
    }

    (await tx.doc(RunsDoc)).runs.push(run);
}

const finished = { status: "terminal", outcome: { status: "completed", result: null } } as const;

type Step = { phase: "run" };
export type Runtime = TaskRuntime<{ runId: string }, Step, null, object>;

function boundRun(runs: Run[], id: string, api: Runtime) {
    return runs.find(
        (run) => run.id === id && run.taskId === String(api.taskId) && run.state === "running",
    );
}

async function dispatch(api: Runtime, id: string, signal: AbortSignal) {
    let next: Trial | undefined;

    await api.commit(async (tx) => {
        const run = boundRun((await tx.doc(RunsDoc)).runs, id, api);
        const trial = run?.trials.find(({ phase }) => phase === "pending");

        if (!signal.aborted && trial) {
            trial.phase = "dispatching";
            trial.startedAt = api.now();
            next = copyJson(trial) as Trial;
        }

        return undefined;
    }, context);

    return next;
}

function evaluate(reply: IsolatedCompletionResult, trial: Trial, seconds: number): Receipt {
    const bytes = Buffer.from(reply.text);
    const truncated = bytes.length > MAX_ANSWER_BYTES;
    const answer = new TextDecoder().decode(bytes.subarray(0, MAX_ANSWER_BYTES), {
        stream: truncated,
    });
    const base = { answer, seconds, usage: reply.usage };

    if (reply.toolCallsRejected) {
        return {
            ...base,
            outcome: "tool call",
            detail: "The model requested a tool; none was dispatched.",
        };
    }

    if (reply.stopReason === "error" || reply.stopReason === "aborted") {
        // Provider errors may echo credentials or request headers. Keep them out of durable reports.
        return {
            ...base,
            outcome: "model error",
            detail: `Provider returned ${reply.stopReason}.`,
        };
    }

    if (truncated || reply.stopReason === "length") {
        return { ...base, outcome: "limit", detail: "Answer exceeded its output limit." };
    }

    const checks = answerChecks(trial.materialized.answerChecks, answer);

    if (checks.length === 0) {
        return { ...base, outcome: "not_judged", checks };
    }

    const passed = checks.every((check) => check.passed);
    const outcome = passed ? "passed" : trial.expected ? "expected" : "failed";

    return { ...base, outcome, checks };
}

async function executeTrial(
    host: NadiHost,
    api: Runtime,
    trial: Trial,
    payerId: string,
    stop: AbortSignal,
): Promise<Receipt> {
    const { answerChecks: _checks, perTrialSeconds, ...request } = trial.materialized;
    const deadline = AbortSignal.timeout(perTrialSeconds * 1000);
    const signal = AbortSignal.any([api.signal, stop, deadline]);
    const elapsed = () => Math.max(0, (api.now() - trial.startedAt!) / 1000);
    let reply: IsolatedCompletionResult;

    try {
        signal.throwIfAborted();
        reply = await host.completeIsolated({
            ...request,
            payerId,
            conversationId: api.conversationId,
            signal,
        });
    } catch {
        return {
            outcome: deadline.aborted ? "limit" : "model error",
            usage: null,
            seconds: elapsed(),
            detail: "Completion unavailable; check model sign-in, spend limits or provider status. Usage unknown.",
        };
    }

    if (deadline.aborted) {
        return {
            outcome: "limit",
            usage: reply.usage,
            seconds: elapsed(),
            detail: "Trial deadline elapsed; an in-flight request can still bill.",
        };
    }

    return evaluate(reply, trial, elapsed());
}

function record(api: Runtime, id: string, trialId: string, receipt: Receipt, stop: AbortSignal) {
    return api.commit(async (tx) => {
        const run = boundRun((await tx.doc(RunsDoc)).runs, id, api);
        const trial = run?.trials.find(
            (trial) => trial.id === trialId && trial.phase === "dispatching",
        );

        if (trial && !stop.aborted) {
            Object.assign(trial, receipt, { phase: "done" });
        }

        return undefined;
    }, context);
}

function runForTask(runs: readonly Run[], id: string, api: Runtime) {
    return runs.find((run) => run.id === id && run.taskId === String(api.taskId));
}

async function settleRun(api: Runtime, id: string, stop: AbortSignal, cleanupPending?: boolean) {
    let report: Run | undefined;

    await api.commit(async (tx) => {
        const run = runForTask((await tx.doc(RunsDoc)).runs, id, api);

        if (run?.state === "running") {
            if (stop.aborted || run.trials.some(({ phase }) => phase !== "done")) {
                interrupt(run);
            } else {
                run.state = "done";
            }
        }

        if (run && cleanupPending !== undefined) {
            run.cleanupPending = cleanupPending;
        }

        report = run && runSnapshot(run);

        return undefined;
    }, context);

    return report;
}

function checkFrozen(run: Run) {
    const docker = run.executorVersion === DOCKER_EXECUTOR;

    if (!docker && run.executorVersion !== EXECUTOR_VERSION) {
        throw new RunConflict("Unsupported eval executor. Preview again.");
    }

    if (run.requiresEV1b.length > 0) {
        throw new RunConflict(
            "This preview requires EV1b. Create a fresh preview before approving.",
        );
    }

    if ((docker ? hashDockerManifest(run) : hashManifest(run)) !== run.manifestHash) {
        throw new RunConflict("The stored trial inputs do not match this approval. Preview again.");
    }

    if (
        !run.trials.some(({ phase }) => phase === "pending") ||
        run.trials.some(({ phase }) => phase === "dispatching")
    ) {
        throw new RunConflict("An eval requires pending trials and no unsettled dispatches.");
    }
}

export class EvalRunner {
    readonly #host: NadiHost;
    readonly #sandbox: EvalSandbox;
    readonly worker: TrialWorker;
    readonly #controllers = new Map<string, AbortController>();
    readonly queue: EvalQueue;
    #disposed = false;

    constructor(host: NadiHost) {
        this.#host = host;
        this.#sandbox = new EvalSandbox(host);
        this.worker = new TrialWorker(host, this.#sandbox);
        this.queue = new EvalQueue(host, this, checkFrozen);
    }

    async reapOrphans() {
        const read = await this.#host.whenReady();

        if (read && !this.#disposed) {
            await this.#sandbox.reap(
                async () =>
                    new Set(
                        ((await read.snapshot(RunsDoc, context))?.runs ?? [])
                            .filter(({ state }) => state === "running")
                            .map(({ id }) => id),
                    ),
            );
        }
    }

    readonly task = defineTask<{ runId: string }, Step, null>({
        name: TASK_KIND,
        version: 1,
        initial: () => ({ phase: "run" }),
        phases: { run: (task, api) => this.#run(task.input.runId, api) },
        abort: (task, api) => this.#abortTask(task.input.runId, api),
    });

    get disposed(): boolean {
        return this.#disposed;
    }

    dispose(): void {
        this.#disposed = true;
        this.queue.dispose();

        for (const controller of this.#controllers.values()) {
            controller.abort();
        }
    }

    admit(tx: Tx, id: string, ownerId: string, mode: "approve" | "resume", hash: string) {
        return this.queue.enqueueOrStart(tx, id, ownerId, mode, hash);
    }

    async isBusy(tx: Tx, run: Run) {
        const task = run.taskId ? await tx.task(Number(run.taskId) as TaskId) : undefined;

        return (
            this.#controllers.has(run.id) ||
            (task?.kind === TASK_KIND && task.state.status !== "terminal")
        );
    }

    async archive(tx: Tx, id: string, ownerId: string, archived: boolean) {
        const run = selectRun((await tx.doc(RunsDoc)).runs, id, ownerId);

        rejectQueued(run);

        if (run.state === "running") {
            throw new RunConflict("Stop the eval before changing its archive status.");
        }

        run.archived = archived;
    }

    async remove(tx: Tx, id: string, ownerId: string) {
        const doc = await tx.doc(RunsDoc);
        const run = selectRun(doc.runs, id, ownerId);

        rejectQueued(run);

        if (run.state === "running" || run.cleanupPending || (await this.isBusy(tx, run))) {
            throw new RunConflict("Stop the eval and wait for cleanup before deleting it.");
        }

        doc.runs = doc.runs.filter((item) => item.id !== id || item.ownerId !== ownerId);

        return runSnapshot(run);
    }

    async stop(tx: Tx, id: string, ownerId: string): Promise<Run> {
        const run = selectRun((await tx.doc(RunsDoc)).runs, id, ownerId);

        if (run.state === "queued") {
            throw new RunConflict("Remove the queued eval from the queue instead of stopping it.");
        }

        if (run.state === "done") {
            throw new RunConflict("A finished eval cannot be stopped.");
        }

        interruptTrial(run);
        run.state = "cancelled";

        return runSnapshot(run);
    }

    abort(id: string): void {
        this.#controllers.get(id)?.abort();
    }

    async rate(tx: Tx, id: string, ownerId: string, rating: Rating): Promise<Run> {
        const run = selectRun((await tx.doc(RunsDoc)).runs, id, ownerId);

        rejectQueued(run);

        if (run.state === "preview" || run.state === "running") {
            throw new RunConflict("Rate an eval after it finishes, pauses or is stopped.");
        }

        run.rating = rating;

        return runSnapshot(run);
    }

    async reapRun(
        run: Run,
        activeRuns: () => Promise<ReadonlySet<string>> = async () => new Set(),
    ) {
        if (run.executorVersion !== DOCKER_EXECUTOR) {
            return;
        }

        try {
            if (!(await this.#sandbox.reap(activeRuns, run.id))) {
                return false;
            }

            this.#host.notice(
                "warning",
                `Eval run ${run.id} still has a pre-cutover container. Settle it before retrying.`,
                "owner",
            );
        } catch {
            this.#host.notice(
                "warning",
                "Could not reconcile eval containers for this run. Check Docker before retrying it.",
                "owner",
            );
        }

        return true;
    }

    async #writeReport(run: Run | undefined) {
        if (run) {
            await writeReport(run, this.#host.limit?.("evalReportAnswerChars")).catch(() => {
                this.#host.notice(
                    "warning",
                    "Could not write the eval report. Run details remain available in Evals.",
                    "owner",
                );
            });
        }
    }

    async #abortTask(id: string, api: Runtime) {
        const run = runForTask((await api.snapshot(RunsDoc, context))?.runs ?? [], id, api);

        this.abort(id);

        const cleanupPending = run && (await this.reapRun(run));

        await this.#writeReport(await settleRun(api, id, AbortSignal.abort(), cleanupPending));
        await api.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
        this.queue.wake();
    }

    async #work(run: Run, api: Runtime, signal: AbortSignal) {
        const docker = run.executorVersion === DOCKER_EXECUTOR;

        while (!signal.aborted) {
            if (docker && this.#host.heldBack(asConversationId(run.conversationId)) !== undefined) {
                break;
            }

            const trial = await dispatch(api, run.id, signal);

            if (!trial) {
                break;
            }

            const receipt = docker
                ? await this.worker.execute(run, trial, api, signal)
                : await executeTrial(this.#host, api, trial, run.ownerId, signal);

            await record(api, run.id, trial.id, receipt, signal);
        }
    }

    async #run(id: string, api: Runtime): Promise<void> {
        const run = boundRun((await api.snapshot(RunsDoc, context))?.runs ?? [], id, api);

        if (!run) {
            await api.commit(() => finished, context);
            this.queue.wake();

            return;
        }

        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, api.signal]);

        this.#controllers.set(id, controller);
        let cleanupPending: boolean | undefined;
        let terminal = false;

        try {
            if (this.#disposed || run.trials.some(({ phase }) => phase === "dispatching")) {
                controller.abort();
                cleanupPending = await this.reapRun(run);
            } else {
                const slots =
                    run.executorVersion === DOCKER_EXECUTOR ? concurrencyOf(run.concurrency) : 1;
                const workers = Array.from({ length: slots }, () =>
                    this.#work(run, api, signal).catch((error: unknown) => {
                        controller.abort();

                        if (error instanceof SandboxCleanupError) {
                            cleanupPending = true;
                            this.#host.notice("warning", error.message, "owner");
                        }

                        throw error;
                    }),
                );

                await Promise.allSettled(workers);
            }

            if (!api.signal.aborted) {
                await this.#writeReport(await settleRun(api, id, signal, cleanupPending));
                await api.commit(() => finished, context);
                terminal = true;
            }
        } finally {
            this.#controllers.delete(id);

            if (terminal) {
                this.queue.wake();
            }
        }
    }
}
