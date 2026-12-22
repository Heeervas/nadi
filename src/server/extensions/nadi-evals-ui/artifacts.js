import { startUrlDownload } from "/shell/downloads.js";
import { RunFrame } from "/sessions/transcript/run-frame.js";
import { formatBytes } from "./model.js";

const HTML_FIT = [260, 120, 720];
const PREVIEW_TEXT_CAP = 256 * 1024;
const RASTER_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const BLOCKED_MIMES = new Set(["image/svg+xml", "application/xml", "text/xml"]);
const TEXT_MIMES = new Set([
    "text/plain",
    "text/markdown",
    "application/json",
    "text/x-diff",
    "text/csv",
]);
const TEXT_EXT_RE = /\.(txt|md|markdown|json|diff|patch|log|csv|ya?ml)$/i;

export function previewKindOf(art) {
    const mime = String(art?.mime ?? "")
        .split(";")[0]
        .trim()
        .toLowerCase();
    const name = String(art?.name || art?.relPath || "");

    if (BLOCKED_MIMES.has(mime) || /\.(svg|xml)$/i.test(name)) {
        return null;
    }

    if (mime === "text/html" || /\.html?$/i.test(name)) {
        return "html";
    }

    if (RASTER_MIMES.has(mime)) {
        return "image";
    }

    return TEXT_MIMES.has(mime) || TEXT_EXT_RE.test(name) ? "text" : null;
}

async function fetchArtifact(runId, trialId, relPath, download, signal) {
    const url = `/api/x/nadi-evals/runs/${encodeURIComponent(runId)}/trials/${encodeURIComponent(trialId)}/artifact?path=${encodeURIComponent(relPath)}${download ? "&download=1" : ""}`;
    const res = await fetch(url, { headers: { "X-Nadi": "1" }, ...(signal ? { signal } : {}) });

    if (!res.ok) {
        const text = await res.text().catch(() => "");
        let msg = text || `Artifact request failed (HTTP ${res.status}).`;

        try {
            const parsed = JSON.parse(text);

            if (typeof parsed?.error === "string" && parsed.error) {
                msg = parsed.error;
            }
        } catch {}

        throw new Error(msg);
    }

    return res;
}

export function downloadArtifact(nadi, runId, trialId, art) {
    const url = `/api/x/nadi-evals/runs/${encodeURIComponent(runId)}/trials/${encodeURIComponent(trialId)}/artifact?path=${encodeURIComponent(art.relPath)}&download=1`;
    const filename = art.name || art.relPath.split("/").pop() || "artifact";

    return startUrlDownload({
        url,
        filename,
        size: typeof art.bytes === "number" ? art.bytes : null,
        headers: { "X-Nadi": "1" },
        copyable: false,
        onError: (err) => nadi.notify("error", err?.message ?? "Could not download artifact."),
    });
}

async function readPreview(kind, res) {
    if (kind === "image") {
        return { kind: "image", url: URL.createObjectURL(await res.blob()) };
    }

    const raw = await res.text();

    if (kind === "html") {
        return { kind: "html", html: raw };
    }

    const text =
        raw.length > PREVIEW_TEXT_CAP ? `${raw.slice(0, PREVIEW_TEXT_CAP)}\n… [truncated]` : raw;

    return { kind: "text", text };
}

function useArtifactPreview(nadi, runId, trialId, artifact) {
    const [state, setState] = nadi.useState({ loading: true, error: "", payload: null });

    nadi.useEffect(() => {
        const kind = previewKindOf(artifact);

        if (!kind || !runId || !trialId || !artifact?.relPath) {
            setState({ loading: false, error: "Preview unavailable.", payload: null });

            return undefined;
        }

        const ctrl = new AbortController();
        let activeUrl = null;

        setState({ loading: true, error: "", payload: null });
        void fetchArtifact(runId, trialId, artifact.relPath, false, ctrl.signal)
            .then((res) => readPreview(kind, res))
            .then((payload) => {
                if (ctrl.signal.aborted) {
                    if (payload.url) {
                        URL.revokeObjectURL(payload.url);
                    }

                    return;
                }

                activeUrl = payload.url ?? null;
                setState({ loading: false, error: "", payload });
            })
            .catch((err) => {
                if (err?.name !== "AbortError") {
                    setState({
                        loading: false,
                        error: err?.message ?? "Could not load preview.",
                        payload: null,
                    });
                }
            });

        return () => {
            ctrl.abort();

            if (activeUrl) {
                URL.revokeObjectURL(activeUrl);
            }
        };
    }, [runId, trialId, artifact?.relPath, artifact?.mime]);

    return state;
}

