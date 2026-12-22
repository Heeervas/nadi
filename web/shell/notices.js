// Floating notices, server update prompt, and the iOS standalone PWA in-app download toast.
import { useEffect, useRef, useState } from "preact/hooks";
import {
    clearDownload,
    getDownloadState,
    retryDownload,
    shareReadyDownload,
    subscribeDownload,
} from "./downloads.js";
import { useDragToClose } from "./gestures.js";
import { dismiss, dismissUpdate, holdNotice, notify, store } from "../sessions/stream/store.js";
import { BOTTOM_SHEETS, copyText, formatBytes, html, Icon } from "./ui.js";

function useDownloadState() {
    const [download, setDownload] = useState(getDownloadState);

    useEffect(() => subscribeDownload(setDownload), []);

    return download;
}

/**
 * A notice, as a small tile: a state square in its level's color, the message, and a countdown line until it goes. A
 * tap dismisses it, or does what it offers (a chevron says so); on a phone, a swipe up puts it away.
 */
function Notice({ notice, leaving }) {
    const ref = useRef(null);
    const [pointed, setPointed] = useState(false);
    const [focused, setFocused] = useState(false);
    const held = (pointed || focused) && !leaving;

    // Its countdown, and the line that shows it, wait while it is being read or reached for.
    useEffect(() => holdNotice(notice.id, held), [held]);

    useDragToClose(ref, {
        dir: "up",
        onClose: () => dismiss(notice.id),
        enabled: BOTTOM_SHEETS.matches,
        // It fades as it goes, not the stack behind it.
        scrim: ref,
    });

    return html`<button
        ref=${ref}
        class=${`notice ${notice.level} ${notice.action ? "acts" : ""} ${held ? "held" : ""} ${leaving ? "leaving" : ""}`}
        data-part="notice"
        style=${`--life:${notice.life ?? 4500}ms`}
        onPointerEnter=${() => setPointed(true)}
        onPointerLeave=${() => setPointed(false)}
        onFocus=${() => setFocused(true)}
        onBlur=${() => setFocused(false)}
        onClick=${() => {
            dismiss(notice.id);
            notice.action?.();
        }}
    >
        <span class="notice-mark" aria-hidden="true"></span>
        <span class="notice-text">${notice.message}</span>
        <${Icon} name=${notice.action ? "chevron" : "close"} size=${14} />
    </button>`;
}

/** Persistent non-blocking toast shown when a server restart brings a new `webBuild`. */
function UpdateToast() {
    return html`<div class="notice update-toast" data-part="update-toast">
        <span class="notice-mark" aria-hidden="true"></span>
        <button
            type="button"
            class="update-toast-action"
            aria-label="Nadi updated — Refresh"
            onClick=${() => location.reload()}
        >
            <span class="notice-text">Nadi updated</span>
            <span class="update-toast-sep" aria-hidden="true">—</span>
            <span class="update-toast-refresh">Refresh</span>
        </button>
        <button
            type="button"
            class="icon-button update-toast-dismiss"
            aria-label="Dismiss update notice"
            title="Dismiss"
            onClick=${dismissUpdate}
        >
            <${Icon} name="close" size=${14} />
        </button>
    </div>`;
}

function downloadLevel(phase) {
    if (phase === "error") {
        return "error";
    }

    if (phase === "unsupported") {
        return "warning";
    }

    return "";
}

function downloadDetail(item) {
    if (item.phase === "downloading") {
        if (item.total > 0) {
            const pct = Math.min(100, Math.round((item.loaded / item.total) * 100));

            return {
                pct,
                meta: `${formatBytes(item.loaded)} / ${formatBytes(item.total)}`,
            };
        }

        return {
            pct: null,
            meta: item.loaded > 0 ? `${formatBytes(item.loaded)} downloaded` : "Downloading…",
        };
    }

    if (item.phase === "ready") {
        return { pct: null, meta: formatBytes(item.loaded) };
    }

    return { pct: null, meta: item.message ?? "" };
}

function copyDownloadLink(url) {
    const full = new URL(url, location.origin).href;

    void copyText(full).then(
        () => notify("info", "Download link copied."),
        (error) => notify("error", error?.message ?? "Could not copy link."),
    );
}

