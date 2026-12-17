import { mainBot } from "../../extensions/nadi.js";
import { api, insertIntoComposer, navigate } from "../../sessions/stream/store.js";
import { InfoTip } from "../../shell/controls.js";
import { html, Icon } from "../../shell/ui.js";
import { Section } from "../automation-page.js";
import { isOver } from "./head.js";
import { RoutineDestination } from "./model-field.js";

export function ProgramSettings({ row, draft, saved, setDraft, saving, children }) {
    const { path, revision } = row.program;

    const edit = () => {
        navigate(mainBot()?.id ?? row.sessionId);
        insertIntoComposer(
            `Edit routine “${row.title}” (session ${row.sessionId}, schedule ${row.scheduleId}, revision ${revision}) with routine set_program: `,
        );
    };

    return html`<div class="routine-page-col"><${Section} label=${`Program · revision ${revision}`}>
        <span>${row.text.replace(/^\[routine program\] /, "")}</span>
        <span class="muted small">Can skip, post a report or wake ${row.botName}.</span>
        <span class="mono muted small">${path}</span>
        <div><button class="button small" type="button" onClick=${edit}>
            <${Icon} name="chat" size=${14} /> Edit in chat
        </button></div>
    <//>
        <${RoutineDestination}
            state=${draft}
            set=${(field) => (value) => setDraft((current) => ({ ...current, [field]: value }))}
            target=${{ row, saved }}
            saving=${saving || row.program.pending || isOver(row)}
        />
        ${children}
    </div>`;
}

const outcome = { skip: "Would skip", report: "Would report", wake: "Would wake the bot" };

export function ProgramTest({ row, preview }) {
    const { fields, revision, hook } = row.program;
    const [data, update] = preview;
    const path = `c/${row.sessionId}/schedules/${encodeURIComponent(row.scheduleId)}/test`;
    const key = path + revision;
    const { values = {}, busy, error, result } = data.key === key ? data : {};
    const set = (change) => update({ key, values, ...change });

    const test = async () => {
        const fixtures = fields.map((_, i) => values[i] ?? "");

        set({ busy: true });

        try {
            const payload = values[fields.length];

            set({ result: await api(path, { revision, fixtures, payload }) });
        } catch (err) {
            set({ error: err.message ?? "Test failed." });
        }
    };

    const help = html`<${InfoTip} label="About testing">Uses the current state. No messages are sent and no responses are saved.<//>`;

    if (!fields) {
        return html`<span class="error" role="alert">Read scope unavailable. Review in chat.</span>`;
    }

    const labels = hook ? [...fields, "Webhook payload"] : fields;

    return html`<div data-program-test>
        <${Section} label="Simulated responses" extra=${help}>
            ${labels.map(
                (label, i) => html`<label class="field" key=${i}>
                <span class="label mono">${label}</span>
                <textarea
                    rows="2"
                    disabled=${busy}
                    value=${values[i] ?? ""}
                    onInput=${(e) => set({ values: { ...values, [i]: e.currentTarget.value } })}
                />
            </label>`,
            )}
            <div class="routine-page-row">
                <button class="button small" type="button" data-test onClick=${test} disabled=${busy}>
                    ${busy ? "Testing…" : "Test"}
                </button>
                <span class="muted small">No live calls or changes</span>
            </div>
            ${error && html`<span class="error" role="alert">${error}</span>`}
            ${
                result &&
                html`<div class="routine-run-copy" role="status">
                <strong>${outcome[result.kind]}</strong>
                <span>${result.reason}</span>
                ${result.classified && html`<span class="small muted">Simulated classification</span>`}
                ${result.actions?.length > 0 && html`<span>Planned: ${result.actions.join(", ")}</span>`}
                ${result.text && html`<span>${result.text}</span>`}
            </div>`
            }
        <//>
    </div>`;
}