function PreviewContent({ html, payload, name }) {
    switch (payload?.kind) {
        case "html":
            return html`<div class="ev-fold-item">
                <p class="ev-sandbox-note">
                    Opaque-origin sandbox (isolated from Nadi, not browser-offline).
                </p>
                <${RunFrame}
                    source=${payload.html}
                    title=${name}
                    fit=${HTML_FIT}
                    class="ev-html-frame"
                />
            </div>`;
        case "image":
            return html`<div class="ev-img-preview"><img src=${payload.url} alt=${name} /></div>`;
        case "text":
            return html`<pre class="ev-pre ev-preview-pre" data-no-swipe="">${payload.text}</pre>`;
        default:
            return null;
    }
}

export function ArtifactPreviewSheet({ nadi, runId, trialId, artifact }) {
    const { html, Icon, Loader } = nadi;
    const { loading, error, payload } = useArtifactPreview(nadi, runId, trialId, artifact);
    const name = artifact?.name || artifact?.relPath || "artifact";
    const mime = artifact?.mime;

    return html`<div class="ev-preview-sheet">
        <div class="ev-head-top">
            <div class="ev-row-main">
                <strong class="ev-mono">${name}</strong>
                <span class="ev-muted ev-mono"
                    >${formatBytes(artifact?.bytes)}${mime ? ` · ${mime}` : ""}</span
                >
            </div>
            ${
                artifact?.relPath &&
                html`<button
                    type="button"
                    class="button small"
                    onClick=${() => void downloadArtifact(nadi, runId, trialId, artifact)}
                >
                    <${Icon} name="download" size=${13} /><span>Download</span>
                </button>`
            }
        </div>
        ${loading && html`<${Loader} label="Loading preview" />`}
        ${error && html`<div class="error-box" role="alert">${error}</div>`}
        <${PreviewContent} html=${html} payload=${payload} name=${name} />
    </div>`;
}

function ArtifactRow({ html, Icon, artifact, onPreview, onDownload }) {
    const canPreview = previewKindOf(artifact) !== null;
    const name = artifact.name || artifact.relPath;

    return html`<div class="ev-artifact-row">
        <div class="ev-row-main">
            <span class="ev-mono ev-artifact-name">${name}</span>
            <span class="ev-muted ev-mono"
                >${formatBytes(artifact.bytes)}${artifact.mime ? ` · ${artifact.mime}` : ""}</span
            >
        </div>
        <div class="ev-inline">
            ${
                canPreview &&
                html`<button
                    type="button"
                    class="button small"
                    onClick=${() => onPreview(artifact)}
                >
                    Preview
                </button>`
            }
            <button type="button" class="button small" onClick=${() => onDownload(artifact)}>
                <${Icon} name="download" size=${13} /><span>Download</span>
            </button>
        </div>
    </div>`;
}

export function TrialArtifactsSection({ html, nadi, runId, trialId, artifacts }) {
    const [open, setOpen] = nadi.useState(false);

    if (!artifacts?.length) {
        return null;
    }

    const bundle = artifacts.find((a) => a.kind === "bundle");
    const deliverables = artifacts.filter((a) => a.kind === "deliverable");
    const evidence = artifacts.filter((a) => a.kind !== "deliverable" && a.kind !== "bundle");
    const onPreview = (a) => nadi.openSheet("artifact-preview", { runId, trialId, artifact: a });
    const onDownload = (a) => void downloadArtifact(nadi, runId, trialId, a);
    const renderArtifact = (artifact) =>
        html`<${ArtifactRow}
            key=${artifact.relPath}
            html=${html}
            Icon=${nadi.Icon}
            artifact=${artifact}
            onPreview=${onPreview}
            onDownload=${onDownload}
        />`;

    return html`<div class="ev-subblock">
        ${
            (deliverables.length > 0 || bundle) &&
            html`<div class="ev-head-top">
                <span class="ev-faint">Deliverables (${deliverables.length})</span>
                ${
                    bundle &&
                    html`<button
                        type="button"
                        class="button small"
                        onClick=${() => onDownload(bundle)}
                    >
                        <${nadi.Icon} name="download" size=${13} />
                        <span>Bundle (.tar.gz) · ${formatBytes(bundle.bytes)}</span>
                    </button>`
                }
            </div>`
        }
        ${deliverables.map(renderArtifact)}
        ${
            evidence.length > 0 &&
            html`<div class="ev-fold-item">
                <button
                    type="button"
                    class="ev-fold-btn"
                    aria-expanded=${open}
                    onClick=${() => setOpen((v) => !v)}
                >
                    <${nadi.Icon} name="chevron" size=${13} class="ev-chev" />
                    <span>Evidence files (${evidence.length})</span>
                </button>
                ${open && html`<div class="ev-fold-item">${evidence.map(renderArtifact)}</div>`}
            </div>`
        }
    </div>`;
}
