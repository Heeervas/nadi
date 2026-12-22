// Shared file downloads: native browser download on desktop/Android/Safari, and in-app bounded fetch + Web Share
// (`navigator.share({ files })`) inside an iOS standalone PWA so downloads never trap the user without a Back button.

export const IOS_SHARE_MAX_BYTES = 150 * 1024 * 1024;
export const READY_TTL_MS = 5 * 60 * 1000;
const PROGRESS_STEP_MS = 80;

const EXT_MIME = {
    "7z": "application/x-7z-compressed",
    aac: "audio/aac",
    avif: "image/avif",
    bmp: "image/bmp",
    css: "text/plain",
    csv: "text/csv",
    doc: "application/msword",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    epub: "application/epub+zip",
    flac: "audio/flac",
    gif: "image/gif",
    gz: "application/gzip",
    heic: "image/heic",
    htm: "text/html",
    html: "text/html",
    ico: "image/x-icon",
    jpeg: "image/jpeg",
    jpg: "image/jpeg",
    js: "text/plain",
    json: "application/json",
    jsonl: "text/plain",
    jsx: "text/plain",
    log: "text/plain",
    m4a: "audio/mp4",
    m4v: "video/mp4",
    markdown: "text/markdown",
    md: "text/markdown",
    mjs: "text/plain",
    mkv: "video/x-matroska",
    mov: "video/quicktime",
    mp3: "audio/mpeg",
    mp4: "video/mp4",
    ogg: "audio/ogg",
    opus: "audio/opus",
    pdf: "application/pdf",
    png: "image/png",
    ppt: "application/vnd.ms-powerpoint",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    py: "text/plain",
    rar: "application/vnd.rar",
    rtf: "application/rtf",
    sh: "text/plain",
    sql: "text/plain",
    svg: "image/svg+xml",
    tar: "application/x-tar",
    toml: "text/plain",
    ts: "text/plain",
    tsv: "text/tab-separated-values",
    tsx: "text/plain",
    txt: "text/plain",
    wav: "audio/wav",
    webm: "video/webm",
    webp: "image/webp",
    xls: "application/vnd.ms-excel",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    xml: "application/xml",
    yaml: "text/plain",
    yml: "text/plain",
    zip: "application/zip",
};

/** An iPhone or iPad Home Screen PWA: no Safari toolbar, so direct navigation to a download traps the user. */
export function isIosStandalone(win = globalThis.window) {
    return win?.navigator?.standalone === true;
}

/** Infer a share-friendly MIME type, preferring a specific server header over the filename extension. */
export function inferMime(filename = "", headerContentType = "") {
    const base = String(headerContentType).split(";")[0].trim().toLowerCase();

    if (base !== "" && base !== "application/octet-stream") {
        return base;
    }

    const dot = String(filename).lastIndexOf(".");
    const ext = dot > 0 ? filename.slice(dot + 1).toLowerCase() : "";

    return EXT_MIME[ext] ?? "application/octet-stream";
}

function sanitizeFilename(name, fallback) {
    const clean = String(name ?? "")
        .replace(/[\r\n]/g, "")
        .replace(/^.*[/\\]/, "")
        .trim();

    return clean || fallback;
}

/** Read a filename from Content-Disposition (`filename*` or `filename`), falling back to `fallback`. */
export function filenameFromDisposition(header, fallback = "download") {
    const value = String(header ?? "");
    const extMatch = /filename\*\s*=\s*UTF-8''([^;\s]+)/i.exec(value);

    if (extMatch) {
        try {
            return sanitizeFilename(decodeURIComponent(extMatch[1]), fallback);
        } catch {
            // Fall through to plain filename.
        }
    }

    const plainMatch = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\s]+)/i.exec(value);
    const raw = plainMatch?.[1] ?? plainMatch?.[2];

    return raw ? sanitizeFilename(raw, fallback) : sanitizeFilename(fallback, "download");
}

function canShareFiles(nav, file) {
    if (typeof nav?.share !== "function" || typeof nav?.canShare !== "function") {
        return false;
    }

    try {
        return Boolean(nav.canShare({ files: [file] }));
    } catch {
        return false;
    }
}

function buildShareableFile(parts, filename, contentType, nav) {
    const mime = inferMime(filename, contentType);
    const primary = new File(parts, filename, { type: mime });

    if (canShareFiles(nav, primary)) {
        return primary;
    }

    if (mime !== "") {
        const plain = new File(parts, filename, { type: "" });

        if (canShareFiles(nav, plain)) {
            return plain;
        }
    }

    return null;
}

