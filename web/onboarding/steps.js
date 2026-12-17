// The six first-run setup screens and completion summary (sf-stepper structure, real Nadi controls).
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { camofoxProgress, CamofoxSettings } from "../extensions/settings/camofox.js";
import { BotModelPickerModal } from "../bots/settings/bot-model.js";
import { ModelSelectionControls } from "../models/model.js";
import { adjustedThinking, ModelChip, modelKey } from "../models/model-picker.js";
import { AuthDialog, matchingProviders, signInLabel } from "../models/providers.js";
import { api, attempt, notify, openSettings, store } from "../sessions/stream/store.js";
import { DiscoveryStatus } from "../shell/model-refresh.js";
import { copyText, html, Icon, Loader } from "../shell/ui.js";
import {
    finishOnboardingLater,
    formatSkipReason,
    isReadOnlyStarter,
    ONBOARDING_STEPS,
    placementLabel,
    uniqueBrowserBots,
} from "./state.js";
import { OmPlacementBanner } from "./reminder.js";

const SETTINGS_NOTE = "Changeable later in Settings.";
const SKIP_PACKS_LABEL = "I'll create them later with Om";
const TAILSCALE_DOWNLOAD_URL = "https://tailscale.com/download";
const DOCKER_DOWNLOAD_URL = "https://docs.docker.com/get-docker/";
const PROVIDER_SEARCH_AT = 7;

export function modelSpecKey(provider, modelId) {
    return modelKey({ provider, modelId });
}

export function ErrorRetry({ message, onRetry }) {
    if (!message) {
        return null;
    }

    return html`<div class="error-box small" role="alert">
        <div class="setting wrap">
            <span class="grow">${message}</span>
            ${
                onRetry &&
                html`<button type="button" class="button small" onClick=${onRetry}>Retry</button>`
            }
        </div>
    </div>`;
}

/** Top progress strip shown on non-browser steps while Camofox downloads in the background. */
export function BackgroundCamofoxBar({ status }) {
    if (status?.state !== "installing") {
        return null;
    }

    const { phaseLabel, hasBytes, ratio, percent, bytesText } = camofoxProgress(status);

    return html`<div class="onb-bg-bar" role="status" aria-live="polite">
        <div class="onb-bg-bar-head">
            <span class="onb-bg-bar-title">
                <${Icon} name="globe" size=${13} stroke=${1.9} />
                <span>Camofox</span>
                <span class="muted small">${phaseLabel}</span>
            </span>
            <span class="mono small muted">
                ${hasBytes ? `${percent}% · ${bytesText}` : "downloading in background"}
            </span>
        </div>
        <div
            class=${`meter camofox-progress ${hasBytes ? "" : "indeterminate"}`}
            role="progressbar"
            aria-label=${phaseLabel}
            aria-valuemin=${hasBytes ? 0 : undefined}
            aria-valuemax=${hasBytes ? 100 : undefined}
            aria-valuenow=${hasBytes ? percent : undefined}
        >
            <span style=${hasBytes ? `transform:scaleX(${ratio})` : undefined}></span>
        </div>
    </div>`;
}

/** Shows which starter bots were installed or skipped after `POST /api/bot-packs`. */
export function PackReceiptCard({ receipt }) {
    if (!receipt || (receipt.installed.length === 0 && receipt.skipped.length === 0)) {
        return null;
    }

    return html`<div class="sheet-list onb-receipt" role="status">
        ${
            receipt.installed.length > 0 &&
            html`<div class="setting-row">
                <div class="setting-text">
                    <span>Bots installed</span>
                    <span class="mono">${receipt.installed.join(", ")}</span>
                </div>
                <span class="mono small ok">${receipt.installed.length}</span>
            </div>`
        }
        ${
            receipt.skipped.length > 0 &&
            html`<div class="setting-row">
                <div class="setting-text">
                    <span>Bots skipped</span>
                    <span>${receipt.skipped.map(formatSkipReason).join(" · ")}</span>
                </div>
                <span class="mono small warn">${receipt.skipped.length}</span>
            </div>`
        }
    </div>`;
}

function radioArrowNext(options, index, key) {
    if (!["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp"].includes(key)) {
        return null;
    }

    const enabled = options.filter((opt) => !opt.disabled);

    if (enabled.length < 2) {
        return null;
    }

    const current = options[index];
    const at = enabled.indexOf(current);
    const step = key === "ArrowLeft" || key === "ArrowUp" ? -1 : 1;

    return enabled[(at + step + enabled.length) % enabled.length];
}

// ─── Step 1: Connect a model ───────────────────────────────────────────────────

const COMPACTION_LEVELS = ["", "off", "minimal", "low", "medium", "high", "xhigh", "max"];

function groupedModelOptions(modelGroups, providerNames) {
    return [...modelGroups].map(([providerId, list]) => {
        const label = providerNames[providerId] ?? providerId;

        return modelGroups.size > 1
            ? html`<optgroup key=${providerId} label=${label}>
                  ${list.map((model) => {
                      const spec = `${model.provider}/${model.id}`;

                      return html`<option key=${spec} value=${spec}>${spec}</option>`;
                  })}
              </optgroup>`
            : list.map((model) => {
                  const spec = `${model.provider}/${model.id}`;

                  return html`<option key=${spec} value=${spec}>${spec}</option>`;
              });
    });
}

/** Models grouped by provider, in their order. */
function byProvider(models) {
    const groups = new Map();

    for (const model of models) {
        groups.set(model.provider, [...(groups.get(model.provider) ?? []), model]);
    }

    return groups;
}

function imageModelOptions(imageProviders) {
    return imageProviders.map(
        ({ id, name, models }) => html`<optgroup key=${id} label=${name ?? id}>
            ${models.map((model) => {
                const spec = `${id}/${model}`;

                return html`<option key=${spec} value=${spec}>${spec}</option>`;
            })}
        </optgroup>`,
    );
}

