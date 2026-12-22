// Bot model picker modal and model/thinking effort controls for BotSheet and group models.
import { useRef, useState } from "preact/hooks";
import {
    adjustedThinking,
    modelKey,
    ModelPickerList,
    ModelScopeToggle,
    THINKING_ORDER,
    useModelPicker,
} from "../../models/model-picker.js";
import { ModelSelectionControls } from "../../models/model.js";
import { store } from "../../sessions/stream/store.js";
import { InfoTip, SubSheet } from "../../shell/controls.js";
import { html, Icon } from "../../shell/ui.js";

export { modelKey };

function TriggerMeta({ thinking, effectiveSpeed }) {
    const fast = effectiveSpeed === "fast";

    return (
        (thinking || fast) &&
        html`<span class="bot-model-trigger-meta">
            ${thinking && html`<span class="model-level mono">${thinking}</span>`}
            ${
                fast &&
                html`<span class="model-fast-badge" aria-hidden="true">
                    <${Icon} name="bolt" size=${12} /><span class="model-fast-label">Fast</span>
                </span>`
            }
        </span>`
    );
}

/** Full-width model picker trigger button matching `.field select` (design.md). */
export function ModelPickerTrigger({
    models,
    value,
    defaultLabel = "Use default model",
    defaultHint = null,
    thinking = null,
    effectiveSpeed = "normal",
    label = "Model",
    setting,
    disabled = false,
    triggerRef,
    onOpen,
}) {
    const selected =
        typeof value === "string" && value !== ""
            ? models.find((item) => modelKey(item) === value)
            : null;

    return html`<button
        type="button"
        class="bot-model-trigger"
        aria-label=${label}
        data-setting=${setting}
        disabled=${disabled}
        ref=${triggerRef}
        onClick=${onOpen}
    >
        ${
            value === false
                ? html`<span class="bot-model-trigger-text muted">Mixed</span>`
                : value === null || value === ""
                  ? html`<span class="bot-model-trigger-text">
                        <span class="bot-model-trigger-name muted">${defaultLabel}</span>
                        ${
                            defaultHint &&
                            html`<span class="bot-model-trigger-id mono">${defaultHint}</span>`
                        }
                    </span>`
                  : selected
                    ? html`<span class="bot-model-trigger-text">
                          <span class="bot-model-trigger-name">${selected.name}</span>
                          <span class="bot-model-trigger-id mono">${value}</span>
                      </span>`
                    : html`<span class="bot-model-trigger-text mono">
                          ${value} (unavailable)
                      </span>`
        }
        <${TriggerMeta} thinking=${thinking} effectiveSpeed=${effectiveSpeed} />
        <${Icon} name="chevron" size=${14} />
    </button>`;
}

/** `current` false: the bots it is for run different models, so no row (not even the default) is ticked. */
export function BotModelPickerModal({
    models,
    current,
    allowDefault = true,
    defaultLabel = "Use default model",
    returnFocusTo,
    onPick,
    onClose,
    subtitle,
    controls,
}) {
    const picker = useModelPicker({
        models,
        currentKey: current || null,
        allowDefault,
        defaultLabel,
        sortByCurrent: Boolean(controls),
        skipSignIn: true,
        initialShowAll: "missing-current",
    });
    const searchRef = useRef(null);
    const listRef = useRef(null);

    const select = async (key) => {
        if ((await onPick(key)) !== false) {
            onClose();
        }
    };

    const onKeyDown = (event) =>
        picker.handleKeyDown(event, {
            allowedTarget: () => !controls || event.key !== "Tab",
            onSelect: (row) => select(row.kind === "default" ? null : row.key),
            listEl: listRef.current,
            allowButtonEnter: event.target === searchRef.current,
        });

    return html`<${SubSheet}
        title="Model"
        subtitle=${subtitle}
        sheetClass="bot-model-subsheet"
        headActions=${
            picker.scopedModels.length > 0 &&
            html`<${ModelScopeToggle}
            scopeName=${picker.scopeName}
            showAll=${picker.showAll}
            onChange=${(nextAll) => picker.setShowAll(nextAll, listRef.current)}
        />`
        }
        focusRef=${searchRef}
        returnFocusTo=${returnFocusTo}
        onClose=${onClose}
    >
        <div class="bot-model-picker" onKeyDown=${onKeyDown}>
            <label class="search">
                <${Icon} name="search" size=${15} />
                <input
                    ref=${searchRef}
                    type="search"
                    aria-label="Filter models"
                    placeholder="Search models…"
                    value=${picker.query}
                    onInput=${(event) => picker.setQuery(event.currentTarget.value)}
                />
            </label>
            ${
                picker.missingCurrent &&
                html`<div class="bot-model-unavailable warn small" role="status">
                    ${current} (unavailable)
                </div>`
            }
            <${ModelPickerList}
                modelsCount=${models.length}
                shown=${picker.shown}
                showDefault=${picker.showDefault}
                defaultLabel=${defaultLabel}
                query=${picker.query}
                currentKey=${current}
                activeKey=${picker.activeKey}
                variant="sheet" subFormat="key" disableSignIn=${true}
                listRef=${listRef} keyedRef=${picker.keyed} tabIndex=${0}
                onPickDefault=${() => select(null)}
                onPickModel=${(_item, key) => select(key)}
            />
        </div>
        ${controls}
    <//>`;
}

