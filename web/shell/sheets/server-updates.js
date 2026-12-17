// Updates of Nadi itself, in Settings → Server: the installed version and its channel, a check that only looks, and
// an update that starts after a confirm. The server restarts for it; the page reads the outcome once it is back.
import { useEffect, useRef, useState } from "preact/hooks";
import {
    api,
    attempt,
    closeSettings,
    openSettings,
    store,
    storedJSON,
    storeJSON,
} from "../../sessions/stream/store.js";
import { copyText, html, Icon } from "../ui.js";
import { FieldError, SaveBar, useSettingsDraft } from "./settings-form.js";

const CHANNELS = [
    ["stable", "Stable"],
    ["main", "Main"],
];
const DISMISSED_BOT_ADVISORIES = "nadi:dismissed-bot-advisories";

function dismissedAdvisories() {
    const stored = storedJSON(DISMISSED_BOT_ADVISORIES);

    return Array.isArray(stored) ? stored : [];
}

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
const shortSha = (sha) => sha.slice(0, 7);

/** "v0.17.0 · v0.17.0 @ 1a2b3c4" says the release twice: name it once. */
function buildName(version, ref, sha) {
    const at = sha ? `${ref && ref !== `v${version}` ? `${ref} @ ` : ""}${shortSha(sha)}` : "";

    return [version, at].filter(Boolean).join(" · ");
}

const currentBuild = ({ version, ref, sha }) => buildName(version, ref, sha);
const targetBuild = (check) => buildName(check.targetVersion, check.targetRef, check.targetSha);

/** What the last check found. A target without new commits is older than what runs now. */
function CheckSummary({ check }) {
    if (!check) {
        return "Not checked yet.";
    }

    if (check.upToDate) {
        return "Up to date.";
    }

    return html`${check.commitCount > 0 ? "Update available: " : "Older build on this channel: "}
        <span class="mono">${targetBuild(check)}</span>`;
}

/** The new commits, folded under their count. */
function Commits({ check }) {
    const [open, setOpen] = useState(false);
    const more = check.commitCount - check.subjects.length;

    return html`<div>
        <button
            class="chip-set-cat-toggle"
            type="button"
            aria-expanded=${String(open)}
            onClick=${() => setOpen(!open)}
        >
            <${Icon} name="chevron" size=${14} />
            ${plural(check.commitCount, "new commit")}
        </button>
        ${
            open &&
            html`<ul class="server-update-commits muted small">
                ${check.subjects.map((subject) => html`<li>${subject}</li>`)}
                ${more > 0 && html`<li>${`and ${more} more`}</li>`}
            </ul>`
        }
    </div>`;
}

function ServerUpdateAction({ status, check, controls, busy, setConfirming, apply }) {
    const { zip, actionClass } = controls;

    if (!controls.confirm) {
        return (
            controls.offer &&
            html`<div class="server-update-actions">
            <button
                class=${actionClass}
                type="button"
                disabled=${busy !== null}
                onClick=${() => setConfirming(check.targetSha)}
            >
                Update now
            </button>
        </div>`
        );
    }

    const running =
        status.activeTurns > 0
            ? ` ${plural(status.activeTurns, "running session")} will pause and resume.`
            : "";

    return html`<div class="server-update-actions" role="group" aria-label="Confirm update">
        <span class="small">
            <span class="mono">${zip ? `v${zip.currentVersion}` : currentBuild(status)}</span>${" → "}
            <span class="mono">${zip ? `v${zip.targetVersion}` : targetBuild(check)}</span>${`. Nadi restarts.${running}`}
            ${
                zip &&
                html`<br />${zip.filename} · Use only releases you trust. ${
                    status.git
                        ? "Matching files are overwritten in this Git checkout (.git, .worktrees, and other local folders stay untouched; undo with git)."
                        : "Local checkout files are replaced."
                }`
            }
        </span>
        <div class="server-update-buttons">
            <button class="button small" type="button" onClick=${() => setConfirming(null)}>Cancel</button>
            <button class=${actionClass} type="button" onClick=${apply}>
                Confirm update
            </button>
        </div>
    </div>`;
}

