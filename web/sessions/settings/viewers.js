// Artifacts and images, each in a viewer of its own.
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { modeOf, paletteOf, themeVars } from "../../appearance/theme.js";
import { Splitter } from "../../shell/splitter.js";
import {
    BOTTOM_SHEETS,
    formatBytes,
    html,
    Icon,
    SheetBack,
    timeAgo,
    useMatches,
} from "../../shell/ui.js";
import { closeSheet, openShelf, store } from "../stream/store.js";
import {
    artifactPath,
    artifactVersions,
    openArtifact,
    sessionArtifact,
} from "./artifact-target.js";

const MIN_ARTIFACT = 340;
const MIN_CHAT = 420;
const PANEL_WIDTH = "--artifact-panel-w";

function resetPanelWidth() {
    document.documentElement.style.removeProperty(PANEL_WIDTH);
}

/**
 * The app's theme for a Markdown artifact's page, in its address: in its sandbox, the page cannot see the app's look,
 * and would otherwise take the browser's light or dark (`src/server/http/artifacts.ts`).
 */
function themeQuery() {
    const palette = paletteOf();
    const vars = themeVars(palette);
    const hex = (name) => vars[name].replace(/^#/, "");

    return `?${new URLSearchParams({
        mode: modeOf(palette),
        bg: hex("--o-bg"),
        fg: hex("--o-fg"),
        text: hex("--o-fg-bright"),
        accent: hex("--o-accent"),
        code: hex("--o-bg-dark"),
    })}`;
}

export function updatedAtLabel(at) {
    const age = timeAgo(at);

    return `updated ${age}${/^[0-9]+[mhd]$/.test(age) ? " ago" : ""}`;
}

function artifactMetaForOpen(artifact, latestOnly) {
    if (!latestOnly) {
        return artifact;
    }

    // Omit `roomId` so `openArtifact` does not treat a Bot Shelf artifact as a Group posting.
    return {
        id: artifact.id,
        title: artifact.title,
        type: artifact.type,
        versions: artifact.versions,
    };
}

function ArtifactCardItem({ artifact, version, roomId, latestOnly, onOpenSession, sourceOf }) {
    const conversationId = artifact.conversationId ?? artifact.roomId ?? roomId;
    const svg = artifact.type === "svg" && conversationId !== undefined;
    const metaBits = [
        artifact.type ? `${artifact.type} v${version.version}` : `v${version.version}`,
        version.size !== undefined ? formatBytes(version.size) : "",
        version.createdAt ? updatedAtLabel(version.createdAt) : "",
    ].filter(Boolean);
    const source = sourceOf?.(artifact);
    const card = html`<button
        type="button"
        class="artifact-card"
        onClick=${() =>
            openArtifact({
                conversationId,
                id: artifact.id,
                version: version.version,
                artifact: artifactMetaForOpen(artifact, latestOnly),
            })}
    >
        <span class="artifact-cover" aria-hidden="true">
            ${
                svg
                    ? html`<img
                          class="artifact-thumbnail"
                          src=${artifactPath(conversationId, artifact.id, version.version)}
                          alt=""
                          loading="lazy"
                      />`
                    : html`<${Icon} name=${artifact.type ? "file" : "artifact"} size=${28} />
                      <span>${artifact.type ?? "artifact"}</span>`
            }
        </span>
        <span class="artifact-info">
            <span class="artifact-name">${artifact.title}</span>
            <span class="muted small mono">${artifact.id}</span>
            <span class="muted small mono">${metaBits.join(" · ")}</span>
            ${source}
        </span>
    </button>`;

    if (!onOpenSession || conversationId === undefined) {
        return card;
    }

    return html`<div class="artifact-card-row">
        ${card}
        <button
            type="button"
            class="icon-button artifact-session-btn"
            title="Open session"
            aria-label=${`Open session for ${artifact.title}`}
            onClick=${() => onOpenSession(conversationId)}
        >
            <${Icon} name="chats" size=${15} />
        </button>
    </div>`;
}

export function ArtifactGrid({
    artifacts,
    roomId,
    latestOnly = false,
    onOpenSession,
    sourceOf,
    emptyText,
}) {
    const items = [...artifacts].sort(
        (a, b) => (b.versions.at(-1)?.createdAt ?? 0) - (a.versions.at(-1)?.createdAt ?? 0),
    );

    return html`
        ${
            items.length === 0 &&
            html`<p class="muted">
                ${
                    emptyText ??
                    "No artifacts yet. Ask Pi to build something you can look at: a chart, a demo, a game."
                }
            </p>`
        }
        <div class="artifact-grid">
            ${items.map((artifact) => {
                const versions = latestOnly
                    ? [artifact.versions.at(-1)].filter(Boolean)
                    : [...artifact.versions].reverse();

                return versions.map(
                    (version) => html`<${ArtifactCardItem}
                        key=${`${artifact.conversationId ?? artifact.roomId ?? roomId ?? ""}:${artifact.id}:${version.version}`}
                        artifact=${artifact}
                        version=${version}
                        roomId=${roomId}
                        latestOnly=${latestOnly}
                        onOpenSession=${onOpenSession}
                        sourceOf=${sourceOf}
                    />`,
                );
            })}
        </div>`;
}

function ViewerVersions({ versions, shown, onPick }) {
    if (versions.length === 0 || (versions.length === 1 && versions[0].version === shown)) {
        return null;
    }

    const known = versions.some((item) => item.version === shown);

    return html`<select
        aria-label="Version"
        value=${shown ?? ""}
        onChange=${(event) => onPick(Number(event.currentTarget.value))}
    >
        ${!known && html`<option disabled value=${shown ?? ""}>${shown ? `v${shown}` : "Version"}</option>`}
        ${[...versions].reverse().map(({ version }) => html`<option value=${version}>v${version}</option>`)}
    </select>`;
}

function ViewerIcon({ label, name, onClick }) {
    return html`<button
        type="button"
        class="icon-button"
        title=${label}
        aria-label=${label}
        onClick=${onClick}
    >
        <${Icon} name=${name} size=${16} />
    </button>`;
}

function useArtifactVersion(target) {
    const [shown, setShown] = useState(target.version);
    const [pending, setPending] = useState(target.resolvedVersion !== undefined);

    useEffect(() => {
        if (target.resolvedVersion === undefined) {
            return;
        }

        let active = true;

        void target.resolvedVersion.then((version) => {
            if (active) {
                setShown(version);
                setPending(false);
            }
        });

        return () => {
            active = false;
        };
    }, [target]);

    return { shown, setShown, pending };
}

function ShelfReturn({ destination }) {
    if (!destination) {
        return null;
    }

    return html`<button
        type="button"
        class="text-action shelf-return"
        aria-label="Back to shelf"
        onClick=${() => openShelf(destination)}
    >← Shelf</button>`;
}

function ArtifactViewer({ target, artifact, phone, expanded, onExpand, onClose, shelfReturn }) {
    const { shown, setShown, pending } = useArtifactVersion(target);
    const [nonce, setNonce] = useState(0);
    const { conversationId, id } = target;
    const versions = artifactVersions(artifact);
    const allowed = (version) => versions.some((item) => item.version === version);
    const canShow = shown !== undefined && (!target.posted || allowed(shown));
    // Metadata can arrive after opening. Do not let a change to the reported type reload the frame.
    const [theme] = useState(() => {
        const type = target.artifact?.type;

        return type === "markdown" || type === undefined ? themeQuery() : "";
    });

    const pickVersion = (version) => {
        if (allowed(version)) {
            setShown(version);
        }
    };

    const src = canShow ? artifactPath(conversationId, id, shown) + theme : null;
    const title = artifact?.title ?? id;
    const subtitle = [artifact?.type, shown === undefined ? "" : `version ${shown}`]
        .filter(Boolean)
        .join(" · ");

    return html`<div class="viewer inline">
        <header class="viewer-head">
            ${phone && html`<${ViewerIcon} label="Back" name="back" onClick=${onClose} />`}
            <${ShelfReturn} destination=${shelfReturn} />
            <div class="viewer-title">
                <strong>${title}</strong>
                ${subtitle && html`<span class="muted small">${subtitle}</span>`}
            </div>
            ${
                !pending &&
                html`<${ViewerVersions}
                versions=${versions}
                shown=${shown}
                onPick=${pickVersion}
            />`
            }
            ${
                src &&
                html`<${ViewerIcon} label="Reload" name="reload" onClick=${() => setNonce(nonce + 1)} />
                <a class="icon-button" href=${src} target="_blank" rel="noopener"
                    title="Open separately" aria-label="Open separately">
                    <${Icon} name="external" size=${16} />
                </a>`
            }
            ${
                !phone &&
                html`<${ViewerIcon}
                label=${expanded ? "Restore" : "Expand"}
                name=${expanded ? "shrink" : "expand"}
                onClick=${onExpand}
            />
            <${ViewerIcon} label="Close" name="close" onClick=${onClose} />`
            }
        </header>
        ${
            src
                ? html`<iframe
                  key=${`${src}#${nonce}`}
                  src=${src}
                  sandbox="allow-scripts allow-forms allow-modals allow-popups allow-pointer-lock allow-downloads"
                  allow="fullscreen; clipboard-write; accelerometer; gyroscope"
                  title=${title}
              ></iframe>`
                : html`<p class="muted artifact-status" role="status">
                  ${pending ? "Opening artifact…" : "This artifact version is not available."}
              </p>`
        }
    </div>`;
}

/** Measure the chat and any width the viewer already took, so it cannot dock/float in a feedback loop. */
function useDockLimit(ref) {
    const [limit, setLimit] = useState(0);

    const measure = () => {
        const panel = ref.current;
        const chat = panel?.closest(".layout")?.querySelector(':scope > [data-part="pane"]');

        if (!chat) {
            return;
        }

        const usesColumns = chat.querySelector('.pane-split[data-axis="row"]');
        const count = usesColumns
            ? Number(chat.querySelector(".conversation-panes")?.dataset.count)
            : 1;
        const dockedWidth = panel.dataset.layout === "docked" ? panel.offsetWidth : 0;

        setLimit(chat.offsetWidth + dockedWidth - MIN_CHAT * count);
    };

    // Also measure on app renders: adding a split may change the minimum without changing the box width.
    useLayoutEffect(measure);
    useLayoutEffect(() => {
        const layout = ref.current?.closest(".layout");
        const chat = layout?.querySelector(':scope > [data-part="pane"]');

        if (!chat) {
            return;
        }

        const observer = new ResizeObserver(measure);

        observer.observe(chat);

        return () => observer.disconnect();
    }, []);

    return limit;
}

function panelMetadata(target, artifact) {
    if (!target.posted) {
        return artifact ?? sessionArtifact(target.conversationId, target.id) ?? target.artifact;
    }

    const posted = artifact === undefined ? target.artifact : artifact;

    // `null` from a Group means the posting is no longer available. Never consult its room's private index.
    return posted?.roomId === target.conversationId && posted.id === target.id ? posted : undefined;
}

/** Sheets supplies history; layout only moves/resizes the wrapper, never the live frame's parent. */
export function ArtifactPanel({ sheet }) {
    const { target, artifact, shelfReturn } = sheet;
    const ref = useRef(null);
    const back = useContext(SheetBack);
    const close = back ?? closeSheet;
    const phone = useMatches(BOTTOM_SHEETS);
    const [expanded, setExpanded] = useState(false);
    const limit = useDockLimit(ref);
    const docked = !phone && !expanded && limit >= MIN_ARTIFACT;
    const layout = phone || expanded ? "full" : docked ? "docked" : "floating";
    const metadata = panelMetadata(target, artifact);

    useEffect(() => resetPanelWidth, []);
    useEffect(() => {
        ref.current?.focus({ preventScroll: true });
    }, [target.opening]);
    useEffect(() => {
        const onKey = (event) => {
            if (
                event.key === "Escape" &&
                !event.defaultPrevented &&
                !event.isComposing &&
                store.state.sheet?.target === target
            ) {
                event.preventDefault();
                close();
            }
        };

        addEventListener("keydown", onKey, true);

        return () => removeEventListener("keydown", onKey, true);
    }, [target, close]);

    return html`<aside
        class="artifact-panel"
        data-layout=${layout}
        aria-label="Artifact viewer"
        tabindex="-1"
        ref=${ref}
        style=${{ "--artifact-panel-limit": `${limit}px` }}
    >
        <${ArtifactViewer}
            key=${target.opening}
            target=${target}
            artifact=${metadata}
            shelfReturn=${shelfReturn}
            phone=${phone}
            expanded=${expanded}
            onExpand=${() => setExpanded(!expanded)}
            onClose=${close}
        />
        ${
            docked &&
            html`<${Splitter}
            edge="left"
            label="Resize artifact viewer"
            variable=${PANEL_WIDTH}
            min=${MIN_ARTIFACT}
            max=${() => limit}
            commit=${() => {}}
            reset=${resetPanelWidth}
        />`
        }
    </aside>`;
}

/** An image full screen. Tap anywhere to close; Open shows it in its own tab to zoom, save, or share. */
export function ImageViewer({ src, alt }) {
    useEffect(() => {
        const onKey = (event) => event.key === "Escape" && closeSheet();

        addEventListener("keydown", onKey);

        return () => removeEventListener("keydown", onKey);
    }, []);

    return html`<div
        class="lightbox"
        role="dialog"
        aria-modal="true"
        aria-label=${alt || "Image"}
        onClick=${closeSheet}
    >
        <img src=${src} alt=${alt ?? ""} />
        <div class="lightbox-bar" onClick=${(event) => event.stopPropagation()}>
            <span class="lightbox-title">${alt ?? ""}</span>
            <a class="button small" href=${src} target="_blank" rel="noopener">Open</a>
            <button class="icon-button" onClick=${closeSheet} aria-label="Close">
                <${Icon} name="close" />
            </button>
        </div>
    </div>`;
}