function modelDisableReason({ bot, source, modelView }) {
    if (source === "nadi") {
        return "Model and thinking defaults can only be edited when settings save to an agent file.";
    }

    if (modelView?.fileReadOnly) {
        return "This bot's agent file is read-only here.";
    }

    if (bot.file === undefined || modelView?.notFound) {
        return "This bot has no agent file for model defaults.";
    }

    if (modelView?.error) {
        return modelView.error;
    }

    if (!modelView?.file) {
        return "Agent file model settings are unavailable.";
    }

    return "";
}

function ProfileControls({
    bot,
    draft,
    validation,
    canEdit,
    disabled,
    speed,
    setSpeed,
    onChange,
    onOpen,
}) {
    const { effective, levels, supported } = validation;
    const allowed = !bot.main && (canEdit || bot.file === undefined);
    const inherited = store.state.server?.defaultModel?.speed ?? "normal";
    const agent = {
        speed: speed ?? inherited,
        fastSupported: effective?.fastSupported && !effective.signIn,
    };
    const thinking = {
        reasoning: true,
        compact: false,
        value: draft.thinking,
        levels,
        supported,
        disabled: disabled || !canEdit,
        allowDefault: true,
        onChange: (thinking) => onChange({ ...draft, thinking }),
        onReset: () => onChange({ ...draft, thinking: null }),
        onOpenModelPicker: onOpen,
    };

    return html`<fieldset class="field bot-thinking-field" disabled=${disabled}>
        <span class="label">Thinking</span>
        <${ModelSelectionControls}
            agent=${agent}
            speedId=${bot.id}
            speedAllowed=${allowed}
            configure=${(change) => setSpeed(change.speed)}
            thinking=${thinking}
        />
        ${
            allowed &&
            html`<${DefaultSpeedLine}
                speed=${speed}
                disabled=${speed === null}
                onReset=${() => setSpeed(null)}
            />`
        }
    </fieldset>`;
}

const confirmedFast = (model) => Boolean(model && model.fastSupported && !model.signIn);
const modelLevels = (model, inherited) => (inherited ? THINKING_ORDER : (model?.levels ?? []));

/** Capability snapshot for a model picker trigger and its Thinking/Fast controls. */
export function pickerCapabilities(opts) {
    const inherited = Boolean(opts.inherited);
    const levels = modelLevels(opts.model, inherited);
    const allowSpeed = opts.allowSpeed !== false;
    const confirmed = allowSpeed && confirmedFast(opts.model);
    const speed = opts.speed === null ? (opts.inheritedSpeed ?? "normal") : opts.speed;

    return {
        levels,
        reasoning:
            opts.allowThinking !== false &&
            (inherited || Boolean(opts.model?.reasoning) || Boolean(opts.thinking)),
        supported: !opts.thinking || levels.includes(opts.thinking),
        fastSupported: allowSpeed && (inherited || confirmed),
        effectiveSpeed: confirmed && speed === "fast" ? "fast" : "normal",
    };
}

