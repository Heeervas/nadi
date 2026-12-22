// Generated from src/server/extensions/nadi-radar/blocks.tsx by scripts/build-tsx.mjs — do not edit directly.
// The Radar's declarative blocks and its card, drawn from the stored JSON only (never as HTML). The inline chat card,
// the Radar page and the Session Shelf all draw cards with these.
import { Fragment, h } from "preact";
import { useState } from "preact/hooks";
const BUTTON_TONE = { primary: " primary", danger: " danger", default: "" };
/** The app's icons (`web/shell/ui.js`) for the card's own controls, drawn inline so a card needs no `nadi`. */
const GLYPHS = {
    pin: "M9 4h6M10 4v6l-3 4h10l-3-4V4M12 14v6",
    expand: "M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7",
    shrink: "M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7",
    chat: "M21 12a8 8 0 01-11.6 7.1L4 20l1-4.6A8 8 0 1121 12z",
    close: "M6 6l12 12M18 6L6 18",
    undo: "M9 14L4 9l5-5M4 9h11a5 5 0 010 10h-4",
    artifact: "M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 01-1 1H5a1 1 0 01-1-1V7a1 1 0 011-1h5",
    reload: "M20 12a8 8 0 11-2.3-5.7M20 4v5h-5",
};

/** One of the card's own controls: an icon named by `aria-label` (and `title`, its tooltip). */
export const IconButton = ({ glyph, label, kind, pressed, disabled, onClick }) =>
    h(
        "button",
        {
            type: "button",
            class: "icon-button radar-icon-btn",
            "data-kind": kind,
            "aria-label": label,
            title: label,
            "aria-pressed": pressed,
            disabled: disabled,
            onClick: onClick,
        },
        h(
            "svg",
            {
                width: "16",
                height: "16",
                viewBox: "0 0 24 24",
                fill: "none",
                stroke: "currentColor",
                "stroke-width": "2",
                "stroke-linecap": "round",
                "stroke-linejoin": "round",
                "aria-hidden": "true",
            },
            h("path", { d: GLYPHS[glyph] }),
        ),
    );
const Header = ({ block }) =>
    h(
        "div",
        { class: "radar-header", "data-tone": block.tone ?? "neutral" },
        h(
            "div",
            { class: "radar-header-line" },
            h("strong", { class: "radar-title" }, block.title),
            block.badge && h("span", { class: "radar-badge" }, block.badge),
        ),
        block.subtitle && h("div", { class: "radar-subtitle" }, block.subtitle),
        block.meta && h("div", { class: "radar-header-meta muted small" }, block.meta),
    );
const KeyValue = ({ block }) =>
    h(
        "dl",
        { class: "radar-kv" },
        block.rows.map((row, at) =>
            h(
                Fragment,
                { key: at },
                h("dt", null, row.label),
                h("dd", { class: row.mono ? "mono" : undefined }, row.value),
            ),
        ),
    );
const KpiRow = ({ block }) =>
    h(
        "div",
        { class: "radar-kpis" },
        block.items.map((item, at) =>
            h(
                "div",
                { key: at, class: "radar-kpi", "data-tone": item.tone ?? "neutral" },
                h("span", { class: "radar-kpi-value" }, item.value),
                h("span", { class: "radar-kpi-label" }, item.label),
                item.delta && h("span", { class: "radar-kpi-delta" }, item.delta),
            ),
        ),
    );
const Checklist = ({ block, index, onToggleCheck, busy }) =>
    h(
        "ul",
        { class: "radar-checklist" },
        block.items.map((item) =>
            h(
                "li",
                { key: item.id },
                h(
                    "label",
                    { class: "radar-check", "data-done": String(item.done) },
                    h("input", {
                        type: "checkbox",
                        checked: item.done,
                        disabled: !onToggleCheck || busy,
                        onChange: () => onToggleCheck?.(index, item.id),
                    }),
                    h("span", null, item.label),
                ),
            ),
        ),
    );

const actionLabel = (action, pinned, dismissed) => {
    if (action.kind === "pin" && pinned) {
        return "Unpin";
    }

    if (action.kind === "dismiss" && dismissed) {
        return "Restore";
    }

    return action.label;
};

