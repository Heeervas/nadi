// Shared searchable single-model picker helpers and list UI (used by model popover, bot settings, and message resend).
import { useEffect, useRef, useState } from "preact/hooks";
import { composing, formatTokens, html, Icon, modelLabel, shortModelName } from "../shell/ui.js";

/** Models past this many get a search box in the popover picker. */
export const MODEL_SEARCH_AT = 8;

/** Stable `provider/id` key for a catalog model or `{ provider, modelId }` reference. */
export const modelKey = (model) =>
    model ? `${model.provider}/${model.id ?? model.modelId}` : null;

/** Whether every whitespace-separated word in `query` appears in `haystack` (case-insensitive). */
export function matchesWords(haystack, query) {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);

    return words.every((word) => haystack.includes(word));
}

/** Whether a model matches a search query: each word in `provider/id` or display name. */
export function matchesModel(model, query) {
    return matchesWords(`${model.provider}/${model.id} ${model.name}`.toLowerCase(), query);
}

/** Scoped subset (`enabledModels` when present, else each provider's `recent` models), keeping `currentKey`. */
export function modelScopeInfo(models, currentKey) {
    const scopeName = models.some((model) => model.scoped) ? "scoped" : "recent";
    const scopedModels = models.some((model) => model[scopeName])
        ? models.filter(
              (model) =>
                  model[scopeName] || (currentKey !== null && modelKey(model) === currentKey),
          )
        : [];

    return { scopeName, scopedModels };
}

/** Sort models so the current model leads, followed by the rest of its provider, preserving order within ties. */
export function sortModels(models, currentKey, currentProvider) {
    if (!currentKey && !currentProvider) {
        return models;
    }

    return [...models].sort(
        (a, b) =>
            Number(modelKey(b) === currentKey) - Number(modelKey(a) === currentKey) ||
            Number(b.provider === currentProvider) - Number(a.provider === currentProvider),
    );
}

/** `[scoped | all]` or `[recent | all]` toggle pill for model pickers. */
export function ModelScopeToggle({ scopeName, showAll, onChange, tabHint = false }) {
    return html`<span
        class="model-scope"
        role="group"
        aria-label="Model scope"
        title=${`${tabHint ? "Tab switches" : "Switch"} between ${scopeName} and all models`}
    >
        <span aria-hidden="true">[</span>
        <button
            type="button"
            class=${!showAll ? "on" : ""}
            aria-pressed=${!showAll ? "true" : "false"}
            title=${scopeName === "scoped" ? "Models from Pi’s enabledModels setting" : "Each provider’s current models"}
            onClick=${() => onChange(false)}
        >
            ${scopeName}
        </button>
        <span aria-hidden="true">|</span>
        <button
            type="button"
            class=${showAll ? "on" : ""}
            aria-pressed=${showAll ? "true" : "false"}
            title="All models with a configured sign-in"
            onClick=${() => onChange(true)}
        >
            all
        </button>
        <span aria-hidden="true">]</span>
    </span>`;
}

const defaultText = (label) => label || "Use default model";
const matchesDefault = (query, label) =>
    query === "" || matchesWords(defaultText(label).toLowerCase(), query);

const emptyPickerNote = (modelsCount, shownCount, showDefault, query, emptyNoModels) => {
    if (modelsCount === 0) {
        return emptyNoModels;
    }

    return shownCount === 0 && !showDefault ? `No model matches “${query.trim()}”.` : null;
};

/**
 * Shared filter, scope, sort, and keyboard-cursor state for single-model pickers.
 */