/** Standard browser Blob download (desktop, Android, and regular Safari). */
export function triggerBrowserBlobDownload(blob, filename, doc = globalThis.document) {
    const url = URL.createObjectURL(blob);
    const link = doc.createElement("a");

    link.href = url;
    link.download = filename;
    doc.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
}

// ─── Single active/ready download store ──────────────────────────────────────────

let current = null;
let activeController = null;
let readyTimer = null;
let jobSeq = 0;
const listeners = new Set();

function emit() {
    for (const listener of listeners) {
        listener(current);
    }
}

function clearReadyTimer() {
    if (readyTimer !== null) {
        clearTimeout(readyTimer);
        readyTimer = null;
    }
}

function setDownload(next) {
    clearReadyTimer();
    current = next;
    emit();
}

function scheduleReadyExpiry(jobId, ttlMs) {
    clearReadyTimer();
    readyTimer = setTimeout(() => {
        if (current?.id === jobId && current.phase === "ready") {
            clearDownload();
        }
    }, ttlMs);
}

export function getDownloadState() {
    return current;
}

export function subscribeDownload(listener) {
    listeners.add(listener);

    return () => listeners.delete(listener);
}

/** Abort any in-flight fetch, clear timers, and release any retained File from memory. */
export function clearDownload() {
    jobSeq += 1;
    clearReadyTimer();

    if (activeController) {
        const controller = activeController;

        activeController = null;
        controller.abort();
    }

    if (current !== null) {
        current = null;
        emit();
    }
}

function setUnsupported({
    id,
    reason,
    filename,
    url,
    copyable,
    loaded = 0,
    total = null,
    message,
}) {
    setDownload({
        id,
        phase: "unsupported",
        reason,
        filename,
        url,
        copyable: Boolean(copyable && url),
        loaded,
        total,
        message,
    });
}

function oversizedMessage(maxBytes) {
    const mb = Math.round(maxBytes / (1024 * 1024));

    return `Too large to save inside the iPhone app (limit ${mb} MB). Download it from a signed-in browser.`;
}

function unsupportedMessage() {
    return "This file can’t be shared here. Download it from a signed-in browser.";
}

function knownTotalBytes(response, sizeHint) {
    const encoding = String(response.headers?.get("content-encoding") ?? "")
        .trim()
        .toLowerCase();

    if (encoding !== "" && encoding !== "identity") {
        return null;
    }

    const headerLen = response.headers?.get("content-length");

    if (headerLen !== null && headerLen !== undefined && /^\d+$/.test(headerLen.trim())) {
        return Number(headerLen);
    }

    return typeof sizeHint === "number" && sizeHint >= 0 ? sizeHint : null;
}

async function readErrorMessage(response) {
    const text = await response.text().catch(() => "");

    if (text) {
        try {
            const parsed = JSON.parse(text);

            if (typeof parsed?.error === "string" && parsed.error.trim() !== "") {
                return parsed.error.trim();
            }
        } catch {
            // Plain text error body.
        }

        return text.trim().slice(0, 160);
    }

    return `Download failed (HTTP ${response.status}).`;
}

async function readBoundedChunks({ response, maxBytes, jobId, onProgress }) {
    if (!response.body || typeof response.body.getReader !== "function") {
        const buf = new Uint8Array(await response.arrayBuffer());

        if (jobId !== jobSeq) {
            return { status: "cancelled" };
        }

        if (buf.byteLength > maxBytes) {
            return { status: "oversized", loaded: buf.byteLength };
        }

        return { status: "ok", chunks: [buf], loaded: buf.byteLength };
    }

    const reader = response.body.getReader();
    const chunks = [];
    let loaded = 0;
    let lastEmit = 0;

    try {
        while (true) {
            const { done, value } = await reader.read();

            if (jobId !== jobSeq) {
                return { status: "cancelled" };
            }

            if (done) {
                return { status: "ok", chunks, loaded };
            }

            const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);

            loaded += chunk.byteLength;

            if (loaded > maxBytes) {
                chunks.length = 0;
                await reader.cancel().catch(() => {});

                return { status: "oversized", loaded };
            }

            chunks.push(chunk);

            const now = Date.now();

            if (now - lastEmit >= PROGRESS_STEP_MS) {
                lastEmit = now;
                onProgress(loaded);
            }
        }
    } finally {
        reader.releaseLock();
    }
}

function setError({
    id,
    filename,
    url,
    size,
    headers,
    copyable,
    loaded = 0,
    total = null,
    message,
}) {
    setDownload({
        id,
        phase: "error",
        filename,
        url,
        size,
        headers,
        copyable: Boolean(copyable),
        loaded,
        total,
        message,
        retryable: true,
    });
}

