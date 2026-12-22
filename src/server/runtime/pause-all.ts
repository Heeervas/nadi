import type { NadiApp } from "../app.ts";
import type { User } from "./config.ts";
import { describe } from "./errors.ts";

/** Why a routine's time passed or a webhook post was refused while the owner's Stop all is on. */
export const PAUSED_ALL = "paused by Stop all";

/**
 * The owner's Stop all: the bots working now stop, and routines and webhooks wait until Resume all. Kept in memory for
 * this run of the server: a restart resumes everything.
 */
export class PauseAll {
    readonly #app: NadiApp;
    readonly #refreshOwner: () => void;
    #paused = false;
    readonly #onResume = new Set<() => void>();

    onResumeAll(listener: () => void) {
        this.#onResume.add(listener);

        return () => this.#onResume.delete(listener);
    }

    constructor(app: NadiApp, refreshOwner: () => void) {
        this.#app = app;
        this.#refreshOwner = refreshOwner;
    }

    get paused(): boolean {
        return this.#paused;
    }

    /** Pause first, so nothing new starts while the busy chats stop; one chat that fails to stop leaves the rest. */
    async stopAll(user: User): Promise<{ paused: true; stopped: number }> {
        const app = this.#app;

        this.#paused = true;
        this.#refreshOwner();

        const results = await Promise.allSettled(
            app
                .busyConversations()
                .map((id) => app.commands.abort(id, user, app.openVisibility(id))),
        );

        for (const result of results) {
            if (result.status === "rejected") {
                app.log(`Stop all: a chat did not stop: ${describe(result.reason)}`);
            }
        }

        const stopped = results.filter((each) => each.status === "fulfilled").length;

        return { paused: true, stopped };
    }

    resumeAll(): { paused: false } {
        this.#paused = false;
        this.#refreshOwner();

        for (const listener of this.#onResume) {
            listener();
        }

        return { paused: false };
    }
}