export function useModelPicker({
    models,
    currentKey = null,
    currentProvider = null,
    excludeKey = null,
    initialQuery = "",
    allowDefault = false,
    defaultLabel,
    sortByCurrent = false,
    skipSignIn = false,
    initialShowAll = "auto",
}) {
    const [query, setQuery] = useState(initialQuery);
    const baseModels =
        excludeKey === null ? models : models.filter((model) => modelKey(model) !== excludeKey);
    const { scopeName, scopedModels } = modelScopeInfo(baseModels, currentKey);
    const [showAll, setShowAll] = useState(() => {
        if (initialShowAll === "missing-current") {
            return (
                scopedModels.length === 0 ||
                (currentKey !== null &&
                    !scopedModels.some((model) => modelKey(model) === currentKey))
            );
        }

        return (
            initialQuery.trim() !== "" &&
            !scopedModels.some((model) => matchesModel(model, initialQuery))
        );
    });
    const choices = showAll || scopedModels.length === 0 ? baseModels : scopedModels;
    const showDefault = allowDefault && matchesDefault(query.trim(), defaultLabel);
    const filtered = choices.filter((model) => matchesModel(model, query));
    const shown = sortByCurrent ? sortModels(filtered, currentKey, currentProvider) : filtered;
    const missingCurrent =
        currentKey !== null && !baseModels.some((item) => modelKey(item) === currentKey);
    const selectable = [
        ...(showDefault ? [{ kind: "default", key: "__default__", model: null }] : []),
        ...shown
            .filter((item) => !skipSignIn || !item.signIn)
            .map((item) => ({ kind: "model", key: modelKey(item), model: item })),
    ];
    const [cursor, setCursor] = useState(() => {
        if (!allowDefault) {
            return 0;
        }

        const at = selectable.findIndex((row) => row.key === (currentKey ?? "__default__"));

        return at >= 0 ? at : 0;
    });
    const keyed = useRef(false);
    const active = Math.max(0, Math.min(cursor, selectable.length - 1));
    const activeKey = selectable[active]?.key ?? null;

    const resetQuery = (next) => {
        setQuery(next);
        setCursor(0);
    };

    const toggleScope = (nextAll, listEl = null) => {
        setShowAll((was) => (typeof nextAll === "boolean" ? nextAll : !was));
        setCursor(0);
        listEl?.scrollTo?.({ top: 0 });
    };

    const handleKeyDown = (
        event,
        { allowedTarget, onSelect, listEl, allowButtonEnter = false },
    ) => {
        if (composing(event) || !allowedTarget(event.target)) {
            return;
        }

        if (
            event.key === "Tab" &&
            scopedModels.length > 0 &&
            !(event.shiftKey || event.altKey || event.ctrlKey || event.metaKey)
        ) {
            event.preventDefault();
            toggleScope(undefined, listEl);

            return;
        }

        if (selectable.length === 0) {
            return;
        }

        const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;

        if (step !== 0) {
            event.preventDefault();
            keyed.current = true;
            setCursor((active + step + selectable.length) % selectable.length);
        } else if (event.key === "Enter") {
            if (!allowButtonEnter && event.target?.tagName === "BUTTON") {
                return;
            }

            if (selectable[active]) {
                event.preventDefault();
                onSelect(selectable[active]);
            }
        }
    };

    return {
        query,
        setQuery: resetQuery,
        scopeName,
        scopedModels,
        showAll,
        setShowAll: toggleScope,
        shown,
        showDefault,
        missingCurrent,
        selectable,
        active,
        activeKey,
        setCursor,
        keyed,
        handleKeyDown,
    };
}

/**
 * Shared accessible model listbox supporting both popover (`pop-menu-row`) and sheet (`list-item`) styles.
 */