function finalizeFetchedFile({ id, response, finalName, result, job }) {
    const contentType = response.headers?.get("content-type") ?? "";
    const file = buildShareableFile(result.chunks, finalName, contentType, job.nav);

    // Drop chunk references right after File construction so payloads are not held twice.
    result.chunks.length = 0;

    if (!file) {
        setUnsupported({
            id,
            reason: "type",
            filename: finalName,
            url: job.url,
            copyable: job.copyable,
            loaded: result.loaded,
            total: result.loaded,
            message: unsupportedMessage(),
        });

        return;
    }

    setDownload({
        id,
        phase: "ready",
        filename: finalName,
        url: job.url,
        size: result.loaded,
        headers: job.headers,
        copyable: Boolean(job.copyable),
        loaded: result.loaded,
        total: result.loaded,
        file,
        ttlMs: job.ttlMs,
    });
    scheduleReadyExpiry(id, job.ttlMs);
}

async function consumeStandaloneResponse(response, controller, job) {
    const { id, filename, size, url, headers, copyable, maxBytes } = job;

    if (!response.ok) {
        const message = await readErrorMessage(response);

        if (id === jobSeq) {
            setError({ id, filename, url, size, headers, copyable, message });
        }

        return;
    }

    const finalName = filenameFromDisposition(
        response.headers?.get("content-disposition"),
        filename,
    );
    const total = knownTotalBytes(response, size);

    if (total !== null && total > maxBytes) {
        controller.abort();
        setUnsupported({
            id,
            reason: "oversized",
            filename: finalName,
            url,
            copyable,
            total,
            message: oversizedMessage(maxBytes),
        });

        return;
    }

    if (current?.id === id) {
        setDownload({ ...current, filename: finalName, total });
    }

    const result = await readBoundedChunks({
        response,
        maxBytes,
        jobId: id,
        onProgress(loaded) {
            if (current?.id === id && current.phase === "downloading") {
                current = { ...current, loaded };
                emit();
            }
        },
    });

    if (id !== jobSeq || result.status === "cancelled") {
        return;
    }

    if (result.status === "oversized") {
        setUnsupported({
            id,
            reason: "oversized",
            filename: finalName,
            url,
            copyable,
            loaded: result.loaded,
            total,
            message: oversizedMessage(maxBytes),
        });

        return;
    }

    finalizeFetchedFile({ id, response, finalName, result, job });
}

function initialTotal(size) {
    return typeof size === "number" && size >= 0 ? size : null;
}

function handleStandaloneFetchError(error, controller, job) {
    if (job.id !== jobSeq || controller.signal.aborted || error?.name === "AbortError") {
        return;
    }

    setError({
        id: job.id,
        filename: job.filename,
        url: job.url,
        size: job.size,
        headers: job.headers,
        copyable: job.copyable,
        loaded: current?.loaded ?? 0,
        total: current?.total ?? null,
        message: error?.message || "Download failed.",
    });
}

async function runStandaloneFetch(job) {
    const { id, url, filename, size, headers, copyable, fetchImpl } = job;
    const controller = new AbortController();

    activeController = controller;
    setDownload({
        id,
        phase: "downloading",
        filename,
        url,
        size,
        headers,
        copyable: Boolean(copyable),
        loaded: 0,
        total: initialTotal(size),
    });

    try {
        const response = await fetchImpl(url, { signal: controller.signal, headers });

        if (id === jobSeq) {
            await consumeStandaloneResponse(response, controller, job);
        }
    } catch (error) {
        handleStandaloneFetchError(error, controller, job);
    } finally {
        if (activeController === controller) {
            activeController = null;
        }
    }
}

function fetchBrowserBlobDownload({ url, filename, headers, onError, doc, fetchImpl }) {
    return fetchImpl(url, { headers })
        .then(async (response) => {
            if (!response.ok) {
                throw new Error(await readErrorMessage(response));
            }

            const finalName = filenameFromDisposition(
                response.headers?.get("content-disposition"),
                filename,
            );

            triggerBrowserBlobDownload(await response.blob(), finalName, doc);
        })
        .catch((error) => {
            onError?.(error);
        });
}

function standalonePrecheckFailure({ size, maxBytes, nav }) {
    if (typeof size === "number" && size > maxBytes) {
        return { reason: "oversized", message: oversizedMessage(maxBytes) };
    }

    if (typeof nav?.share !== "function" || typeof nav?.canShare !== "function") {
        return { reason: "unavailable", message: unsupportedMessage() };
    }

    return null;
}

