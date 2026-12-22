// The file viewer: a file's text, an image, or a folder's entries. `FileView` draws it in the Files tile and in the
// file sheet alike.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { browserAvailable, openInBrowser } from "../../browser/browser.js";
import { fileName, fileParent, joinFilePath } from "../file-path.js";
import { mentionText } from "../files.js";
import { highlightLines, langOf } from "../../sessions/transcript/format/highlight.js";
import { HtmlPreview, SandboxRunButton } from "../../sessions/transcript/format/rich.js";
import { RunFrame } from "../../sessions/transcript/run-frame.js";
import {
    actionsFor,
    canSteer,
    closeSheet,
    insertIntoComposer,
    notify,
    setFilesOpen,
    store,
} from "../../sessions/stream/store.js";
import { interceptDownloadLink } from "../../shell/downloads.js";
import {
    Clip,
    copyText,
    downloadUrl,
    fileUrl,
    formatBytes,
    html,
    Icon,
    item,
    Loader,
    Markdown,
    openFile,
    Sheet,
} from "../../shell/ui.js";

/** How many lines of a file show at first: a long file draws the rest on request. */
const FILE_LINES = 3000;
/** Past this many bytes, a file shows without colors: coloring it would hold up the page. */
const COLOR_BYTES = 256 * 1024;

const isMarkdown = (path) => /\.(md|markdown|mdx)$/i.test(path);
const isPage = (path) => /\.(html?|xhtml)$/i.test(path);

/** A file's lines, colored for its language when it is not too big to. */
function useLines(file, path) {
    return useMemo(() => {
        if (file?.kind !== "text") {
            return { lines: [], colored: null };
        }

        const lines = file.text.replace(/\n$/, "").split("\n");
        const lang = langOf(path);
        const colored =
            lang && file.text.length <= COLOR_BYTES ? highlightLines(lines, lang) : null;

        return { lines, colored };
    }, [file, path]);
}

/** Rereading the same file keeps its text until new text arrives; the hosts key a change of source or path. */
function useFileContents({ sourceSessionId, path, refresh, onFile }) {
    const [file, setFile] = useState(null);
    const [error, setError] = useState(null);
    const [attempt, setAttempt] = useState(0);

    useEffect(() => {
        const request = new AbortController();

        setError(null);
        actionsFor(sourceSessionId)
            .view(path, { signal: request.signal })
            .then(
                (next) => {
                    if (!request.signal.aborted) {
                        setFile(next);
                        onFile?.(next);
                    }
                },
                (failure) => {
                    if (!request.signal.aborted) {
                        setFile(null);
                        setError(fileReadError(failure));
                        onFile?.(null);
                    }
                },
            );

        return () => request.abort();
    }, [sourceSessionId, path, refresh, attempt]);

    return { file, error, retry: () => setAttempt((n) => n + 1) };
}

export const fileReadError = (failure) =>
    [403, 404].includes(failure.status) ? "This file is unavailable." : failure.message;