export function ModelPickerList({
    modelsCount,
    shown,
    showDefault = false,
    defaultLabel,
    query = "",
    currentKey = null,
    activeKey = null,
    isDefault = () => false,
    variant = "popover",
    subFormat = "provider",
    disableSignIn = false,
    emptyNoModels = "No models are available.",
    listRef,
    keyedRef,
    tabIndex,
    onHoverKey,
    onPickModel,
    onPickDefault,
}) {
    const isSheet = variant === "sheet";
    const listClass = isSheet ? "sheet-list bot-model-picker-list" : "pop-menu-list";
    const activeSelector = isSheet ? ".list-item.focused" : ".pop-menu-row.on";
    const emptyNote = emptyPickerNote(modelsCount, shown.length, showDefault, query, emptyNoModels);

    useEffect(() => {
        if (!keyedRef?.current) {
            return;
        }

        keyedRef.current = false;
        listRef?.current?.querySelector(activeSelector)?.scrollIntoView({ block: "nearest" });
    }, [activeKey]);

    const subText = (model, key) => {
        const base = subFormat === "key" ? key : model.provider;
        const defaultTag = subFormat === "provider" && isDefault(model) ? " · default" : "";
        const signInTag = model.signIn ? " · needs sign-in" : "";

        return `${base}${defaultTag}${signInTag}`;
    };

    return html`<div
        class=${listClass}
        ref=${listRef}
        role="listbox"
        aria-label="Models"
        tabindex=${tabIndex}
    >
        ${
            showDefault &&
            html`<button
                type="button"
                role="option"
                aria-selected=${currentKey === null ? "true" : "false"}
                class=${
                    isSheet
                        ? `list-item ${currentKey === null ? "active" : ""} ${activeKey === "__default__" ? "focused" : ""}`
                        : `pop-menu-row ${activeKey === "__default__" ? "on" : ""} ${currentKey === null ? "current" : ""}`
                }
                onMouseMove=${() => onHoverKey && activeKey !== "__default__" && onHoverKey("__default__")}
                onClick=${() => onPickDefault?.()}
            >
                <span class=${isSheet ? "bot-model-item-text" : "pop-menu-row-text"}>
                    <span class=${isSheet ? "bot-model-item-name" : "pop-menu-row-name"}>
                        ${defaultText(defaultLabel)}
                    </span>
                </span>
                ${currentKey === null && html`<${Icon} name="check" size=${14} />`}
            </button>`
        }
        ${
            emptyNote &&
            html`<p class=${isSheet ? "muted small bot-model-empty" : "muted pop-menu-note"}>
                ${emptyNote}
            </p>`
        }
        ${shown.map((model) => {
            const key = modelKey(model);
            const isCurrent = currentKey === key;
            const isFocused = activeKey === key;
            const title =
                model.contextWindow !== undefined
                    ? `${key} · ${formatTokens(model.contextWindow)} context${model.images ? " · images" : ""}`
                    : key;

            return html`<button
                key=${key}
                type="button"
                role="option"
                aria-selected=${isCurrent ? "true" : "false"}
                class=${
                    isSheet
                        ? `list-item ${isCurrent ? "active" : ""} ${isFocused ? "focused" : ""}`
                        : `pop-menu-row ${isFocused ? "on" : ""} ${isCurrent ? "current" : ""}`
                }
                title=${title}
                disabled=${disableSignIn && Boolean(model.signIn)}
                onMouseMove=${() => onHoverKey && !isFocused && onHoverKey(key)}
                onClick=${() => onPickModel(model, key)}
            >
                <span class=${isSheet ? "bot-model-item-text" : "pop-menu-row-text"}>
                    <span class=${isSheet ? "bot-model-item-name" : "pop-menu-row-name"}>
                        ${model.name}
                    </span>
                    <span class=${isSheet ? "bot-model-item-sub mono" : "pop-menu-row-sub"}>
                        ${subText(model, key)}
                    </span>
                </span>
                ${isCurrent && html`<${Icon} name="check" size=${14} />`}
            </button>`;
        })}
    </div>`;
}

export function ModelChip({ agent, disabled, groupRoom, onOpen, pending, label = "Model" }) {
    const { reasoning, thinkingLevel, available, effectiveSpeed } = agent ?? {};
    const level = reasoning && thinkingLevel !== "off" ? thinkingLevel : null;
    const fast = !groupRoom && effectiveSpeed === "fast";
    const name = pending ? "Loading…" : modelLabel(agent);
    const description = `${label}: ${name}${level ? `, thinking ${level}` : ""}${fast ? ", Fast" : ""}`;

    return html`<button
        type="button"
        class=${`model-chip ${available === false ? "warn" : ""}`}
        data-part="model-chip"
        aria-label=${description}
        aria-busy=${pending || undefined}
        title=${groupRoom ? "This Group picks the model" : description}
        disabled=${disabled || groupRoom}
        onClick=${onOpen}
    >
        <${Icon} name="sparkle" size=${12} class="model-spark" />
        <span class="model-name">${shortModelName(name)}</span>
        ${level && html`<span class="model-level">${level}</span>`}
        ${
            fast &&
            html`<span class="model-fast-badge" aria-hidden="true"><${Icon} name="bolt" size=${12} /><span class="model-fast-label">Fast</span></span>`
        }
        <${Icon} name="chevron" size=${12} stroke=${2.2} class="model-caret" />
    </button>`;
}

export const THINKING_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Pi keeps a supported level, otherwise choosing the nearest higher (or then lower) one. */
export function adjustedThinking(levels = ["off"], level = "off") {
    const wanted = THINKING_ORDER.indexOf(level);

    return (
        levels.find((candidate) => THINKING_ORDER.indexOf(candidate) >= wanted) ??
        levels.at(-1) ??
        "off"
    );
}
