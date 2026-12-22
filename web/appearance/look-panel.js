// Appearance panel: docks beside the conversation on wide screens (sharing the right-panel slot with Files,
// Changes, Browser, and People) and covers the screen on phones. Also renders as a right-hand overlay drawer
// when editing an unsaved bot draft or dirty sheet without losing form state underneath.

import { useEffect, useMemo, useState } from "preact/hooks";
import { panelChange } from "../sessions/settings/shelf-state.js";
import { useBack } from "../shell/back.js";
import { SwitchLine } from "../shell/controls.js";
import { Face } from "../faces/face.js";
import { DEFAULT_COLORS, EYES, hashOf, parseHex, SHAPES, SKINS } from "../faces/params.js";
import {
    AVATAR_STYLES,
    buildAvatarPayload,
    PICKABLE_ACCESSORIES,
    pickRobotEyes,
    resolveAvatar,
    ROBOT_EYES,
    ROBOT_SHELLS,
    ROBOT_STYLES,
} from "../faces/robot/catalog.js";
import {
    actions,
    api,
    closeSettings,
    notify,
    panelsBeside,
    store,
} from "../sessions/stream/store.js";
import { composing, html, Icon, scrimPress } from "../shell/ui.js";
import { LookStage } from "./look-stage.js";

const STYLE_LABELS = {
    noid: "Nadi face",
    classic: "Classic",
    terminal: "Terminal",
    buddy: "Buddy",
};

const ACCESSORY_LABELS = {
    none: "None",
    crown: "Crown",
    headset: "Headset",
    cap: "Cap",
    glasses: "Glasses",
    wizard: "Wizard",
    beanie: "Beanie",
    antenna: "Antenna",
    om: "Om",
};

const SHELL_LABELS = {
    color: "Color",
    white: "White",
};

const EYE_LABELS = {
    bars: "Bars",
    wide: "Wide",
    dots: "Dots",
};

const PALETTE_TOKENS = [
    "--o-magenta",
    "--o-blue",
    "--o-cyan",
    "--o-green",
    "--o-yellow",
    "--o-orange",
    "--o-red",
];

/** Normalizes a CSS color string (`#rgb`, `#rrggbb`, or `rgb(r, g, b)`) into `#rrggbb`, else undefined. */
function normalizeCssHex(raw) {
    const text = String(raw ?? "").trim();
    const parsed = parseHex(text);

    if (parsed !== undefined) {
        return `#${parsed
            .map((ch) =>
                Math.round(ch * 255)
                    .toString(16)
                    .padStart(2, "0"),
            )
            .join("")}`;
    }

    const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(text);

    if (rgb !== null) {
        return `#${[rgb[1], rgb[2], rgb[3]]
            .map((part) =>
                Math.max(0, Math.min(255, Number(part)))
                    .toString(16)
                    .padStart(2, "0"),
            )
            .join("")}`;
    }

    return undefined;
}

/** Palette swatches derived from the active theme's tokens, deduplicated and padded with `DEFAULT_COLORS`. */
function themeSwatches() {
    const out = [];
    const seen = new Set();

    const add = (hex) => {
        if (!hex || seen.has(hex)) {
            return;
        }

        seen.add(hex);
        out.push(hex);
    };

    if (typeof document !== "undefined") {
        const computed = getComputedStyle(document.documentElement);

        for (const token of PALETTE_TOKENS) {
            add(normalizeCssHex(computed.getPropertyValue(token)));
        }
    }

    for (const fallback of DEFAULT_COLORS) {
        if (out.length >= 7) {
            break;
        }

        add(fallback.toLowerCase());
    }

    return out.slice(0, 7);
}

/** Short human summary for BotSheet and MeSheet headers, e.g. "Terminal · Om" or "Nadi face". */
export function appearanceSummary({ id = "", color, avatar, main = false } = {}) {
    const resolved = resolveAvatar({ id, color, avatar, main });

    if (resolved.kind === "noid") {
        return STYLE_LABELS.noid;
    }

    const parts = [STYLE_LABELS[resolved.style] ?? resolved.style];

    if (resolved.accessory && resolved.accessory !== "none") {
        parts.push(ACCESSORY_LABELS[resolved.accessory] ?? resolved.accessory);
    } else if (resolved.shell === "white") {
        parts.push("White");
    }

    return parts.join(" · ");
}

