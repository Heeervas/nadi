// Extra skill folders: Settings → Skill folders (global list + read-only built-in places) and the shared
// `SkillFoldersList` reused in Edit bot → Skills → Folders.
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { InfoTip } from "../../shell/controls.js";
import { api, notify, openSettings } from "../../sessions/stream/store.js";
import { FieldError, SaveBar, useSettingsDraft } from "../../shell/sheets/settings-form.js";
import { html, Icon } from "../../shell/ui.js";
import { FolderPickSheet } from "../../files/actions/folder.js";

const skillCount = (count) => `${count} ${count === 1 ? "skill" : "skills"}`;

function statusLabel(row) {
    if (row.status === "ok") {
        return skillCount(row.skills);
    }

    if (row.status === "missing") {
        return "missing · 0";
    }

    if (row.status === "unreadable") {
        return "unreadable · 0";
    }

    if (row.status === "not-folder") {
        return "not a folder";
    }

    if (row.status === "refused") {
        return "refused · not scanned";
    }

    return "too large · skipped";
}

function statusTone(status) {
    if (status === "ok") {
        return "ok";
    }

    if (status === "refused") {
        return "refused";
    }

    return status === "missing" ? "warn" : "err";
}

function computerStateOf(row) {
    if (row.computerState !== undefined) {
        return row.computerState;
    }

    return row.computer ? "mounted" : null;
}

function shadowedSummary(names) {
    const shown = names.slice(0, 8).join(", ");

    return names.length > 8 ? `${shown} (+${names.length - 8} more)` : shown;
}

/**
 * Shared extra-folder editor (design.md `SkillFoldersList`): add via `FolderPickSheet` or paste (auto-checked) or
 * typed path (`Check`), confirm count/sample/Computer state before adding, and remove in one tap.
 */
