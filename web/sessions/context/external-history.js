// Owner-only External history management page in Settings: register read-only session sources
// across Hermes2, Pi, Claude, Gemini/Antigravity (transcript.jsonl partial coverage), and Codex,
// and run explicit bounded on-demand probes (zero background scanning or polling).
import { useEffect, useState } from "preact/hooks";
import { api, attempt, notify } from "../stream/store.js";
import { html } from "../../shell/ui.js";

const HARNESS_OPTIONS = [
    {
        id: "hermes-sqlite",
        label: "Hermes2 SQLite (state.db / lcm.db)",
        chip: "Hermes SQLite",
        placeholder: "/path/to/hermes/profiles/work/state.db",
    },
    {
        id: "hermes-jsonl",
        label: "Hermes sessions (JSONL)",
        chip: "Hermes JSONL",
        placeholder: "/home/you/.hermes/sessions",
    },
    {
        id: "pi-jsonl",
        label: "Pi sessions (JSONL)",
        chip: "Pi JSONL",
        placeholder: "/home/you/.pi/agent/sessions",
    },
    {
        id: "claude-jsonl",
        label: "Claude projects (JSONL)",
        chip: "Claude JSONL",
        placeholder: "/home/you/.claude/projects",
    },
    {
        id: "gemini-jsonl",
        label: "Gemini / Antigravity (transcript.jsonl — partial)",
        chip: "Gemini transcript",
        placeholder: "/home/you/.gemini/antigravity-cli/brain",
    },
    {
        id: "codex-jsonl",
        label: "Codex sessions (JSONL)",
        chip: "Codex JSONL",
        placeholder: "/home/you/.codex/sessions",
    },
];

const HARNESS_BY_ID = new Map(HARNESS_OPTIONS.map((item) => [item.id, item]));

function formatAge(seconds) {
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
        return "";
    }

    if (seconds < 60) {
        return `${Math.round(seconds)}s old`;
    }

    if (seconds < 3600) {
        return `${Math.round(seconds / 60)}m old`;
    }

    if (seconds < 86400) {
        return `${Math.round(seconds / 3600)}h old`;
    }

    return `${Math.round(seconds / 86400)}d old`;
}

function sourcePayload(draft) {
    const label = draft.label.trim();
    const path = draft.path.trim();
    const sqlite = draft.harness === "hermes-sqlite";
    const snapshotDir = sqlite ? draft.snapshotDir.trim() : "";
    const snapshotLabel = sqlite && snapshotDir ? draft.snapshotLabel.trim() : "";

    return {
        ...(label ? { label } : {}),
        harness: draft.harness,
        path,
        mode: sqlite ? draft.mode : "live",
        ...(snapshotDir ? { snapshotDir } : {}),
        ...(snapshotLabel ? { snapshotLabel } : {}),
        enabled: draft.enabled,
    };
}