/** Thinking + optional Fast/Normal controls for a `BotModelPickerModal` (Task models, Edit bot, Bulk More). */
export function ModelPickerControls({ speedId, speed, thinking, note = null }) {
    const speedVal = speed?.value;
    const agentSpeed =
        speedVal === undefined ? "normal" : (speedVal ?? speed.inherited ?? "normal");

    return html`<${ModelSelectionControls}
            agent=${{ speed: agentSpeed, fastSupported: Boolean(speed?.supported) }}
            speedId=${speedId}
            speedAllowed=${Boolean(speed)}
            configure=${({ speed: next }) => (speed.onChange(next), true)}
            thinking=${thinking}
        />
        ${
            speed &&
            html`<${DefaultSpeedLine}
                speed=${speedVal}
                inheritedSpeed=${speed.inherited ?? "normal"}
                label=${speed.label ?? "Proactivity speed"}
                defaultLabel=${speed.defaultLabel ?? "Global speed"}
                resetLabel=${speed.resetLabel ?? "Use global speed"}
                disabled=${speed.resetDisabled}
                onReset=${speed.onReset}
            />`
        }
        ${note && html`<p class="muted small">${note}</p>`}`;
}

/** The speed a picker uses and its reset link; `speed` undefined is several bots that differ. */
export function DefaultSpeedLine({
    speed,
    disabled,
    onReset,
    inheritedSpeed = store.state.server?.defaultModel?.speed ?? "normal",
    label = "New chat speed",
    defaultLabel = "Default speed",
    resetLabel = "Use default speed",
}) {
    let words = (speed ?? inheritedSpeed) === "fast" ? "Fast" : "Normal";

    if (speed === undefined) {
        words = "Mixed";
    }

    return html`<div class="label-info">
        <span class="muted small">
            ${speed === null ? defaultLabel : label}: ${words}
        </span>
        <button
            class="text-action"
            type="button"
            disabled=${disabled}
            onClick=${onReset}
        >${resetLabel}</button>
    </div>`;
}

function pickProfileModel(model, draft, view, models) {
    const key = model ?? modelKey(view?.file?.inheritedModel);
    const next = models.find((row) => modelKey(row) === key);
    const thinking =
        draft.thinking === null || !next
            ? draft.thinking
            : adjustedThinking(next.levels, draft.thinking);

    return { model, thinking };
}

export function BotBasicsModel({
    bot,
    source,
    modelView,
    draft,
    validation,
    speed,
    setSpeed,
    canEdit,
    note,
    disabled,
    onChange,
}) {
    const { models } = store.state;
    const [pickerOpen, setPickerOpen] = useState(false);
    const triggerRef = useRef(null);
    const originalPick = modelView?.source
        ? `Original session uses ${modelView.model ? `${modelKey(modelView.model)} · ${modelView.thinkingLevel ?? "off"}` : "no model picked"}.`
        : "";
    const reason = canEdit ? "" : modelDisableReason({ bot, source, modelView });
    const selectDisabled = disabled || !canEdit;

    return html`<div class="field" data-part="bot-model">
        <div class="label label-info">
            <span>Model and thinking</span>
            <${InfoTip} label="Model and thinking">
                ${originalPick ? `${originalPick} ` : ""}${
                    reason || "Applies to new chats. Use /reload to update an open chat."
                }
            <//>
            ${note}
        </div>
        <div class="bot-model-fields">
            <div class="field">
                <span class="label">Model</span>
                <${ModelPickerTrigger}
                    models=${models}
                    value=${draft.model}
                    label="Model"
                    disabled=${selectDisabled}
                    triggerRef=${triggerRef}
                    onOpen=${() => setPickerOpen(true)}
                />
            </div>
            <${ProfileControls}
                ...${{ bot, draft, validation, canEdit, disabled, speed, setSpeed, onChange }}
                onOpen=${() => setPickerOpen(true)}
            />
        </div>
        ${
            canEdit &&
            (!validation.available || !validation.supported) &&
            html`<p class="warn small">
                ${
                    !validation.available
                        ? "The chosen model is unavailable or not signed in."
                        : "The chosen thinking level is not supported by this model."
                }
            </p>`
        }
        ${
            pickerOpen &&
            html`<${BotModelPickerModal}
                models=${models}
                current=${draft.model}
                returnFocusTo=${triggerRef}
                onPick=${(model) => onChange(pickProfileModel(model, draft, modelView, models))}
                onClose=${() => setPickerOpen(false)}
            />`
        }
    </div>`;
}
