import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
    defineDoc,
    type ConversationId,
    type TaskId,
    type ToolExecutionApi,
    type Tx,
} from "@earendil-works/pi-durable";
import type { NadiHost } from "../../extension-runtime/host.ts";
import { isDeletedInTx } from "../../sessions/lifecycle/session-cleanup.ts";
import { DOCKER_EXECUTOR, runSnapshot, type Run, type RunView } from "./run-record.ts";
import type { EvalRunner } from "./runner.ts";

export const TASK_KIND = "x.noid-evals.run";

export const RunsDoc = defineDoc<{ runs: Run[] }>({
    kind: "x.noid-evals.runs",
    scope: "session",
    version: 1,
    initial: () => ({ runs: [] }),
    checkpointWhen: () => true,
});

export class RunConflict extends Error {}
export class RunNotFound extends Error {}

export const asConversationId = (id: string) => Number(id) as ConversationId;

export async function checkConversation(tx: Tx, id: string): Promise<void> {
    const conversationId = asConversationId(id);

    if (await isDeletedInTx(tx, conversationId)) {
        throw new RunNotFound("This session was removed.");
    }

    const conversation = await tx.conversation(conversationId);

    if (conversation === undefined || conversation.owner !== undefined) {
        throw new RunNotFound("No such owner-visible session.");
    }
}

export function selectRun<T extends Run>(runs: T[], id: string, ownerId: string): T {
    const run = runs.find((run) => run.id === id && run.ownerId === ownerId);

    if (run === undefined) {
        throw new RunNotFound("No such eval run.");
    }

    return run;
}

export function interruptTrial(run: Run): void {
    for (const trial of run.trials.filter(({ phase }) => phase === "dispatching")) {
        trial.phase = "done";
        trial.outcome = "interrupted";
        trial.usage = null;
        trial.detail =
            "Provider request interrupted; usage unknown (installation spend totals may include this attempt).";
    }
}

export function interrupt(run: Run): void {
    interruptTrial(run);
    run.state = "paused";
}

async function reconcile(tx: Tx, run: Run): Promise<void> {
    if (run.state !== "running") {
        return;
    }

    const task = run.taskId === undefined ? undefined : await tx.task(Number(run.taskId) as TaskId);

    if (task?.kind !== TASK_KIND || task.state.status === "terminal") {
        interrupt(run);
    }
}

export async function reconcileRuns(tx: Tx, ownerId?: string, id?: string) {
    const { runs } = await tx.doc(RunsDoc);
    const selected = runs.filter(
        (run) =>
            (ownerId === undefined || run.ownerId === ownerId) &&
            (id === undefined || run.id === id),
    );

    for (const run of selected) {
        await reconcile(tx, run);
    }
}

export async function readOwnerRuns(
    api: Pick<ToolExecutionApi, "snapshot" | "commit">,
    ctx: Context,
    ownerId: string,
    id?: string,
) {
    const snapshot = async () => (await api.snapshot(RunsDoc, ctx))?.runs ?? [];
    let runs = await snapshot();

    const needsReconcile = ({ state, ownerId: owner, id: runId }: Run) =>
        state === "running" && owner === ownerId && (id === undefined || runId === id);

    if (runs.some(needsReconcile)) {
        await api.commit((tx) => reconcileRuns(tx, ownerId, id), BACKGROUND_CONTEXT);

        runs = await snapshot();
    }

    return projectQueue(runs.filter((run) => run.ownerId === ownerId));
}

function fifo(runs: Run[]) {
    return runs
        .filter((run) => run.state === "queued")
        .sort(
            (a, b) =>
                (a.queuedAt ?? a.createdAt) - (b.queuedAt ?? b.createdAt) ||
                a.id.localeCompare(b.id),
        );
}

function projectQueue(runs: Run[]): RunView[] {
    const positions = new Map(fifo(runs).map(({ id }, index) => [id, index + 1]));

    return runs.map((run) =>
        run.state === "queued" ? { ...run, queuePosition: positions.get(run.id)! } : run,
    );
}

export function rejectQueued(run: Run) {
    if (run.state === "queued") {
        throw new RunConflict("Remove the eval from the queue first.");
    }
}

function unqueue(run: Run) {
    if (run.state !== "queued") {
        throw new RunConflict("This eval is not queued.");
    }

    const settled = run.trials.some(({ phase }) => phase === "done");

    run.state = run.queuedFrom ?? (settled ? "paused" : "preview");
    delete run.queuedAt;
    delete run.queuedFrom;
}

export async function dequeue(tx: Tx, id: string, ownerId: string) {
    const run = selectRun((await tx.doc(RunsDoc)).runs, id, ownerId);

    unqueue(run);

    return runSnapshot(run);
}

export async function clearQueue(tx: Tx, ownerId: string) {
    const runs = fifo((await tx.doc(RunsDoc)).runs).filter((run) => run.ownerId === ownerId);

    runs.forEach(unqueue);

    return { cleared: runs.length, runs: runs.map(runSnapshot) };
}

/** RunsDoc owns the queue. Only Docker cleanup runs outside the serialized Durable transition. */
export class EvalQueue {
    readonly #host: NadiHost;
    readonly #runner: EvalRunner;
    readonly #checkFrozen: (run: Run) => void;
    #unsubscribe?: () => void;
    #tail = Promise.resolve();
    #retry?: NodeJS.Timeout;

    constructor(host: NadiHost, runner: EvalRunner, checkFrozen: (run: Run) => void) {
        this.#host = host;
        this.#runner = runner;
        this.#checkFrozen = checkFrozen;
    }