/**
 * Latest face for the signed-in person: prefer `users` (kept fresh by SSE `users` events), treating a self record
 * with no `face` as an empty face; fall back to `me.face` only when no self record exists in `users`.
 */
export function latestSelfFace(state = store.state) {
    const { me, users } = state;
    const self = me ? users?.find((each) => each.id === me.id) : undefined;

    return (self ? self.face : me?.face) ?? {};
}

/** Open the right-hand Appearance panel for a bot (`{ kind: "bot", id }`) or yourself (`{ kind: "me" }`). */
export function openLookPanel(target) {
    closeSettings();
    store.set({ ...panelChange("look"), lookPanel: target });
}

/** Close the right-hand Appearance panel. */
export function closeLookPanel() {
    if (document.documentElement.dataset.focus === "look-panel") {
        document.documentElement.dataset.focus = "pane";
    }

    store.set({ lookPanel: null });
}

/** Toggle the right-hand Appearance panel for `id` (a bot's anchor conversation id). */
export function toggleBotLook(id) {
    const current = store.state.lookPanel;

    if (current?.kind === "bot" && current.id === id) {
        closeLookPanel();
    } else {
        openLookPanel({ kind: "bot", id });
    }
}

/** Direct topbar button for the open bot conversation: opens or closes the right-hand Bot appearance panel. */
export function LookButton({ botSession }) {
    if (!botSession || store.state.me?.role !== "owner") {
        return null;
    }

    const active =
        store.state.lookPanel?.kind === "bot" && store.state.lookPanel.id === botSession.id;

    return html`<button
        type="button"
        class=${`icon-button look-topbar-button quiet-phone ${active ? "on" : ""}`}
        aria-label=${active ? "Close bot appearance" : "Bot appearance"}
        aria-pressed=${active ? "true" : "false"}
        title="Bot appearance"
        onClick=${() => toggleBotLook(botSession.id)}
    >
        <${Icon} name="palette" />
    </button>`;
}

function defaultColorFor(id) {
    return DEFAULT_COLORS[hashOf(String(id ?? "")) % DEFAULT_COLORS.length];
}

function sameAvatar(a, b) {
    if (a === b) {
        return true;
    }

    if (!a || !b) {
        return false;
    }

    return (
        a.style === b.style &&
        a.shell === b.shell &&
        a.accessory === b.accessory &&
        a.animated === b.animated &&
        pickRobotEyes(a.eyes) === pickRobotEyes(b.eyes)
    );
}

function randomPick(choices) {
    return choices[Math.floor(Math.random() * choices.length)];
}

function LookStylePicks({ face, resolved, onStyle, onRandomize }) {
    return html`<div class="look-section">
        <div class="look-section-head">
            <div class="label">Avatar style</div>
            ${
                resolved.kind === "robot" &&
                html`<button type="button" class="button small" onClick=${onRandomize}>
                    Randomize
                </button>`
            }
        </div>
        <div class="look-style-grid" role="group" aria-label="Avatar style">
            ${AVATAR_STYLES.map((style) => {
                const active = resolved.style === style;
                const previewAvatar = buildAvatarPayload(face, { style, animated: false });

                return html`<button
                    key=${style}
                    type="button"
                    class=${`look-tile ${active ? "on" : ""}`}
                    data-style=${style}
                    aria-pressed=${active ? "true" : "false"}
                    onClick=${() => onStyle(style)}
                >
                    <${Face}
                        ...${face}
                        avatar=${previewAvatar}
                        size=${44}
                        label=${STYLE_LABELS[style]}
                    />
                    <span class="look-tile-label">${STYLE_LABELS[style]}</span>
                </button>`;
            })}
        </div>
    </div>`;
}

