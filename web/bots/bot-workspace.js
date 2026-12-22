// Bot home ("Portada del bot"): synced folders, pinned cards (Infinite first), previews, and recents.
import { useEffect, useId, useLayoutEffect, useRef, useState } from "preact/hooks";
import { BotVitalsCard } from "../triggers/vitals-pane.js";
import { isPinned } from "../appearance/theme.js";
import {
    archiveAction,
    BulkSelectBar,
    BulkSelectCheckbox,
    canArchiveSession,
    copyLinkAction,
    isSessionMoving,
    pinAction,
    renameAction,
    SessionActionBar,
    setArchived,
    toggleChatArchive,
    useBulkSelect,
} from "../sessions/list/session-actions.js";
import { sessionMark } from "../sessions/list/session-state.js";
import { openArtifact } from "../sessions/settings/artifact-target.js";
import {
    displaySessionTitle,
    forkBranchState,
    groupDirectForks,
    isActiveSession,
    sessionTitleStatusClass,
    sessionVisualState,
    sheenDelayStyle,
    workingSheenClass,
} from "../sessions/list/session-kind.js";
import {
    ForkPill,
    ForkTwigs,
    SessionKindMark,
    SessionNamingCues,
    SessionStateBadge,
} from "../sessions/list/session-row-parts.js";
import {
    api,
    canSteer,
    notify,
    openSheet,
    readBrowserPreference,
    store,
} from "../sessions/stream/store.js";
import { PeekLine } from "../shell/peeks.js";
import { SubSheet } from "../shell/controls.js";
import { html, Icon, shortModelName, shortPath, timeAgo, modelLabel } from "../shell/ui.js";

const RECENT_COLLAPSED_KEY = "nadi.botHomeRecentCollapsed";

function readRecentCollapsed() {
    try {
        return readBrowserPreference(localStorage, RECENT_COLLAPSED_KEY) === "1";
    } catch {
        return false;
    }
}

function sessionTitle(session, fallback) {
    const raw = session?.title?.trim();

    if (raw) {
        return raw;
    }

    return fallback;
}

function artifactBadge(type) {
    if (type === "html") {
        return "HTML";
    }

    if (type === "svg") {
        return "SVG";
    }

    return "MD";
}

function CompactCardExcerpt({ preview }) {
    if (preview?.artifact) {
        const a = preview.artifact;

        return html`<div class="bw-artifact-preview bw-artifact-compact">
            <span class="bw-artifact-head">
                <${Icon} name="artifact" size=${12} />
                <span class="bw-artifact-type">${artifactBadge(a.type)}</span>
            </span>
            <span class="bw-artifact-title">${a.title}</span>
        </div>`;
    }

    const lines = preview?.lines ?? [];
    const last = lines[lines.length - 1];

    if (!last) {
        return null;
    }

    return html`<div class="bw-peek-lines bw-peek-compact">
        <${PeekLine} line=${last} />
    </div>`;
}

function InfiniteSessionCard({ anchor, anchorSession, anchorVisual, preview, onOpen, onPreview }) {
    const hasExcerpt = Boolean(preview?.artifact || (preview?.lines?.length ?? 0) > 0);
    const updated =
        !anchorVisual.badge && anchorSession?.updatedAt ? timeAgo(anchorSession.updatedAt) : "";

    return html`<article
        class=${`bw-card bw-infinite-bar bw-infinite-spotlight is-infinite is-infinite-row ${anchorVisual.working ? "is-working-sheen" : ""}`}
        role="button"
        tabIndex=${0}
        data-session-id=${anchor}
        data-part="bot-home-infinite-spotlight"
        style=${anchorVisual.working ? sheenDelayStyle(anchor) : undefined}
        onClick=${() => onOpen(anchor)}
        onKeyDown=${(event) => {
            if (
                event.target === event.currentTarget &&
                (event.key === "Enter" || event.key === " ")
            ) {
                event.preventDefault();
                onOpen(anchor);
            }
        }}
    >
        <div class="bw-infinite-head">
            <span class="bw-card-title bw-infinite-title">
                <span class="bw-infinite-glyph" aria-hidden="true">
                    <${Icon} name="infinity" size=${15} />
                </span>
                <span>Infinite session</span>
            </span>
            <span class="bw-infinite-side">
                <${SessionStateBadge} visual=${anchorVisual} />
                ${updated && html`<span class="bw-time">${updated}</span>`}
                <button
                    type="button"
                    class="icon-button bw-row-btn"
                    aria-label="Preview Infinite session"
                    title="Preview"
                    onClick=${(event) => {
                        event.stopPropagation();
                        onPreview();
                    }}
                >
                    <${Icon} name="eye" size=${14} />
                </button>
                <span class="bw-infinite-open" aria-hidden="true">Open</span>
            </span>
        </div>
        <div class="bw-infinite-excerpt">
            ${
                hasExcerpt
                    ? html`<${CompactCardExcerpt} preview=${preview} />`
                    : html`<span class="bw-infinite-empty">Continuous bot thread</span>`
            }
        </div>
    </article>`;
}

