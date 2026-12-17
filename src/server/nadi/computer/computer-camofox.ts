import type { ChildProcessByStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { BrowserError } from "../../browser/backend.ts";
import { type Call, callError, CamofoxError, refused } from "../../extensions/camofox/client.ts";
import {
    MAX_PIPE_REPLY,
    MAX_REQUEST,
    records,
    type RelayReply,
    type RelayRequest,
    writeRecord,
} from "../../extensions/camofox/computer/pipe.ts";
import type { Settings } from "../../extensions/camofox/runtime.ts";
import type { Computer } from "./computer.ts";

const START_PROBLEM =
    "Computer Camofox could not start. Use Browser on the Desktop, or turn off the Camofox extension to use Chromium in chats.";
const DRAIN_PROBLEM =
    "Computer Camofox did not confirm a fresh login checkpoint and shutdown. The Computer was not stopped; recent sign-ins and downloads may not be saved.";
const MANUAL = "computer";

function opFromPath(path: string): string {
    const match = /^\/nadi\/[^/]+\/[^/]+\/([a-z-]+)$/.exec(path);

    return match?.[1] ?? (path.startsWith("/tabs") ? "tabs" : "call");
}

type Child = ChildProcessByStdio<Writable, Readable, null>;

class Relay {
    readonly exited: Promise<number | null>;
    readonly #child: Child;
    readonly #replies: AsyncGenerator<unknown>;
    #tail = Promise.resolve();
    #queued = 0;

    constructor(child: Child) {
        this.#child = child;
        this.#replies = records(child.stdout, MAX_PIPE_REPLY);
        this.exited = new Promise((resolve) => child.once("close", resolve));
        child.on("error", () => child.stdout.destroy());
        child.stdin.on("error", () => child.stdout.destroy());
    }

    request(request: RelayRequest, ms: number, signal?: AbortSignal): Promise<RelayReply> {
        if (this.#queued >= 16) {
            throw new CamofoxError("Computer Camofox is busy. Try again shortly.", 409);
        }

        this.#queued++;
        const deadline = AbortSignal.timeout(ms);
        const result = this.#tail
            .then(async () => {
                signal?.throwIfAborted();
                deadline.throwIfAborted();

                return this.#exchange(request, deadline);
            })
            .finally(() => this.#queued--);

        this.#tail = result.then(
            () => {},
            () => {},
        );

        return result;
    }

    async #exchange(request: RelayRequest, deadline: AbortSignal): Promise<RelayReply> {
        const abort = () => this.disconnect();

        deadline.addEventListener("abort", abort, { once: true });

        try {
            await writeRecord(this.#child.stdin, request, MAX_REQUEST);
            const next = await this.#replies.next();
            const reply = next.value as RelayReply | undefined;

            if (next.done || (reply?.ok !== true && reply?.ok !== false)) {
                throw new Error("Unconfirmed Camofox relay reply");
            }

            return reply;
        } finally {
            deadline.removeEventListener("abort", abort);
        }
    }

    disconnect() {
        this.#child.stdin.destroy();
        this.#child.stdout.destroy();
        // Only the Docker CLI handle is ours; the lock follows the actual worker inside the Computer.
        this.#child.kill("SIGKILL");
    }
}

type Connection = { id: string; relay: Relay; confirmed: boolean };
type Manual = { tab: string; group: string; release: () => void };

export class ComputerCamofox {
    readonly #computer: Computer;
    readonly #settings: () => Settings;
    readonly #log: (message: string) => void;
    #active: Promise<Connection> | undefined;
    #manual: Manual | undefined;
    #openingManual = false;
    #draining: Promise<void> | undefined;
    #unconfirmed: string | undefined;
    #closed = false;

    constructor(computer: Computer, settings: () => Settings, log: (message: string) => void) {
        this.#computer = computer;
        this.#settings = settings;
        this.#log = log;
    }

    get manualOpen() {
        return this.#manual !== undefined;
    }

    #start() {
        if (this.#closed || this.#draining) {
            throw new BrowserError("Computer Camofox is stopping.");
        }

        if (this.#unconfirmed) {
            throw new BrowserError(
                `${DRAIN_PROBLEM} Restart Nadi to check the writer before trying again.`,
            );
        }

        this.#active ??= this.#connect().catch((error: unknown) => {
            this.#active = undefined;

            throw error;
        });

        return this.#active;
    }

    async #connect(): Promise<Connection> {
        const { id, child } = await this.#computer.connectCamofox();
        const relay = new Relay(child);
        const connection = { id, relay, confirmed: false };

        void relay.exited.then(() => {
            if (!connection.confirmed) {
                this.#unconfirmed = id;
                this.#releaseManual();
                this.#log(DRAIN_PROBLEM);
            }
        });

        try {
            const reply = await relay.request({ op: "start", settings: this.#settings() }, 35_000);

            if (!reply.ok) {
                // The relay can retry no start in this connection. The in-container guard still owns the slot.
                throw new BrowserError(START_PROBLEM);
            }

            return connection;
        } catch {
            relay.disconnect();

            throw new BrowserError(START_PROBLEM);
        }
    }

    use<T>(work: () => Promise<T>): Promise<T> {
        return this.#computer.use("Computer Camofox", work);
    }

    hold(): () => void {
        return this.#computer.hold("a Computer Camofox download");
    }

    call<T>(path: string, options: Call = {}): Promise<T> {
        return this.use(() => this.#call<T>(path, options));
    }

    async #call<T>(path: string, options: Call): Promise<T> {
        const { signal, ...settings } = options;

        signal?.throwIfAborted();
        const { relay } = await this.#start();

        if (this.#closed || this.#draining) {
            throw new BrowserError("Computer Camofox is stopping.");
        }

        const startedAt = Date.now();
        const op = opFromPath(path);

        try {
            const reply = await relay.request(
                { op: "call", path, options: settings },
                (settings.timeoutMs ?? 8000) + 2000,
                signal,
            );

            if (!reply.ok) {
                if (reply.status === 409) {
                    const holder = reply.detail?.holder ? ` holder=${reply.detail.holder}` : "";
                    const age =
                        reply.detail?.holderAgeMs === undefined
                            ? ""
                            : ` holderAgeMs=${reply.detail.holderAgeMs}`;

                    this.#log(
                        `Camofox [computer] op=${op} outcome=busy elapsedMs=${Date.now() - startedAt}${holder}${age}`,
                    );
                }

                throw refused(reply.status, reply.detail);
            }

            return reply.value as T;
        } catch (error) {
            throw callError(error, options.uncertain);
        }
    }

    async openManual(): Promise<void> {
        this.#openingManual = true;

        try {
            await this.#openManual();
        } finally {
            this.#openingManual = false;
        }
    }

    async drainIfUnattended() {
        if (!this.#manual && !this.#openingManual) {
            await this.drain();
        }
    }

    async #openManual(): Promise<void> {
        if (this.#manual) {
            try {
                await this.#focus(this.#manual.tab);

                return;
            } catch (error) {
                if (!(error instanceof CamofoxError) || error.status !== 404) {
                    throw error;
                }

                await this.closeManual();
            }
        }

        const release = this.#computer.hold("the owner's Camofox window");
        const group = `manual-${randomUUID()}`;

        try {
            const { tabId } = await this.call<{ tabId: string }>("/tabs", {
                body: { userId: MANUAL, sessionKey: group },
                timeoutMs: 20000,
            });

            this.#manual = { tab: tabId, group, release };
            await this.#focus(tabId);
        } catch (error) {
            if (this.#manual?.group === group) {
                await this.closeManual().catch(() => {});
            } else {
                release();
            }

            throw error;
        }
    }

    #focus(tab: string) {
        return this.call(`/tabs/${encodeURIComponent(tab)}/activate`, { body: { userId: MANUAL } });
    }

    async closeManual(): Promise<string | undefined> {
        const manual = this.#manual;

        if (!manual) {
            return undefined;
        }

        // Flush by profile, not page: the owner could already have closed the window by hand.
        await this.call("/nadi/flush/computer");
        const path = `/nadi/manual-downloads/${manual.group}`;
        const { ready } = await this.call<{ ready: boolean }>(path);

        if (ready !== true) {
            throw new BrowserError(
                "Camofox is still saving downloads. Leave it open and press I'm done again shortly.",
            );
        }

        await this.call(`/tabs/group/${manual.group}?userId=${MANUAL}`, { method: "DELETE" });
        this.#releaseManual();

        const outcome = await this.call<{ failed: number; canceled: number }>(path, {
            body: { report: true },
        }).catch(() => undefined);

        if (!outcome) {
            return "Camofox could not confirm the download results. Check the shared Downloads folder and /home/nadi/.nadi-camofox/manual-downloads.";
        }

        const notes = [];

        if (outcome.failed > 0) {
            notes.push(
                `${outcome.failed} Camofox download(s) could not be placed. Complete files were kept in /home/nadi/.nadi-camofox/manual-downloads/${manual.group}.`,
            );
        }

        if (outcome.canceled > 0) {
            notes.push(
                `${outcome.canceled} Camofox download(s) were cancelled or could not finish.`,
            );
        }

        return notes.length ? notes.join(" ") : undefined;
    }

    #releaseManual() {
        this.#manual?.release();
        this.#manual = undefined;
    }

    drain(id?: string): Promise<void> {
        this.#draining ??= this.#drain(id).finally(() => {
            this.#draining = undefined;
        });

        return this.#draining;
    }

    async #drain(id?: string) {
        if (this.#unconfirmed && (!id || id === this.#unconfirmed)) {
            throw new BrowserError(DRAIN_PROBLEM);
        }

        const running = await this.#active;

        if (!running || (id && id !== running.id)) {
            if (id) {
                await this.#computer.confirmNoCamofoxWriter(id);
            }

            return;
        }

        const response = await running.relay.request({ op: "stop" }, 8500).catch(() => undefined);

        if (!response?.ok) {
            throw new BrowserError(DRAIN_PROBLEM);
        }

        running.confirmed = true;
        const exit = await Promise.race([
            running.relay.exited,
            sleep(600, undefined, { ref: false }),
        ]);

        if (exit !== 0) {
            this.#unconfirmed = running.id;
            running.relay.disconnect();

            throw new BrowserError(DRAIN_PROBLEM);
        }

        this.#active = undefined;
        this.#releaseManual();
    }

    async close() {
        this.#closed = true;
        const hadWorker = this.#active !== undefined;

        await this.drain();

        if (hadWorker) {
            this.#log("Computer Camofox: fresh login checkpoints confirmed; worker stopped.");
        }
    }
}
