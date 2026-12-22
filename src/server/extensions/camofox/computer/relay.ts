import { CamofoxClient, CamofoxError } from "../client.ts";
import { runtimeAt, startWorker, type Worker } from "../runtime.ts";
import {
    MAX_PIPE_REPLY,
    MAX_REQUEST,
    records,
    type RelayReply,
    type RelayRequest,
    writeRecord,
} from "./pipe.ts";

let worker: Worker | undefined;
let client: CamofoxClient | undefined;

async function run(request: RelayRequest): Promise<RelayReply> {
    if (request.op === "start" && !worker) {
        const runtime = runtimeAt("/tmp/nadi", "/opt/nadi/camofox");

        if (!runtime) {
            return { ok: false, status: 501 };
        }

        worker = await startWorker(
            { ...runtime, root: "/home/nadi/.nadi-camofox" },
            request.settings,
            undefined,
            undefined,
            "computer",
        );
        client = new CamofoxClient(worker.base, worker.key);

        return { ok: true };
    }

    if (request.op === "stop" && client && worker) {
        // A profile checkpoint with IndexedDB takes ~6 s on a real Computer; stay inside Nadi's 15 s wait.
        const { saved } = await client.call<{ saved: boolean }>("/nadi/drain", {
            timeoutMs: 12_000,
        });

        if (saved !== true) {
            return { ok: false, status: 503 };
        }

        await worker.stop();

        return { ok: true };
    }

    if (
        request.op === "call" &&
        client &&
        /^\/(?:tabs|nadi)(?:[/?]|$)/.test(request.path) &&
        request.path !== "/nadi/drain"
    ) {
        const value = await client.call(request.path, request.options);

        return { ok: true, value };
    }

    return { ok: false, status: 400 };
}

try {
    for await (const data of records(process.stdin, MAX_REQUEST)) {
        const request = data as RelayRequest;
        const response = await run(request).catch((error: unknown): RelayReply => ({
            ok: false,
            status: error instanceof CamofoxError ? error.status : 0,
            ...(error instanceof CamofoxError && error.detail !== undefined
                ? { detail: error.detail }
                : {}),
        }));

        await writeRecord(process.stdout, response, MAX_PIPE_REPLY);

        if (request.op === "stop" && response.ok) {
            break;
        }
    }
} catch {
    // Never print protocol bytes, browser arguments, or upstream errors to stdout or stderr.
    process.exitCode = 1;
} finally {
    await worker?.stop().catch(() => {
        process.exitCode = 1;
    });
}