function serverUpdateControls(status, check, { busy, confirming, dirty }) {
    const zip = confirming?.uploadId ? confirming : null;
    const canApply = check && !check.upToDate && status.canApply;

    return {
        zip,
        confirm: zip || (canApply && confirming === check.targetSha),
        offer: canApply && !confirming && busy !== "apply",
        hasPrimaryAbove: Boolean(confirming) || dirty || Boolean(canApply),
        actionClass: dirty ? "button small" : "button primary small",
    };
}

/** How the last update ended, and what it leaves for the owner to do. */
function Outcome({ status }) {
    const last = status.lastUpdate;
    const down = last?.ok && last.computerDown;
    const changed = last?.ok && last.computerChanged;

    return html`
        ${
            last &&
            !down &&
            (last.ok
                ? html`<div class="muted small" role="status">
                      Updated to <span class="mono">${last.targetRef} @ ${shortSha(last.toSha)}</span>.
                  </div>`
                : html`<div class="error" role="alert">
                      ${`Update to ${last.targetRef} failed. ${last.error ?? ""}`}
                  </div>`)
        }
        ${
            (down || changed) &&
            html`<div class="server-update-actions">
                ${
                    down &&
                    html`<span class="error" role="alert">
                        Updated to <span class="mono">${last.targetRef} @ ${shortSha(last.toSha)}</span>, but the Computer did not start again. If it is still stopped, run${" "}
                        <span class="mono">docker start ${down.slice(0, 12)}</span>.
                    </span>`
                }
                ${
                    changed &&
                    html`<span class="small">Computer image changed. Recreate it to use the new one.</span>`
                }
                <button
                    class="button small"
                    type="button"
                    onClick=${() => openSettings("computer")}
                >
                    Open Computer
                </button>
            </div>`
        }
        ${
            status.launcherRestartRecommended &&
            html`<div class="muted small">
                Restart launcher: quit Nadi and start it again to finish the update.
            </div>`
        }
    `;
}

function StarterUpdateRow({ bot, checked, onChange, busy }) {
    return html`<div>
        <label>
            <input type="checkbox" disabled=${busy} checked=${checked} onChange=${onChange} />
            <span class="mono">${bot.name}</span>
        </label>
        ${bot.status === "modified" && html`<span class="chip">Modified by you</span>`}
        <details><summary>View changes</summary><pre>${bot.diff}</pre></details>
    </div>`;
}

function recommendedLabel(bots, selected, hasPrimaryAbove) {
    const clean = bots.filter((bot) => bot.status === "clean");

    if (
        hasPrimaryAbove ||
        !clean.length ||
        selected.length !== clean.length ||
        !clean.every(({ id }) => selected.includes(id))
    ) {
        return null;
    }

    return clean.length === 1 ? "Update recommended" : `Update recommended (${clean.length})`;
}

function StarterUpdates({ build, focus, hasPrimaryAbove }) {
    const [updates, setUpdates] = useState(null);
    const [selected, setSelected] = useState([]);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(null);
    const [prompted, setPrompted] = useState(false);
    const section = useRef(null);

    useEffect(() => {
        if (focus === "starter-updates" && section.current) {
            section.current.focus({ preventScroll: true });
            section.current.scrollIntoView({ block: "start" });
            setPrompted(true);
            const { settings } = store.state;

            if (settings?.focus === focus) {
                store.set({ settings: { ...settings, focus: undefined } });
            }
        }
    }, [focus, updates]);

    const load = async () => {
        const next = await api("bot-packs/updates");

        setSelected(next.bots.filter((bot) => bot.status === "clean").map(({ id }) => id));
        setUpdates(next);
    };

    useEffect(() => {
        load().catch((problem) => setError(problem.message));
    }, [build]);

    const apply = async () => {
        setBusy(true);
        setError(null);

        try {
            await api("bot-packs/updates", { ids: selected });
            await load();
        } catch (problem) {
            setError(problem.message);
        } finally {
            setBusy(false);
        }
    };

    return html`<${StarterUpdateList} state=${{ updates, selected, busy, error, prompted }}
        section=${section} hasPrimaryAbove=${hasPrimaryAbove} setSelected=${setSelected} apply=${apply} />`;
}

