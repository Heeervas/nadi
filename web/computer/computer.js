import { useEffect, useState } from "preact/hooks";
import { api, store } from "../sessions/stream/store.js";
import { html } from "../shell/ui.js";
import { SwitchLine } from "../shell/controls.js";
import { FieldError, SaveBar, useSettingsDraft } from "../shell/sheets/settings-form.js";
import { ComputerFolders } from "./computer-binds.js";
import { ComputerPackages, InstalledTools } from "./computer-packages.js";

const labels = {
    running: "Running",
    stopped: "Stopped",
    unavailable: "Unavailable",
    "needs attention": "Needs attention",
};

function useComputerStatus() {
    const [view, setView] = useState(null);

    useEffect(() => {
        const controller = new AbortController();
        let timer;
        let containerId;

        async function poll() {
            let status;

            try {
                status = await api("computer", undefined, { signal: controller.signal });
            } catch {
                status = { state: "unavailable", message: "Could not check the computer." };
            }

            if (!controller.signal.aborted) {
                if (status.containerId && containerId && status.containerId !== containerId) {
                    store.set({ templates: null });
                }

                containerId = status.containerId ?? containerId;
                setView((previous) => mergeStatus(previous, status));
                timer = setTimeout(poll, 2000);
            }
        }

        void poll();

        return () => {
            controller.abort();
            clearTimeout(timer);
        };
    }, []);

    return [view, setView];
}

function mergeStatus(previous, status) {
    const view =
        status.operation && !status.folders
            ? { ...status, folders: previous?.folders, packages: previous?.packages }
            : status;

    if (previous?.packageDraft?.revision > (view.packageDraft?.revision ?? -1)) {
        return { ...view, packageDraft: previous.packageDraft };
    }

    return view;
}

function maintenanceTitle(view) {
    const { operation, buildStage, waiting, readyToSwitch, state, outcome } = view ?? {};

    if (operation === "rebuild") {
        return "Switching image…";
    }

    if (buildStage) {
        return buildStage === "building" ? "Building image…" : "Checking image…";
    }

    if (operation) {
        return "Maintenance in progress…";
    }

    if (waiting) {
        return waiting === "rebuild" && !readyToSwitch ? "Preparing image…" : "Waiting for idle";
    }

    if (state !== "needs attention" && outcome?.state === "kept") {
        return "Kept previous Computer";
    }

    return labels[state] ?? "Checking…";
}

const maintenanceLabels = { rebuild: "Rebuild", recreate: "Recreate", restart: "Restart / update" };

function MaintenanceRow({ view, working, error, change }) {
    const messages = new Set(
        [view?.message, view?.outcome?.message, view?.waiting && view.busy, error].filter(Boolean),
    );

    return html`<div class="settings-row">
        <div class="settings-row-head">
            <span class="settings-row-title">${maintenanceTitle(view)}</span>
            <button class="button small" disabled=${working} onClick=${() => change("recreate")}>
                Recreate computer
            </button>
        </div>
        <div class="settings-row-description">
            ${
                view?.waiting &&
                html`<p>
                ${maintenanceLabels[view.waiting]} queued.
                ${view.preparing ? "Preparing the image." : ""}
                <button
                    class="button small"
                    disabled=${working}
                    onClick=${() => change("cancel")}
                >Cancel waiting maintenance</button>
            </p>`
            }
            ${view?.updatePending && !view.waiting && !working && html`<p>Update pending</p>`}
            Recreate makes a fresh container and keeps your home files and Homebrew tools.
        </div>
        <div class="settings-row-description" role="status">
            ${[...messages].map((message) => html`<p key=${message}>${message}</p>`)}
        </div>
    </div>`;
}

export function ComputerStartup({ children }) {
    const [saved, setSaved] = useState(null);
    const [error, setError] = useState("");
    const form = useSettingsDraft(
        { startOnBoot: saved },
        {
            send: (patch) => api("computer/startup", patch, { method: "PUT" }),
            onSaved: (reply) => setSaved(reply.startOnBoot),
        },
    );

    useEffect(() => {
        const controller = new AbortController();

        api("computer/startup", undefined, { signal: controller.signal }).then(
            (reply) => {
                if (!controller.signal.aborted) {
                    setSaved(reply.startOnBoot);
                }
            },
            (failure) => {
                if (!controller.signal.aborted) {
                    setError(failure.message);
                }
            },
        );

        return () => controller.abort();
    }, []);

    return html`
        <div class="settings-row" data-setting="startOnBoot">
            <${SwitchLine}
                label="Start Computer automatically when Nadi starts"
                on=${form.value("startOnBoot") === true}
                onChange=${(value) => form.set("startOnBoot", value)}
                disabled=${saved === null || form.saving}
            />
            <${FieldError} form=${form} name="startOnBoot" />
            ${error && html`<p class="error" role="alert">${error} Reopen Computer settings to retry.</p>`}
        </div>
        ${children}
        <${SaveBar} form=${form} />
    `;
}

export function ComputerPage({ children }) {
    const [view, setView] = useComputerStatus();
    const [error, setError] = useState("");
    const [sending, setSending] = useState(false);

    async function changeMaintenance(action, body = {}) {
        setSending(true);
        setError("");

        try {
            const next =
                action === "cancel"
                    ? await api("computer/waiting", undefined, { method: "DELETE" })
                    : await api(`computer/${action}`, body);

            setView((previous) => ({
                ...previous,
                waiting: undefined,
                outcome: undefined,
                ...next,
            }));
        } catch (failure) {
            setError(failure.message);
        } finally {
            setSending(false);
        }
    }

    const working = sending || Boolean(view?.operation);

    return html`<${ComputerStartup}>
        <div class="settings-rows">
            <${MaintenanceRow}
                view=${view}
                working=${working}
                error=${error}
                change=${changeMaintenance}
            />
            <${ComputerPackages}
                saved=${view?.packageDraft}
                packages=${view?.packages}
                working=${working}
                save=${(packageDraft) => setView((previous) => ({ ...previous, packageDraft }))}
                rebuild=${(revision) => changeMaintenance("rebuild", { revision })}
            />
            <${InstalledTools} checking=${!view} key=${`${view?.state}:${view?.containerId}`} />
            <${ComputerFolders}
                folders=${view?.folders}
                working=${working}
                onSave=${(saved) =>
                    setView((previous) => {
                        const folders = previous?.folders ?? view.folders;
                        const pending =
                            folders.pending ||
                            JSON.stringify(folders.binds) !== JSON.stringify(saved.binds);

                        return { ...previous, folders: { ...folders, ...saved, pending } };
                    })}
            />
        </div>
        ${children}
    </${ComputerStartup}>`;
}
