import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";

const MAX_BYTES = 32 * 1024 * 1024;

function checkRecords(state) {
    for (const { indexedDB = [] } of state.origins) {
        for (const { stores } of indexedDB) {
            for (const { keyPath, keyPathArray, records } of stores) {
                for (const record of records) {
                    const missingKey =
                        keyPath === undefined &&
                        keyPathArray === undefined &&
                        record.key === undefined &&
                        record.keyEncoded === undefined;
                    const missingValue =
                        record.value === undefined && record.valueEncoded === undefined;

                    // Playwright 1.62 drops out-of-line numeric key 0. Do not overwrite a good checkpoint.
                    if (missingKey || missingValue) {
                        throw new Error("Incomplete IndexedDB record");
                    }
                }
            }
        }
    }
}

async function persist(file, state) {
    checkRecords(state);
    const text = JSON.stringify(state);

    if (Buffer.byteLength(text) > MAX_BYTES) {
        throw new Error("Checkpoint too large");
    }

    const temporary = `${file}.${randomUUID()}.next`;

    try {
        const fd = await open(temporary, "wx", 0o600);

        try {
            await fd.writeFile(text);
            await fd.sync();
        } finally {
            await fd.close();
        }

        // The app may have hit its shutdown deadline. Only its attached worker owns the profiles.
        if (process.connected !== false) {
            await rename(temporary, file);
        }
    } finally {
        await rm(temporary, { force: true });
    }
}

async function readCheckpoint(file) {
    const fd = await open(file, "r").catch((error) => {
        if (error.code !== "ENOENT") {
            throw error;
        }
    });

    if (fd === undefined) {
        return undefined;
    }

    try {
        const info = await fd.stat();

        if (!info.isFile() || info.size > MAX_BYTES) {
            throw new Error("Checkpoint file exceeds its limit");
        }

        return JSON.parse(await fd.readFile("utf8"));
    } finally {
        await fd.close();
    }
}

function retainIndexedDB(state, saved) {
    const origins = new Map(state.origins.map((origin) => [origin.origin, origin]));

    for (const { origin, indexedDB } of saved?.origins ?? []) {
        if (indexedDB?.length > 0) {
            const current = origins.get(origin) ?? { origin, localStorage: [] };

            current.indexedDB = indexedDB;
            origins.set(origin, current);
        }
    }

    return { ...state, origins: [...origins.values()] };
}

export async function registerCheckpoints({ events, sessions }, root, intervalMs, indexedDB) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const file = (id) => join(root, `${createHash("sha256").update(id).digest("hex")}.json`);
    const saving = new Map();
    let drained = false;
    const report = () => process.connected && process.send("checkpoint-failed", () => {});

    function checkpoint(id, context) {
        if (process.connected === false) {
            return Promise.resolve();
        }

        const pending = saving.get(id);

        if (pending !== undefined) {
            return pending;
        }

        const work = context
            .storageState({ indexedDB })
            .then(async (state) => {
                const path = file(id);

                await persist(
                    path,
                    indexedDB ? state : retainIndexedDB(state, await readCheckpoint(path)),
                );
            })
            .finally(() => saving.delete(id));

        saving.set(id, work);

        return work;
    }

    events.on("session:creating", async ({ userId, contextOptions }) => {
        // Upstream coalesces creation per user through newContext(), but publishes the context before session:created.
        // Supply storage at construction so neither a second tab nor the timer can see a half-restored context.
        const state = await readCheckpoint(file(userId));

        if (state !== undefined) {
            if (!indexedDB) {
                for (const origin of state.origins) {
                    delete origin.indexedDB;
                }
            }

            contextOptions.storageState = state;
        }
    });

    let ticking = false;

    const timer = setInterval(async () => {
        if (ticking) {
            return;
        }

        ticking = true;

        try {
            for (const [id, session] of sessions) {
                if (!session._closing && !drained) {
                    await checkpoint(id, session.context).catch(report);
                }
            }
        } finally {
            ticking = false;
        }
    }, intervalMs).unref();

    async function flush(id, session) {
        // A periodic snapshot in flight can predate the final sign-in. Wait for it, then take a fresh one.
        await saving.get(id)?.catch(report);
        await checkpoint(id, session.context);
    }

    async function drain() {
        drained = true;

        try {
            for (const [id, session] of sessions) {
                await flush(id, session);
            }
        } catch (error) {
            drained = false;
            report();

            throw error;
        }
    }

    events.on("session:destroying", async ({ userId }) => {
        const session = sessions.get(userId);

        if (!drained && session !== undefined) {
            await flush(userId, session).catch(report);
        }
    });
    events.on("server:shutdown", () => clearInterval(timer));

    return { flush, drain, inFlight: () => saving.size > 0 };
}