function LookSegments({ label, choices, labels, selected, onPick }) {
    return html`<div class="look-section">
        <div class="label">${label}</div>
        <div class="segmented look-part-seg" role="group" aria-label=${label}>
            ${choices.map(
                (id) => html`<button
                    key=${id}
                    type="button"
                    class=${selected === id ? "on" : ""}
                    aria-pressed=${selected === id ? "true" : "false"}
                    onClick=${() => onPick(id)}
                >
                    ${labels[id]}
                </button>`,
            )}
        </div>
    </div>`;
}

/** Shared body of the appearance editor: used in the docked `LookPanel` and the draft `LookOverlay`. */
function LookEditor({
    title,
    beside,
    id,
    label,
    isMain = false,
    isPerson = false,
    initial,
    primaryLabel = "Save",
    saving = false,
    error = "",
    onSubmit,
    onClose,
}) {
    const [opening] = useState(() => ({
        color: initial.color ?? "",
        skin: initial.skin ?? "",
        eyes: initial.eyes ?? "",
        shape: initial.shape ?? "",
        avatar: initial.avatar === null ? null : initial.avatar ? { ...initial.avatar } : undefined,
        avatarEdited: Boolean(initial.avatarEdited),
    }));
    const [tab, setTab] = useState("style");
    const [color, setColor] = useState(opening.color);
    const [skin, setSkin] = useState(opening.skin);
    const [eyes, setEyes] = useState(opening.eyes);
    const [shape, setShape] = useState(opening.shape);
    const [avatar, setAvatar] = useState(
        opening.avatar === null ? null : opening.avatar ? { ...opening.avatar } : undefined,
    );
    const [avatarEdited, setAvatarEdited] = useState(opening.avatarEdited);

    const [previewReset, setPreviewReset] = useState(0);

    const effectiveColor = color || defaultColorFor(id);
    const face = {
        id,
        color: effectiveColor,
        skin: skin || undefined,
        eyes: eyes || undefined,
        shape: shape || undefined,
        avatar: avatar ?? undefined,
        main: isMain,
    };
    const resolved = resolveAvatar(face);
    const isRobot = resolved.kind === "robot";
    const accessories = useMemo(
        () =>
            isMain
                ? ["none", "om", ...PICKABLE_ACCESSORIES.filter((acc) => acc !== "none")]
                : PICKABLE_ACCESSORIES,
        [isMain],
    );
    const swatches = useMemo(() => themeSwatches(), [store.state.themeList]);

    const colorChanged = (color ?? "") !== opening.color;
    const sdfChanged =
        (skin ?? "") !== opening.skin ||
        (eyes ?? "") !== opening.eyes ||
        (shape ?? "") !== opening.shape;
    const avatarDiffers =
        avatarEdited &&
        (avatar === null
            ? opening.avatar !== undefined || opening.avatarEdited
            : !sameAvatar(avatar, opening.avatar));
    const dirty = colorChanged || sdfChanged || avatarDiffers || (avatarEdited && avatar === null);

    const editAvatar = (patch) => {
        setAvatar(buildAvatarPayload(face, patch));
        setAvatarEdited(true);
    };

    const randomize = () => {
        editAvatar({
            style: randomPick(ROBOT_STYLES),
            shell: randomPick(ROBOT_SHELLS),
            accessory: resolved.accessory === "om" ? "om" : randomPick(PICKABLE_ACCESSORIES),
            eyes: randomPick(ROBOT_EYES),
        });
        // A different color guarantees a different combination without retrying a roll.
        setColor(randomPick(swatches.filter((hex) => hex !== resolved.color)));
    };

    const resetToDefault = () => {
        setAvatar(null);
        setAvatarEdited(true);
        setSkin("");
        setEyes("");
        setShape("");

        if (isPerson) {
            setColor("");
        }

        setPreviewReset((n) => n + 1);
    };

    const submit = () => {
        onSubmit({
            color,
            skin,
            eyes,
            shape,
            avatar,
            avatarEdited,
            colorChanged,
            sdfChanged,
        });
    };

    const colorSection = html`<div class="look-section">
        <div class="look-section-head">
            <span class="label">Color</span>
            ${
                isPerson &&
                color !== "" &&
                html`<button
                    type="button"
                    class="button small"
                    onClick=${() => setColor("")}
                >
                    From id
                </button>`
            }
        </div>
        <div class="look-swatches" role="group" aria-label="Color">
            ${swatches.map((hex) => {
                const active = effectiveColor.toLowerCase() === hex.toLowerCase();

                return html`<button
                    key=${hex}
                    type="button"
                    class=${`look-swatch ${active ? "on" : ""}`}
                    style=${`--swatch:${hex}`}
                    aria-label=${`Color ${hex}`}
                    aria-pressed=${active ? "true" : "false"}
                    onClick=${() => setColor(hex)}
                ></button>`;
            })}
            <label
                class=${`look-swatch look-swatch-custom ${!swatches.includes(effectiveColor.toLowerCase()) ? "on" : ""}`}
                style=${`--swatch:${effectiveColor}`}
                title="Custom color"
            >
                <input
                    type="color"
                    aria-label="Custom color"
                    value=${effectiveColor}
                    onInput=${(event) => setColor(event.currentTarget.value.toLowerCase())}
                />
                <${Icon} name="palette" size=${14} />
            </label>
        </div>
    </div>`;

    const accessoryGrid = (wide) => html`<div
        class=${`look-acc-grid ${wide ? "wide" : ""}`}
        role="group"
        aria-label="Accessories"
    >
        ${accessories.map((acc) => {
            const active = resolved.accessory === acc;
            const previewAvatar = {
                style: resolved.style,
                shell: resolved.shell,
                accessory: acc,
                eyes: resolved.eyes,
                animated: false,
            };

            return html`<button
                key=${acc}
                type="button"
                class=${`look-tile ${active ? "on" : ""}`}
                data-accessory=${acc}
                aria-pressed=${active ? "true" : "false"}
                onClick=${() => editAvatar({ accessory: acc })}
            >
                <${Face}
                    id=${id}
                    color=${effectiveColor}
                    avatar=${previewAvatar}
                    main=${isMain}
                    size=${wide ? 50 : 42}
                    label=${ACCESSORY_LABELS[acc]}
                />
                <span class="look-tile-label">${ACCESSORY_LABELS[acc]}</span>
            </button>`;
        })}
    </div>`;

    const sdfSelect = (fieldLabel, value, list, onChange) => html`<div class="field">
        <div class="label">${fieldLabel}</div>
        <select
            value=${value}
            aria-label=${fieldLabel}
            onChange=${(event) => onChange(event.currentTarget.value)}
        >
            <option value="">${isPerson ? "From your id" : "From its name"}</option>
            ${list.map((each) => html`<option value=${each}>${each}</option>`)}
        </select>
    </div>`;

    return html`
        <header class="look-head">
            ${
                !beside &&
                html`<button
                    type="button"
                    class="icon-button look-back"
                    aria-label="Back"
                    title="Back"
                    onClick=${onClose}
                >
                    <${Icon} name="back" size=${22} />
                </button>`
            }
            <h2>${title}</h2>
            ${
                beside &&
                html`<button
                    type="button"
                    class="icon-button"
                    aria-label="Close appearance"
                    title="Close"
                    onClick=${onClose}
                >
                    <${Icon} name="close" />
                </button>`
            }
        </header>
        <div class="look-scroll">
            <${LookStage}
                key=${`${resolved.style}:${previewReset}`}
                resolved=${resolved}
                face=${{ ...face, size: beside ? 168 : 156, label }}
            />

            <div class="segmented look-tabs" role="tablist" aria-label="Appearance sections">
                <button
                    type="button"
                    role="tab"
                    class=${tab === "style" ? "on" : ""}
                    aria-selected=${tab === "style" ? "true" : "false"}
                    onClick=${() => setTab("style")}
                >
                    Style
                </button>
                <button
                    type="button"
                    role="tab"
                    class=${tab === "customize" ? "on" : ""}
                    aria-selected=${tab === "customize" ? "true" : "false"}
                    onClick=${() => setTab("customize")}
                >
                    Customize
                </button>
            </div>

            ${
                tab === "style"
                    ? html`
                          <${LookStylePicks}
                              face=${face}
                              resolved=${resolved}
                              onStyle=${(style) => editAvatar({ style })}
                              onRandomize=${randomize}
                          />

                          <div class="look-section">
                              <${SwitchLine}
                                  label="Animated"
                                  info="Head movement, blinks, and reactions. Off keeps this avatar still; global Motion in Settings → Appearance still wins."
                                  on=${resolved.animated}
                                  onChange=${(next) => editAvatar({ animated: next })}
                              />
                          </div>

                          ${
                              isRobot &&
                              html`<div class="look-section">
                                  <div class="label">Quick customizations</div>
                                  ${accessoryGrid(false)}
                              </div>`
                          }
                          ${colorSection}
                      `
                    : html`
                          ${
                              isRobot
                                  ? html`
                                        <${LookSegments}
                                            label="Shell"
                                            choices=${ROBOT_SHELLS}
                                            labels=${SHELL_LABELS}
                                            selected=${resolved.shell}
                                            onPick=${(shell) => editAvatar({ shell })}
                                        />
                                        ${
                                            resolved.style === "classic" &&
                                            html`<${LookSegments}
                                                label="Eyes"
                                                choices=${ROBOT_EYES}
                                                labels=${EYE_LABELS}
                                                selected=${resolved.eyes}
                                                onPick=${(eyes) => editAvatar({ eyes })}
                                            />`
                                        }

                                        <div class="look-section">
                                            <div class="label">Accessories</div>
                                            ${accessoryGrid(true)}
                                        </div>
                                        ${colorSection}
                                    `
                                  : html`
                                        <div class="look-section look-sdf-picks">
                                            ${sdfSelect("Skin", skin, SKINS, setSkin)}
                                            ${sdfSelect("Eyes", eyes, EYES, setEyes)}
                                            ${sdfSelect("Shape", shape, SHAPES, setShape)}
                                        </div>
                                        ${colorSection}
                                    `
                          }
                      `
            }
            ${error && html`<p class="error" role="alert">${error}</p>`}
        </div>
        <footer class="look-panel-footer">
            <button
                type="button"
                class="button small"
                disabled=${saving}
                onClick=${resetToDefault}
            >
                Reset
            </button>
            <div class="look-panel-actions">
                <button type="button" class="button" disabled=${saving} onClick=${onClose}>
                    Cancel
                </button>
                <button
                    type="button"
                    class="button primary"
                    disabled=${!dirty || saving}
                    onClick=${submit}
                >
                    ${saving ? "Saving…" : primaryLabel}
                </button>
            </div>
        </footer>
    `;
}