function StarterUpdateList({ state, section, hasPrimaryAbove, setSelected, apply }) {
    const { updates, selected, busy, error, prompted } = state;
    const alert = error && html`<div class="error" role="alert">${error}</div>`;

    if (!updates?.bots.length && !updates?.shadowedSkills.length) {
        return alert;
    }

    const label = recommendedLabel(updates.bots, selected, hasPrimaryAbove);

    return html`${alert}
        <section
            class="starter-updates"
            id="starter-updates"
            aria-labelledby="starter-updates-title"
            tabindex="-1"
            ref=${section}
        >
            <strong id="starter-updates-title">Built-in starter updates</strong>
            ${updates.bots.map(
                (bot) => html`<${StarterUpdateRow}
                key=${bot.id}
                bot=${bot}
                busy=${busy}
                checked=${selected.includes(bot.id)}
                onChange=${(event) =>
                    setSelected(
                        event.target.checked
                            ? [...selected, bot.id]
                            : selected.filter((item) => item !== bot.id),
                    )}
            />`,
            )}
            ${
                updates.bots.length > 0 &&
                html`<div class="server-update-actions">
                ${
                    prompted &&
                    html`
                    <button class="button small" type="button" onClick=${closeSettings}>Later</button>`
                }
                <button
                    class=${label ? "button primary small" : "button small"}
                    type="button"
                    disabled=${busy || !selected.length}
                    onClick=${apply}
                >
                    ${label ?? `Update selected (${selected.length})`}
                </button>
            </div>`
            }
            ${
                updates.shadowedSkills.length > 0 &&
                html`<span class="small muted">
                ${`Local copies override built-in skills: ${updates.shadowedSkills.join(", ")}.`}
            </span>`
            }
        </section>`;
}

function CustomBotAdvisory({ advisory }) {
    const [dismissed, setDismissed] = useState(dismissedAdvisories);
    const [copied, setCopied] = useState(false);

    useEffect(() => {
        setCopied(false);
    }, [advisory?.id]);

    if (!advisory || dismissed.includes(advisory.id)) {
        return null;
    }

    const copy = () =>
        attempt(async () => {
            await copyText(advisory.prompt);
            setCopied(true);
        });

    const dismiss = () => {
        const next = [...new Set([...dismissedAdvisories(), advisory.id])];

        storeJSON(DISMISSED_BOT_ADVISORIES, next);
        setDismissed(next);
    };

    return html`<section
        class="starter-updates"
        data-part="custom-bot-advisory"
        aria-labelledby="custom-bot-advisory-title"
    >
        <strong id="custom-bot-advisory-title">${advisory.title}</strong>
        <span class="small muted">${advisory.summary}</span>
        <details>
            <summary>View prompt</summary>
            <pre>${advisory.prompt}</pre>
        </details>
        <div class="server-update-actions">
            <span class="small muted">
                Paste into your main bot to review your custom bots. Nothing changes until you confirm.
            </span>
            <div class="server-update-buttons">
                <button class="button small" type="button" onClick=${dismiss}>Dismiss</button>
                <button class="button small" type="button" onClick=${copy}>
                    ${copied ? "Copied" : "Copy prompt"}
                </button>
            </div>
        </div>
    </section>`;
}

function ChannelPicker({ form }) {
    return html`<div
        class="segmented"
        role="group"
        aria-label="Update channel"
        data-setting="channel"
    >
        ${CHANNELS.map(
            ([id, label]) => html`<button
                key=${id}
                type="button"
                disabled=${form.saving}
                class=${form.value("channel") === id ? "on" : ""}
                aria-pressed=${String(form.value("channel") === id)}
                onClick=${() => form.set("channel", id)}
            >
                ${label}
            </button>`,
        )}
    </div>`;
}

