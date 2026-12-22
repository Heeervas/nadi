// Edit bot → Proactivity: Off · Low · Medium · High and optional Proactivity model/thinking/speed, saved with the sheet.
// Stored as `proactivity: { pulse, trust, model?, thinking?, speed? }`: no `pulse` is Off (`botProactivityLevel`).
import { useRef, useState } from "preact/hooks";
import { adjustedThinking, modelKey } from "../../models/model-picker.js";
import { api, store } from "../../sessions/stream/store.js";
import { html, Icon } from "../../shell/ui.js";
import { formatUsd, useSharedVitals } from "../../triggers/vitals-pane.js";
import {
    BotModelPickerModal,
    ModelPickerControls,
    ModelPickerTrigger,
    pickerCapabilities,
} from "./bot-model.js";

/** A three-bar meter on the 24 px grid: a raised bar per step, a dot on the baseline for each step not reached. */
const BARS = [
    "M5 19v-6M12 19h.01M19 19h.01",
    "M5 19v-6M12 19v-10M19 19h.01",
    "M5 19v-6M12 19v-10M19 19V5",
];

export const LEVELS = [
    [
        "off",
        "Off",
        { name: "dropCircle" },
        "No background pulses. Chats and routines work as usual.",
    ],
    [
        "low",
        "Low",
        { path: BARS[0] },
        "A pulse or two a day. Findings wait in Radar and the Daily summary.",
    ],
    [
        "medium",
        "Medium",
        { path: BARS[1] },
        "A few pulses a day. Prepares drafts and proposals within your Noise filter.",
    ],
    [
        "high",
        "High",
        { path: BARS[2] },
        "Frequent pulses. Prepares deliverables and proposes routines; never sends anything unasked.",
    ],
];
const TRUST = { low: "cautious", medium: "balanced", high: "autonomous" };

/** What Edit bot shows for a stored `proactivity`: Off unless `pulse` is on, whatever trust is stored. */
export const shown = (p) => ({
    level:
        p?.pulse === true
            ? (Object.keys(TRUST).find((k) => TRUST[k] === (p.trust ?? "balanced")) ?? "medium")
            : "off",
    proactivityModel: p?.model ?? null,
    proactivityThinking: p?.thinking ?? null,
    proactivitySpeed: p?.speed ?? null,
});

/** What the route stores for the edited fields: a level becomes `pulse` and `trust`; `proactivity*` maps to nested keys. */
export function patchOf(edits) {
    const { level, proactivityModel, proactivityThinking, proactivitySpeed } = edits;

    return {
        ...(level === undefined
            ? {}
            : level === "off"
              ? { pulse: false }
              : { pulse: true, trust: TRUST[level] }),
        ...(proactivityModel === undefined ? {} : { model: proactivityModel }),
        ...(proactivityThinking === undefined ? {} : { thinking: proactivityThinking }),
        ...(proactivitySpeed === undefined ? {} : { speed: proactivitySpeed }),
    };
}

/** The sheet's Proactivity draft: `job()` is its save step while `dirty`. */
export function useBotProactivity(id, bot) {
    const [edits, setEdits] = useState({});
    const saved = shown(bot?.proactivity);
    const value = { ...saved, ...edits };
    const dirty =
        value.level !== saved.level ||
        value.proactivityModel !== saved.proactivityModel ||
        value.proactivityThinking !== saved.proactivityThinking ||
        value.proactivitySpeed !== saved.proactivitySpeed;
    const set = (patch) =>
        setEdits((prev) => {
            const next = { ...prev, ...patch };

            for (const key of Object.keys(patch)) {
                if (next[key] === saved[key]) {
                    delete next[key];
                }
            }

            return next;
        });
    const job = () => ({
        label: "Proactivity",
        run: () => api(`bots/${id}/proactivity`, patchOf(edits)),
        onSaved: () => setEdits({}),
        fieldForError: () => ({ label: "Proactivity", selector: ".bot-proactivity" }),
    });

    return { value, set, dirty, job, reset: () => setEdits({}) };
}

function usePulseAverage(bot, owner, compact) {
    const { bots } = useSharedVitals(owner && !compact && Boolean(bot?.id));
    const vital = bots?.find((entry) => entry.botId === bot?.id);

    return formatUsd(vital?.cost?.avg);
}

