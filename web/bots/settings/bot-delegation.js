import { Face, faceOf } from "../../faces/face.js";
import { BotChip } from "../bot-chip.js";
import { html } from "../../shell/ui.js";
import { botsById } from "./group-sheets.js";

const MODES = ["Nobody", "Selected", "All"];

function selection(recipients) {
    if (recipients === "all") {
        return { mode: "All", names: [] };
    }

    return { mode: recipients.length ? "Selected" : "Nobody", names: recipients };
}

export function delegationWrite(draft, view) {
    if (draft === null || view === undefined) {
        return null;
    }

    let delegates = [];

    if (draft.mode === "All") {
        delegates = "all";
    } else if (draft.mode === "Selected") {
        delegates = draft.names;
    }

    const saved = view.recipients;
    const sameList =
        Array.isArray(delegates) &&
        Array.isArray(saved) &&
        delegates.length === saved.length &&
        delegates.every((name) => saved.includes(name));

    return saved === delegates || sameList ? null : { delegates, revision: draft.revision };
}

function BotFace({ bot, size }) {
    return html`<${Face} ...${faceOf(bot)} size=${size} />`;
}

/**
 * Recipients as chips. For several senders (no `sender`), `partial` names only some of them have, and `onToggle`
 * sets one recipient on or off for all of them.
 */
export function RecipientChips({ bots, sender, names, partial = [], onPick, onToggle, disabled }) {
    const targets = new Map(
        [...bots.values()]
            .filter((bot) => !bot.main && bot.id !== sender?.id)
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((bot) => [bot.name.toLowerCase(), bot]),
    );
    const choices = new Set([...targets.keys(), ...names, ...partial]);

    return html`<div class="chips bot-recipient-chips">
        ${[...choices].map((name) => {
            const bot = targets.get(name);
            const toggle = (on) =>
                onToggle
                    ? onToggle(name, on)
                    : onPick(on ? [...names, name] : names.filter((old) => old !== name));

            return html`<${BotChip}
                key=${name}
                bot=${bot}
                label=${name}
                on=${names.includes(name)}
                partial=${partial.includes(name)}
                onToggle=${toggle}
                disabled=${disabled}
            />`;
        })}
    </div>`;
}

export function BotDelegationTab({ bot, view, draft, onChange, error }) {
    if (view === undefined) {
        return error ? html`<div class="error" role="alert">${error}</div>` : null;
    }

    const current = draft ?? { ...selection(view.recipients), revision: view.revision };
    const bots = botsById();
    const senders = view.incoming.map((id) => bots.get(id)).filter(Boolean);

    return html`<div class="bot-delegation">
        <div class="field">
            <div class="label" id="bot-recipient-label">Can delegate to</div>
            <div class="segmented" role="group" aria-labelledby="bot-recipient-label">
                ${MODES.map(
                    (mode) => html`<button
                    key=${mode}
                    type="button"
                    class=${current.mode === mode ? "on" : ""}
                    aria-pressed=${current.mode === mode}
                    disabled=${!view.editable}
                    onClick=${() => onChange({ ...current, mode })}
                >${mode}</button>`,
                )}
            </div>
            ${
                current.mode === "Selected" &&
                html`<${RecipientChips}
                bots=${bots}
                sender=${bot}
                names=${current.names}
                onPick=${(names) => onChange({ ...current, names })}
                disabled=${!view.editable}
            />`
            }
        </div>
        <div class="field">
            <div class="label">Can delegate here</div>
            ${
                senders.length === 0
                    ? html`<div class="muted small">Nobody</div>`
                    : html`<ul class="bot-delegation-senders">
                ${senders.map(
                    (sender) => html`<li key=${sender.id}>
                    <${BotFace} bot=${sender} size=${32} />
                    <span>${sender.name}</span>
                </li>`,
                )}
            </ul>`
            }
        </div>
    </div>`;
}
