import type { Context } from "@earendil-works/chord/context";
import type {
    CodemodeResult,
    CodemodeRun,
    CodemodeRunOptions,
    CodemodeSandboxBase,
} from "@earendil-works/pi-codemode";
import { CODEMODE_OPTIONS_PREFIX, parseCodemodeSource } from "@earendil-works/pi-codemode/source";
import { CODEMODE_TOOL_NAME } from "@earendil-works/pi-durable/codemode";
import {
    defineExtension,
    hook,
    ToolTask,
    type Harness,
    type ConversationId,
    type TaskId,
    type ToolExecutionApi,
    type Tx,
} from "@earendil-works/pi-durable";
import { CodemodeBudgetDoc } from "../../storage/docs.ts";
import type { NadiHost } from "../../extension-runtime/host.ts";

import { limitRow } from "../../runtime/limits.ts";

const SCRIPT_TIMEOUT_MS = limitRow("codemodeTimeoutSeconds").default * 1000;

export const SCRIPT_CALLS = 200;
export const SCRIPT_CONCURRENCY = 8;

/** The codemode argument carrying the one-line warning for a `timeout_ms` above the owner's cap. */
export const TIMEOUT_NOTE = "timeoutNote";

function capTimeout(source: string, limitMs: number) {
    const { code, options } = parseCodemodeSource(source);
    const capped = {
        timeout_ms: Math.min(options.timeoutMs ?? limitMs, limitMs),
        max_output_tokens: options.maxOutputTokens,
    };
    // With an options line, the parser already leaves its newline in the code.
    const separator = code === source ? "\n" : "";

    const requested = options.timeoutMs;

    return {
        code: `${CODEMODE_OPTIONS_PREFIX} ${JSON.stringify(capped)}${separator}${code}`,
        timeoutMs: capped.timeout_ms,
        note:
            requested !== undefined && requested > limitMs
                ? `Codemode timeout: requested ${requested} ms, capped to effective ${limitMs} ms.`
                : undefined,
    };
}

/** One durable admission line for Codemode execution budgets. */
async function admit(
    tx: Tx,
    parent: TaskId,
    taskId: TaskId,
    now: number,
): Promise<string | undefined> {
    const budget = await tx.doc(CodemodeBudgetDoc, parent);
    const id = String(taskId);

    if (budget.deadline !== undefined && now >= budget.deadline) {
        return "Codemode script deadline passed";
    }

    if (Object.hasOwn(budget.calls, id)) {
        return; // The hook may re-enter before Durable records execution intent.
    }

    if (Object.keys(budget.calls).length >= SCRIPT_CALLS) {
        return `Codemode call limit: at most ${SCRIPT_CALLS} nested calls per script`;
    }

    const active: TaskId[] = [];

    for (const prior of budget.active) {
        // afterTool runs before settlement. A crash in that gap can replay execute without beforeTool.
        if ((await tx.task(prior))?.state.status !== "terminal") {
            active.push(prior);
        }
    }

    budget.active = active;

    if (active.length >= SCRIPT_CONCURRENCY) {
        return `Codemode concurrency limit: at most ${SCRIPT_CONCURRENCY} nested calls in flight`;
    }

    budget.calls[id] = true;
    budget.active.push(taskId);

    return undefined;
}

export function createCodemodeBudgetExtension(
    harness: () => Harness,
    scriptLimitMs: (id: ConversationId) => number = () => SCRIPT_TIMEOUT_MS,
) {
    return defineExtension({
        name: "noid-codemode-budget",
        hooks: [
            hook(ToolTask, {
                async beforeTool(call, api, context) {
                    if (call.name === CODEMODE_TOOL_NAME) {
                        const { code, timeoutMs, note } = capTimeout(
                            String(call.arguments.code),
                            scriptLimitMs(api.conversationId),
                        );
                        const deadline = api.now() + timeoutMs;

                        await harness().commit(async (tx) => {
                            const budget = await tx.doc(CodemodeBudgetDoc, api.taskId);

                            budget.enabled = true;
                            budget.deadline ??= deadline;
                        }, context);

                        // Durable records the capped arguments as intent before starting the VM.
                        const { [TIMEOUT_NOTE]: _model, ...rest } = call.arguments;

                        return {
                            arguments: { ...rest, code, ...(note ? { [TIMEOUT_NOTE]: note } : {}) },
                        };
                    }

                    const parent = call.parent?.taskId;

                    if (
                        parent === undefined ||
                        !(await api.snapshot(CodemodeBudgetDoc, parent, context))?.enabled
                    ) {
                        return;
                    }

                    const block = await harness().commit(
                        (tx) => admit(tx, parent, api.taskId, api.now()),
                        context,
                    );

                    return block === undefined ? undefined : { block };
                },
                async afterTool(call, _result, api, context) {
                    const parent = call.parent?.taskId;

                    if (
                        parent === undefined ||
                        !(await api.snapshot(CodemodeBudgetDoc, parent, context))?.enabled
                    ) {
                        return;
                    }

                    await harness().commit(async (tx) => {
                        const budget = await tx.doc(CodemodeBudgetDoc, parent);
                        const id = String(api.taskId);

                        // Only a later admission observing a terminal task can reclaim this slot.
                        if (Object.hasOwn(budget.calls, id)) {
                            budget.calls[id] = false;
                        }
                    }, context);
                },
            }),
        ],
    });
}