/**
 * Start a URL download. On desktop/Android/Safari, downloads natively (or via Blob when custom headers are required).
 * In an iOS standalone PWA, always stays in-app with bounded streaming progress and a Ready -> Save/Share handoff.
 */
export function startUrlDownload(options) {
    const {
        url,
        filename = "download",
        size = null,
        headers = undefined,
        copyable = true,
        onError = undefined,
        win = globalThis.window,
        doc = globalThis.document,
        fetchImpl = globalThis.fetch,
        maxBytes = IOS_SHARE_MAX_BYTES,
        ttlMs = READY_TTL_MS,
    } = options;

    if (!isIosStandalone(win)) {
        if (headers) {
            return fetchBrowserBlobDownload({ url, filename, headers, onError, doc, fetchImpl });
        }

        win.location.assign(url);

        return undefined;
    }

    clearDownload();
    const id = jobSeq;
    const nav = win?.navigator;
    const blocked = standalonePrecheckFailure({ size, maxBytes, nav });

    if (blocked) {
        setUnsupported({
            id,
            reason: blocked.reason,
            filename,
            url,
            copyable,
            total: initialTotal(size),
            message: blocked.message,
        });

        return undefined;
    }

    return runStandaloneFetch({
        id,
        url,
        filename,
        size,
        headers,
        copyable,
        fetchImpl,
        nav,
        maxBytes,
        ttlMs,
    });
}

function invokeShareSync(nav, file, filename) {
    try {
        return Promise.resolve(nav.share({ files: [file], title: filename }));
    } catch (error) {
        return Promise.reject(error);
    }
}

/**
 * Download locally generated text/JSON. Outside iOS standalone, uses a normal Blob anchor download.
 * In iOS standalone, invokes the native Share Sheet synchronously in one tap (never navigating away).
 */
export function downloadGeneratedFile({
    filename,
    content,
    mime = "text/plain;charset=utf-8",
    win = globalThis.window,
    doc = globalThis.document,
}) {
    if (!isIosStandalone(win)) {
        triggerBrowserBlobDownload(new Blob([content], { type: mime }), filename, doc);

        return undefined;
    }

    clearDownload();
    const id = jobSeq;
    const nav = win?.navigator;
    const file = buildShareableFile([content], filename, mime, nav);

    if (!file) {
        setUnsupported({
            id,
            reason: "type",
            filename,
            url: null,
            copyable: false,
            message: unsupportedMessage(),
        });

        return undefined;
    }

    clearReadyTimer();

    return invokeShareSync(nav, file, filename).catch((error) => {
        if (error?.name === "AbortError" || id !== jobSeq) {
            return;
        }

        setUnsupported({
            id,
            reason: "share-failed",
            filename,
            url: null,
            copyable: false,
            message: unsupportedMessage(),
        });
    });
}

/** Open the native Share Sheet for a Ready download (must be called directly from the Save / Share tap). */
export function shareReadyDownload(win = globalThis.window) {
    const item = current;

    if (!item || item.phase !== "ready" || !item.file) {
        return undefined;
    }

    const { id, file, filename, url, copyable, loaded, total, ttlMs = READY_TTL_MS } = item;
    const nav = win?.navigator;

    if (typeof nav?.share !== "function") {
        setUnsupported({
            id,
            reason: "unavailable",
            filename,
            url,
            copyable,
            loaded,
            total,
            message: unsupportedMessage(),
        });

        return undefined;
    }

    clearReadyTimer();

    return invokeShareSync(nav, file, filename)
        .then(() => {
            if (current?.id === id) {
                clearDownload();
            }
        })
        .catch((error) => {
            if (current?.id !== id) {
                return;
            }

            if (error?.name === "AbortError") {
                scheduleReadyExpiry(id, ttlMs);

                return;
            }

            setUnsupported({
                id,
                reason: "share-failed",
                filename,
                url,
                copyable,
                loaded,
                total,
                message: unsupportedMessage(),
            });
        });
}

/** Retry the current failed download with its original parameters. */
export function retryDownload(overrides = {}) {
    if (!current || current.phase !== "error" || !current.url) {
        return undefined;
    }

    const { url, filename, size, headers, copyable } = current;

    return startUrlDownload({ url, filename, size, headers, copyable, ...overrides });
}

/**
 * Click handler for `<a href="..." download>` links: returns false outside iOS standalone so the browser handles it
 * natively, and prevents navigation inside iOS standalone to run the in-app download flow instead.
 */
export function interceptDownloadLink(event, options) {
    if (!isIosStandalone(options.win)) {
        return false;
    }

    event?.preventDefault?.();
    void startUrlDownload(options);

    return true;
}