/** Read-only viewer; `line` marks and scrolls to a line, and `onOpen` handles entries of a folder. */
export function FileView({ path, line, sourceSessionId, refresh, onFile, onOpen = openFile }) {
    const { file, error, retry } = useFileContents({ sourceSessionId, path, refresh, onFile });
    const local = sourceSessionId === store.state.conversationId;
    const markdown = isMarkdown(path);
    const page = isPage(path);
    const [preview, setPreview] = useState(markdown && line === undefined);
    const [running, setRunning] = useState(false);
    const [all, setAll] = useState(line !== undefined && line > FILE_LINES);
    const body = useRef(null);
    const { lines, colored } = useLines(file, file?.path ?? path);
    // The same element while the file and the marked line stay the same: Preact then skips its rows on every update of
    // the app, instead of comparing thousands of them.
    const rows = useMemo(
        () => html`<${FileLines} lines=${lines} colored=${colored} all=${all} line=${line} />`,
        [lines, colored, all, line],
    );

    useEffect(() => {
        setPreview(markdown && line === undefined);
        setRunning(false);
        setAll(line !== undefined && line > FILE_LINES);
    }, [path, line]);
    useEffect(() => {
        if (file?.kind === "text" && line !== undefined && !preview) {
            body.current
                ?.querySelector(`[data-line="${line}"]`)
                ?.scrollIntoView({ block: "center" });
        }
    }, [file, preview, line]);
    const shown = file?.display ?? path;
    const name = fileName(file?.path ?? path);

    return html`<div class="file-viewer">
        <div class="file-tools">
            <span class="muted small mono file-path" title=${file?.path ?? path}>
                ${shown}
                ${file?.size !== undefined ? ` · ${formatBytes(file.size)}` : ""}
                ${file?.kind === "text" ? ` · ${lines.length} ${lines.length === 1 ? "line" : "lines"}` : ""}
            </span>
            <${FileActions}
                file=${file}
                shown=${shown}
                sourceSessionId=${sourceSessionId}
                canMention=${local && canSteer()}
                previewable=${markdown || page}
                preview=${preview}
                onPreview=${setPreview}
                running=${page && preview ? running : null}
                onRun=${setRunning}
            />
        </div>
        ${error && html`<${FileReadError} error=${error} retry=${retry} />`}
        ${!file && !error && html`<${Loader} label="Opening" />`}
        <${FileMedia} file=${file} name=${name} sourceSessionId=${sourceSessionId} />
        ${
            file?.kind === "binary" &&
            html`<p class="muted">A binary file: nothing to show as text.</p>`
        }
        ${
            file?.kind === "other" &&
            html`<p class="muted">Not a regular file (a pipe or a device, say): nothing to show.</p>`
        }
        ${
            file?.kind === "folder" &&
            html`<div class="group">
                ${file.entries.length === 0 && html`<p class="muted">An empty folder.</p>`}
                ${file.entries.map((entry) =>
                    item(
                        html`<span class="file-entry">
                            <${Icon} name=${entry.dir ? "folder" : "file"} size=${15} /> ${entry.name}
                            ${entry.dir ? "/" : ""}
                        </span>`,
                        () =>
                            onOpen({ sourceSessionId, path: joinFilePath(file.path, entry.name) }),
                    ),
                )}
                ${
                    file.truncated &&
                    html`<p class="muted small">
                        Only the first ${file.entries.length} are listed.
                    </p>`
                }
            </div>`
        }
        ${
            file?.kind === "text" &&
            preview &&
            markdown &&
            html`<${Markdown}
                text=${file.text}
                base=${joinFilePath(fileParent(file.path), "")}
                conversationId=${sourceSessionId}
                breaks=${false}
            />`
        }
        ${
            file?.kind === "text" &&
            preview &&
            page &&
            html`<${FilePagePreview}
                file=${file}
                name=${name}
                running=${running}
                sourceSessionId=${sourceSessionId}
            />`
        }
        ${
            file?.kind === "text" &&
            !preview &&
            html`<div class="file-view" ref=${body}>${rows}</div>
            ${
                !all &&
                lines.length > FILE_LINES &&
                html`<button class="link" onClick=${() => setAll(true)}>
                    Show all ${lines.length} lines
                </button>`
            }`
        }
        ${
            file?.kind === "text" &&
            file.truncated &&
            html`<p class="muted small">
                Only the first ${formatBytes(file.text.length)} are shown.
            </p>`
        }
    </div>`;
}

function ShowInFiles({ path, sourceSessionId }) {
    if (!path || !canSteer() || !fileParent(path)) {
        return null;
    }

    return html`<button
        type="button"
        class="button small"
        onClick=${() => setFilesOpen(true, "files", { sourceSessionId, path, reveal: true })}
    >
        Show in Files
    </button>`;
}

/** Preview/run in the sandbox; the managed browser can only serve this chat's own file. */
function FilePagePreview({ file, name, running, sourceSessionId }) {
    const canOpenHere = () =>
        sourceSessionId === store.state.conversationId &&
        store.state.me?.role === "owner" &&
        browserAvailable();

    const openHere = () => {
        if (canOpenHere()) {
            openInBrowser(file.path);
        }
    };

    return html`${
        running
            ? html`<${RunFrame} source=${file.text} title=${name} />`
            : html`<${HtmlPreview} source=${file.text} title=${name} />`
    }
    <p class="muted small file-note">
        The files it links to (styles, scripts, images) do not load here.
        ${
            canOpenHere() &&
            html`<button class="link small" onClick=${openHere}>Open it in the browser</button>`
        }
    </p>`;
}

