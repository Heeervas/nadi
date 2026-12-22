/**
 * Stream timing for the footer's speed metrics: every model stream is wrapped so its terminal message carries when
 * the request started, when the first token arrived, and when the stream ended. `projectStats` reads that stamp off
 * the conversation's newest response and turns it into tokens per second and time to first token.
 */
import {
    createAssistantMessageEventStream,
    type Api,
    type AssistantMessage,
    type AssistantMessageEventStream,
    type Model,
    type SimpleStreamOptions,
    type TranscriptContext,
} from "@earendil-works/pi-ai";

/** Prompt sections that read or wait before the model request, and `StreamTiming`, starts. */
export type WakeStage =
    | "preamble"
    | "warm_trunk"
    | "project_context"
    | "skills"
    | "workplace"
    | "environment"
    | "turn_limits";

/** All that is counted: a closed list, so no key can hold an id, a path or anything a person wrote. */
type PerfKey =
    | `wake.${WakeStage}`
    | "templates.ran"
    | "templates.skipped"
    | "background.sweep"
    | "http.compress"
    | "room.push"
    | "session.broadcast";

/** Upper bounds of the histogram's buckets; one more holds the rest. */
const PERF_BOUNDS_MS = [1, 5, 25, 100, 500, 2_000];

type PerfStat = { count: number; totalMs: number; maxMs: number; buckets: number[] };

/** How often things happen and how long they take, in memory since the start: fixed in size, never stored or sent. */
export const perfStats = new (class {
    readonly #stats = new Map<PerfKey, PerfStat>();

    record(key: PerfKey, ms = 0): void {
        const stat = this.#stats.get(key) ?? {
            count: 0,
            totalMs: 0,
            maxMs: 0,
            buckets: Array<number>(PERF_BOUNDS_MS.length + 1).fill(0),
        };
        const bucket = PERF_BOUNDS_MS.findIndex((bound) => ms <= bound);

        stat.count++;
        stat.totalMs += ms;
        stat.maxMs = Math.max(stat.maxMs, ms);
        stat.buckets[bucket === -1 ? PERF_BOUNDS_MS.length : bucket]!++;
        this.#stats.set(key, stat);
    }

    async time<T>(key: PerfKey, work: () => T | Promise<T>): Promise<T> {
        const started = performance.now();

        try {
            return await work();
        } finally {
            this.record(key, performance.now() - started);
        }
    }

    snapshot(): Partial<Record<PerfKey, PerfStat>> {
        return structuredClone(Object.fromEntries(this.#stats));
    }
})();

/** Timing stamped onto a terminal provider message: plain numbers, so it survives the entry's JSON copy. */
export type StreamTiming = { startedAt: number; endedAt: number; firstTokenAt?: number };
export type TimingFields = { nadiTiming?: StreamTiming; pocketTiming?: StreamTiming };
type Measured = AssistantMessage & Pick<TimingFields, "nadiTiming">;

/** Read older persisted stream stamps without updating the message. */
export function readStreamTiming(message: TimingFields | undefined): StreamTiming | undefined {
    return message?.nadiTiming ?? message?.pocketTiming;
}

type StreamSimple = (
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
) => AssistantMessageEventStream;

/** Wrap the model runtime's `streamSimple` in place, so every generation and compaction stream is measured. */
export function measureModelStreams(models: { streamSimple: StreamSimple }): void {
    const underlying = models.streamSimple.bind(models);

    models.streamSimple = (model, context, options) =>
        forwardMeasured(model, underlying(model, context, options));
}

/** Forward one stream, stamping the timing onto its terminal message. The consumer keeps its shape. */
function forwardMeasured(
    model: Model<Api>,
    stream: AssistantMessageEventStream,
): AssistantMessageEventStream {
    const measured = createAssistantMessageEventStream();
    const startedAt = Date.now();
    let firstTokenAt: number | undefined;

    void (async () => {
        try {
            for await (const event of stream) {
                if ("partial" in event && event.partial.content.length > 0) {
                    firstTokenAt ??= Date.now();
                }

                if (event.type === "done" || event.type === "error") {
                    const message = event.type === "done" ? event.message : event.error;

                    (message as Measured).nadiTiming = stamp(startedAt, firstTokenAt);
                }

                measured.push(event);
            }

            // A stream that ends without a terminal event ends the forward the same way, with its result: the
            // generation waits on that result. After a terminal event this changes nothing.
            measured.end(await stream.result());
        } catch (error) {
            // The stream broke without a terminal event: end the forward with one, so the waiting generation does not hang.
            const message = {
                role: "assistant",
                content: [],
                api: model.api,
                provider: model.provider,
                model: model.id,
                usage: {
                    input: 0,
                    output: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 0,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
                stopReason: "error",
                errorMessage: String(error),
                timestamp: startedAt,
            } as AssistantMessage;

            (message as Measured).nadiTiming = stamp(startedAt, firstTokenAt);
            measured.push({ type: "error", reason: "error", error: message });
        }
    })();

    return measured;
}

function stamp(startedAt: number, firstTokenAt: number | undefined): StreamTiming {
    const timing: StreamTiming = { startedAt, endedAt: Date.now() };

    if (firstTokenAt !== undefined) {
        timing.firstTokenAt = firstTokenAt;
    }

    return timing;
}