/** Image generation and subagent models: shown only when there is something to pick. */
function MoreFunctionModels({
    imageProviders,
    imageModelSpec,
    onSelectImageModel,
    subagentModels,
    subagentSuggestion,
    onSetSubagentModels,
}) {
    const allowed = subagentModels.length > 0;
    const shown = allowed ? subagentModels : subagentSuggestion;

    return html`${
        imageProviders.length > 0 &&
        html`<div class="field">
            <label class="label" for="onb-image-model">Image generation</label>
            <select
                id="onb-image-model"
                class="mono"
                aria-label="Image generation model"
                value=${imageModelSpec}
                onChange=${(event) => onSelectImageModel(event.currentTarget.value)}
            >
                <option value="">Off</option>
                ${imageModelOptions(imageProviders)}
            </select>
        </div>`
    }
    ${
        shown.length > 0 &&
        html`<div class="field">
            <label class="bot-check">
                <input
                    type="checkbox"
                    checked=${allowed}
                    onChange=${() => onSetSubagentModels(allowed ? [] : subagentSuggestion)}
                />
                <span>Subagents may use ${shown.join(", ")}</span>
            </label>
        </div>`
    }`;
}

function SetupModel({ models, model, selected: current, thinking, speed, onChange }) {
    const [trigger, setTrigger] = useState(null);
    const fastSupported = Boolean(model?.fastSupported);
    const agent = {
        model: { modelId: current },
        modelName: model?.name,
        available: Boolean(model),
        reasoning: model?.reasoning,
        thinkingLevel: thinking,
        speed,
        fastSupported,
        effectiveSpeed: fastSupported ? speed : "normal",
    };

    const select = (key) => {
        const next = models.find((row) => modelKey(row) === key);

        if (!next || next.signIn) {
            return false;
        }

        onChange({
            key,
            thinking: adjustedThinking(next.levels, thinking),
        });
    };

    return html`<div class="field onb-default-model">
        <span class="label">Default model</span>
        <${ModelChip}
            label="Default model"
            agent=${agent}
            onOpen=${(event) => setTrigger({ current: event.currentTarget })}
        />
        ${!model && html`<span class="warn small">Unavailable. Choose another model.</span>`}
        <${ModelSelectionControls}
            agent=${agent}
            speedId="setup"
            speedAllowed=${true}
            configure=${onChange}
            thinking=${{
                reasoning: model?.reasoning,
                levels: model?.levels,
                value: thinking,
                onChange: (value) => onChange({ thinking: value }),
            }}
        />
        ${
            trigger &&
            html`<${BotModelPickerModal}
            models=${models}
            current=${current}
            allowDefault=${false}
            returnFocusTo=${trigger}
            onPick=${select}
            onClose=${() => setTrigger(null)}
        />`
        }
    </div>`;
}