function DownloadAction({ item }) {
    if (item.phase === "ready") {
        return html`<button
            type="button"
            class="download-toast-cta"
            data-part="download-share"
            onClick=${() => shareReadyDownload()}
        >
            Save / Share
        </button>`;
    }

    if (item.phase === "error" && item.retryable) {
        return html`<button
            type="button"
            class="download-toast-cta"
            data-part="download-retry"
            onClick=${() => retryDownload()}
        >
            Retry
        </button>`;
    }

    if (item.phase === "unsupported" && item.copyable && item.url) {
        return html`<button
            type="button"
            class="download-toast-cta"
            data-part="download-copy"
            onClick=${() => copyDownloadLink(item.url)}
        >
            Copy link
        </button>`;
    }

    return null;
}

/** Persistent non-blocking toast for iOS standalone PWA downloads (progress, ready -> Save / Share, error, unsupported). */
export function DownloadToast({ item }) {
    if (!item) {
        return null;
    }

    const level = downloadLevel(item.phase);
    const { pct, meta } = downloadDetail(item);
    const dismissLabel = item.phase === "downloading" ? "Cancel download" : "Dismiss download";

    return html`<div
        class=${`notice download-toast ${level}`}
        data-part="download-toast"
        data-phase=${item.phase}
    >
        <span class="notice-mark" aria-hidden="true"></span>
        <div class="download-toast-body">
            <div class="download-toast-head">
                <span class="download-toast-name" title=${item.filename}>${item.filename}</span>
                ${pct !== null && html`<span class="download-toast-pct">${pct}%</span>`}
            </div>
            ${meta !== "" && html`<span class="download-toast-meta">${meta}</span>`}
            ${
                item.phase === "downloading" &&
                html`<div
                    class=${`download-toast-bar ${pct === null ? "indeterminate" : ""}`}
                    aria-hidden="true"
                >
                    <span style=${pct === null ? "" : `width:${pct}%`}></span>
                </div>`
            }
        </div>
        <${DownloadAction} item=${item} />
        <button
            type="button"
            class="icon-button update-toast-dismiss"
            data-part="download-dismiss"
            aria-label=${dismissLabel}
            title=${dismissLabel}
            onClick=${clearDownload}
        >
            <${Icon} name="close" size=${14} />
        </button>
    </div>`;
}

/** Notices: each slides in, counts down, and slides out when it goes. */
export function Notices() {
    const { notices, updateAvailable, me } = store.state;
    const download = useDownloadState();
    const [gone, setGone] = useState([]);
    const before = useRef(notices);
    const userKey = me ? `${me.role}:${me.name ?? ""}` : null;
    const lastUser = useRef(userKey);

    // Clear retained downloads whenever sign-in is lost or changes user (no leakage on boot/sign-in).
    useEffect(() => {
        if (lastUser.current !== userKey) {
            lastUser.current = userKey;
            clearDownload();
        }
    }, [userKey]);

    useEffect(() => {
        const removed = before.current.filter(
            (notice) => !notices.some((each) => each.id === notice.id),
        );

        before.current = notices;

        if (removed.length === 0) {
            return;
        }

        const dropRemoved = (list) => list.filter((notice) => !removed.includes(notice));

        setGone((list) => [...list, ...removed]);
        setTimeout(() => setGone(dropRemoved), 160);
    }, [notices]);

    const all = [
        ...notices,
        ...gone.filter((notice) => !notices.some((each) => each.id === notice.id)),
    ].sort((a, b) => a.id - b.id);
    const visibleDownload = me ? download : null;

    if (all.length === 0 && !updateAvailable && !visibleDownload) {
        return null;
    }

    return html`<div class="notices" data-part="notices" role="status" aria-live="polite">
        ${updateAvailable && html`<${UpdateToast} />`}
        ${visibleDownload && html`<${DownloadToast} item=${visibleDownload} />`}
        ${all.map(
            (notice) =>
                html`<${Notice}
                    key=${notice.id}
                    notice=${notice}
                    leaving=${!notices.includes(notice)}
                />`,
        )}
    </div>`;
}