/** `compact`: the levels alone, for several bots at once (no `bot`; an undefined level picks none). */
export function BotProactivity({
    bot,
    owner,
    botModel,
    value,
    onChange,
    compact = false,
    disabled = false,
}) {
    const average = usePulseAverage(bot, owner, compact);

    if (!owner || (!bot && !compact)) {
        return null;
    }

    const levels = html`<div class="segmented proactivity-levels" role="group" aria-label="Proactivity">
        ${LEVELS.map(
            ([key, label, icon]) => html`<button
                type="button"
                class=${value.level === key ? "on" : ""}
                aria-pressed=${value.level === key}
                aria-label=${compact ? label : undefined}
                disabled=${disabled}
                onClick=${() => onChange({ level: key })}
            >
                <${Icon} ...${icon} size=${14} />
                ${compact ? html`<span class="proactivity-word">${label}</span>` : label}
            </button>`,
        )}
    </div>`;

    if (compact) {
        return levels;
    }

    return html`<div class="field bot-proactivity">
        <div class="label icon-title"><${Icon} name="pulse" size=${14} /> Proactivity</div>
        ${levels}
        <div class="small muted">${LEVELS.find(([key]) => key === value.level)?.[3]}</div>
        ${
            average &&
            html`<div class="small muted" data-part="bot-proactivity-cost">≈ ${average} per pulse</div>`
        }
        <${BotProactivityModel} bot=${bot} botModel=${botModel} value=${value} onChange=${onChange} disabled=${disabled} />
    </div>`;
}

/** Effective model a bot's Proactivity pulses will run on: available override/global, else the bot's own model. */
export function effectiveProactivityModel(models, { proactivityModel, globalModel, botModel }) {
    const spec = proactivityModel ?? globalModel;
    const found = spec ? models.find((item) => modelKey(item) === spec) : undefined;

    return found && !found.signIn ? found : botModel;
}

function resolveProactivityModel(models, botModel, value) {
    const server = store.state.server ?? {};
    const globalSpec = server.proactivityModel || null;
    const globalSpeed = server.proactivitySpeed ?? "normal";
    const current = value.proactivityModel ?? null;
    const thinkingVal = value.proactivityThinking ?? null;
    const speedVal = value.proactivitySpeed ?? null;
    const effective = effectiveProactivityModel(models, {
        proactivityModel: current,
        globalModel: globalSpec,
        botModel,
    });
    const caps = pickerCapabilities({
        model: effective,
        thinking: thinkingVal,
        speed: speedVal,
        inheritedSpeed: globalSpeed,
    });
    const shownThinking =
        thinkingVal ?? (effective?.reasoning ? server.proactivityThinking || null : null);

    return { globalSpec, globalSpeed, current, thinkingVal, speedVal, caps, shownThinking };
}

function BotProactivityModel({ bot, botModel, value, onChange, disabled }) {
    const [pickerOpen, setPickerOpen] = useState(false);
    const triggerRef = useRef(null);
    const models = store.state.models ?? [];
    const info = resolveProactivityModel(models, botModel, value);

    const onPick = (proactivityModel) => {
        if (proactivityModel === null) {
            onChange({ proactivityModel: null });

            return;
        }

        const next = models.find((item) => modelKey(item) === proactivityModel);
        const proactivityThinking =
            info.thinkingVal && next
                ? adjustedThinking(next.levels, info.thinkingVal)
                : info.thinkingVal;

        onChange({ proactivityModel, proactivityThinking });
    };

    return html`<div class="field bot-proactivity-model">
            <span class="label">Proactivity model</span>
            <${ModelPickerTrigger}
                models=${models}
                value=${info.current}
                defaultLabel="Use global Proactivity model"
                defaultHint=${info.globalSpec ?? "bot’s model"}
                thinking=${info.shownThinking}
                effectiveSpeed=${info.caps.effectiveSpeed}
                label="Proactivity model"
                disabled=${disabled}
                triggerRef=${triggerRef}
                onOpen=${() => setPickerOpen(true)}
            />
        </div>
        ${
            pickerOpen &&
            html`<${BotModelPickerModal}
                models=${models}
                current=${info.current}
                allowDefault=${true}
                defaultLabel="Use global Proactivity model"
                subtitle="Proactivity model"
                returnFocusTo=${triggerRef}
                onPick=${onPick}
                onClose=${() => setPickerOpen(false)}
                controls=${html`<${ModelPickerControls}
                    speedId=${`proactivity-${bot.id}`}
                    speed=${{
                        value: info.speedVal,
                        inherited: info.globalSpeed,
                        supported: info.caps.fastSupported,
                        resetDisabled: disabled || info.speedVal === null,
                        onChange: (proactivitySpeed) => onChange({ proactivitySpeed }),
                        onReset: () => onChange({ proactivitySpeed: null }),
                    }}
                    thinking=${{
                        reasoning: info.caps.reasoning,
                        levels: info.caps.levels,
                        value: info.thinkingVal,
                        supported: info.caps.supported,
                        disabled,
                        allowDefault: true,
                        onChange: (proactivityThinking) => onChange({ proactivityThinking }),
                        onReset: () => onChange({ proactivityThinking: null }),
                    }}
                />`}
            />`
        }`;
}