export function StepModel({
    providers,
    providersLoading,
    providersError,
    onReloadProviders,
    models,
    selectedModelKey,
    speed,
    selectedThinking,
    onChange,
    titleModelSpec,
    onSelectTitleModel,
    compactionModelSpec,
    onSelectCompactionModel,
    compactionThinking,
    onSelectCompactionThinking,
    visionModelSpec,
    onSelectVisionModel,
    moreModels,
    omSessionId,
}) {
    const auth = store.state.auth;
    const [tab, setTab] = useState("subscription");
    const [tabTouched, setTabTouched] = useState(false);
    const [query, setQuery] = useState("");
    const loginButton = useRef(null);
    const hadAuth = useRef(Boolean(auth));

    const allProviders = providers ?? [];
    const subProviders = matchingProviders(
        allProviders.filter((provider) => Boolean(provider.oauth)),
        "",
    );
    const allKeyProviders = allProviders.filter((provider) => provider.apiKey === true);
    const needle = query.trim().toLowerCase();
    const keyProviders = matchingProviders(allKeyProviders, needle);

    // If no provider offers OAuth subscription, start on API key automatically.
    useEffect(() => {
        if (
            !tabTouched &&
            providers !== null &&
            subProviders.length === 0 &&
            allKeyProviders.length > 0
        ) {
            setTab("api-key");
        }
    }, [providers, subProviders.length, allKeyProviders.length, tabTouched]);

    useLayoutEffect(() => {
        if (hadAuth.current && !auth) {
            loginButton.current?.focus();
            loginButton.current = null;
        }

        hadAuth.current = Boolean(auth);
    }, [auth]);

    const login = (provider, type, button) => {
        loginButton.current = button;

        return attempt(() => api(`providers/${encodeURIComponent(provider.id)}/login`, { type }));
    };

    const logout = (provider) => {
        if (
            !confirm(
                `Log out of ${provider.name}? Pi uses the same sign-in, so it is signed out too.`,
            )
        ) {
            return;
        }

        return attempt(async () => {
            await api(`providers/${encodeURIComponent(provider.id)}/logout`, {});
            onReloadProviders();
        });
    };

    const usableModels = models.filter((model) => !model.signIn);
    const expiredModels = models.filter((model) => model.signIn);
    const providerNames = Object.fromEntries(allProviders.map((p) => [p.id, p.name]));
    const modelGroups = byProvider(usableModels);
    const visibleProviders = tab === "subscription" ? subProviders : keyProviders;
    const showSearch =
        tab === "api-key" && (allKeyProviders.length >= PROVIDER_SEARCH_AT || query !== "");
    const chosenModel = usableModels.find(
        (model) => modelSpecKey(model.provider, model.id) === selectedModelKey,
    );
    const visionGroups = byProvider(usableModels.filter((model) => model.images === true));

    return html`<div class="tg-section">
        <div class="segmented" role="group" aria-label="Provider connection method">
            <button
                type="button"
                class=${tab === "subscription" ? "on" : ""}
                aria-pressed=${tab === "subscription" ? "true" : "false"}
                onClick=${() => {
                    setTabTouched(true);
                    setTab("subscription");
                }}
            >
                Subscription
            </button>
            <button
                type="button"
                class=${tab === "api-key" ? "on" : ""}
                aria-pressed=${tab === "api-key" ? "true" : "false"}
                onClick=${() => {
                    setTabTouched(true);
                    setTab("api-key");
                }}
            >
                API key
            </button>
        </div>
        ${auth && html`<${AuthDialog} inline=${true} />`}
        ${
            showSearch &&
            html`<label class="search">
                <${Icon} name="search" size=${16} />
                <input
                    placeholder="Search providers"
                    aria-label="Search providers"
                    value=${query}
                    onInput=${(event) => setQuery(event.currentTarget.value)}
                />
            </label>`
        }
        ${
            providersError &&
            html`<${ErrorRetry}
                message=${providersError}
                onRetry=${onReloadProviders}
            />`
        }
        ${providers === null && providersLoading && html`<${Loader} label="Loading providers" />`}
        ${
            providers !== null &&
            html`<div class="sheet-list onb-provider-list">
                ${
                    visibleProviders.length === 0 &&
                    html`<div class="setting-row">
                        <div class="setting-text">
                            <span>
                                ${
                                    tab === "subscription"
                                        ? "No subscription providers available"
                                        : needle !== ""
                                          ? `No providers match “${query.trim()}”`
                                          : "No API key providers available"
                                }
                            </span>
                            <span>
                                ${
                                    tab === "subscription"
                                        ? "Switch to API key to connect a provider."
                                        : needle !== ""
                                          ? "Try another provider name."
                                          : "Check your server provider configuration."
                                }
                            </span>
                        </div>
                        ${
                            needle !== "" &&
                            html`<button
                                type="button"
                                class="button small"
                                onClick=${() => setQuery("")}
                            >
                                Clear
                            </button>`
                        }
                    </div>`
                }
                ${visibleProviders.map(
                    (provider) => html`<div class="provider" key=${provider.id}>
                        <div>
                            <div>
                                ${provider.name}
                                ${
                                    provider.needsSignIn
                                        ? html` <span class="warn provider-needs">needs sign-in</span>`
                                        : provider.configured &&
                                          html` <span class="ok" aria-label="Configured">
                                              <${Icon} name="check" size=${13} />
                                          </span>`
                                }
                            </div>
                            <div class="muted small">
                                ${signInLabel(provider)} · ${provider.models} models
                            </div>
                            <${DiscoveryStatus} status=${provider.discovery} />
                            ${
                                provider.needsSignIn &&
                                html`<div class="muted small mono provider-why">
                                    ${provider.needsSignIn}
                                </div>`
                            }
                        </div>
                        <div class="provider-actions">
                            ${
                                tab === "subscription" &&
                                provider.oauth &&
                                html`<button
                                    type="button"
                                    class="button small"
                                    onClick=${(event) => login(provider, "oauth", event.currentTarget)}
                                >
                                    ${typeof provider.oauth === "string" ? provider.oauth : "Sign in"}
                                </button>`
                            }
                            ${
                                tab === "api-key" &&
                                provider.apiKey &&
                                html`<button
                                    type="button"
                                    class="button small"
                                    onClick=${(event) => login(provider, "api_key", event.currentTarget)}
                                >
                                    API key
                                </button>`
                            }
                            ${
                                provider.configured &&
                                provider.source === "stored" &&
                                html`<button
                                    type="button"
                                    class="button small danger"
                                    onClick=${() => logout(provider)}
                                >
                                    Log out
                                </button>`
                            }
                        </div>
                    </div>`,
                )}
            </div>`
        }
        ${
            usableModels.length > 0
                ? html`<${SetupModel}
                      models=${models}
                      model=${chosenModel}
                      selected=${selectedModelKey}
                      thinking=${selectedThinking}
                      speed=${speed}
                      onChange=${onChange}
                  />
                  <details class="onb-fn-models" open=${true}>
                      <summary class="label">Function models (optional)</summary>
                      <p class="muted small">Suggested from your default model's provider; change any of them. ${SETTINGS_NOTE}</p>
                      <div class="field">
                          <label class="label" for="onb-title-model">Session titles</label>
                          <select
                              id="onb-title-model"
                              class="mono"
                              aria-label="Session titles model"
                              value=${titleModelSpec}
                              onChange=${(event) => onSelectTitleModel(event.currentTarget.value)}
                          >
                              <option value="">Same as default</option>
                              <option value="__off__">Off (no automatic titles)</option>
                              ${groupedModelOptions(modelGroups, providerNames)}
                          </select>
                      </div>
                      <div class="field">
                          <label class="label" for="onb-compaction-model">Compaction</label>
                          <select
                              id="onb-compaction-model"
                              class="mono"
                              aria-label="Compaction model"
                              value=${compactionModelSpec}
                              onChange=${(event) =>
                                  onSelectCompactionModel(event.currentTarget.value)}
                          >
                              <option value="">Same as default</option>
                              ${groupedModelOptions(modelGroups, providerNames)}
                          </select>
                      </div>
                      <div class="field">
                          <label class="label" for="onb-compaction-thinking">Compaction reasoning</label>
                          <select
                              id="onb-compaction-thinking"
                              class="mono"
                              aria-label="Compaction reasoning level"
                              value=${compactionThinking}
                              onChange=${(event) =>
                                  onSelectCompactionThinking(event.currentTarget.value)}
                          >
                              ${COMPACTION_LEVELS.map(
                                  (level) =>
                                      html`<option key=${level || "default"} value=${level}>
                                          ${level || "Default"}
                                      </option>`,
                              )}
                          </select>
                      </div>
                      <div class="field">
                          <label class="label" for="onb-vision-model">Images (vision)</label>
                          <select
                              id="onb-vision-model"
                              class="mono"
                              aria-label="Images vision model"
                              value=${visionModelSpec}
                              onChange=${(event) => onSelectVisionModel(event.currentTarget.value)}
                          >
                              <option value="">Same as default</option>
                              ${groupedModelOptions(visionGroups, providerNames)}
                          </select>
                      </div>
                      <${MoreFunctionModels} ...${moreModels} />
                  </details>`
                : html`<p class="muted small">
                      ${
                          expiredModels.length > 0
                              ? "Sign in again to choose a default model."
                              : "Connect a provider to choose a default model."
                      }
                  </p>`
        }
        ${
            omSessionId === null &&
            html`<div class="error-box small" role="alert">Om is not available for setup.</div>`
        }
    </div>`;
}

