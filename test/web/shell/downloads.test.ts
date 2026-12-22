// Shared download manager (web/shell/downloads.js): native bypass on desktop/Android/Safari, and bounded in-app
// fetch + Web Share Files handoff inside an iOS standalone PWA without ever navigating away.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

const mod = (await import(new URL("../../../web/shell/downloads.js", import.meta.url).href)) as {
    IOS_SHARE_MAX_BYTES: number;
    clearDownload(): void;
    downloadGeneratedFile(options: Record<string, unknown>): Promise<void> | undefined;
    filenameFromDisposition(header: string | null | undefined, fallback?: string): string;
    getDownloadState(): Record<string, unknown> | null;
    inferMime(filename?: string, headerContentType?: string): string;
    interceptDownloadLink(event: unknown, options: Record<string, unknown>): boolean;
    isIosStandalone(win?: unknown): boolean;
    retryDownload(overrides?: Record<string, unknown>): Promise<void> | undefined;
    shareReadyDownload(win?: unknown): Promise<void> | undefined;
    startUrlDownload(options: Record<string, unknown>): Promise<void> | undefined;
    subscribeDownload(listener: (state: unknown) => void): () => void;
};

afterEach(() => {
    mod.clearDownload();
});

function makeStandaloneWin({
    canShare = () => true,
    share = async () => {},
}: {
    canShare?: (data: { files: File[] }) => boolean;
    share?: (data: { files: File[]; title: string }) => Promise<void>;
} = {}) {
    return { navigator: { standalone: true, canShare, share } };
}

function streamResponse(
    parts: Uint8Array[],
    { status = 200, headers = {} }: { status?: number; headers?: Record<string, string> } = {},
) {
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            for (const part of parts) {
                controller.enqueue(part);
            }

            controller.close();
        },
    });

    return new Response(body, { status, headers });
}

test("MIME inference and Content-Disposition filename parsing handle UTF-8, quoted, and generic headers", () => {
    assert.equal(mod.inferMime("claroscuro-v1.zip", "application/octet-stream"), "application/zip");
    assert.equal(mod.inferMime("notes.md", "text/markdown; charset=utf-8"), "text/markdown");
    assert.equal(mod.inferMime("script.ts", "application/octet-stream"), "text/plain");
    assert.equal(mod.inferMime("Makefile", "application/octet-stream"), "application/octet-stream");
    assert.equal(
        mod.filenameFromDisposition(
            `attachment; filename="fallback.zip"; filename*=UTF-8''claroscuro%20v1.zip`,
            "default.bin",
        ),
        "claroscuro v1.zip",
    );
    assert.equal(
        mod.filenameFromDisposition(`attachment; filename="../escape/chat.md"`, "fallback.md"),
        "chat.md",
    );
});

test("desktop, Android, and non-standalone Safari keep native download behavior", () => {
    let assigned = "";
    let prevented = false;
    const desktopWin = {
        navigator: { standalone: false },
        location: {
            assign(url: string) {
                assigned = url;
            },
        },
    };

    assert.equal(mod.isIosStandalone(desktopWin), false);
    assert.equal(
        mod.interceptDownloadLink(
            {
                preventDefault() {
                    prevented = true;
                },
            },
            { url: "/api/c/1/download?path=a.zip", filename: "a.zip", win: desktopWin },
        ),
        false,
    );
    assert.equal(prevented, false);

    mod.startUrlDownload({ url: "/api/c/1/export", filename: "chat.md", win: desktopWin });
    assert.equal(assigned, "/api/c/1/export");
    assert.equal(mod.getDownloadState(), null);
});