    start() {
        this.#unsubscribe = this.#host.onResumeAll(() => this.wake());
        void this.#host.whenReady().then((ready) => {
            if (ready && !this.#runner.disposed) {
                this.wake();
            }
        });
    }

    dispose() {
        this.#unsubscribe?.();
        clearTimeout(this.#retry);
    }

    #checkEnabled() {
        if (this.#runner.disposed || !this.#host.hasExtension("noid-evals")) {
            throw new RunConflict("Evals was disabled before launch.");
        }
    }

    async #blocked(tx: Tx, runs: Run[]) {
        for (const run of runs) {
            if (
                run.state === "running" ||
                run.cleanupPending ||
                (await this.#runner.isBusy(tx, run))
            ) {
                return true;
            }
        }

        return false;
    }

    async #launch(tx: Tx, run: Run) {
        this.#checkEnabled();

        if (this.#host.isPausedAll()) {
            return;
        }

        const taskId = await tx.createTask(
            this.#runner.task,
            { runId: run.id },
            {
                ownership: { kind: "conversation" },
                conversationId: asConversationId(run.conversationId),
                background: true,
                ...(run.executorVersion === DOCKER_EXECUTOR ? { abandonOnRestart: true } : {}),
            },
        );

        this.#checkEnabled();
        run.taskId = String(taskId);
        run.state = "running";
        delete run.queuedAt;
        delete run.queuedFrom;
    }

    async enqueueOrStart(
        tx: Tx,
        id: string,
        ownerId: string,
        mode: "approve" | "resume",
        hash: string,
    ): Promise<RunView> {
        await reconcileRuns(tx);
        const { runs } = await tx.doc(RunsDoc);
        const run = selectRun(runs, id, ownerId);
        const state = mode === "approve" ? "preview" : "paused";

        if (run.state !== state || run.manifestHash !== hash) {
            throw new RunConflict(
                `Eval ${mode} requires a ${state} run and the exact manifest hash.`,
            );
        }

        this.#checkFrozen(run);
        await checkConversation(tx, run.conversationId);
        const wait =
            runs.some((other) => other.state === "queued") || (await this.#blocked(tx, runs));

        this.#checkEnabled();

        if (!wait && !this.#host.isPausedAll()) {
            await this.#launch(tx, run);

            return runSnapshot(run);
        }

        run.state = "queued";
        run.queuedAt = Date.now();
        run.queuedFrom = state;

        return {
            ...runSnapshot(run),
            queuePosition: fifo(runs).findIndex((item) => item.id === id) + 1,
        };
    }

    async #drain(tx: Tx) {
        await reconcileRuns(tx);
        const { runs } = await tx.doc(RunsDoc);

        this.#checkEnabled();
        const skipped: string[] = [];

        if (this.#host.isPausedAll() || (await this.#blocked(tx, runs))) {
            return skipped;
        }

        for (const run of fifo(runs)) {
            try {
                this.#checkFrozen(run);
                await checkConversation(tx, run.conversationId);
            } catch (error) {
                if (!(error instanceof RunConflict || error instanceof RunNotFound)) {
                    throw error;
                }

                unqueue(run);
                skipped.push(`Eval ${run.id} removed from queue: ${error.message}`);
                continue;
            }

            await this.#launch(tx, run);
            break;
        }

        this.#checkEnabled();

        return skipped;
    }

    wake() {
        this.#tail = this.#tail
            .then(() => this.#pass())
            .catch(() => {
                if (!this.#runner.disposed) {
                    this.#host.notice("warning", "Could not reconcile the eval queue.", "owner");
                }
            });
    }

    async #pass() {
        if (this.#runner.disposed) {
            return;
        }

        const skipped = await this.#host.evalCommit((tx) => this.#drain(tx));

        this.#checkEnabled();

        for (const message of skipped) {
            this.#host.notice("warning", message, "owner");
        }

        clearTimeout(this.#retry);
        const runs = await this.#read();
        const hasQueued = runs.some((run) => run.state === "queued");

        for (const run of runs) {
            if (
                run.cleanupPending &&
                run.state !== "running" &&
                !(await this.retryCleanup(run.id, run.ownerId))
            ) {
                this.#checkEnabled();

                if (hasQueued) {
                    this.#retry = setTimeout(() => this.wake(), 30000).unref();
                }

                break;
            }
        }
    }

    async #read() {
        const reader = await this.#host.whenReady();

        this.#checkEnabled();
        const doc = await reader?.snapshot(RunsDoc, BACKGROUND_CONTEXT);

        this.#checkEnabled();

        return doc?.runs ?? [];
    }

    async retryCleanup(id: string, ownerId: string) {
        const run = selectRun(await this.#read(), id, ownerId);

        if (!run.cleanupPending || run.state === "running") {
            return true;
        }

        const pending = await this.#runner.reapRun(run, async () => {
            // Docker listed containers before this read; leave a newer attempt alone.
            const current = (await this.#read()).find((other) => other.id === id);

            return new Set(current?.taskId === run.taskId ? [] : [id]);
        });

        this.#checkEnabled();

        if (pending !== false) {
            return false;
        }

        await this.#host.evalCommit(async (tx) => {
            const current = selectRun((await tx.doc(RunsDoc)).runs, id, ownerId);

            this.#checkEnabled();

            if (current.taskId === run.taskId) {
                delete current.cleanupPending;
            }
        });
        this.wake();

        return true;
    }
}