function AllPinnedSheet({
    pinnedIds,
    infinite,
    sessionsById,
    folderById,
    sessionFolder,
    allSessions,
    steers,
    onOpen,
    onPreview,
    onUnpin,
    onClose,
}) {
    const [query, setQuery] = useState("");
    const needle = query.trim().toLowerCase();
    const filtered = pinnedIds.filter((sid) => {
        if (!needle) {
            return true;
        }

        const session = sessionsById.get(sid);
        const title = (session?.title ?? `Session #${sid}`).toLowerCase();
        const folderId = sessionFolder[String(sid)];
        const folderName = (folderId ? folderById.get(folderId)?.name : "")?.toLowerCase() ?? "";

        return title.includes(needle) || folderName.includes(needle);
    });
    const showInfinite = infinite && (!needle || "infinite session".includes(needle));
    const total = pinnedIds.length + (infinite ? 1 : 0);

    return html`<${SubSheet}
        title=${`Pinned sessions (${total})`}
        onClose=${onClose}
    >
        <div class="bw-all-pinned-sheet" data-part="bot-home-all-pinned">
            <label class="search">
                <${Icon} name="search" size=${15} />
                <input
                    type="search"
                    placeholder="Filter pinned sessions…"
                    aria-label="Filter pinned sessions"
                    value=${query}
                    onInput=${(event) => setQuery(event.currentTarget.value)}
                />
            </label>
            ${
                filtered.length === 0 && !showInfinite
                    ? html`<p class="muted small">No matching pinned sessions.</p>`
                    : html`<div class="sheet-list bw-all-pinned-list">
                          ${
                              showInfinite &&
                              html`<div
                                  class=${`bw-all-pinned-row is-infinite-row ${infinite.visual.working ? "is-working-sheen" : ""}`}
                                  data-part="bot-home-all-pinned-infinite"
                                  style=${infinite.visual.working ? sheenDelayStyle(infinite.id) : undefined}
                              >
                                  <button
                                      type="button"
                                      class="bw-all-pinned-open"
                                      onClick=${() => {
                                          onClose();
                                          onOpen(infinite.id);
                                      }}
                                  >
                                      <${Icon} name="infinity" size=${14} />
                                      <span class="bw-all-pinned-title">Infinite session</span>
                                      <${SessionStateBadge} visual=${infinite.visual} />
                                      ${
                                          !infinite.visual.badge &&
                                          infinite.updatedLabel &&
                                          html`<span class="bw-time">${infinite.updatedLabel}</span>`
                                      }
                                  </button>
                                  <button
                                      type="button"
                                      class="icon-button bw-row-btn"
                                      aria-label="Preview Infinite session"
                                      title="Preview"
                                      onClick=${() => {
                                          onClose();
                                          onPreview(
                                              infinite.id,
                                              infinite.session,
                                              infinite.updatedLabel,
                                          );
                                      }}
                                  >
                                      <${Icon} name="eye" size=${14} />
                                  </button>
                              </div>`
                          }
                          ${filtered.map((sid) => {
                              const session = sessionsById.get(sid);
                              const title = displaySessionTitle(session, `Session #${sid}`);
                              const mark = session ? sessionMark(session, allSessions) : undefined;
                              const visual = sessionVisualState(mark, { steers });
                              const folderId = sessionFolder[String(sid)];
                              const folder = folderId ? folderById.get(folderId) : null;
                              const updatedLabel = session?.updatedAt
                                  ? timeAgo(session.updatedAt)
                                  : "";

                              return html`<div
                                  key=${sid}
                                  class=${`bw-all-pinned-row ${workingSheenClass(session, visual.working)}`}
                                  style=${visual.working ? sheenDelayStyle(sid) : undefined}
                              >
                                  <button
                                      type="button"
                                      class="bw-all-pinned-open"
                                      onClick=${() => {
                                          onClose();
                                          onOpen(sid);
                                      }}
                                  >
                                      <${SessionKindMark}
                                          session=${session ?? { id: sid }}
                                          mark=${mark}
                                          size=${14}
                                      />
                                      <span
                                          class=${`bw-all-pinned-title ${sessionTitleStatusClass(session)}`}
                                      >
                                          ${title}
                                      </span>
                                      ${folder && html`<span class="bw-tag">${folder.name}</span>`}
                                      <${SessionNamingCues} session=${session} />
                                      <${SessionStateBadge} visual=${visual} />
                                      ${
                                          !visual.badge &&
                                          updatedLabel &&
                                          html`<span class="bw-time">${updatedLabel}</span>`
                                      }
                                  </button>
                                  <button
                                      type="button"
                                      class="icon-button bw-row-btn"
                                      aria-label=${`Preview ${title}`}
                                      title="Preview"
                                      onClick=${() => {
                                          onClose();
                                          onPreview(sid, session, updatedLabel);
                                      }}
                                  >
                                      <${Icon} name="eye" size=${14} />
                                  </button>
                                  <button
                                      type="button"
                                      class="icon-button bw-row-btn pinned"
                                      aria-label=${`Unpin ${title}`}
                                      title="Unpin"
                                      onClick=${() => void onUnpin(sid)}
                                  >
                                      <${Icon} name="pin" size=${14} />
                                  </button>
                              </div>`;
                          })}
                      </div>`
            }
        </div>
    <//>`;
}

