import type { Schedule } from "../storage/docs.ts";
import { dueNow, passDueTime } from "./schedule-timing.ts";

export const STILL_QUEUED = "its last message still waits in the queue";

/** Before reasons were stored, only the queue caused a counted skip. */
export function skipView({ skipped, skippedAt, skipReason }: Schedule) {
    return skipped === undefined
        ? {}
        : { skipped, skippedAt, skipReason: skipReason ?? STILL_QUEUED };
}

/** Pass the due time without consuming a run or a gate tick. An owner edit can move it while awake. */
export function skipTime(item: Schedule, reason: string, now: number): boolean {
    if (!dueNow(item, now)) {
        return false;
    }

    item.skipped = (item.skipped ?? 0) + 1;
    item.skippedAt = now;
    item.skipReason = reason;
    delete item.runAllocation;
    passDueTime(item, now);

    return true;
}

/** A held due time: Stop all (`paused`) passes a repeat's as a skip; a one-time or otherwise `held` one waits `holdMs`. */
export function passHeld(
    item: Schedule,
    paused: string | undefined,
    held: boolean,
    now: number,
    holdMs: number,
): void {
    if (paused !== undefined && item.every !== undefined) {
        skipTime(item, paused, now);
    } else if (paused !== undefined || held) {
        item.next = now + holdMs;
    }
}