/** An `open-artifact` button with no artifact to open stays off. */
const cannotRun = (action, artifactRef) =>
    action.kind === "open-artifact" && !artifactRef && !action.payload;

export const artifactDestination = (action, ref) => action.payload || ref?.artifactId;
const isCustom = (action) => action.kind === "custom";

function ActionBar({ block, onAction, busy }) {
    const actions = block.actions.filter(isCustom);

    if (!actions.length) {
        return null;
    }

    return h(
        "div",
        { class: "radar-actions" },
        actions.map((action) =>
            h(
                "button",
                {
                    key: action.id,
                    type: "button",
                    class: `button small${BUTTON_TONE[action.tone ?? "default"]}`,
                    "data-kind": action.kind,
                    disabled: !onAction || busy,
                    onClick: () => onAction?.(action),
                },
                action.label,
            ),
        ),
    );
}

const PREVIEW = 240;

/** Copy to the clipboard, else through a selected text area. */
async function copyText(text) {
    if (navigator.clipboard?.writeText) {
        return navigator.clipboard.writeText(text);
    }

    const area = document.createElement("textarea");

    area.value = text;
    area.style.cssText = "position:fixed;opacity:0;top:0;left:0";
    document.body.append(area);
    area.select();
    const ok = document.execCommand("copy");

    area.remove();

    if (!ok) {
        throw new Error("Could not copy.");
    }
}

/** A draft the owner reads and copies: plain text, folded to a preview until opened. */
function Draft({ block }) {
    const [open, setOpen] = useState(block.expanded === true);
    const [copied, setCopied] = useState("");
    const long = block.text.length > PREVIEW || block.text.split("\n").length > 3;
    const copy = () =>
        copyText(block.text).then(
            () => setCopied("Copied"),
            () => setCopied("Copy failed"),
        );

    return h(
        "section",
        { class: "radar-draft", "data-open": String(open || !long) },
        h(
            "div",
            { class: "radar-draft-head" },
            h(
                "div",
                { class: "radar-draft-meta" },
                h("strong", { class: "radar-draft-title" }, block.title),
                block.meta && h("span", { class: "muted small" }, block.meta),
            ),
            h(
                "div",
                { class: "radar-actions" },
                long &&
                    h(
                        "button",
                        { type: "button", class: "button small", onClick: () => setOpen(!open) },
                        open ? "Hide" : "Show",
                    ),
                h(
                    "button",
                    {
                        type: "button",
                        class: "button small",
                        "data-kind": "copy",
                        "aria-live": "polite",
                        onClick: copy,
                    },
                    copied || "Copy",
                ),
            ),
        ),
        h(
            "div",
            { class: "radar-draft-text" },
            open || !long ? block.text : `${block.text.slice(0, PREVIEW)}…`,
        ),
    );
}

const BLOCKS = {
    header: Header,
    "key-value": KeyValue,
    "kpi-row": KpiRow,
    checklist: Checklist,
    "action-bar": ActionBar,
    draft: Draft,
};

/** The six declarative blocks, in order; a type this version does not know draws nothing. */
export function DeclarativeBlocks({ blocks, ...handlers }) {
    // Keep original indices: checklist mutations address the stored block, not its visible rank.
    if (
        !blocks.some((block) =>
            block.type === "action-bar"
                ? block.actions.some(isCustom)
                : Object.hasOwn(BLOCKS, block.type),
        )
    ) {
        return null;
    }

    return h(
        "div",
        { class: "radar-blocks" },
        blocks.map((block, index) => {
            const Draw = BLOCKS[block.type];

            return Draw && h(Draw, { key: index, block: block, index: index, ...handlers });
        }),
    );
}

const RELATIVE = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
const NARROW = new Intl.RelativeTimeFormat(undefined, { numeric: "auto", style: "narrow" });
const STEPS = [
    ["day", 86_400_000],
    ["hour", 3_600_000],
    ["minute", 60_000],
];

function ago(at, now, format) {
    const elapsed = Math.max(0, now - at);
    const [unit, size] = STEPS.find(([, ms]) => elapsed >= ms) ?? ["minute", 60_000];

    return format.format(-Math.floor(elapsed / size), unit);
}

