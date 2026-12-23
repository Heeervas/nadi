import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { join } from "node:path";
import { CamofoxClient } from "../client.ts";
import { loadSettings, runtimeAt, SMOKE_GRACE_MS, startWorker } from "../runtime.ts";

async function check(folder: string, url: string) {
    const runtime = runtimeAt(folder, "/opt/nadi/camofox");

    if (!runtime) {
        throw new Error("Missing pinned Computer Camofox runtime.");
    }

    const worker = await startWorker(
        runtime,
        loadSettings(runtime.root),
        undefined,
        undefined,
        "computer",
        SMOKE_GRACE_MS,
    );

    try {
        const body = { userId: "smoke", sessionKey: "smoke", url };
        const denied = await fetch(`${worker.base}/tabs`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(3000),
        });

        await denied.body?.cancel();

        if (denied.status !== 401) {
            throw new Error("Camofox accepted an unauthenticated tab request.");
        }

        const client = new CamofoxClient(worker.base, worker.key);
        const { tabId } = await client.call<{ tabId: string }>("/tabs", {
            body,
            timeoutMs: 30_000,
        });
        const { result, state } = await client.call<{
            result: { data: string };
            state: { title: string };
        }>(`/nadi/smoke/${encodeURIComponent(tabId)}/frame`, { body: {} });

        if (
            state.title !== "Nadi Camofox smoke" ||
            !Buffer.from(result.data, "base64")
                .subarray(0, 2)
                .equals(Buffer.from([0xff, 0xd8]))
        ) {
            throw new Error("Camofox did not render the offline test page.");
        }

        execFileSync(
            "/usr/bin/xdotool",
            ["search", "--onlyvisible", "--name", "Nadi Camofox smoke"],
            { timeout: 3000 },
        );
    } finally {
        await worker.stop();
    }
}

const folder = await mkdtemp(join("/tmp", "nadi-cfx-smoke-"));
const server = createServer((_req, res) => {
    res.setHeader("content-type", "text/html");
    res.end("<!doctype html><title>Nadi Camofox smoke</title><h1>Offline image check</h1>");
});

try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    await check(folder, `http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
} finally {
    server.close();
    await rm(folder, { recursive: true, force: true });
}
