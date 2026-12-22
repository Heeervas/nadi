/**
 * Re-entrancy guard for Pi Durable's serialized `#enqueue` mutation line.
 *
 * Inside `harness.commit(async (tx) => ...)`, calling `harness.snapshot()` (even on a warm cache hit!),
 * `harness.commit()`, `watchDoc()`, `observeDoc()`, `snapshotAsOf()`, or `readOnLine()` can re-enter Pi Durable's
 * serial queue and self-deadlock the entire server whenever the target document is absent or evicted from cache.
 * Guarding the boundary turns that latent deadlock into an immediate, deterministic error in every environment.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { Harness } from "@earendil-works/pi-durable";

const ENQUEUED_METHODS = [
    "snapshot",
    "snapshotAsOf",
    "watchDoc",
    "observeDoc",
    "readOnLine",
] as const;

type GuardedHarness = Harness & {
    commitWith?: (
        change: (tx: unknown) => Promise<unknown>,
        ...rest: unknown[]
    ) => Promise<unknown>;
    readOnLine?: (...args: unknown[]) => Promise<unknown>;
};

export class HarnessReentrancyError extends Error {
    readonly method: string;

    constructor(method: string) {
        super(
            `Re-entrant harness.${method}() inside an active harness.commit(): read and write through tx instead.`,
        );
        this.name = "HarnessReentrancyError";
        this.method = method;
    }
}

/** Wrap a Pi Durable `Harness` so re-entrant `#enqueue` calls from inside an active commit fail fast. */
export function guardHarnessReentrancy(harness: Harness): Harness {
    const target = harness as GuardedHarness;
    const origCommitWith = target.commitWith;

    if (typeof origCommitWith !== "function") {
        return harness;
    }

    const scope = new AsyncLocalStorage<symbol>();
    let active: symbol | undefined;

    const assertNotReentrant = (method: string): HarnessReentrancyError | undefined => {
        const token = scope.getStore();

        return token !== undefined && token === active
            ? new HarnessReentrancyError(method)
            : undefined;
    };

    target.commitWith = function (change, ...rest) {
        const blocked = assertNotReentrant("commit");

        if (blocked !== undefined) {
            return Promise.reject(blocked);
        }

        const wrapped = async (tx: unknown) => {
            const token = Symbol("harness.commit");
            const previous = active;

            active = token;

            try {
                return await scope.run(token, () => change(tx));
            } finally {
                if (active === token) {
                    active = previous;
                }
            }
        };

        return origCommitWith.call(this, wrapped, ...rest);
    };

    for (const method of ENQUEUED_METHODS) {
        const original = target[method] as ((...args: unknown[]) => Promise<unknown>) | undefined;

        if (typeof original !== "function") {
            continue;
        }

        (target as unknown as Record<string, unknown>)[method] = function (...args: unknown[]) {
            const blocked = assertNotReentrant(method);

            if (blocked !== undefined) {
                return Promise.reject(blocked);
            }

            return original.apply(this, args);
        };
    }

    return harness;
}