test("iOS standalone fetches original bytes, transitions Ready -> Share Sheet, retains on AbortError, clears on success", async () => {
    const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x80, 0xff]);
    const shared: File[] = [];
    let abortOnce = true;
    const win = makeStandaloneWin({
        share: async ({ files }) => {
            if (abortOnce) {
                abortOnce = false;

                throw Object.assign(new Error("cancelled"), { name: "AbortError" });
            }

            shared.push(...files);
        },
    });
    const fetchImpl = async () =>
        streamResponse([bytes.subarray(0, 3), bytes.subarray(3)], {
            headers: {
                "content-type": "application/octet-stream",
                "content-length": String(bytes.byteLength),
                "content-disposition": `attachment; filename="claroscuro-v1.zip"`,
            },
        });

    await mod.startUrlDownload({
        url: "/api/c/7/download?path=claroscuro-v1.zip",
        filename: "fallback.zip",
        copyable: true,
        win,
        fetchImpl,
    });

    const ready = mod.getDownloadState();

    assert.equal(ready?.phase, "ready");
    assert.equal(ready?.filename, "claroscuro-v1.zip");
    assert.equal(ready?.loaded, bytes.byteLength);
    assert.ok(ready?.file instanceof File);
    assert.equal((ready?.file as File).type, "application/zip");

    // Cancelling the iOS Share Sheet keeps Ready so the user can retry without re-fetching.
    await mod.shareReadyDownload(win);
    assert.equal(mod.getDownloadState()?.phase, "ready");

    // Completing share clears the toast and drops the File from RAM.
    await mod.shareReadyDownload(win);
    assert.equal(mod.getDownloadState(), null);
    assert.equal(shared.length, 1);
    assert.deepEqual(new Uint8Array(await shared[0]!.arrayBuffer()), bytes);
});

test("iOS standalone enforces size caps on pre-check and compressed streams without falling back to navigation", async () => {
    const win = makeStandaloneWin();
    let fetched = false;

    mod.startUrlDownload({
        url: "/api/c/1/download?path=big.mp4",
        filename: "big.mp4",
        size: 1024,
        maxBytes: 512,
        copyable: true,
        win,
        fetchImpl: async () => {
            fetched = true;

            return new Response("x");
        },
    });
    assert.equal(fetched, false);
    assert.equal(mod.getDownloadState()?.phase, "unsupported");
    assert.equal(mod.getDownloadState()?.copyable, true);

    // Compressed stream with no trusted Content-Length still aborts once decoded bytes exceed maxBytes.
    await mod.startUrlDownload({
        url: "/api/c/1/export",
        filename: "export.md",
        maxBytes: 4,
        copyable: false,
        win,
        fetchImpl: async () =>
            streamResponse([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])], {
                headers: { "content-encoding": "gzip", "content-length": "2" },
            }),
    });
    assert.equal(mod.getDownloadState()?.phase, "unsupported");
    assert.equal(mod.getDownloadState()?.reason, "oversized");
    assert.equal(mod.getDownloadState()?.copyable, false);
});

test("unsupported canShare, HTTP errors with Retry, cancellation, and generated one-tap share all stay in-app", async () => {
    const rejectWin = makeStandaloneWin({ canShare: () => false });

    await mod.startUrlDownload({
        url: "/api/c/1/download?path=raw.bin",
        filename: "raw.bin",
        win: rejectWin,
        fetchImpl: async () => streamResponse([new Uint8Array([1, 2])]),
    });
    assert.equal(mod.getDownloadState()?.phase, "unsupported");

    // HTTP failure -> error -> retryDownload succeeds.
    const okWin = makeStandaloneWin();
    let attempt = 0;

    await mod.startUrlDownload({
        url: "/api/c/1/download?path=a.txt",
        filename: "a.txt",
        win: okWin,
        fetchImpl: async () => {
            attempt += 1;

            return attempt === 1
                ? new Response(JSON.stringify({ error: "Temporary failure" }), { status: 503 })
                : streamResponse([new Uint8Array([65, 66])]);
        },
    });
    assert.equal(mod.getDownloadState()?.phase, "error");
    assert.equal(mod.getDownloadState()?.message, "Temporary failure");

    await mod.retryDownload({
        win: okWin,
        fetchImpl: async () => streamResponse([new Uint8Array([65, 66])]),
    });
    assert.equal(mod.getDownloadState()?.phase, "ready");

    // Locally generated file invokes share synchronously in one tap on iOS standalone.
    let sharedName = "";
    const genWin = makeStandaloneWin({
        share: async ({ files }) => {
            sharedName = files[0]?.name ?? "";
        },
    });

    await mod.downloadGeneratedFile({
        filename: "eval-run.json",
        content: '{"ok":true}',
        mime: "application/json",
        win: genWin,
    });
    assert.equal(sharedName, "eval-run.json");
    assert.equal(mod.getDownloadState(), null);
});
