import { HttpError } from "../../../runtime/errors.ts";
import { Worker } from "node:worker_threads";
import {
    changedResolution,
    deadlineError,
    invalidHandle,
    unavailable,
    type HistoryBudget,
} from "../bounds.ts";
import type {
    HistorySource,
    MatchPage,
    MatchRequest,
    ReadPage,
    ReadRequest,
    Resolution,
    SearchPage,
    SearchRequest,
} from "../types.ts";

export type SqliteOperation =
    | { kind: "probe" }
    | { kind: "search"; args: SearchRequest; position?: string; textBytes?: number }
    | { kind: "read"; args: ReadRequest }
    | { kind: "match"; args: MatchRequest };
export type SqliteResult =
    | ({ kind: "probe" } & Resolution)
    | ({ kind: "search" } & SearchPage & Resolution)
    | ({ kind: "read" } & ReadPage & Resolution)
    | ({ kind: "match"; page: MatchPage } & Resolution);
export type SqliteInput = {
    source: HistorySource;
    dataDir: string;
    operation: SqliteOperation;
    deadline: number;
};
export type SqliteReply =
    | SqliteResult
    | {
          kind: "error";
          reason: "unavailable" | "deadline" | "invalid" | "live" | "changed" | "limit";
      };

const MAX_WORKERS = 4;
let active = 0;

function requireResult(reply: SqliteReply): SqliteResult {
    if (reply.kind !== "error") {
        return reply;
    }

    switch (reply.reason) {
        case "deadline":
            throw deadlineError();
        case "invalid":
            throw invalidHandle();
        case "changed":
            throw changedResolution();
        case "limit":
            throw new HttpError(
                413,
                "The external history match does not fit within maxBytes or the chunk bounds.",
            );
        case "live":
            throw new HttpError(
                422,
                "Live SQLite is not readable within a read-only filesystem boundary. Use an EH0 snapshot.",
            );
        default:
            throw unavailable();
    }
}

function runWorker(input: SqliteInput, ms: number, signal?: AbortSignal): Promise<SqliteReply> {
    const worker = new Worker(new URL("../sqlite/sqlite-worker.ts", import.meta.url), {
        workerData: input,
        execArgv: [],
    });

    active++;

    return new Promise((resolve, reject) => {
        const stop = (error: Error) => {
            reject(error);
            void worker.terminate().catch(() => undefined);
        };

        const abort = () => stop(deadlineError());
        const timeout = setTimeout(abort, ms);

        worker.once("message", (reply: SqliteReply) => {
            if (performance.now() >= input.deadline || signal?.aborted) {
                abort();
            } else {
                resolve(reply);
            }
        });
        worker.once("error", () => reject(unavailable()));
        worker.once("exit", () => {
            active--;
            clearTimeout(timeout);
            signal?.removeEventListener("abort", abort);
            reject(unavailable());
        });
        signal?.addEventListener("abort", abort, { once: true });
    });
}

export function requireSnapshotDir(snapshotDir: unknown) {
    if (process.platform !== "linux" && !snapshotDir) {
        throw new HttpError(
            422,
            "Live Hermes SQLite requires Linux. Set snapshotDir to a verified EH0 backup directory.",
        );
    }
}

export async function queryHermes(
    source: HistorySource,
    dataDir: string,
    operation: SqliteOperation,
    budget: HistoryBudget,
    signal?: AbortSignal,
) {
    requireSnapshotDir(source.snapshotDir);
    const ms = budget.remainingMs;

    if (ms === 0 || signal?.aborted) {
        throw deadlineError();
    }

    if (active >= MAX_WORKERS) {
        throw unavailable();
    }

    const reply = await runWorker(
        { source, dataDir, operation, deadline: budget.deadline },
        ms,
        signal,
    );

    return requireResult(reply);
}
