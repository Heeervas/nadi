import { cutWhole } from "../../sessions/records/cut.ts";
import { HttpError } from "../../runtime/errors.ts";

export const MAX_SOURCES = 32;
export const MAX_MESSAGE = 2_000;
export const MAX_OUTPUT = 24 * 1024;
export const MAX_TOKEN = 4_096;
export const MAX_ENTRIES = 500;
export const MAX_FILES = 100;
export const MAX_BYTES = 32 * 1024 * 1024;
export const MAX_LINE = 1024 * 1024;
export const PROBE_DEADLINE_MS = 3_000;
export const DEADLINE_MS = 10_000;

export const unavailable = () => new HttpError(422, "External history source is unavailable.");
export const deadlineError = () => new HttpError(504, "External history reached its time limit.");
export const invalidHandle = () =>
    new HttpError(400, "Invalid or expired external history handle.");
export const expiredCursor = () =>
    new HttpError(
        400,
        "External history cursor expired or was evicted; start a new search without cursor.",
    );
export const unsupported = () =>
    new HttpError(422, "This external history harness is not supported.");

export const changedResolution = () =>
    new HttpError(409, "External history source view changed. Start a new search.");

export function bounded(value: number | undefined, fallback: number, max: number, min = 1) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < min)) {
        throw new HttpError(400, `Expected an integer of at least ${min}.`);
    }

    return Math.min(value ?? fallback, max);
}

export function sinceTime(value: string, now: number) {
    const relative = new Map([
        ["24h", 1],
        ["7d", 7],
        ["30d", 30],
    ]).get(value);

    if (relative !== undefined) {
        return now - relative * 86_400_000;
    }

    if (value === "") {
        return 0;
    }

    const at = Date.parse(value);

    if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}.*)?$/.test(value) || !Number.isFinite(at)) {
        throw new HttpError(400, "Expected since as 24h, 7d, 30d, or an ISO date/time.");
    }

    return at;
}

export function excerpt(text: string, query: string, max: number) {
    const hit = query === "" ? 0 : text.toLowerCase().indexOf(query.toLowerCase());
    const start = Math.max(0, hit - Math.floor(max / 4));

    return (start === 0 ? "" : "…") + cutWhole(text.slice(start), max - Number(start > 0));
}

/** One budget for the whole operation, not a fresh allocation per source. */
export class HistoryBudget {
    readonly #signal?: AbortSignal;
    readonly deadline: number;

    constructor(signal?: AbortSignal, deadlineMs = DEADLINE_MS) {
        this.#signal = signal;
        this.deadline = performance.now() + deadlineMs;
    }

    entries = 0;
    scannedFiles = 0;
    bytes = 0;

    get remainingMs() {
        return this.#signal?.aborted
            ? 0
            : Math.max(0, Math.ceil(this.deadline - performance.now()));
    }

    get canRead() {
        return this.remainingMs > 0 && this.scannedFiles < MAX_FILES && this.bytes < MAX_BYTES;
    }
}