function BotHomePreviewSheet({
    item,
    preview,
    folders,
    currentFolderId,
    pinned,
    onPin,
    onAssign,
    onOpen,
    onClose,
}) {
    const isInfinite = item.infinite === true;
    const canArchive = !isInfinite && canArchiveSession(item.session);
    const moving = !isInfinite && isSessionMoving(item.id);
    const deliverable = preview?.artifact;

    const openDeliverable = () => {
        const { artifactId: id, version } = deliverable;

        onClose();
        openArtifact({
            conversationId: item.id,
            id,
            version,
            artifact: { ...deliverable, id, versions: [deliverable] },
        });
    };

    return html`<${SubSheet}
        title=${isInfinite ? "Infinite session" : sessionTitle(item.session, `Session #${item.id}`)}
        subtitle=${isInfinite ? "Continuous bot thread" : item.updatedLabel}
        onClose=${onClose}
        footer=${html`<div class="sheet-actions">
            ${
                !isInfinite &&
                html`<button
                    type="button"
                    class="button small"
                    disabled=${moving}
                    onClick=${() => void onPin(item.id, !pinned)}
                >
                    <${Icon} name="pin" size=${14} />
                    <span>${pinned ? "Unpin from bot home" : "Pin on bot home"}</span>
                </button>`
            }
            ${
                canArchive &&
                html`<button
                    type="button"
                    class="button small"
                    disabled=${moving}
                    onClick=${() => {
                        toggleChatArchive(item.session, setArchived);
                        onClose();
                    }}
                >
                    <${Icon} name="archive" size=${14} />
                    <span>Archive</span>
                </button>`
            }
            <button
                type="button"
                class="button primary small"
                onClick=${() => {
                    onClose();
                    onOpen(item.id);
                }}
            >
                Open conversation
            </button>
        </div>`}
    >
        <div class="bw-sheet-preview">
            ${
                deliverable &&
                html`<div class="bw-sheet-artifact">
                    <div class="bw-artifact-head">
                        <${Icon} name="artifact" size=${14} />
                        <span class="bw-artifact-type">${artifactBadge(deliverable.type)}</span>
                        <span class="bw-artifact-ver">v${deliverable.version}</span>
                    </div>
                    <div class="bw-artifact-title">${deliverable.title}</div>
                    <button type="button" class="button small" onClick=${openDeliverable}>
                        <${Icon} name="artifact" size=${13} />
                        <span>Open deliverable</span>
                    </button>
                </div>`
            }
            <div class="bw-sheet-turns">
                ${
                    (preview?.lines?.length ?? 0) > 0
                        ? preview.lines.map(
                              (line, index) => html`<${PeekLine} key=${index} line=${line} />`,
                          )
                        : html`<p class="muted small">No messages in this session yet.</p>`
                }
            </div>
            ${
                !isInfinite &&
                folders.length > 0 &&
                html`<div class="field">
                    <label class="label" for="bw-preview-folder">Folder</label>
                    <select
                        id="bw-preview-folder"
                        value=${currentFolderId ?? ""}
                        onChange=${(event) =>
                            void onAssign(item.id, event.currentTarget.value || null)}
                    >
                        <option value="">No folder</option>
                        ${folders.map(
                            (folder) =>
                                html`<option key=${folder.id} value=${folder.id}>
                                    ${folder.name}
                                </option>`,
                        )}
                    </select>
                </div>`
            }
        </div>
    <//>`;
}

function FolderManageSheet({ folder, onRename, onDelete, onClose }) {
    const [name, setName] = useState(folder.name);
    const [busy, setBusy] = useState(false);

    const save = async (event) => {
        event.preventDefault();
        const trimmed = name.trim();

        if (!trimmed || busy) {
            return;
        }

        setBusy(true);

        try {
            await onRename(folder.id, trimmed);
            onClose();
        } finally {
            setBusy(false);
        }
    };

    const remove = async () => {
        if (busy) {
            return;
        }

        setBusy(true);

        try {
            await onDelete(folder.id);
            onClose();
        } finally {
            setBusy(false);
        }
    };

    return html`<${SubSheet}
        title=${`Folder: ${folder.name}`}
        subtitle="Deleting a folder keeps all conversations."
        onClose=${onClose}
        footer=${html`<div class="sheet-actions">
            <button type="button" class="button danger small" disabled=${busy} onClick=${remove}>
                Delete folder
            </button>
            <button
                type="submit"
                form="bw-folder-rename-form"
                class="button primary small"
                disabled=${busy || !name.trim()}
            >
                Save name
            </button>
        </div>`}
    >
        <form id="bw-folder-rename-form" class="field" onSubmit=${save}>
            <label class="label" for="bw-folder-rename-input">Folder name</label>
            <input
                id="bw-folder-rename-input"
                type="text"
                maxLength=${48}
                value=${name}
                onInput=${(event) => setName(event.currentTarget.value)}
            />
        </form>
    <//>`;
}

function BotHomeCapabilityBar({ anchor, caps }) {
    if (!caps) {
        return null;
    }

    const toolsText = caps.kitLabel
        ? caps.toolCount !== null
            ? `${caps.kitLabel} · ${caps.toolCount} tools`
            : caps.kitLabel
        : caps.toolCount !== null
          ? `${caps.toolCount} tools`
          : "Default tools";
    const mcpText =
        caps.mcp.length === 0
            ? "MCP: none"
            : `MCP: ${caps.mcp
                  .slice(0, 3)
                  .map((item) => `${item.label}(${item.access})`)
                  .join(", ")}${caps.mcp.length > 3 ? ` +${caps.mcp.length - 3}` : ""}`;
    const skillsText = `Skills: ${caps.skillsLabel}`;
    const openTab = (tab) => openSheet({ type: "bot", id: anchor, tab });

    return html`<div
        class="bw-cap-bar"
        data-part="bot-home-capabilities"
        role="group"
        aria-label="Bot capabilities"
    >
        <button
            type="button"
            class="bw-cap-chip"
            title="Edit tools and kits"
            onClick=${() => openTab("tools")}
        >
            ${toolsText}
        </button>
        <button
            type="button"
            class="bw-cap-chip"
            title="Edit MCP tools"
            onClick=${() => openTab("tools")}
        >
            ${mcpText}
        </button>
        <button
            type="button"
            class="bw-cap-chip"
            title="Edit skills"
            onClick=${() => openTab("skills")}
        >
            ${skillsText}
        </button>
        <button
            type="button"
            class="bw-cap-chip"
            title="Manage placement and routines"
            onClick=${() => openTab("manage")}
        >
            ${caps.placeLabel}
        </button>
    </div>`;
}

// A remote pin change invalidates Bot Home even if no session metadata changed.
function homeChanges(botId) {
    const { archiveChanges, sidebarLayout } = store.state;

    return JSON.stringify([archiveChanges, sidebarLayout.pinnedSessions[botId]]);
}