export function SkillFoldersList({
    title = "Extra folders",
    info,
    rows = [],
    limit,
    editable = true,
    readOnlyReason = "",
    botId,
    busy = false,
    busyLabel = "",
    externalError = "",
    onClearError,
    primaryAdd = true,
    dirtyGuard = false,
    canSaveAndOpen = true,
    onAdd,
    onRemove,
    onOpenComputer,
    onSaveAndOpenComputer,
    emptyText = "No extra folders.",
    disabled = false,
}) {
    const [draftPath, setDraftPath] = useState("");
    const [checking, setChecking] = useState(false);
    const [checked, setChecked] = useState(null);
    const [checkError, setCheckError] = useState("");
    const [adding, setAdding] = useState(false);
    const [actionError, setActionError] = useState("");
    const [picking, setPicking] = useState(false);
    const [guardingPath, setGuardingPath] = useState(null);
    const browseBtnRef = useRef(null);
    const checkTokenRef = useRef(0);

    const trimmed = draftPath.trim();
    const atLimit = editable && typeof limit === "number" && rows.length >= limit;
    const showCheckButton = trimmed !== "" && checked?.input !== trimmed;

    // Clear an open dirty guard if the parent is no longer dirty.
    useEffect(() => {
        if (!dirtyGuard && guardingPath !== null) {
            setGuardingPath(null);
        }
    }, [dirtyGuard, guardingPath]);

    const runCheck = useCallback(
        async (raw) => {
            const value = raw.trim();

            if (value === "") {
                return;
            }

            if (rows.some((each) => each.path === value)) {
                setChecked(null);
                setCheckError("This folder is already in this list.");

                return;
            }

            const token = ++checkTokenRef.current;

            setChecking(true);
            setCheckError("");
            setActionError("");
            onClearError?.();
            setChecked(null);

            try {
                const payload = botId !== undefined ? { path: value, bot: botId } : { path: value };
                const row = await api("skill-folders/check", payload);

                if (token === checkTokenRef.current) {
                    setChecked({ input: value, row });
                }
            } catch (caught) {
                if (token === checkTokenRef.current) {
                    setCheckError(caught.message ?? "Could not check this folder.");
                }
            } finally {
                if (token === checkTokenRef.current) {
                    setChecking(false);
                }
            }
        },
        [rows, botId],
    );

    const confirmAdd = async () => {
        if (!checked || adding || busy || disabled) {
            return;
        }

        setAdding(true);
        setActionError("");
        onClearError?.();

        try {
            const added = await onAdd?.(checked.row);

            if (added !== false) {
                setDraftPath("");
            }

            setChecked(null);
            setCheckError("");
        } catch (caught) {
            setChecked(null);
            setActionError(caught.message ?? "Could not add this folder.");
        } finally {
            setAdding(false);
        }
    };

    const handleRemove = async (path) => {
        if (busy || disabled) {
            return;
        }

        setActionError("");
        onClearError?.();

        try {
            await onRemove?.(path);
        } catch (caught) {
            setActionError(caught.message ?? "Could not remove this folder.");
        }
    };

    const errorMessage = checkError || actionError || externalError;

    return html`<section class="sf-section">
        <div class="sf-head">
            <span class="label label-info">
                <span>${title}</span>
                <span class="sf-count mono">
                    ${editable && typeof limit === "number" ? `${rows.length}/${limit}` : rows.length}
                </span>
                ${info && html`<${InfoTip} label=${title}>${info}<//>`}
            </span>
            ${
                !editable &&
                html`<span class="sf-readonly">
                    <span>Read-only</span>
                    ${
                        readOnlyReason &&
                        html`<${InfoTip} label=${`${title} read-only`}>${readOnlyReason}<//>`
                    }
                </span>`
            }
        </div>
        ${
            editable &&
            html`<div class="sf-add">
                <input
                    class="mono"
                    type="text"
                    aria-label="Skill folder path"
                    placeholder=${atLimit ? `Limit reached (${limit}/${limit})` : "~/path/to/skills"}
                    autocomplete="off"
                    autocapitalize="off"
                    spellcheck="false"
                    value=${draftPath}
                    disabled=${disabled || busy || atLimit}
                    onInput=${(event) => {
                        checkTokenRef.current += 1;
                        setDraftPath(event.currentTarget.value);
                        setChecking(false);
                        setChecked(null);
                        setCheckError("");
                        setActionError("");
                        onClearError?.();
                    }}
                    onPaste=${(event) => {
                        const pasted = event.clipboardData?.getData("text")?.trim();

                        if (pasted && /^[~/]/.test(pasted)) {
                            const inputEl = event.currentTarget;

                            setTimeout(() => {
                                const current = inputEl.value.trim();

                                if (current && /^[~/]/.test(current)) {
                                    void runCheck(current);
                                }
                            }, 0);
                        }
                    }}
                    onKeyDown=${(event) => {
                        if (event.key === "Enter") {
                            event.preventDefault();

                            if (checked && checked.input === trimmed) {
                                void confirmAdd();
                            } else if (trimmed !== "") {
                                void runCheck(trimmed);
                            }
                        }
                    }}
                />
                ${
                    showCheckButton &&
                    html`<button
                        type="button"
                        class="button sf-check-btn"
                        disabled=${disabled || busy || checking || trimmed === ""}
                        onClick=${() => void runCheck(trimmed)}
                    >
                        ${checking ? "Checking…" : "Check"}
                    </button>`
                }
                <button
                    type="button"
                    class="button sf-browse-btn"
                    ref=${browseBtnRef}
                    disabled=${disabled || busy || checking || atLimit}
                    onClick=${() => setPicking(true)}
                >
                    Browse
                </button>
            </div>`
        }
        ${errorMessage && html`<p class="error small sf-error" role="alert">${errorMessage}</p>`}
        ${
            checked &&
            html`<div class="sf-confirm" role="region" aria-label="Folder check result">
                <div class="sf-confirm-top">
                    <span class="sf-path mono" title=${checked.row.path}>${checked.row.path}</span>
                    <span class=${`sf-status-pill mono ${statusTone(checked.row.status)}`}>
                        ${statusLabel(checked.row)}
                    </span>
                </div>
                ${
                    checked.row.sample?.length > 0 &&
                    html`<div class="sf-confirm-sample mono">
                        ${checked.row.sample.join(", ")}${
                            checked.row.skills > checked.row.sample.length
                                ? ` +${checked.row.skills - checked.row.sample.length}`
                                : ""
                        }
                    </div>`
                }
                <div class="sf-confirm-foot">
                    <div class="sf-confirm-computer">
                        ${(() => {
                            const state = computerStateOf(checked.row);

                            if (state === "unreadable") {
                                return html`<span class="sf-computer-warn">
                                    <span class="sf-tone warn">The Computer can't read it</span>
                                    ${
                                        checked.row.computer &&
                                        html`<span class="mono sf-computer-path">
                                            ${checked.row.computer}
                                        </span>`
                                    }
                                    <${InfoTip} label="Computer permissions">
                                        The folder's permissions (for example 0700) keep the
                                        Computer out.
                                    <//>
                                </span>`;
                            }

                            if (state === "mounted" && checked.row.computer) {
                                return html`Computer: <span class="mono">${checked.row.computer}</span>`;
                            }

                            return "Not in the Computer";
                        })()}
                    </div>
                    <div class="sf-confirm-actions">
                        <button
                            type="button"
                            class="button small"
                            disabled=${adding || busy}
                            onClick=${() => {
                                setChecked(null);
                                setDraftPath("");
                                setCheckError("");
                            }}
                        >
                            Cancel
                        </button>
                        <button
                            type="button"
                            class=${`button small ${primaryAdd ? "primary" : ""}`}
                            disabled=${adding || busy}
                            onClick=${() => void confirmAdd()}
                        >
                            ${adding ? "Adding…" : "Add"}
                        </button>
                    </div>
                </div>
            </div>`
        }
        ${busyLabel && html`<p class="muted small sf-busy" role="status">${busyLabel}</p>`}
        ${
            rows.length === 0
                ? html`<p class="muted small sf-empty">${emptyText}</p>`
                : html`<div class="sheet-list sf-list">
                      ${rows.map((row) => {
                          const refused = row.status === "refused";
                          const compState = refused ? null : computerStateOf(row);

                          return html`<div class="sf-row" key=${row.path} data-path=${row.path}>
                              <div class="sf-row-top">
                                  <span
                                      class=${`sf-path mono ${refused ? "refused" : ""}`}
                                      title=${row.path}
                                  >
                                      ${row.path}
                                  </span>
                                  ${
                                      editable &&
                                      html`<button
                                          type="button"
                                          class="icon-button sf-remove"
                                          aria-label=${`Remove ${row.path}`}
                                          title="Remove folder"
                                          disabled=${disabled || busy}
                                          onClick=${() => void handleRemove(row.path)}
                                      >
                                          <${Icon} name="trash" size=${15} />
                                      </button>`
                                  }
                              </div>
                              <div class="sf-row-meta">
                                  ${
                                      refused
                                          ? html`<span class="sf-refused">
                                                <span class="sf-tone refused">
                                                    ${statusLabel(row)}
                                                </span>
                                                <${InfoTip} label=${`Refused folder ${row.label}`}>
                                                    This path fails Nadi's skill-folder rules (for
                                                    example home, a system folder, Pi's own folder,
                                                    or ..) and is not scanned or loaded.
                                                <//>
                                            </span>`
                                          : row.status === "ok"
                                            ? html`<span class="mono">
                                                  ${skillCount(row.skills)}
                                              </span>`
                                            : html`<span
                                                  class=${`sf-tone ${statusTone(row.status)}`}
                                              >
                                                  ${statusLabel(row)}
                                              </span>`
                                  }
                                  ${
                                      row.shadowed?.length > 0 &&
                                      html`<span class="sf-sep" aria-hidden="true">·</span>
                                          <span class="sf-shadowed">
                                              <span class="sf-tone warn">
                                                  ${row.shadowed.length} shadowed
                                              </span>
                                              <${InfoTip}
                                                  label=${`Shadowed skills in ${row.label}`}
                                              >
                                                  Already loaded from an earlier folder:
                                                  ${` ${shadowedSummary(row.shadowed)}. `}
                                                  Order: project → bot → built-in → global.
                                              <//>
                                          </span>`
                                  }
                                  ${
                                      !refused &&
                                      row.computer &&
                                      (compState === "mounted" || compState === "unreadable") &&
                                      html`<span class="sf-sep" aria-hidden="true">·</span>
                                          <span
                                              class="mono sf-computer-path"
                                              title="Path inside the Computer"
                                          >
                                              ${row.computer}
                                          </span>`
                                  }
                              </div>
                              ${
                                  !refused &&
                                  compState === "unreadable" &&
                                  html`<div class="sf-row-computer">
                                      <span class="sf-tone warn">The Computer can't read it</span>
                                      <${InfoTip} label=${`Computer permissions for ${row.label}`}>
                                          The folder's permissions (for example 0700) keep the
                                          Computer out.
                                      <//>
                                  </div>`
                              }
                              ${
                                  !refused &&
                                  compState === null &&
                                  html`<div class="sf-row-computer">
                                      <span class="muted small">Not in the Computer</span>
                                      <button
                                          type="button"
                                          class="sf-computer-link"
                                          disabled=${disabled || busy}
                                          onClick=${() => {
                                              if (dirtyGuard) {
                                                  setGuardingPath((prev) =>
                                                      prev === row.path ? null : row.path,
                                                  );
                                              } else {
                                                  onOpenComputer?.();
                                              }
                                          }}
                                      >
                                          <span>Open</span>
                                          <${Icon} name="chevron" size=${12} />
                                      </button>
                                  </div>`
                              }
                              ${
                                  dirtyGuard &&
                                  guardingPath === row.path &&
                                  html`<div
                                      class="sf-dirty-guard"
                                      role="region"
                                      aria-label="Unsaved bot changes"
                                  >
                                      <span class="muted small">Unsaved bot changes.</span>
                                      <div class="sf-dirty-actions">
                                          <button
                                              type="button"
                                              class="button small"
                                              disabled=${!canSaveAndOpen || disabled || busy}
                                              onClick=${() => {
                                                  setGuardingPath(null);
                                                  onSaveAndOpenComputer?.();
                                              }}
                                          >
                                              Save & open
                                          </button>
                                          <button
                                              type="button"
                                              class="button small danger"
                                              disabled=${disabled || busy}
                                              onClick=${() => {
                                                  setGuardingPath(null);
                                                  onOpenComputer?.();
                                              }}
                                          >
                                              Discard
                                          </button>
                                          <button
                                              type="button"
                                              class="button small"
                                              disabled=${disabled || busy}
                                              onClick=${() => setGuardingPath(null)}
                                          >
                                              Cancel
                                          </button>
                                      </div>
                                  </div>`
                              }
                          </div>`;
                      })}
                  </div>`
        }
        ${
            picking &&
            html`<${FolderPickSheet}
                title="Pick a skill folder"
                initial=${trimmed || undefined}
                actionLabel="Pick folder"
                returnFocusTo=${browseBtnRef}
                onPick=${(picked) => {
                    setDraftPath(picked);
                    setCheckError("");
                    setActionError("");
                    void runCheck(picked);
                }}
                onClose=${() => setPicking(false)}
            />`
        }
    </section>`;
}