/** "updated 5 minutes ago", for a live card. */
export const updatedAgo = (at, now = Date.now()) => `updated ${ago(at, now, RELATIVE)}`;
/** A widget card's quiet time: "5 min ago", the whole of it on hover. */
const When = ({ at }) =>
    h("span", { class: "radar-when", title: updatedAgo(at) }, ago(at, Date.now(), NARROW));

/** A bot can name the card's own artifact or link to other artifacts in the same chat. */
function artifactTools(card, actions) {
    const ref = card.artifactRef;
    const destinations = new Map();

    for (const link of actions.filter((action) => action.kind === "open-artifact")) {
        const id = artifactDestination(link, ref);

        if (!destinations.has(id)) {
            destinations.set(id, link);
        }
    }

    if (ref && !destinations.has(ref.artifactId)) {
        destinations.set(ref.artifactId, {
            id: "open-artifact",
            kind: "open-artifact",
            label: "Open artifact",
        });
    }

    return [...destinations.values()];
}

function CardTools({ card, onAction, busy, headerExtra, toolsExtra, currentConversationId }) {
    const actions = card.blocks.flatMap((block) =>
        block.type === "action-bar" ? block.actions : [],
    );
    const dismissed = card.status === "dismissed";
    const icon = (action, glyph, pressed) =>
        onAction &&
        h(IconButton, {
            glyph: glyph,
            label: actionLabel(action, card.pinned, dismissed),
            kind: action.kind,
            pressed: pressed,
            disabled: busy || cannotRun(action, card.artifactRef),
            onClick: () => onAction(action),
        });

    const tool = (kind, glyph, label, pressed) => {
        const declared = actions.find((action) => action.kind === kind);

        return icon(declared ?? { id: kind, kind, label }, glyph, pressed);
    };

    return h(
        Fragment,
        null,
        headerExtra,
        tool("pin", "pin", "Pin", card.pinned),
        artifactTools(card, actions).map((action) => icon(action, "artifact")),
        card.sessionId !== undefined &&
            card.sessionId !== currentConversationId &&
            tool("open-session", "chat", "Open chat"),
        toolsExtra,
        tool("dismiss", dismissed ? "undo" : "close", "Dismiss"),
    );
}

/** A widget owns its own title and frame. Both layouts share the same controls and blocks. */
function CardBody(props) {
    const { card, widgetSlot } = props;
    const tools = h(CardTools, { ...props });
    const at = card.contentUpdatedAt ?? card.updatedAt;

    if (widgetSlot) {
        return widgetSlot(h(Fragment, null, h(When, { at: at }), tools));
    }

    return h(
        Fragment,
        null,
        h(
            "div",
            { class: "radar-card-head" },
            h("span", { class: "radar-chip" }, card.category),
            card.role === "inbox" && h("span", { class: "radar-chip" }, "inbox"),
            card.pinned && h("span", { class: "radar-chip on" }, "pinned"),
            card.status !== "active" && h("span", { class: "radar-chip" }, card.status),
            h("span", { class: "radar-fresh" }, updatedAgo(at)),
            h("div", { class: "radar-card-tools" }, tools),
        ),
        card.blocks[0]?.type !== "header" && h("strong", { class: "radar-title" }, card.title),
        card.summary && h("p", { class: "radar-summary" }, card.summary),
    );
}

/**
 * A card, declarative or a widget (`widgetSlot`). `note` says how live it is (an error, with `onRetry`). Slots let other
 * modules add parts.
 */
export function RadarCardView({ note, onRetry, footer, ...props }) {
    const { card, onAction, onToggleCheck, busy } = props;

    return h(
        "article",
        {
            class: "radar-card",
            "data-part": "radar-card",
            "data-card-id": card.id,
            "data-status": card.status,
            "data-pinned": String(card.pinned),
            "data-category": card.category,
            "data-surface": card.surface ?? "default",
            "data-widget": props.widgetSlot ? "true" : undefined,
            "aria-label": card.title,
        },
        h(CardBody, { ...props }),
        h(DeclarativeBlocks, {
            blocks: card.blocks,
            onAction: onAction,
            onToggleCheck: onToggleCheck,
            busy: busy,
        }),
        footer,
        note &&
            h(
                "div",
                { class: "muted small", role: "status" },
                note,
                " ",
                onRetry &&
                    h(
                        "button",
                        { type: "button", class: "text-action", onClick: onRetry },
                        "Retry",
                    ),
            ),
    );
}