/** `Row` is a Settings row (`settings.js`). */
export function ServerUpdates({ Row, focus }) {
    const [status, setStatus] = useState(null);
    const [busy, setBusy] = useState(null);
    // The commit the owner is asked about: a confirm never installs another one.
    const [confirming, setConfirming] = useState(null);
    const [error, setError] = useState(null);
    const build = store.state.server?.build;
    // The channel waits for the page's Save (`PUT /api/update/channel`); Check and Update use the saved one.
    const form = useSettingsDraft(
        { channel: status?.channel },
        {
            send: (patch) => api("update/channel", patch, { method: "PUT" }),
            onSaved: (reply) => {
                setConfirming(null);
                setStatus(reply);
            },
        },
    );

    // Again after each restart of the server: that is how an update ends.
    useEffect(() => {
        let gone = false;

        setBusy(null);
        setConfirming(null);
        setError(null);
        api("update").then(
            (next) => !gone && setStatus(next),
            (problem) => !gone && setError({ at: "check", text: problem.message }),
        );

        return () => {
            gone = true;
        };
    }, [build]);

    if (!status) {
        return error && html`<div class="error" role="alert">${error.text}</div>`;
    }

    const check = status.lastCheck?.channel === status.channel ? status.lastCheck : undefined;
    const available = check && !check.upToDate;
    const controls = serverUpdateControls(status, check, { busy, confirming, dirty: form.dirty });

    const runCheck = async () => {
        setBusy("check");
        setConfirming(null);
        setError(null);

        try {
            setStatus(await api("update/check", {}));
        } catch (problem) {
            setError({ at: "check", text: problem.message });
        } finally {
            setBusy(null);
        }
    };

    const upload = async (event) => {
        event.preventDefault();
        const file = (event.dataTransfer ?? event.currentTarget).files[0];

        if (!file || busy) {
            return;
        }

        if (!event.dataTransfer) {
            event.currentTarget.value = "";
        }

        setBusy("upload");
        setConfirming(null);
        setError(null);

        try {
            const headers = { "x-filename": encodeURIComponent(file.name) };

            setConfirming(await api("update/upload", file, { headers }));
        } catch (problem) {
            setError({ at: "check", text: problem.message });
        } finally {
            setBusy(null);
        }
    };

    const apply = async () => {
        setBusy("apply");
        setConfirming(null);
        setError(null);

        try {
            // It stays busy until the server is back (the effect above).
            await api(
                "update/apply",
                controls.zip
                    ? { kind: "zip", uploadId: controls.zip.uploadId, sha256: controls.zip.sha256 }
                    : { fromSha: check.currentSha, toSha: confirming },
            );
        } catch (problem) {
            setBusy(null);
            setError({ at: "check", text: problem.message });
        }
    };

    // Right after an update its outcome, below, is the news.
    const summary = check || !status.lastUpdate ? html`<${CheckSummary} check=${check} />` : "";

    const alertAt = (at) =>
        error?.at === at && html`<div class="error" role="alert">${error.text}</div>`;

    return html`
        <${Row}
            title="Version"
            about=${html`<span class="mono">${currentBuild(status)}</span>`}
            footer=${html`<${FieldError} form=${form} name="channel" />`}
        >
            ${status.git && html`<${ChannelPicker} form=${form} />`}
        <//>
        <${Row}
            title="Updates"
            about=${status.git ? summary : !status.canApplyZip && status.canApplyReason}
            footer=${html`
                ${available && check.commitCount > 0 && html`<${Commits} check=${check} />`}
                ${
                    available &&
                    !status.canApply &&
                    html`<div class="muted small">${status.canApplyReason}</div>`
                }
                ${
                    status.canApplyZip &&
                    html`<label class="server-update-drop"
                        onDragOver=${(event) => event.preventDefault()}
                        onDrop=${upload}
                    >
                        ${busy === "upload" ? "Inspecting ZIP…" : "Drop a Nadi .zip here or choose file"}
                        <input type="file" accept=".zip" disabled=${busy !== null} onChange=${upload} />
                    </label>`
                }
                <${ServerUpdateAction}
                    status=${status}
                    check=${check}
                    controls=${controls}
                    busy=${busy}
                    setConfirming=${setConfirming}
                    apply=${apply}
                />
                ${busy === "apply" && html`<div role="status">Updating and restarting…</div>`}
                ${alertAt("check")}
                <${Outcome} status=${status} />
            `}
        >
            ${
                status.git &&
                html`<button
                    class="button small"
                    type="button"
                    disabled=${busy !== null}
                    onClick=${runCheck}
                >
                    ${busy === "check" ? "Checking…" : "Check for updates"}
                </button>`
            }
        <//>
        <${StarterUpdates}
            build=${build}
            focus=${focus}
            hasPrimaryAbove=${controls.hasPrimaryAbove}
        />
        <${CustomBotAdvisory} advisory=${status.customBotAdvisory} />
        <${SaveBar} form=${form} />
    `;
}