/** Settings → Skill folders: folded read-only built-in places above the owner's global extra folders. */
export function SkillFoldersPage() {
    const [view, setView] = useState(null);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState("");
    const [saving, setSaving] = useState(false);
    const [staleMessage, setStaleMessage] = useState("");
    const [builtinOpen, setBuiltinOpen] = useState(false);
    const form = useSettingsDraft(
        { downloads: view?.downloads?.folder ?? "" },
        {
            send: (patch) =>
                api("skill-folders/downloads", { folder: patch.downloads }, { method: "PUT" }),
            onSaved: (reply) => setView(reply),
        },
    );

    const load = useCallback(async () => {
        setLoading(true);
        setLoadError("");
        setStaleMessage("");

        try {
            setView(await api("skill-folders"));
        } catch (caught) {
            setLoadError(caught.message ?? "Could not load skill folders.");
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        void load();
    }, [load]);

    const saveList = async (nextPaths, successNotice) => {
        if (!view || saving) {
            return;
        }

        setSaving(true);
        setStaleMessage("");

        try {
            const updated = await api(
                "skill-folders",
                { revision: view.revision, folders: nextPaths },
                { method: "PUT" },
            );

            setView(updated);

            if (successNotice) {
                notify("info", successNotice);
            }

            return true;
        } catch (caught) {
            if (caught.status === 409) {
                setStaleMessage(
                    caught.message ??
                        "Skill folders changed elsewhere. Reload to edit the latest list.",
                );

                return false;
            }

            throw caught;
        } finally {
            setSaving(false);
        }
    };

    if (loading && !view) {
        return html`<div class="sf-page">
            <p class="muted small" role="status">Loading skill folders…</p>
        </div>`;
    }

    if (!view) {
        return html`<div class="sf-page">
            <div class="error-box small sf-banner" role="alert">
                <span>${loadError}</span>
                <button type="button" class="button small" onClick=${() => void load()}>
                    Try again
                </button>
            </div>
        </div>`;
    }

    const builtin = view.builtin ?? [];
    const totalBuiltin = builtin.reduce((sum, each) => sum + (each.skills ?? 0), 0);
    const currentPaths = (view.folders ?? []).map((each) => each.path);

    return html`<div class="sf-page">
        ${
            staleMessage &&
            html`<div class="error-box small sf-banner" role="alert">
                <span>${staleMessage}</span>
                <button
                    type="button"
                    class="button small"
                    disabled=${loading}
                    onClick=${() => void load()}
                >
                    Reload
                </button>
            </div>`
        }
        <div class="sf-builtin">
            <div class="sf-builtin-head">
                <button
                    type="button"
                    class="chip-set-cat-toggle sf-builtin-toggle"
                    aria-expanded=${builtinOpen ? "true" : "false"}
                    onClick=${() => setBuiltinOpen((open) => !open)}
                >
                    <${Icon} name="chevron" size=${14} />
                    <span class="sf-builtin-label">Built-in</span>
                    <span class="sf-count mono">
                        ${`${builtin.length} ${builtin.length === 1 ? "place" : "places"} · ${totalBuiltin}`}
                    </span>
                </button>
                <${InfoTip} label="Built-in skill folders">
                    Pi's own skill folders, loaded in this order before global extra folders.
                    Read-only here.
                <//>
            </div>
            ${
                builtinOpen &&
                html`<div class="sheet-list sf-builtin-list">
                    ${builtin.map(
                        (entry) => html`<div class="sf-builtin-row" key=${entry.label}>
                            <span
                                class=${
                                    entry.singles !== undefined
                                        ? "sf-builtin-name"
                                        : "sf-builtin-name mono"
                                }
                            >
                                ${entry.label}
                            </span>
                            <span class="sf-builtin-meta mono">
                                ${skillCount(entry.skills)}${
                                    entry.singles !== undefined
                                        ? ` · ${entry.singles} ${entry.singles === 1 ? "entry" : "entries"}`
                                        : ""
                                }
                            </span>
                        </div>`,
                    )}
                </div>`
            }
        </div>
        <${DetectedSkillFolders} view=${view} busy=${saving} onAdd=${saveList} />
        <${SkillFoldersList}
            title="Extra folders"
            info="Checked before saving. Missing folders are kept and skipped until present. Global folders load after project, bot and built-in places."
            rows=${view.folders ?? []}
            limit=${view.limits?.max ?? 16}
            editable=${true}
            busy=${saving}
            busyLabel=${saving ? "Saving…" : ""}
            primaryAdd=${true}
            onAdd=${(row) => saveList([...currentPaths, row.path], "Skill folder added.")}
            onRemove=${(path) =>
                saveList(
                    currentPaths.filter((each) => each !== path),
                    "Skill folder removed.",
                )}
            onOpenComputer=${() => openSettings("computer")}
        />
        <${DownloadedSkills} form=${form} trusted=${view.downloads?.trusted ?? []} />
        <${SaveBar} form=${form} />
    </div>`;
}

function DetectedSkillFolders({ view, busy, onAdd }) {
    const [detected, setDetected] = useState([]);
    const [error, setError] = useState("");

    useEffect(() => {
        let active = true;

        setError("");
        api("skill-folders/detect")
            .then((res) => {
                if (active) {
                    setDetected(Array.isArray(res?.candidates) ? res.candidates : []);
                }
            })
            .catch(() => {});

        return () => {
            active = false;
        };
    }, [view]);

    useEffect(() => {
        if (busy) {
            setError("");
        }
    }, [busy]);

    const currentPaths = (view.folders ?? []).map((each) => each.path);
    const atLimit = currentPaths.length >= (view.limits?.max ?? 16);
    const candidates = detected.filter(
        (each) => !each.builtin && !each.alreadyConfigured && !currentPaths.includes(each.path),
    );

    if (candidates.length === 0) {
        return null;
    }

    const add = async (entry) => {
        try {
            await onAdd([...currentPaths, entry.path], "Skill folder added.");
        } catch (caught) {
            setError(caught.message ?? "Could not add this folder.");
        }
    };

    return html`<section class="sf-section sf-detected">
        <div class="sf-head">
            <span class="label">Detected on this computer</span>
            <span class="sf-count mono">${candidates.length}</span>
        </div>
        ${error && html`<p class="error small sf-error" role="alert">${error}</p>`}
        <div class="sheet-list">
            ${candidates.map(
                (e) => html`<div class="setting-row" key=${e.path}>
                    <div class="setting-text">
                        <span>${e.label}</span>
                        <span class="mono">${`${e.path} · ${skillCount(e.skills)}`}</span>
                    </div>
                    <button
                        type="button"
                        class="button small"
                        disabled=${busy || atLimit}
                        onClick=${() => void add(e)}
                    >
                        Add
                    </button>
                </div>`,
            )}
        </div>
    </section>`;
}

/** Where folders of others' skills go once the owner trusts them on a card, and the ones trusted so far. */
function DownloadedSkills({ form, trusted }) {
    return html`<fieldset class="sf-downloads">
        <legend>Downloaded skills</legend>
        <div class="field" data-setting="downloads">
            <div class="label">Copy trusted folders to</div>
            <input
                class="mono"
                aria-label="Copy trusted folders to"
                placeholder="~/external-skills"
                value=${form.value("downloads")}
                onInput=${(event) => form.set("downloads", event.currentTarget.value)}
            />
            <${FieldError} form=${form} name="downloads" />
        </div>
        ${
            trusted.length > 0 &&
            html`<div class="sheet-list sf-builtin-list">
                ${trusted.map(
                    (row) => html`<div class="sf-builtin-row" key=${row.path} title=${row.reason}>
                        <span class="sf-builtin-name mono">${row.path}</span>
                        <span class="sf-builtin-meta mono">
                            ${`${skillCount(row.skills.length)} · ${new Date(row.approvedAt).toLocaleDateString()}`}
                        </span>
                    </div>`,
                )}
            </div>`
        }
    </fieldset>`;
}