/** A file's lines, numbered, colored when there are colors, the first `FILE_LINES` of them unless `all`. */
function FileLines({ lines, colored, all, line }) {
    return (all ? lines : lines.slice(0, FILE_LINES)).map(
        (text, index) =>
            html`<div
                class=${`file-line ${index + 1 === line ? "on" : ""}`}
                data-line=${index + 1}
            >
                <span class="ln">${index + 1}</span>
                ${
                    colored
                        ? html`<span
                              class="lt"
                              dangerouslySetInnerHTML=${{ __html: colored[index] || " " }}
                          ></span>`
                        : html`<span class="lt">${text || " "}</span>`
                }
            </div>`,
    );
}

/**
 * The viewer's buttons: Preview or Source for Markdown and pages, Run for a previewed page (`running` is null where it
 * does not apply), Copy, Download (any file, to the person's own machine), and @ Mention.
 */
function FileActions({
    file,
    shown,
    sourceSessionId,
    canMention,
    previewable,
    preview,
    onPreview,
    running,
    onRun,
}) {
    return html`${
        file?.kind === "text" &&
        running !== null &&
        html`<${SandboxRunButton} class="button small" running=${running} onRun=${onRun} />`
    }
    ${
        file?.kind === "text" &&
        previewable &&
        html`<button class="button small" onClick=${() => onPreview(!preview)}>
            ${preview ? "Source" : "Preview"}
        </button>`
    }
    ${
        file?.kind === "text" &&
        html`<button
            class="icon-button"
            title="Copy"
            aria-label="Copy"
            onClick=${() => copyText(file.text).then(() => notify("info", "Copied."))}
        >
            <${Icon} name="copy" size=${16} />
        </button>`
    }
    ${
        file &&
        file.kind !== "folder" &&
        file.kind !== "other" &&
        html`<a
            class="icon-button"
            href=${downloadUrl(file.path, sourceSessionId)}
            download=${fileName(file.path)}
            title="Download"
            aria-label="Download"
            onClick=${(event) =>
                interceptDownloadLink(event, {
                    url: downloadUrl(file.path, sourceSessionId),
                    filename: fileName(file.path),
                    size: typeof file.size === "number" ? file.size : null,
                    copyable: true,
                })}
        >
            <${Icon} name="download" size=${16} />
        </a>`
    }
    ${
        file &&
        canMention &&
        html`<button
            class="button small"
            title="Mention it in the message box"
            onClick=${() => insertIntoComposer(`${mentionText(shown)} `, [], { inline: true })}
        >
            @ Mention
        </button>`
    }`;
}

/** The viewer as a sheet: opened from a path in a reply, a tool card, a mention, or Changes. */
export function FileSheet({ path, line, refresh, sourceSessionId = store.state.conversationId }) {
    const key = JSON.stringify([sourceSessionId, path]);
    const [loaded, setLoaded] = useState(null);
    const resolved = loaded?.key === key ? loaded.path : null;

    return html`<${Sheet}
        title=${fileName(resolved ?? path)}
        onClose=${closeSheet}
        wide=${true}
        actions=${html`<${ShowInFiles} path=${resolved} sourceSessionId=${sourceSessionId} />`}
    >
        <${FileView}
            key=${key}
            path=${path}
            line=${line}
            refresh=${refresh}
            sourceSessionId=${sourceSessionId}
            onFile=${(file) => setLoaded({ key, path: file?.path })}
        />
    <//>`;
}

export function FileReadError({ error, retry }) {
    return html`<p class="muted" role="alert">
        ${error} <button type="button" class="button small" onClick=${retry}>Retry</button>
    </p>`;
}

function FileMedia({ file, name, sourceSessionId }) {
    if (file?.kind === "image") {
        return html`<img class="file-image" src=${fileUrl(file.path, sourceSessionId)} alt=${name} />`;
    }

    if (file?.kind === "video") {
        return html`<${Clip} src=${fileUrl(file.path, sourceSessionId)} name=${name} />`;
    }

    return null;
}