type Approvals = NadiHost["approvals"];

/**
 * A script's clock: it stops while a call inside the script waits for the owner (an approval card whose call ID is
 * under the script's), and then moves the script's admission deadline by the time it stood still.
 */
function scriptClock(
    ms: number,
    approvals: Approvals | undefined,
    api: ToolExecutionApi,
    ctx: Context,
) {
    const abort = new AbortController();
    const prefix = `${api.callId}/`;
    const clock = { signal: abort.signal, expired: false, stop: () => {} };
    let left = ms;
    let since = api.now();
    let pausedAt: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const arm = () => {
        timer = setTimeout(() => {
            clock.expired = true;
            abort.abort(new Error("Codemode script timed out"));
        }, left);
    };

    // Queued in the listener, before the approved call goes on, so the script's next call is admitted against it.
    const extend = (paused: number) =>
        api
            .commit(async (tx) => {
                const budget = await tx.doc(CodemodeBudgetDoc, api.taskId);

                if (budget.deadline !== undefined) {
                    budget.deadline += paused;
                }
            }, ctx)
            .catch(() => undefined);

    const check = () => {
        const now = api.now();
        const waiting = (approvals?.forConversation(api.conversationId) ?? []).some(
            (r) => r.conversationId === api.conversationId && r.callId?.startsWith(prefix),
        );

        if (waiting && pausedAt === undefined && !clock.expired) {
            clearTimeout(timer);
            left = Math.max(0, left - (now - since));
            pausedAt = now;
        } else if (!waiting && pausedAt !== undefined) {
            void extend(now - pausedAt);
            pausedAt = undefined;
            since = now;
            arm();
        }
    };

    const unsubscribe = approvals?.subscribe((id) => id === api.conversationId && check());

    arm();
    check();

    clock.stop = () => {
        unsubscribe?.();
        clearTimeout(timer);
    };

    return clock;
}

/**
 * Runs scripts on `sandbox` with Nadi's clock instead of pi-codemode's, which cannot pause. Only this clock's own
 * expiry becomes a timeout: an abort from the caller or a closed sandbox stays an abort.
 */
export function pausableSandbox(
    sandbox: CodemodeSandboxBase,
    approvals: Approvals | undefined,
    api: ToolExecutionApi,
    ctx: Context,
): CodemodeSandboxBase {
    const start = (code: string, { timeoutMs, ...options }: CodemodeRunOptions): CodemodeRun => {
        if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) {
            return sandbox.start(code, { ...options, timeoutMs });
        }

        const clock = scriptClock(timeoutMs, approvals, api, ctx);
        const message = `Execution timed out after ${timeoutMs} ms (approval waits not counted)`;
        const signals = [options.signal, clock.signal].filter((signal) => signal !== undefined);
        let run: CodemodeRun;

        try {
            run = sandbox.start(code, { ...options, signal: AbortSignal.any(signals) });
        } catch (error) {
            clock.stop();

            throw error;
        }

        const timedOut = (done: CodemodeResult) =>
            clock.expired && !done.ok && done.error.kind === "aborted" && !options.signal?.aborted;
        const result = run.result
            .then((done) =>
                timedOut(done) ? { ...done, error: { kind: "timeout" as const, message } } : done,
            )
            .finally(clock.stop);

        return {
            result,
            get finished() {
                return run.finished;
            },
            deliver: (...args) => run.deliver(...args),
        };
    };

    return new Proxy(sandbox, {
        get: (target, key) => (key === "start" ? start : Reflect.get(target, key, target)),
    });
}