// ─── Step 2: Where bots work ───────────────────────────────────────────────────

function whereOmNote(omPlacement, active) {
    if (omPlacement.pending) {
        return "";
    }

    if (!omPlacement.changeable) {
        return `Om stays on ${placementLabel(omPlacement.current)}. ${omPlacement.reason || "New pack bots use your choice above."}`;
    }

    if (!active) {
        return `Om works on ${placementLabel(omPlacement.current)} now. Choose Host, or start Docker and recheck.`;
    }

    if (active !== omPlacement.current) {
        return `Om works on ${placementLabel(omPlacement.current)} now; moves to ${placementLabel(active)} at the next restart.`;
    }

    return "";
}

function whereOptions(omPlacement, dockerReady) {
    return [
        {
            id: "host",
            title: "Host",
            badge: null,
            badgeCls: "",
            detail:
                omPlacement.changeable || omPlacement.current === "host"
                    ? "On this computer under ~/Nadi, as you. New pack bots and Om work here."
                    : "On this computer under ~/Nadi, as you. New pack bots work here.",
            disabled: false,
        },
        {
            id: "docker",
            title: "Docker",
            badge: dockerReady ? "detected" : "not detected",
            badgeCls: dockerReady ? "ok" : "warn",
            detail: dockerReady
                ? "In Nadi's Computer (Linux container). Only touches folders you share."
                : "Linux Docker engine not reachable. Start Docker and recheck.",
            disabled: !dockerReady,
        },
    ];
}

