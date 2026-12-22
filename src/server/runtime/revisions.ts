import { createHash } from "node:crypto";

/**
 * Stamps of what a tab fetches for itself, sent in `hello` (`revs`): a tab that wakes with the stamp it last fetched at
 * skips the fetch (`web/sessions/stream/wake.js`). A stamp is a digest bound to this run of the server and to the
 * person: it says only whether something changed, never what, and none outlasts a restart.
 */
export class Revisions {
    readonly #epoch: string;
    readonly #counts = new Map<string, number>();

    constructor(epoch: string) {
        this.#epoch = epoch;
    }

    /** Something under `name` changed, for everyone or for one person. */
    bump(name: string, person = ""): void {
        const key = JSON.stringify([name, person]);

        this.#counts.set(key, (this.#counts.get(key) ?? 0) + 1);
    }

    /** `name` as it is now for `person`; `state` is what else it depends on. */
    stamp(name: string, person = "", state = ""): string {
        const count = this.#counts.get(JSON.stringify([name, person])) ?? 0;

        return createHash("sha256")
            .update(JSON.stringify([this.#epoch, name, person, count, state]))
            .digest("base64url")
            .slice(0, 16);
    }
}