async function saveBotLook(id, bot, draft) {
    const body = {
        ...(draft.colorChanged ? { color: draft.color } : {}),
        ...(draft.sdfChanged ? { skin: draft.skin, eyes: draft.eyes, shape: draft.shape } : {}),
        ...(draft.avatarEdited ? { avatar: draft.avatar } : {}),
    };

    const saved = await actions.updateBot(id, body);

    // A quick reopen must not depend on the session-list event arriving first.
    store.set((state) => ({
        sessions: state.sessions.map((session) =>
            session.id === id && session.bot === bot ? { ...session, bot: saved } : session,
        ),
    }));
}

/** Docked right-hand Appearance panel beside the conversation (or full-screen push panel on phones). */
export function LookPanel({ leaving = false }) {
    const { lookPanel, sessions, me } = store.state;
    const beside = panelsBeside();
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState("");

    useBack(!beside && lookPanel !== null, closeLookPanel);

    useEffect(() => {
        const onKey = (event) => {
            if (event.key === "Escape" && !composing(event)) {
                event.preventDefault();
                closeLookPanel();
            }
        };

        addEventListener("keydown", onKey);

        return () => removeEventListener("keydown", onKey);
    }, []);

    if (!lookPanel) {
        return null;
    }

    const isPerson = lookPanel.kind === "me";
    const botSession = isPerson
        ? null
        : sessions.find((session) => session.id === lookPanel.id && session.bot !== undefined);
    const bot = botSession?.bot;

    if (!isPerson && !bot) {
        return null;
    }

    const title = isPerson ? "Your appearance" : "Bot appearance";
    const id = isPerson ? (me?.id ?? "") : bot.id;
    const label = isPerson ? (me?.name ?? "You") : bot.name;
    const isMain = !isPerson && bot.main === true;
    const selfFace = isPerson ? latestSelfFace(store.state) : null;
    const initial = isPerson
        ? {
              color: selfFace.color ?? "",
              skin: selfFace.skin ?? "",
              eyes: selfFace.eyes ?? "",
              shape: selfFace.shape ?? "",
              avatar: selfFace.avatar,
          }
        : {
              color: bot.color ?? "",
              skin: bot.skin ?? "",
              eyes: bot.eyes ?? "",
              shape: bot.shape ?? "",
              avatar: bot.avatar,
          };

    const handleSave = async (draft) => {
        setSaving(true);
        setError("");

        try {
            if (isPerson) {
                const facePayload = {
                    color: draft.color,
                    skin: draft.skin,
                    eyes: draft.eyes,
                    shape: draft.shape,
                    ...(draft.avatarEdited ? { avatar: draft.avatar } : {}),
                };

                await api("me", { face: facePayload });
                const hello = await api("me");

                store.set({ me: hello.user, users: hello.users });
            } else {
                await saveBotLook(botSession.id, bot, draft);
            }

            notify("info", "Appearance saved.");
            closeLookPanel();
        } catch (failure) {
            const message = failure?.message ?? String(failure);

            setError(message);
            notify("error", message);
        } finally {
            setSaving(false);
        }
    };

    return html`<section
        class=${`look-panel window ${leaving ? "leaving" : ""}`}
        data-part="look-panel"
        data-state=${leaving ? "closing" : undefined}
        role=${beside ? "region" : "dialog"}
        aria-modal=${beside ? undefined : "true"}
        aria-label=${title}
        tabindex="-1"
        inert=${leaving}
    >
        <${LookEditor}
            key=${`${lookPanel.kind}:${id}`}
            title=${title}
            beside=${beside}
            id=${id}
            label=${label}
            isMain=${isMain}
            isPerson=${isPerson}
            initial=${initial}
            primaryLabel="Save"
            saving=${saving}
            error=${error}
            onSubmit=${handleSave}
            onClose=${closeLookPanel}
        />
    </section>`;
}

