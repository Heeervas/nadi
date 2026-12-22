/**
 * The two ends of a Claude Code run's stream (`claude-cli.ts`): what `claude` prints, parsed a line at a time as it
 * comes, and what Pi hears, where the answer's text goes out before the rest.
 */
import {
    createAssistantMessageEventStream,
    type AssistantMessage,
    type AssistantMessageEvent,
    type AssistantMessageEventStream,
    type Model,
    type Usage,
} from "@earendil-works/pi-ai";
import { fauxText } from "@earendil-works/pi-ai/providers/faux";

const NO_USAGE: Usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** A line of Claude Code's stream-json output, as far as it is read here. */
export type PrintedLine = {
    type?: string;
    message?: { id?: unknown; content?: unknown; usage?: unknown };
    usage?: unknown;
    modelUsage?: unknown;
    rate_limit_info?: { status?: string; isUsingOverage?: boolean };
};

/**
 * Claude Code's stdout, each line parsed once, as it arrives. `printed` holds the JSON lines and `raw` all it printed;
 * `onLine` hears of each JSON line that ended. `end` takes a last line that did not. Lines that are no JSON are skipped.
 */
export function stdoutLines(onLine: (line: PrintedLine) => void) {
    const printed: PrintedLine[] = [];
    let raw = "";
    let rest = "";

    const parse = (text: string): PrintedLine | undefined => {
        try {
            const line: unknown = JSON.parse(text);

            if (typeof line === "object" && line !== null) {
                printed.push(line);

                return line;
            }
        } catch {
            // No JSON: only `raw` has it.
        }

        return undefined;
    };

    return {
        printed,
        raw: () => raw,
        push(chunk: string): void {
            raw += chunk;

            // Only the new chunk is searched for line ends, however long the line it continues.
            const lines = chunk.split("\n");

            lines[0] = rest + lines[0]!;
            rest = lines.pop()!;

            for (const text of lines) {
                const line = parse(text);

                if (line !== undefined) {
                    onLine(line);
                }
            }
        },
        end(): void {
            parse(rest);
            rest = "";
        },
        clear(): void {
            printed.length = 0;
            raw = "";
            rest = "";
        },
    };
}

/** What a request learns before its answer is whole: Claude's real usage, and where its text goes early. */
export type Slot = { usage?: Usage; onText?: (text: string) => void };

/** An event that begins an answer or adds to its first text: said already when that text went out early. */
function repeatsEarlyText(event: AssistantMessageEvent): boolean {
    return (
        event.type === "start" ||
        ((event.type === "text_start" || event.type === "text_delta") && event.contentIndex === 0)
    );
}

/**
 * Forward a faux stream, replacing its estimated usage with Claude's real usage when one arrived. Text given to
 * `slot.onText` goes out at once, and the faux stream's replay of it is left out; its `text_end` and the message that
 * ends the stream still say the whole text.
 */
export function forward(
    model: Model<string>,
    inner: AssistantMessageEventStream,
    slot: Slot,
): AssistantMessageEventStream {
    const outer = createAssistantMessageEventStream();
    const blank = (): AssistantMessage => ({
        role: "assistant",
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: slot.usage ?? NO_USAGE,
        stopReason: "pending",
        timestamp: Date.now(),
    });
    let early = false;

    slot.onText = (text) => {
        if (early) {
            return;
        }

        early = true;

        const partial = (said: string) => ({ ...blank(), content: [fauxText(said)] });

        outer.push({ type: "start", partial: blank() });
        outer.push({ type: "text_start", contentIndex: 0, partial: partial("") });
        outer.push({ type: "text_delta", contentIndex: 0, delta: text, partial: partial(text) });
    };

    const patch = (message: AssistantMessage): AssistantMessage =>
        slot.usage === undefined ? message : { ...message, usage: slot.usage };

    void (async () => {
        try {
            for await (const event of inner) {
                if (early && repeatsEarlyText(event)) {
                    continue;
                }

                if (event.type === "done") {
                    outer.push({ ...event, message: patch(event.message) });
                } else if (event.type === "error") {
                    outer.push({ ...event, error: patch(event.error) });
                } else if ("partial" in event) {
                    outer.push({ ...event, partial: patch(event.partial) });
                } else {
                    outer.push(event);
                }
            }

            outer.end(patch(await inner.result()));
        } catch (error) {
            const message: AssistantMessage = {
                ...blank(),
                stopReason: "error",
                errorMessage: String(error),
            };

            outer.push({ type: "error", reason: "error", error: message });
            outer.end(message);
        }
    })();

    return outer;
}