export function BotWorkspacePortada({ anchor, bot, workspace, modelInfo, onOpenSession }) {
    const [data, setData] = useState(null);
    const [loading, setLoading] = useState(true);
    const [activeFolderId, setActiveFolderId] = useState(null);
    const [creatingFolder, setCreatingFolder] = useState(false);
    const [newFolderName, setNewFolderName] = useState("");
    const [previewItem, setPreviewItem] = useState(null);
    const [allPinnedOpen, setAllPinnedOpen] = useState(false);
    const [expandedForks, setExpandedForks] = useState(() => new Set());
    const [editingFolder, setEditingFolder] = useState(null);
    const [openMenuId, setOpenMenuId] = useState(null);
    const [reloadTick, setReloadTick] = useState(0);
    const [recentCollapsed, setRecentCollapsed] = useState(readRecentCollapsed);
    const recentListId = useId();
    const requestSeq = useRef(0);
    const crumbBackRef = useRef(null);

    const allSessions = store.state.sessions ?? [];
    const sessionsById = new Map(allSessions.map((session) => [Number(session.id), session]));
    // Track live (unarchived) sessions + recognized forks for this bot so archiving, undo, forks, and renames refetch portada.
    const liveBotSessionsKey = allSessions
        .filter(
            (s) =>
                !s.archived &&
                (s.profileId === bot.id ||
                    Number(s.id) === Number(anchor) ||
                    s.forkedFrom?.ownerBot?.botId === bot.id ||
                    s.forkedFrom?.id === Number(anchor)),
        )
        .map((s) => `${s.id}:${s.updatedAt ?? 0}:${s.title ?? ""}`)
        .sort()
        .join(",");
    const home = store.state.server?.home;
    const where = workspace
        ? `Works in ${shortPath(workspace, home)}`
        : "Works on the shared computer";
    const model = modelInfo?.model ? shortModelName(modelLabel(modelInfo)) : "";

    useEffect(() => {
        setActiveFolderId(null);
        setPreviewItem(null);
        setAllPinnedOpen(false);
        setEditingFolder(null);
        setOpenMenuId(null);
        setCreatingFolder(false);
    }, [anchor]);

    useEffect(() => {
        const seq = ++requestSeq.current;
        const query = activeFolderId ? `?folder=${encodeURIComponent(activeFolderId)}` : "";

        setLoading((prev) => prev && data === null);
        api(`bot-home/${anchor}${query}`)
            .then((next) => {
                if (requestSeq.current === seq) {
                    setData(next);
                    setLoading(false);
                }
            })
            .catch((error) => {
                if (requestSeq.current !== seq) {
                    return;
                }

                setLoading(false);

                if (activeFolderId && error?.status === 404) {
                    setActiveFolderId(null);
                }
            });
    }, [anchor, activeFolderId, reloadTick, liveBotSessionsKey, homeChanges(bot.id)]);

    const escStateRef = useRef({
        activeFolderId: null,
        previewItem: null,
        editingFolder: null,
        allPinnedOpen: false,
        recentEditMode: false,
        exitRecentEdit: null,
    });

    // Escape exits recent Edit mode first, or an open folder back to root when no sub-sheet or app overlay is open.
    useLayoutEffect(() => {
        const onKey = (event) => {
            const {
                activeFolderId: folderId,
                previewItem: preview,
                editingFolder: editing,
                allPinnedOpen: allPinned,
                recentEditMode,
                exitRecentEdit,
            } = escStateRef.current;

            if (
                !preview &&
                !editing &&
                !allPinned &&
                event.key === "Escape" &&
                !event.defaultPrevented &&
                !store.state.sheet &&
                !store.state.settings &&
                !store.state.launcher &&
                !store.state.drawer
            ) {
                if (recentEditMode) {
                    event.preventDefault();
                    exitRecentEdit?.();
                } else if (folderId) {
                    event.preventDefault();
                    setActiveFolderId(null);
                }
            }
        };

        document.addEventListener("keydown", onKey);

        return () => document.removeEventListener("keydown", onKey);
    }, []);

    useLayoutEffect(() => {
        if (activeFolderId && crumbBackRef.current) {
            crumbBackRef.current.focus({ preventScroll: true });
        }
    }, [activeFolderId]);

    const refresh = () => setReloadTick((n) => n + 1);

    const handlePin = async (sessionId, pinned) => {
        const prev = data;

        if (prev) {
            const list = prev.workspace.pinnedSessionIds.filter((id) => id !== sessionId);

            if (pinned) {
                list.unshift(sessionId);
            }

            setData({
                ...prev,
                workspace: { ...prev.workspace, pinnedSessionIds: list },
            });
        }

        try {
            await api(`bot-home/${anchor}/pin`, { sessionId, pinned });
            refresh();
        } catch (error) {
            setData(prev);
            notify("error", error?.message ?? "Could not update pin.");
        }
    };

    const handleCreateFolder = async (event) => {
        event.preventDefault();
        const name = newFolderName.trim();

        if (!name) {
            return;
        }

        try {
            await api(`bot-home/${anchor}/folders`, { action: "create", name });
            setNewFolderName("");
            setCreatingFolder(false);
            refresh();
        } catch (error) {
            notify("error", error?.message ?? "Could not create folder.");
        }
    };

    const handleRenameFolder = async (id, name) => {
        try {
            await api(`bot-home/${anchor}/folders`, { action: "rename", id, name });
            refresh();
        } catch (error) {
            notify("error", error?.message ?? "Could not rename folder.");

            throw error;
        }
    };

    const handleDeleteFolder = async (id) => {
        try {
            await api(`bot-home/${anchor}/folders`, { action: "delete", id });

            if (activeFolderId === id) {
                setActiveFolderId(null);
            }

            refresh();
        } catch (error) {
            notify("error", error?.message ?? "Could not delete folder.");

            throw error;
        }
    };

    const handleAssignFolder = async (sessionId, folderId) => {
        try {
            await api(`bot-home/${anchor}/assign`, {
                sessionId,
                folderId: folderId === null ? null : folderId,
            });
            refresh();
        } catch (error) {
            notify("error", error?.message ?? "Could not move session.");
        }
    };

    const folders = data?.workspace?.folders ?? [];
    const folderCounts = data?.workspace?.folderCounts ?? {};
    const sessionFolder = data?.workspace?.sessionFolder ?? {};
    const isLiveChild = (sid) => sessionsById.get(sid)?.archived !== true;
    const allPinnedIds = (data?.workspace?.pinnedSessionIds ?? []).filter(isLiveChild);
    const activeFolder = folders.find((f) => f.id === activeFolderId) ?? null;
    const inActiveFolder = (sid) => !activeFolder || sessionFolder[String(sid)] === activeFolder.id;
    const pinnedIds = allPinnedIds.filter(inActiveFolder);
    const recentIds = (data?.recentIds ?? []).filter(isLiveChild).filter(inActiveFolder);
    const previews = data?.previews ?? {};
    const anchorSession = sessionsById.get(Number(anchor));
    const infinitePreview = data?.infinite ?? previews[String(anchor)];
    const folderById = new Map(folders.map((f) => [f.id, f]));
    const steers = canSteer();
    const markOf = (session) => (session ? sessionMark(session, allSessions) : undefined);
    const anchorMark = markOf(anchorSession);
    const anchorVisual = sessionVisualState(anchorMark, { steers });
    // The Infinite session is pinned for good, first, outside any folder.
    const totalPinned = pinnedIds.length + (activeFolder ? 0 : 1);
    const infiniteItem = () => ({
        id: Number(anchor),
        infinite: true,
        session: anchorSession,
        updatedLabel: anchorSession?.updatedAt ? timeAgo(anchorSession.updatedAt) : "",
    });
    const recentSessions = recentIds.map((sid) => sessionsById.get(sid) ?? { id: sid });
    const recentForkTree = groupDirectForks(recentSessions, {
        pinnedIds: allPinnedIds,
        currentId: store.state.conversationId ?? undefined,
        isActive: isActiveSession,
    });
    const visibleRecentSessions = recentForkTree.roots.map(
        (recent) => sessionsById.get(recent.id) ?? recent,
    );
    const recentBulk = useBulkSelect({
        sessions: visibleRecentSessions,
        isPinnedFn: (session) => allPinnedIds.includes(session.id) || isPinned(session.id),
        onAfterArchive: (ids) => {
            if (previewItem && ids.includes(previewItem.id)) {
                setPreviewItem(null);
            }
        },
    });

    escStateRef.current = {
        activeFolderId,
        previewItem,
        editingFolder,
        allPinnedOpen,
        recentEditMode: recentBulk.editMode,
        exitRecentEdit: recentBulk.exitEdit,
    };

    useEffect(() => {
        recentBulk.exitEdit();
    }, [anchor, activeFolderId]);

    const toggleRecentCollapsed = () => {
        const next = !recentCollapsed;

        try {
            localStorage.setItem(RECENT_COLLAPSED_KEY, next ? "1" : "0");
        } catch {
            // Keep for this session only.
        }

        if (next && recentBulk.editMode) {
            recentBulk.exitEdit();
        }

        setRecentCollapsed(next);
    };

    const toggleForks = (parentId) =>
        setExpandedForks((prev) => {
            const next = new Set(prev);

            if (next.has(parentId)) {
                next.delete(parentId);
            } else {
                next.add(parentId);
            }

            return next;
        });

    const buildSessionBarProps = (sid, session, updatedLabel, pinned) => {
        const title = sessionTitle(session, `Session #${sid}`);
        const folderId = sessionFolder[String(sid)] ?? null;
        const moving = isSessionMoving(sid);
        const openPreview = () =>
            setPreviewItem({ id: sid, infinite: false, session, updatedLabel });
        const togglePin = () => void handlePin(sid, !pinned);
        const target = session ?? { id: sid, title };

        const inlineActions = [
            {
                id: "preview",
                icon: "eye",
                label: "Preview",
                ariaLabel: `Preview ${title}`,
                title: "Preview",
                foldOnMobile: true,
                run: openPreview,
            },
            pinAction(target, {
                mode: "bot-home",
                pinned,
                onToggle: togglePin,
                className: pinned ? "pinned" : "",
                foldOnMobile: true,
            }),
            archiveAction(target, {
                ariaLabel: `Archive ${title}`,
                title: "Archive",
                onAfter: () => {
                    if (previewItem?.id === sid) {
                        setPreviewItem(null);
                    }
                },
            }),
        ];

        const folderMenuItems =
            folders.length > 0
                ? [
                      { id: "sep-folder", type: "separator" },
                      { id: "head-folder", type: "heading", label: "Move to folder" },
                      {
                          id: "folder-none",
                          label: "No folder",
                          checked: folderId === null,
                          disabled: moving,
                          run: () => void handleAssignFolder(sid, null),
                      },
                      ...folders.map((folder) => ({
                          id: `folder-${folder.id}`,
                          label: folder.name,
                          checked: folderId === folder.id,
                          disabled: moving,
                          run: () => void handleAssignFolder(sid, folder.id),
                      })),
                  ]
                : [];

        const menuActions = [
            {
                id: "preview-mobile",
                icon: "eye",
                label: "Preview",
                mobileOnly: true,
                run: openPreview,
            },
            {
                id: "pin-mobile",
                icon: "pin",
                label: pinned ? "Unpin from bot home" : "Pin on bot home",
                mobileOnly: true,
                disabled: moving,
                run: togglePin,
            },
            { id: "sep-mobile", type: "separator", mobileOnly: true },
            renameAction(target),
            copyLinkAction(target),
            ...folderMenuItems,
        ];

        return {
            actions: inlineActions,
            menuActions,
            menuLabel: `More actions for ${title}`,
            session,
            menuOpen: openMenuId === sid,
            onMenuOpenChange: (next) => setOpenMenuId(next ? sid : null),
            className: "bw-card-tools",
            buttonClass: "icon-button bw-row-btn",
            iconSize: 14,
            activeClass: "pinned",
        };
    };

    const hasChildren =
        allPinnedIds.length > 0 ||
        (data?.recentIds?.length ?? 0) > 0 ||
        folders.length > 0 ||
        Object.keys(sessionFolder).length > 0;

    return html`<div class="transcript bw-portada" data-part="transcript">
        <div class="bw-portada-inner">
            ${
                steers &&
                data?.capabilities &&
                html`<${BotHomeCapabilityBar} anchor=${anchor} caps=${data.capabilities} />`
            }
            ${
                activeFolder
                    ? html`<div class="bw-crumb-bar" data-part="bot-home-breadcrumb">
                          <div class="bw-crumb-left">
                              <button
                                  ref=${crumbBackRef}
                                  type="button"
                                  class="button small"
                                  onClick=${() => setActiveFolderId(null)}
                              >
                                  <${Icon} name="back" size=${14} />
                                  <span>Folders</span>
                              </button>
                              <span class="bw-crumb-sep" aria-hidden="true">/</span>
                              <span class="bw-crumb-name">
                                  <${Icon} name="folder" size=${14} />
                                  <span>${activeFolder.name}</span>
                              </span>
                          </div>
                          <button
                              type="button"
                              class="button small"
                              onClick=${() => setEditingFolder(activeFolder)}
                          >
                              Manage
                          </button>
                      </div>`
                    : html`<section class="bw-section" aria-label="Folders">
                          <div class="bw-section-head">
                              <span class="bw-section-title">
                                  Folders
                                  ${
                                      folders.length > 0 &&
                                      html`<span class="mono">${folders.length}</span>`
                                  }
                              </span>
                              <button
                                  type="button"
                                  class="text-action"
                                  onClick=${() => setCreatingFolder((open) => !open)}
                              >
                                  ${creatingFolder ? "Cancel" : "+ New folder"}
                              </button>
                          </div>
                          ${
                              creatingFolder &&
                              html`<form class="bw-folder-new" onSubmit=${handleCreateFolder}>
                                  <input
                                      type="text"
                                      maxLength=${48}
                                      placeholder="Folder name…"
                                      aria-label="New folder name"
                                      value=${newFolderName}
                                      onInput=${(event) =>
                                          setNewFolderName(event.currentTarget.value)}
                                      autoFocus=${true}
                                  />
                                  <button
                                      type="submit"
                                      class="button primary small"
                                      disabled=${!newFolderName.trim()}
                                  >
                                      Create
                                  </button>
                              </form>`
                          }
                          ${
                              folders.length > 0 &&
                              html`<div class="bw-folders-grid" data-part="bot-home-folders">
                                  ${folders.map(
                                      (folder) => html`<div key=${folder.id} class="bw-folder-wrap">
                                          <button
                                              type="button"
                                              class="bw-folder-card"
                                              onClick=${() => setActiveFolderId(folder.id)}
                                          >
                                              <${Icon} name="folder" size=${15} />
                                              <span class="bw-folder-name">${folder.name}</span>
                                              <span class="bw-folder-count">
                                                  ${folderCounts[folder.id] ?? 0}
                                              </span>
                                          </button>
                                      </div>`,
                                  )}
                              </div>`
                          }
                      </section>`
            }

            ${
                (!activeFolder || pinnedIds.length > 0) &&
                html`<section class="bw-section" aria-label="Pinned sessions">
                    <div class="bw-section-head">
                        <span class="bw-section-title">
                            Pinned
                            <span class="mono">${totalPinned}</span>
                        </span>
                    </div>
                    <div class="bw-pinned-wrap" data-part="bot-home-pinned">
                    ${
                        !activeFolder &&
                        html`<${InfiniteSessionCard}
                            anchor=${anchor}
                            anchorSession=${anchorSession}
                            anchorVisual=${anchorVisual}
                            preview=${infinitePreview}
                            onOpen=${onOpenSession}
                            onPreview=${() => setPreviewItem(infiniteItem())}
                        /><${BotVitalsCard} botId=${bot.id} onOpen=${onOpenSession} />`
                    }
                    ${
                        pinnedIds.length > 0 &&
                        html`<div class="bw-pinned-rail" data-part="bot-home-pinned-rail">
                            ${pinnedIds.map((sid) => {
                                const session = sessionsById.get(sid);
                                const preview = previews[String(sid)];
                                const folderId = sessionFolder[String(sid)];
                                const folder = folderId ? folderById.get(folderId) : null;
                                const updatedLabel = session?.updatedAt
                                    ? timeAgo(session.updatedAt)
                                    : "";
                                const moving = isSessionMoving(sid);
                                const mark = markOf(session);
                                const visual = sessionVisualState(mark, { steers });
                                const title = displaySessionTitle(session, `Session #${sid}`);

                                return html`<article
                                    key=${sid}
                                    class=${`bw-card bw-pill-card ${moving ? "moving" : ""} ${openMenuId === sid ? "menu-open" : ""} ${workingSheenClass(session, visual.working)}`}
                                    role="button"
                                    tabIndex=${0}
                                    data-session-id=${sid}
                                    data-state=${visual.state}
                                    style=${visual.working ? sheenDelayStyle(sid) : undefined}
                                    onClick=${() => onOpenSession(sid)}
                                    onKeyDown=${(event) => {
                                        if (
                                            event.target === event.currentTarget &&
                                            (event.key === "Enter" || event.key === " ")
                                        ) {
                                            event.preventDefault();
                                            onOpenSession(sid);
                                        }
                                    }}
                                >
                                    <div class="bw-card-meta">
                                        <div class="bw-card-title-row">
                                            <span class="bw-card-title">
                                                <${SessionKindMark}
                                                    session=${session ?? { id: sid }}
                                                    mark=${mark}
                                                    size=${13}
                                                    part="bw-card-mark"
                                                />
                                                <span class=${sessionTitleStatusClass(session)}>
                                                    ${title}
                                                </span>
                                            </span>
                                            <${SessionNamingCues} session=${session} />
                                            <${SessionStateBadge} visual=${visual} />
                                            ${
                                                !visual.badge &&
                                                updatedLabel &&
                                                html`<span class="bw-time">${updatedLabel}</span>`
                                            }
                                        </div>
                                        <${CompactCardExcerpt} preview=${preview} />
                                        <div class="bw-card-sub">
                                            ${
                                                folder &&
                                                html`<span class="bw-tag">${folder.name}</span>`
                                            }
                                            <${SessionActionBar}
                                                ...${buildSessionBarProps(
                                                    sid,
                                                    session,
                                                    updatedLabel,
                                                    true,
                                                )}
                                            />
                                        </div>
                                    </div>
                                </article>`;
                            })}
                        </div>`
                    }
                    ${
                        totalPinned > 0 &&
                        html`<button
                            type="button"
                            class="bw-show-all-pinned"
                            data-part="bot-home-show-all-pinned"
                            onClick=${() => setAllPinnedOpen(true)}
                        >
                            <span>
                                ${
                                    totalPinned === 1
                                        ? "Show pinned session"
                                        : `Show all ${totalPinned} pinned`
                                }
                            </span>
                            <${Icon} name="chevron" size=${13} />
                        </button>`
                    }
                    </div>
                </section>`
            }

            ${
                recentForkTree.roots.length > 0 &&
                html`<section class="bw-section" aria-label="Recent sessions">
                    <div class="bw-section-head">
                        <button
                            type="button"
                            class="bw-section-toggle"
                            data-part="bot-home-recent-toggle"
                            aria-expanded=${recentCollapsed ? "false" : "true"}
                            aria-controls=${recentListId}
                            onClick=${toggleRecentCollapsed}
                        >
                            <${Icon} name="chevron" size=${12} />
                            <span class="bw-section-title">
                                Recent
                                <span class="mono">${data?.totalRecentCount ?? recentIds.length}</span>
                            </span>
                        </button>
                        <div class="bw-section-actions">
                            ${
                                !recentCollapsed &&
                                steers &&
                                (recentBulk.editMode || recentBulk.hasSelectable) &&
                                html`<button
                                    type="button"
                                    class=${`text-action bw-edit-toggle ${recentBulk.editMode ? "on" : ""}`}
                                    data-part="bot-home-recent-edit"
                                    aria-pressed=${recentBulk.editMode}
                                    onClick=${recentBulk.toggleEdit}
                                >
                                    ${recentBulk.editMode ? "Done" : "Edit"}
                                </button>`
                            }
                            <button
                                type="button"
                                class="text-action"
                                onClick=${() =>
                                    openSheet({
                                        type: "profile-sessions",
                                        id: bot.id,
                                        name: bot.name,
                                    })}
                            >
                                View all
                            </button>
                        </div>
                    </div>
                    ${
                        !recentCollapsed &&
                        html`<div
                            id=${recentListId}
                            class=${`bw-recent-list ${recentBulk.editMode ? "is-editing" : ""}`}
                            data-part="bot-home-recents"
                        >
                            ${recentForkTree.roots.map((recent) => {
                                const sid = recent.id;
                                const session = sessionsById.get(sid) ?? recent;
                                const updatedLabel = session?.updatedAt
                                    ? timeAgo(session.updatedAt)
                                    : "";
                                const moving = isSessionMoving(sid);
                                const mark = markOf(session);
                                const visual = sessionVisualState(mark, { steers });
                                const title = displaySessionTitle(session, `Session #${sid}`);
                                const forks = recentForkTree.childrenByParent.get(sid) ?? [];
                                const forksOpen = expandedForks.has(sid);
                                const fTrouble =
                                    forks.length > 0 && !forksOpen
                                        ? forkBranchState(forks, markOf)
                                        : null;
                                const selectable = recentBulk.selectableIdSet.has(sid);
                                const selected = recentBulk.selected.has(sid);

                                const activateRow = () => {
                                    if (recentBulk.editMode) {
                                        recentBulk.toggleId(sid);
                                    } else {
                                        onOpenSession(sid);
                                    }
                                };

                                return html`<div key=${sid} class="bw-recent-item">
                                    <div
                                        class=${`bw-recent-row ${moving ? "moving" : ""} ${openMenuId === sid ? "menu-open" : ""} ${workingSheenClass(session, visual.working)} ${visual.unread ? "is-unread" : ""} ${forks.length > 0 && !recentBulk.editMode ? "has-forks" : ""} ${selected ? "is-selected" : ""} ${recentBulk.editMode && !selectable ? "is-unselectable" : ""}`}
                                        role=${recentBulk.editMode && selectable ? "checkbox" : "button"}
                                        aria-checked=${
                                            recentBulk.editMode && selectable
                                                ? selected
                                                    ? "true"
                                                    : "false"
                                                : undefined
                                        }
                                        aria-disabled=${
                                            recentBulk.editMode && !selectable ? "true" : undefined
                                        }
                                        tabIndex=${0}
                                        data-session-id=${sid}
                                        data-state=${visual.state}
                                        style=${visual.working ? sheenDelayStyle(sid) : undefined}
                                        onClick=${activateRow}
                                        onKeyDown=${(event) => {
                                            if (
                                                event.target === event.currentTarget &&
                                                (event.key === "Enter" || event.key === " ")
                                            ) {
                                                event.preventDefault();
                                                activateRow();
                                            }
                                        }}
                                    >
                                        <div class="bw-recent-main">
                                            ${
                                                recentBulk.editMode &&
                                                selectable &&
                                                html`<${BulkSelectCheckbox} checked=${selected} />`
                                            }
                                            <${SessionKindMark}
                                                session=${session}
                                                mark=${mark}
                                                size=${14}
                                                part="bw-recent-mark"
                                            />
                                            <span
                                                class=${`bw-recent-title ${sessionTitleStatusClass(session)}`}
                                            >
                                                ${title}
                                            </span>
                                            <${SessionNamingCues} session=${session} />
                                            <${SessionStateBadge} visual=${visual} />
                                            ${
                                                !visual.badge &&
                                                updatedLabel &&
                                                html`<span class="bw-time">${updatedLabel}</span>`
                                            }
                                        </div>
                                        ${
                                            !recentBulk.editMode &&
                                            html`<div class="bw-recent-actions">
                                                <${SessionActionBar}
                                                    ...${buildSessionBarProps(
                                                        sid,
                                                        session,
                                                        updatedLabel,
                                                        false,
                                                    )}
                                                />
                                            </div>`
                                        }
                                        ${
                                            !recentBulk.editMode &&
                                            forks.length > 0 &&
                                            html`<${ForkPill}
                                                count=${forks.length}
                                                expanded=${forksOpen}
                                                trouble=${fTrouble}
                                                onToggle=${() => toggleForks(sid)}
                                                sessionTitle=${title}
                                            />`
                                        }
                                    </div>
                                    ${
                                        !recentBulk.editMode &&
                                        forksOpen &&
                                        forks.length > 0 &&
                                        html`<${ForkTwigs}
                                            forks=${forks}
                                            currentId=${store.state.conversationId}
                                            markOf=${markOf}
                                            steers=${steers}
                                            onOpen=${onOpenSession}
                                            actionBarPropsOf=${(fork) =>
                                                buildSessionBarProps(
                                                    fork.id,
                                                    fork,
                                                    fork.updatedAt ? timeAgo(fork.updatedAt) : "",
                                                    allPinnedIds.includes(fork.id),
                                                )}
                                        />`
                                    }
                                </div>`;
                            })}
                        </div>`
                    }
                    ${
                        !recentCollapsed &&
                        recentBulk.editMode &&
                        html`<${BulkSelectBar} ...${recentBulk.barProps} className="is-sticky" />`
                    }
                </section>`
            }

            ${
                !loading &&
                activeFolder &&
                pinnedIds.length === 0 &&
                recentIds.length === 0 &&
                html`<div class="bw-empty-note">
                    <p class="muted small">
                        No conversations in “${activeFolder.name}” yet. Open any session’s preview
                        to assign it here.
                    </p>
                </div>`
            }

            ${
                !loading &&
                !activeFolder &&
                !hasChildren &&
                html`<div class="bw-empty-note">
                    <p class="muted small">
                        ${[where, model && `model: ${model}`].filter(Boolean).join(" · ")}
                    </p>
                    <button
                        type="button"
                        class="button small"
                        onClick=${() => openSheet({ type: "bot", id: anchor })}
                    >
                        Edit bot & tools
                    </button>
                </div>`
            }
        </div>

        ${
            previewItem &&
            (previewItem.infinite || sessionsById.get(previewItem.id)?.archived !== true) &&
            html`<${BotHomePreviewSheet}
                item=${{
                    ...previewItem,
                    session: sessionsById.get(previewItem.id) ?? previewItem.session,
                }}
                preview=${previewItem.infinite ? infinitePreview : previews[String(previewItem.id)]}
                folders=${folders}
                currentFolderId=${sessionFolder[String(previewItem.id)] ?? null}
                pinned=${allPinnedIds.includes(previewItem.id)}
                onPin=${handlePin}
                onAssign=${handleAssignFolder}
                onOpen=${onOpenSession}
                onClose=${() => setPreviewItem(null)}
            />`
        }

        ${
            allPinnedOpen &&
            html`<${AllPinnedSheet}
                pinnedIds=${pinnedIds}
                infinite=${activeFolder ? null : { ...infiniteItem(), visual: anchorVisual }}
                sessionsById=${sessionsById}
                folderById=${folderById}
                sessionFolder=${sessionFolder}
                allSessions=${allSessions}
                steers=${steers}
                onOpen=${onOpenSession}
                onPreview=${(sid, session, updatedLabel) =>
                    setPreviewItem(
                        activeFolder || sid !== Number(anchor)
                            ? { id: sid, infinite: false, session, updatedLabel }
                            : infiniteItem(),
                    )}
                onUnpin=${(sid) => handlePin(sid, false)}
                onClose=${() => setAllPinnedOpen(false)}
            />`
        }

        ${
            editingFolder &&
            html`<${FolderManageSheet}
                folder=${editingFolder}
                onRename=${handleRenameFolder}
                onDelete=${handleDeleteFolder}
                onClose=${() => setEditingFolder(null)}
            />`
        }
    </div>`;
}