function SourceForm({ initial, mode, busy, onSubmit, onCancel }) {
    const [id, setId] = useState(initial.id ?? "");
    const [label, setLabel] = useState(initial.label ?? "");
    const [harness, setHarness] = useState(initial.harness ?? "pi-jsonl");
    const [path, setPath] = useState(initial.path ?? "");
    const [sourceMode, setSourceMode] = useState(initial.mode ?? "live");
    const [snapshotDir, setSnapshotDir] = useState(initial.snapshotDir ?? "");
    const [snapshotLabel, setSnapshotLabel] = useState(initial.snapshotLabel ?? "");
    const [enabled, setEnabled] = useState(initial.enabled ?? true);
    const creating = mode === "create";
    const sqlite = harness === "hermes-sqlite";
    const gemini = harness === "gemini-jsonl";
    const spec = HARNESS_BY_ID.get(harness) ?? HARNESS_OPTIONS[0];

    const submit = (event) => {
        event.preventDefault();
        onSubmit({
            id: id.trim(),
            label,
            harness,
            path,
            mode: sourceMode,
            snapshotDir,
            snapshotLabel,
            enabled,
        });
    };

    return html`<form class="tg-form" onSubmit=${submit}>
        ${
            creating &&
            html`<label class="field">
                <span class="label">Source ID</span>
                <input
                    required
                    aria-label="Source ID"
                    autocapitalize="off"
                    spellcheck="false"
                    maxlength="64"
                    placeholder="e.g. hermes-work"
                    value=${id}
                    onInput=${(event) => setId(event.currentTarget.value)}
                />
            </label>`
        }
        <label class="field">
            <span class="label">Label</span>
            <input
                aria-label="Source label"
                maxlength="80"
                placeholder="Optional display name"
                value=${label}
                onInput=${(event) => setLabel(event.currentTarget.value)}
            />
        </label>
        <label class="field">
            <span class="label">Harness</span>
            <select
                aria-label="Harness"
                value=${harness}
                onChange=${(event) => {
                    const next = event.currentTarget.value;

                    setHarness(next);

                    if (next !== "hermes-sqlite") {
                        setSourceMode("live");
                    }
                }}
            >
                ${HARNESS_OPTIONS.map(
                    (option) => html`<option key=${option.id} value=${option.id}>
                        ${option.label}
                    </option>`,
                )}
            </select>
        </label>
        <label class="field">
            <span class="label">${sqlite ? "Database file path" : "Session root folder"}</span>
            <input
                required
                aria-label="Source path"
                autocapitalize="off"
                spellcheck="false"
                placeholder=${spec.placeholder}
                value=${path}
                onInput=${(event) => setPath(event.currentTarget.value)}
            />
        </label>
        ${
            gemini &&
            html`<p class="muted small tg-meta">
                Partial coverage: reads only
                <code>&lt;id&gt;/.system_generated/logs/transcript.jsonl</code>.
                <code>conversations/*.db</code> and other brain artifacts are excluded.
            </p>`
        }
        ${
            sqlite &&
            html`<label class="field">
                    <span class="label">Access mode</span>
                    <select
                        aria-label="Access mode"
                        value=${sourceMode}
                        onChange=${(event) => setSourceMode(event.currentTarget.value)}
                    >
                        <option value="live">
                            Live read-only (with optional EH0 snapshot fallback)
                        </option>
                        <option value="snapshot">EH0 verified snapshot only</option>
                    </select>
                </label>
                <label class="field">
                    <span class="label">EH0 snapshot directory</span>
                    <input
                        required=${sourceMode === "snapshot"}
                        aria-label="EH0 snapshot directory"
                        autocapitalize="off"
                        spellcheck="false"
                        placeholder="/path/to/hermes-db-backups"
                        value=${snapshotDir}
                        onInput=${(event) => setSnapshotDir(event.currentTarget.value)}
                    />
                </label>
                <label class="field">
                    <span class="label">EH0 snapshot label (optional)</span>
                    <input
                        aria-label="EH0 snapshot label"
                        autocapitalize="off"
                        spellcheck="false"
                        maxlength="256"
                        placeholder="Defaults to profiles/<name>/state.db"
                        value=${snapshotLabel}
                        onInput=${(event) => setSnapshotLabel(event.currentTarget.value)}
                    />
                </label>`
        }
        <label class="bot-check">
            <input
                type="checkbox"
                aria-label="Source enabled"
                checked=${enabled}
                onChange=${(event) => setEnabled(event.currentTarget.checked)}
            />
            <span>Enabled for bots with an explicit grant</span>
        </label>
        ${
            !creating &&
            html`<p class="muted small tg-meta">
                Changing the path, harness, mode, or snapshot settings invalidates existing bot
                grants for this source until re-confirmed in Bot Tools.
            </p>`
        }
        <div class="sheet-actions">
            <button class="button small" type="button" disabled=${busy} onClick=${onCancel}>
                Cancel
            </button>
            <button
                class="button small primary"
                type="submit"
                disabled=${busy || (creating && !id.trim()) || !path.trim()}
            >
                ${creating ? "Add source" : "Save source"}
            </button>
        </div>
    </form>`;
}

function ProbeResult({ probe }) {
    if (!probe) {
        return null;
    }

    if (probe.error) {
        return html`<div class="error-box small eh-probe" role="status">${probe.error}</div>`;
    }

    const parts = [
        probe.resolvedMode === "snapshot" ? "Verified snapshot readable" : "Live read-only OK",
        probe.resolvedMode === "snapshot" ? formatAge(probe.snapshotAgeSeconds) : "",
        probe.coverage === "partial" ? "partial coverage (transcript.jsonl only)" : "",
    ].filter(Boolean);

    return html`<div class="eh-probe ok small" role="status">${parts.join(" · ")}</div>`;
}

function SourceCard({
    source,
    editing,
    busy,
    testing,
    probe,
    onTest,
    onEdit,
    onCancelEdit,
    onSave,
    onDelete,
}) {
    const spec = HARNESS_BY_ID.get(source.harness);
    const gemini = source.harness === "gemini-jsonl";

    if (editing) {
        return html`<div class="tg-card" data-source-id=${source.id}>
            <div class="tg-card-head">
                <span class="tg-title">${source.label ?? source.id}</span>
                <code class="tg-id">${source.id}</code>
            </div>
            <${SourceForm}
                mode="edit"
                busy=${busy}
                initial=${{
                    id: source.id,
                    label: source.label ?? "",
                    harness: source.harness,
                    path: source.path,
                    mode: source.mode,
                    snapshotDir: source.snapshotDir ?? "",
                    snapshotLabel: source.snapshotLabel ?? "",
                    enabled: source.enabled,
                }}
                onSubmit=${(draft) => onSave(source.id, draft)}
                onCancel=${onCancelEdit}
            />
        </div>`;
    }

    return html`<div class="tg-card" data-source-id=${source.id}>
        <div class="tg-card-head">
            <div class="tg-heading">
                <span class="tg-title">${source.label ?? source.id}</span>
                <code class="tg-id">${source.id}</code>
            </div>
            <div class="tg-actions">
                <button
                    class="button small"
                    type="button"
                    disabled=${busy || testing}
                    onClick=${onTest}
                >
                    ${testing ? "Testing…" : "Test source"}
                </button>
                <button class="button small" type="button" disabled=${busy} onClick=${onEdit}>
                    Edit
                </button>
                <button
                    class="button small danger"
                    type="button"
                    disabled=${busy}
                    onClick=${onDelete}
                >
                    Remove
                </button>
            </div>
        </div>
        <div class="tg-badges">
            <span class="chip">${spec?.chip ?? source.harness}</span>
            <span class=${`chip ${source.enabled ? "" : "warn"}`}>
                ${source.enabled ? "Enabled" : "Disabled"}
            </span>
            ${
                source.harness === "hermes-sqlite" &&
                html`<span class="chip">
                    ${source.mode === "snapshot" ? "Snapshot only" : "Live"}
                </span>`
            }
            ${
                gemini &&
                html`<span
                    class="chip warn"
                    title="Reads transcript.jsonl only; conversations/*.db excluded"
                >
                    Partial coverage
                </span>`
            }
        </div>
        <div class="eh-path">
            <code>${source.path}</code>
        </div>
        ${
            source.snapshotDir &&
            html`<div class="muted small tg-meta">
                EH0 snapshots: <code>${source.snapshotDir}</code>
                ${source.snapshotLabel && html` · <code>${source.snapshotLabel}</code>`}
            </div>`
        }
        ${
            gemini &&
            html`<p class="muted small tg-meta">
                Transcript JSONL only (<code>conversations/*.db</code> excluded).
            </p>`
        }
        <${ProbeResult} probe=${probe} />
    </div>`;
}

export function ExternalHistoryPage() {
    const [data, setData] = useState(null);
    const [busy, setBusy] = useState(false);
    const [creating, setCreating] = useState(false);
    const [editingId, setEditingId] = useState(null);
    const [testingId, setTestingId] = useState(null);
    const [probes, setProbes] = useState({});

    const load = () => {
        setBusy(true);
        attempt(async () => setData(await api("external-history/sources"))).finally(() =>
            setBusy(false),
        );
    };

    useEffect(load, []);

    const upsertSource = (id, draft, created) => {
        setBusy(true);
        attempt(async () => {
            if (created) {
                await api("external-history/sources", { id, ...sourcePayload(draft) });
            } else {
                await api(
                    `external-history/sources/${encodeURIComponent(id)}`,
                    sourcePayload(draft),
                    { method: "PUT" },
                );
            }

            setData(await api("external-history/sources"));
            setProbes((current) => {
                const next = { ...current };

                delete next[id];

                return next;
            });
            setCreating(false);
            setEditingId(null);
            notify("info", created ? `Source “${id}” added.` : `Source “${id}” saved.`);
        }).finally(() => setBusy(false));
    };

    const removeSource = (id) => {
        setBusy(true);
        attempt(async () => {
            await api(`external-history/sources/${encodeURIComponent(id)}`, undefined, {
                method: "DELETE",
            });
            setData(await api("external-history/sources"));
            setProbes((current) => {
                const next = { ...current };

                delete next[id];

                return next;
            });
            setEditingId(null);
            notify("info", `Source “${id}” removed.`);
        }).finally(() => setBusy(false));
    };

    const testSource = (id) => {
        setTestingId(id);
        api(`external-history/sources/${encodeURIComponent(id)}/test`, {})
            .then(
                (result) => setProbes((current) => ({ ...current, [id]: result })),
                (error) => setProbes((current) => ({ ...current, [id]: { error: error.message } })),
            )
            .finally(() => setTestingId((current) => (current === id ? null : current)));
    };

    if (data === null) {
        return html`<p class="muted small" role="status">Loading external history sources…</p>`;
    }

    const sources = data.sources ?? [];

    return html`<div class="tg-page">
        <div class="tg-toolbar">
            <p class="muted small">
                On-demand read-only · zero background scanning. Sources stay untouched until a
                granted bot calls <code>external_history_*</code> or you tap Test source.
            </p>
            ${
                !creating &&
                html`<button
                    class="button small primary"
                    type="button"
                    disabled=${busy}
                    onClick=${() => {
                        setEditingId(null);
                        setCreating(true);
                    }}
                >
                    Add source
                </button>`
            }
        </div>
        ${
            data.extensionEnabled === false &&
            html`<p class="muted small tg-meta" role="status">
                The <code>nadi-external-history</code> extension is currently off. Turn it on in
                Settings → Extensions to expose tools (turning it off blocks new calls; running
                calls finish).
            </p>`
        }
        ${
            creating &&
            html`<div class="tg-card">
                <${SourceForm}
                    mode="create"
                    busy=${busy}
                    initial=${{
                        id: "",
                        label: "",
                        harness: "pi-jsonl",
                        path: "",
                        mode: "live",
                        snapshotDir: "",
                        snapshotLabel: "",
                        enabled: true,
                    }}
                    onSubmit=${(draft) => upsertSource(draft.id, draft, true)}
                    onCancel=${() => setCreating(false)}
                />
            </div>`
        }
        ${
            sources.length === 0 && !creating
                ? html`<p class="muted small">
                      No external history sources configured yet. Add a Hermes2 DB or Pi, Claude,
                      Gemini, or Codex session root, then grant access per bot in Bot Tools.
                  </p>`
                : html`<div class="tg-list">
                      ${sources.map(
                          (source) => html`<${SourceCard}
                              key=${source.id}
                              source=${source}
                              editing=${editingId === source.id}
                              busy=${busy}
                              testing=${testingId === source.id}
                              probe=${probes[source.id]}
                              onTest=${() => testSource(source.id)}
                              onEdit=${() => {
                                  setCreating(false);
                                  setEditingId(source.id);
                              }}
                              onCancelEdit=${() => setEditingId(null)}
                              onSave=${(id, draft) => upsertSource(id, draft, false)}
                              onDelete=${() => removeSource(source.id)}
                          />`,
                      )}
                  </div>`
        }
    </div>`;
}