/**
 * Right-hand overlay drawer for editing appearance inside an unsaved BotSheet (new bot or dirty draft)
 * or dirty MeSheet without discarding the underlying form's edits.
 */
export function LookOverlay({
    title,
    id,
    label,
    isMain = false,
    isPerson = false,
    initial,
    onApply,
    onClose,
}) {
    const beside = panelsBeside();

    useBack(true, onClose);

    useEffect(() => {
        const onKey = (event) => {
            if (event.key === "Escape" && !composing(event)) {
                event.preventDefault();
                event.stopPropagation();
                onClose();
            }
        };

        addEventListener("keydown", onKey, true);

        return () => removeEventListener("keydown", onKey, true);
    }, [onClose]);

    return html`<div
        class="overlay look-overlay"
        onMouseDown=${scrimPress(onClose)}
        onTouchStart=${(event) => event.stopPropagation()}
    >
        <section
            class="look-panel look-panel-overlay window"
            data-part="look-panel"
            role="dialog"
            aria-modal="true"
            aria-label=${title}
            tabindex="-1"
        >
            <${LookEditor}
                title=${title}
                beside=${beside}
                id=${id}
                label=${label}
                isMain=${isMain}
                isPerson=${isPerson}
                initial=${initial}
                primaryLabel="Apply"
                onSubmit=${(draft) => {
                    onApply(draft);
                    onClose();
                }}
                onClose=${onClose}
            />
        </section>
    </div>`;
}