export function StepWhere({
    capabilities,
    capLoading,
    capError,
    onRecheck,
    omPlacement,
    workPlacement,
    onPickWorkPlacement,
    omPlacementError,
    supervised,
}) {
    if (!capabilities) {
        return html`<div class="tg-section">
            ${capError && html`<${ErrorRetry} message=${capError} onRetry=${onRecheck} />`}
            ${!capError && html`<${Loader} label="Checking workspace options" />`}
        </div>`;
    }

    const dockerReady = Boolean(capabilities.where?.linuxEngineReachable);
    const omNote = whereOmNote(omPlacement, workPlacement);
    const options = whereOptions(omPlacement, dockerReady);

    return html`<div class="tg-section">
        ${capError && html`<${ErrorRetry} message=${capError} onRetry=${onRecheck} />`}
        <div class="fr-modes" role="radiogroup" aria-label="Where bots work">
            ${options.map((opt, idx) => {
                const on = workPlacement === opt.id;

                return html`<button
                    key=${opt.id}
                    type="button"
                    role="radio"
                    aria-checked=${on ? "true" : "false"}
                    disabled=${opt.disabled}
                    class=${`look-card ${on ? "on" : ""} ${opt.disabled ? "broken" : ""}`}
                    onClick=${() => !opt.disabled && onPickWorkPlacement(opt.id)}
                    onKeyDown=${(event) => {
                        const next = radioArrowNext(options, idx, event.key);

                        if (next) {
                            event.preventDefault();
                            onPickWorkPlacement(next.id);
                        }
                    }}
                >
                    <span class="look-name">
                        ${opt.title}
                        ${
                            opt.badge &&
                            html`<span class=${`mono small ${opt.badgeCls}`}>${opt.badge}</span>`
                        }
                        ${
                            on &&
                            html`<span class="tg-spec-picked-icon">
                                <${Icon} name="check" size=${14} stroke=${2.2} />
                            </span>`
                        }
                    </span>
                    <span class="look-detail">${opt.detail}</span>
                </button>`;
            })}
        </div>
        ${
            !dockerReady &&
            html`<div class="tg-inline-actions">
                <button type="button" class="button small" disabled=${capLoading} onClick=${onRecheck}>
                    ${capLoading ? "Checking…" : "Recheck"}
                </button>
                <a
                    class="button small"
                    href=${DOCKER_DOWNLOAD_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                >
                    Get Docker
                </a>
            </div>`
        }
        <${OmPlacementBanner} placement=${omPlacement} supervised=${supervised} />
        ${omNote && html`<p class="muted small">${omNote}</p>`}
        ${
            omPlacementError &&
            html`<div class="error-box error small" role="alert">${omPlacementError}</div>`
        }
        <p class="muted small">${SETTINGS_NOTE}</p>
    </div>`;
}

// ─── Step 3: Browser ───────────────────────────────────────────────────────────

function camofoxBadge(status) {
    if (!status) {
        return { text: "checking", cls: "muted" };
    }

    if (status.state === "installed") {
        return status.enabled
            ? { text: "installed", cls: "ok" }
            : { text: "not enabled", cls: "warn" };
    }

    if (status.state === "installing") {
        const { hasBytes, percent } = camofoxProgress(status);

        return { text: hasBytes ? `${percent}%` : "installing", cls: "warn" };
    }

    if (status.state === "broken") {
        return { text: "broken", cls: "warn" };
    }

    if (status.state === "unavailable") {
        return { text: "unavailable", cls: "muted" };
    }

    return { text: "recommended", cls: "muted" };
}

export function StepBrowser({
    capabilities,
    capLoading,
    capError,
    onRecheck,
    workPlacement,
    camofoxStatus,
    onCamofoxStatus,
    onCamofoxInstallStart,
    onCamofoxExtensionChange,
}) {
    const chromiumDetected = capabilities?.browser?.chromiumDetected === true;
    const badge = camofoxBadge(camofoxStatus);

    return html`<div class="tg-section">
        ${
            workPlacement === "docker" &&
            html`<p class="muted small">
                Camofox only serves Host bots; Docker bots use Nadi's Computer browser.
            </p>`
        }
        ${capError && html`<${ErrorRetry} message=${capError} onRetry=${onRecheck} />`}
        <div class="sheet-list">
            <div class="setting-row">
                <div class="setting-text">
                    <span>
                        ${
                            !capabilities && capLoading
                                ? "System browser"
                                : chromiumDetected
                                  ? "Chrome / Chromium"
                                  : "System browser"
                        }
                    </span>
                    <span>
                        ${
                            !capabilities && capLoading
                                ? "Checking for a local browser…"
                                : chromiumDetected
                                  ? "Basic browser for simple pages."
                                  : "Chrome, Edge, or Chromium not found."
                        }
                    </span>
                </div>
                <span class=${`mono small ${chromiumDetected ? "ok" : "muted"}`}>
                    ${!capabilities && capLoading ? "checking" : chromiumDetected ? "detected" : "not detected"}
                </span>
            </div>
            <div class="onb-browser-row">
                <div class="samskara-health-head">
                    <span class="samskara-health-text">
                        <${Icon} name="globe" size=${14} stroke=${1.8} />
                        <span class="tg-title">Camofox</span>
                        <span class=${`mono small ${badge.cls}`}>${badge.text}</span>
                    </span>
                </div>
                <p class="muted small">Keeps sign-ins across sessions.</p>
                <${CamofoxSettings}
                    owner=${true}
                    setup=${true}
                    onStatus=${onCamofoxStatus}
                    onInstallStart=${onCamofoxInstallStart}
                    onExtensionChange=${onCamofoxExtensionChange}
                />
            </div>
        </div>
        <p class="muted small">${SETTINGS_NOTE}</p>
    </div>`;
}

// ─── Step 4: Memory ────────────────────────────────────────────────────────────

function CopyPrompt({ prompt, label }) {
    const [copied, setCopied] = useState(false);
    const copy = () =>
        attempt(async () => {
            await copyText(prompt);
            setCopied(true);
        });

    return html`<button type="button" class="button small" onClick=${copy}>
        ${copied ? "Copied" : label}
    </button>`;
}

function PriorChats({ priorChats }) {
    if (!priorChats?.data) {
        return null;
    }

    const { data, candidates, toggle } = priorChats;

    if (!candidates.length) {
        const where = data.extensionEnabled
            ? "Settings → External history"
            : "Settings → Extensions → External history";

        return html`<p class="muted small">Using Claude Code, Codex, Hermes, or Pi elsewhere? Enable External history later in ${where}.</p>`;
    }

    const settings = () =>
        attempt(async () => {
            await finishOnboardingLater();
            openSettings(
                data.extensionEnabled ? "ext:nadi-external-history:history" : "extensions",
            );
        });
    const ready = candidates.filter((c) => c.status === "ready");

    return html`<div class="tg-section">
        ${
            ready.length > 0 &&
            html`
            <strong>Prior AI chats on this computer (optional)</strong>
            <span class="muted small">Continue to let Om search and read selected chats.</span>
            ${ready.map(
                (c) => html`<label class="bot-check" key=${c.path}>
                <input
                    type="checkbox"
                    checked=${c.alreadyConfigured || c.checked}
                    disabled=${c.alreadyConfigured}
                    onChange=${() => toggle(c.path, !c.checked)}
                />
                <span>${c.label}${c.alreadyConfigured ? " · Connected" : ""}</span>
            </label>`,
            )}
            <button type="button" class="button small" onClick=${settings}>
                Pause setup for custom paths in Settings
            </button>
        `
        }
        ${candidates
            .filter((c) => c.status === "needs_snapshot" && !c.alreadyConfigured)
            .map(
                (c) => html`
            <div class="tg-section" key=${c.path}>
                <strong>Hermes detected · requires a read-only snapshot</strong>
                <details class="small" style="overflow-wrap: anywhere">
                    <summary>Preview prompt · <code>${c.path}</code></summary>
                    <p>${c.prompt}</p>
                </details>
                <${CopyPrompt} prompt=${c.prompt} label="Copy Om setup prompt" />
            </div>
        `,
            )}
    </div>`;
}

export function StepMemory(props) {
    const { capabilities, capError, onRecheck, memoryChoice, onPickMemory, priorChats } = props;

    if (!capabilities) {
        return html`<div class="tg-section">
            ${capError && html`<${ErrorRetry} message=${capError} onRetry=${onRecheck} />`}
            ${!capError && html`<${Loader} label="Checking memory engines" />`}
        </div>`;
    }

    const samskaraBundled = Boolean(capabilities.memory?.samskaraBundled);
    const options = [
        {
            id: "samskara",
            title: "Samskara",
            badge: samskaraBundled ? "recommended · detected" : "not detected",
            badgeCls: samskaraBundled ? "ok" : "muted",
            detail: "Memory shared with other coding agents on this computer.",
        },
        {
            id: "builtin",
            title: "Nadi built-in",
            badge: null,
            badgeCls: "",
            detail: "Stored only inside Nadi.",
        },
    ];

    return html`<div class="tg-section">
        ${capError && html`<${ErrorRetry} message=${capError} onRetry=${onRecheck} />`}
        <div class="fr-modes" role="radiogroup" aria-label="Memory">
            ${options.map((opt, idx) => {
                const on = memoryChoice === opt.id;

                return html`<button
                    key=${opt.id}
                    type="button"
                    role="radio"
                    aria-checked=${on ? "true" : "false"}
                    class=${`look-card ${on ? "on" : ""}`}
                    onClick=${() => onPickMemory(opt.id)}
                    onKeyDown=${(event) => {
                        const next = radioArrowNext(options, idx, event.key);

                        if (next) {
                            event.preventDefault();
                            onPickMemory(next.id);
                        }
                    }}
                >
                    <span class="look-name">
                        ${opt.title}
                        ${
                            opt.badge &&
                            html`<span class=${`mono small ${opt.badgeCls}`}>${opt.badge}</span>`
                        }
                        ${
                            on &&
                            html`<span class="tg-spec-picked-icon">
                                <${Icon} name="check" size=${14} stroke=${2.2} />
                            </span>`
                        }
                    </span>
                    <span class="look-detail">${opt.detail}</span>
                </button>`;
            })}
        </div>
        ${
            memoryChoice === "samskara" &&
            !samskaraBundled &&
            html`<p class="muted small">
                Bundled Samskara launcher was not detected on this server. Continuing turns the extension on without installing Samskara.
            </p>`
        }
        <p class="muted small">${SETTINGS_NOTE}</p>
        <${PriorChats} priorChats=${priorChats} />
    </div>`;
}

// ─── Step 5: Set up Om (bot packs optional) ─────────────────────

function hostBrowserFooter(camofoxStatus, chromiumDetected, browserPackChecked) {
    if (camofoxStatus?.state === "installed") {
        return camofoxStatus.enabled
            ? { cls: "ok", text: "Camofox · enabled", action: null }
            : { cls: "warn", text: "Camofox · not enabled", action: "enable" };
    }

    if (camofoxStatus?.state === "installing") {
        const { phaseLabel, hasBytes, percent, bytesText } = camofoxProgress(camofoxStatus);

        return {
            cls: browserPackChecked ? "warn" : "muted",
            text: hasBytes
                ? browserPackChecked
                    ? `waiting · ${percent}%`
                    : `${percent}% · ${bytesText}`
                : phaseLabel,
            action: null,
        };
    }

    if (chromiumDetected) {
        return { cls: "muted", text: "Chrome · basic", action: null };
    }

    const canInstall = camofoxStatus?.state === "not-installed" && camofoxStatus?.managed !== false;

    return {
        cls: browserPackChecked ? "warn" : "muted",
        text: camofoxStatus?.state === "unavailable" ? "unavailable" : "not installed",
        action: canInstall ? "install" : null,
    };
}

function DetectedSkills({ detectedSkills }) {
    const candidates = detectedSkills?.candidates ?? [];

    if (!candidates.some((c) => !c.builtin)) {
        return null;
    }

    const addable = candidates.some((c) => !c.builtin && !c.alreadyConfigured);

    return html`<section class="tg-section">
        <strong>Skill folders on this computer (optional)</strong>
        ${addable && html`<span class="muted small">Continue to add selected folders for all bots.</span>`}
        ${candidates.map(
            (c) => html`<label class="bot-check" key=${c.path}>
                <input
                    type="checkbox"
                    checked=${c.alreadyConfigured || c.checked}
                    disabled=${c.alreadyConfigured}
                    onChange=${() => detectedSkills.toggle(c.path, !c.checked)}
                />
                <span>${`${c.label} · ${c.path} (${c.skills} ${c.skills === 1 ? "skill" : "skills"})${c.builtin ? " · Built-in" : c.alreadyConfigured ? " · Added" : ""}`}</span>
            </label>`,
        )}
    </section>`;
}

function SkippedPacksRow({ onShow }) {
    return html`<div class="sheet-list">
        <div class="setting-row">
            <div class="setting-text">
                <span>Skipped</span>
                <span>Create bots later with Om.</span>
            </div>
            <button type="button" class="button small" onClick=${onShow}>Show packs</button>
        </div>
    </div>`;
}

export function StepOm({
    omLoading,
    omError,
    onReloadOm,
    packs,
    selectedPacks,
    onTogglePack,
    skippedPacks,
    onSkipPacks,
    workPlacement,
    capabilities,
    camofoxStatus,
    camofoxBusy,
    onStartCamofox,
    onEnableCamofox,
    packReceipt,
    detectedSkills,
}) {
    if (omLoading && packs === null) {
        return html`<div class="tg-section">
            <${Loader} label="Loading Om setup" />
        </div>`;
    }

    const packList = packs ?? [];
    const chromiumDetected = capabilities?.browser?.chromiumDetected === true;
    const hostBrowserReady =
        (camofoxStatus?.state === "installed" && camofoxStatus?.enabled) || chromiumDetected;
    const browserPackChecked =
        !skippedPacks &&
        packList.some((pack) => pack.requiresBrowser && selectedPacks.has(pack.id));
    const browserBotNames = uniqueBrowserBots(packList);
    const hostFooter = hostBrowserFooter(camofoxStatus, chromiumDetected, browserPackChecked);
    const camofoxProg =
        camofoxStatus?.state === "installing" ? camofoxProgress(camofoxStatus) : null;

    return html`<div class="onb-stack">
        ${omError && html`<${ErrorRetry} message=${omError} onRetry=${onReloadOm} />`}
        <p class="onb-lead">Om has the full toolset and delegates by default. Setup installs <strong>Assistant</strong> automatically so Om can hand off work right away.</p>
        <section class="tg-section">
            <div class="tg-section-head">
                <div class="tg-section-title">
                    <span class="sessions-name">Optional bot packs</span>
                    <span class="sessions-count">
                        ${skippedPacks ? "skipped" : `${selectedPacks.size}/${packList.length}`}
                    </span>
                </div>
                ${
                    !skippedPacks &&
                    html`<button
                        type="button"
                        class="text-action"
                        onClick=${() => onSkipPacks(true)}
                    >
                        ${SKIP_PACKS_LABEL}
                    </button>`
                }
            </div>
            ${
                skippedPacks
                    ? html`<${SkippedPacksRow} onShow=${() => onSkipPacks(false)} />`
                    : html`<div class="sheet-list">
                          ${packList.map((pack) => {
                              const checked = selectedPacks.has(pack.id);

                              return html`<div
                                  key=${pack.id}
                                  class=${`tg-spec-row ${checked ? "active" : ""}`}
                              >
                                  <div class="tg-spec-main">
                                      <label class="tg-spec-pick">
                                          <span class="bot-check">
                                              <input
                                                  type="checkbox"
                                                  checked=${checked}
                                                  onChange=${() => onTogglePack(pack.id)}
                                              />
                                              <span class="tg-title">${pack.name}</span>
                                          </span>
                                          <span class="chips onb-pack-indent">
                                              ${pack.bots.map((bot) => {
                                                  const exists = bot.nameExists || bot.fileExists;
                                                  const readOnly = isReadOnlyStarter(bot);
                                                  const note = [
                                                      readOnly && "read-only",
                                                      exists && "exists",
                                                  ]
                                                      .filter(Boolean)
                                                      .join(" · ");
                                                  const warnBrowser =
                                                      bot.requiresBrowser &&
                                                      checked &&
                                                      workPlacement === "host" &&
                                                      !hostBrowserReady;

                                                  return html`<span
                                                      key=${bot.name}
                                                      class=${`chip pick static ${warnBrowser ? "warn" : ""}`}
                                                  >
                                                      ${
                                                          bot.requiresBrowser &&
                                                          html`<${Icon}
                                                              name="globe"
                                                              size=${12}
                                                              stroke=${1.9}
                                                          />`
                                                      }
                                                      <span>${bot.name}</span>
                                                      ${
                                                          note &&
                                                          html`<span class="chip-note">${note}</span>`
                                                      }
                                                  </span>`;
                                              })}
                                          </span>
                                      </label>
                                  </div>
                              </div>`;
                          })}
                          ${
                              browserBotNames.length > 0 &&
                              html`<div class="onb-browser-row">
                                  <div class="samskara-health-head">
                                      <span class="samskara-health-text">
                                          <${Icon} name="globe" size=${14} stroke=${1.8} />
                                          <span>Browser</span>
                                          <span class="muted small">
                                              ${browserBotNames.join(", ")}
                                          </span>
                                      </span>
                                      ${
                                          workPlacement === "docker"
                                              ? html`<span class="mono small muted">
                                                    Computer browser
                                                </span>`
                                              : hostFooter.action === "install"
                                                ? html`<button
                                                      type="button"
                                                      class="text-action"
                                                      disabled=${camofoxBusy}
                                                      onClick=${onStartCamofox}
                                                  >
                                                      ${camofoxBusy ? "Starting…" : "Install Camofox"}
                                                  </button>`
                                                : hostFooter.action === "enable"
                                                  ? html`<button
                                                        type="button"
                                                        class="text-action"
                                                        disabled=${camofoxBusy}
                                                        onClick=${onEnableCamofox}
                                                    >
                                                        ${camofoxBusy ? "Enabling…" : "Enable Camofox"}
                                                    </button>`
                                                  : html`<span
                                                        class=${`mono small ${hostFooter.cls}`}
                                                    >
                                                        ${hostFooter.text}
                                                    </span>`
                                      }
                                  </div>
                                  ${
                                      workPlacement === "host" &&
                                      camofoxProg &&
                                      html`<div
                                          class=${`meter camofox-progress ${browserPackChecked ? "warn" : ""} ${camofoxProg.hasBytes ? "" : "indeterminate"}`}
                                          role="progressbar"
                                          aria-label=${camofoxProg.phaseLabel}
                                          aria-valuemin=${camofoxProg.hasBytes ? 0 : undefined}
                                          aria-valuemax=${camofoxProg.hasBytes ? 100 : undefined}
                                          aria-valuenow=${camofoxProg.hasBytes ? camofoxProg.percent : undefined}
                                      >
                                          <span
                                              style=${
                                                  camofoxProg.hasBytes
                                                      ? `transform:scaleX(${camofoxProg.ratio})`
                                                      : undefined
                                              }
                                          ></span>
                                      </div>`
                                  }
                              </div>`
                          }
                      </div>
                      <p class="muted small">
                          ${
                              workPlacement === "docker"
                                  ? "New pack bots work in Nadi's Computer."
                                  : "New pack bots work under ~/Nadi/bots/ and share ~/Nadi/shared/."
                          }
                      </p>`
            }
        </section>
        <${DetectedSkills} detectedSkills=${detectedSkills} />
        <${PackReceiptCard} receipt=${packReceipt} />
    </div>`;
}

// ─── Step 6: Phone ─────────────────────────────────────────────────────────────

export function StepPhone({ capabilities, capError, onRecheck, packReceipt }) {
    const [copied, setCopied] = useState(false);

    if (!capabilities) {
        return html`<div class="tg-section">
            <${PackReceiptCard} receipt=${packReceipt} />
            ${capError && html`<${ErrorRetry} message=${capError} onRetry=${onRecheck} />`}
            ${!capError && html`<${Loader} label="Checking phone access" />`}
        </div>`;
    }

    const tailscaleDetected = Boolean(capabilities.phone?.tailscaleDetected);
    const command = capabilities.phone?.command || "nadi phone --qr";

    const copyCommand = async () => {
        try {
            await navigator.clipboard.writeText(command);
            setCopied(true);
            setTimeout(() => setCopied(false), 1800);
        } catch {
            notify("error", "Could not copy the command.");
        }
    };

    return html`<div class="tg-section">
        <${PackReceiptCard} receipt=${packReceipt} />
        ${capError && html`<${ErrorRetry} message=${capError} onRetry=${onRecheck} />`}
        <div class="sheet-list">
            <div class="setting-row">
                <div class="setting-text">
                    <span>Tailscale</span>
                    <span>
                        ${
                            tailscaleDetected
                                ? "Open Nadi from your phone on your private network."
                                : "Needed for a private link to your phone. An app outside PATH may not be detected."
                        }
                    </span>
                </div>
                <span class=${`mono small ${tailscaleDetected ? "ok" : "muted"}`}>
                    ${tailscaleDetected ? "detected" : "not detected"}
                </span>
            </div>
            ${
                !tailscaleDetected &&
                html`<div class="setting-row onb-row-wrap">
                    <div class="setting-text">
                        <span>Get Tailscale</span>
                        <span class="mono">tailscale.com/download</span>
                    </div>
                    <a
                        class="button small"
                        href=${TAILSCALE_DOWNLOAD_URL}
                        target="_blank"
                        rel="noopener noreferrer"
                    >
                        Download
                    </a>
                </div>`
            }
            <div class="setting-row onb-row-wrap">
                <div class="setting-text">
                    <span>Run on this computer</span>
                    <code class="mono onb-command">${command}</code>
                </div>
                <button type="button" class="button small" onClick=${copyCommand}>
                    <${Icon} name=${copied ? "check" : "copy"} size=${13} stroke=${2} />
                    ${copied ? "Copied" : "Copy"}
                </button>
            </div>
        </div>
        <p class="muted small">
            Prints a private link, with a QR code, that signs your phone in once. Reachable later in Settings.
        </p>
    </div>`;
}

// ─── Completion summary ────────────────────────────────────────────────────────

function whereSummary(info, skipped) {
    const { current, pending, changeable } = info.omPlacement;

    if (pending) {
        return {
            text: changeable
                ? `${placementLabel(current)} now → ${placementLabel(pending)} after restart`
                : `${placementLabel(current)} · move blocked`,
            cls: "warn",
        };
    }

    if (skipped) {
        return { text: current ? `skipped (${placementLabel(current)})` : "skipped", cls: "muted" };
    }

    if (current && info.workPlacement && info.workPlacement !== current) {
        return {
            text: `Om: ${placementLabel(current)} · new bots: ${placementLabel(info.workPlacement)}`,
            cls: "muted",
        };
    }

    const shown = current ?? info.workPlacement;

    return { text: placementLabel(shown), cls: shown === "docker" ? "ok" : "muted" };
}

function summaryForStep(stepId, info) {
    const skipped = info.skipped.includes(stepId);

    switch (stepId) {
        case "model":
            return info.omModel
                ? { text: `${info.omModel.provider}/${info.omModel.modelId}`, cls: "ok" }
                : { text: "not set", cls: "muted" };

        case "where":
            return whereSummary(info, skipped);

        case "browser": {
            if (info.camofoxStatus?.state === "installed") {
                return info.camofoxStatus.enabled
                    ? { text: "Camofox · enabled", cls: "ok" }
                    : { text: "Camofox · not enabled", cls: "warn" };
            }

            if (info.camofoxStatus?.state === "installing") {
                const { hasBytes, percent } = camofoxProgress(info.camofoxStatus);

                return {
                    text: hasBytes ? `Camofox · ${percent}%` : "Camofox · installing",
                    cls: "warn",
                };
            }

            if (skipped) {
                return { text: "skipped", cls: "muted" };
            }

            return info.capabilities?.browser?.chromiumDetected
                ? { text: "Chrome · basic", cls: "muted" }
                : { text: "not detected", cls: "muted" };
        }

        case "memory":
            if (skipped) {
                return { text: "skipped", cls: "muted" };
            }

            return info.memoryChoice === "samskara"
                ? { text: "Samskara", cls: "ok" }
                : { text: "Nadi built-in", cls: "muted" };

        case "om": {
            const count = info.packReceipt?.installed?.length ?? 0;

            return count > 0
                ? { text: `${count} new ${count === 1 ? "bot" : "bots"}`, cls: "ok" }
                : { text: "Set up", cls: "ok" };
        }

        case "phone":
            if (skipped) {
                return { text: "skipped", cls: "muted" };
            }

            return info.capabilities?.phone?.tailscaleDetected
                ? { text: "Tailscale · detected", cls: "ok" }
                : { text: "Tailscale not detected", cls: "muted" };

        default:
            return { text: "", cls: "muted" };
    }
}

function StarterPrompt() {
    const [dismissed, setDismissed] = useState(false);
    const prompt =
        "Check my connected external history from the last couple of weeks and give me a short summary of what I'm actively working on.";

    return dismissed
        ? null
        : html`<div class="tg-section">
        <strong>Want Om to catch up? Copy or open this starter prompt:</strong>
        <p class="small">${prompt}</p>
        <div class="setting wrap">
            <${CopyPrompt} prompt=${prompt} label="Copy prompt" />
            <button type="button" class="button small" onClick=${() => setDismissed(true)}>
                Dismiss
            </button>
        </div>
    </div>`;
}

export function StepDone({
    onboardingState,
    historyConnected,
    omModel,
    workPlacement,
    omPlacement,
    capabilities,
    camofoxStatus,
    memoryChoice,
    packReceipt,
    supervised,
}) {
    const info = {
        skipped: onboardingState?.skipped ?? [],
        omModel,
        workPlacement,
        omPlacement,
        capabilities,
        camofoxStatus,
        memoryChoice,
        packReceipt,
    };

    return html`<div class="tg-section">
        <div class="sheet-list" role="status">
            ${ONBOARDING_STEPS.map((step) => {
                const sum = summaryForStep(step.id, info);

                return html`<div class="setting-row" key=${step.id}>
                    <div class="setting-text"><span>${step.title}</span></div>
                    <span class=${`mono small ${sum.cls}`}>${sum.text}</span>
                </div>`;
            })}
        </div>
        <${PackReceiptCard} receipt=${packReceipt} />
        <${OmPlacementBanner} placement=${omPlacement} supervised=${supervised} />
        ${historyConnected && html`<${StarterPrompt} />`}
        <p class="muted small">Everything here stays reachable in Settings.</p>
    </div>`;
}
