import type { Readable, Writable } from "node:stream";
import { MAX_REPLY } from "../client.ts";

export const MAX_REQUEST = 256 * 1024;
export const MAX_PIPE_REPLY = MAX_REPLY + 1024;

// Check while reading, before JSON decoding or concatenating a complete record.
export async function* records(input: Readable, limit: number): AsyncGenerator<unknown> {
    let chunks: Buffer[] = [];
    let size = 0;

    for await (const chunk of input as AsyncIterable<Buffer>) {
        let begin = 0;

        while (begin < chunk.length) {
            const end = chunk.indexOf(10, begin);
            const bytes = chunk.subarray(begin, end < 0 ? chunk.length : end);

            size += bytes.length;

            if (size > limit) {
                throw new Error("Camofox pipe record exceeded its limit.");
            }

            chunks.push(bytes);

            if (end < 0) {
                break;
            }

            const line = Buffer.concat(chunks, size).toString("utf8");

            chunks = [];
            size = 0;
            begin = end + 1;
            yield JSON.parse(line) as unknown;
        }
    }

    if (size !== 0) {
        throw new Error("Camofox pipe ended mid-record.");
    }
}

export async function writeRecord(output: Writable, data: unknown, limit: number) {
    const line = JSON.stringify(data);

    if (Buffer.byteLength(line) > limit) {
        throw new Error("Camofox pipe record exceeded its limit.");
    }

    await new Promise<void>((resolve, reject) => {
        output.write(`${line}\n`, (error) => {
            if (error) {
                reject(error);
            } else {
                resolve();
            }
        });
    });
}

export type RelayRequest =
    | { op: "start"; settings: import("../runtime.ts").Settings }
    | { op: "stop" }
    | { op: "call"; path: string; options: Omit<import("../client.ts").Call, "signal"> };

export type RelayReply =
    | { ok: true; value?: unknown }
    | { ok: false; status: number; detail?: import("../client.ts").BusyDetail };
