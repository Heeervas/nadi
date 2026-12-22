/**
 * Form controls that design.md names: chips for picking several (one by one, or as a set with All and None), a line
 * with a switch for one on/off choice, and an (i) button that keeps help out of the way until it is asked for.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { useBack } from "./back.js";
import { useDragToClose } from "./gestures.js";
import { BOTTOM_SHEETS, composing, html, Icon, scrimPress, Switch } from "./ui.js";

let tips = 0;

/** One choice among several picked from a set: filled and leading with a check when picked. */
/** `tone` marks a chip that needs a look ("warn": excluded, missing) or one that cannot work here ("dim"). */
export function ChipPick({
    label,
    dataKey,
    on,
    onToggle,
    disabled = false,
    title,
    tone,
    mixed = false,
    children,
}) {
    // `mixed`: several things share the chip and only some have it.
    let pressed = on ? "true" : "false";

    if (mixed && !on) {
        pressed = "mixed";
    }

    return html`<button
        type="button"
        class=${`chip pick ${on ? "on" : ""} ${tone ?? ""} ${mixed ? "mixed" : ""}`}
        data-key=${dataKey}
        aria-pressed=${pressed}
        title=${title}
        disabled=${disabled}
        onClick=${() => onToggle(!on)}
    >
        <span class="chip-check" aria-hidden="true">
            <${Icon} name="check" size=${13} stroke=${2.4} />
        </span>
        <span>${label}</span>
        ${children}
    </button>`;
}

/**
 * One on/off choice in a form: its words on the left, the switch on the right. The row is the switch's label, so a tap
 * on the words reaches the switch itself and does nothing while the switch is disabled (also by a saving fieldset).
 */
export function SwitchLine({ label, info, on, onChange, disabled = false }) {
    return html`<label class="switch-line">
        <span class="switch-line-text">
            <span>${label}</span>
            ${info && html`<${InfoTip} label=${label}>${info}<//>`}
        </span>
        <${Switch} on=${on} label=${label} disabled=${disabled} onChange=${() => onChange(!on)} />
    </label>`;
}

/**
 * An (i) after a label that shows a short explanation: on hover with a mouse, and on a tap or Enter anywhere. Help that
 * a person needs once lives here, not as a line of text under every control. Escape, a tap elsewhere or a second tap
 * closes it. The bubble is placed on the screen, kept inside it, and named by the button (`aria-describedby`).
 */
export function InfoTip({ label, children }) {
    const [open, setOpen] = useState(false);
    const [pinned, setPinned] = useState(false);
    const [place, setPlace] = useState(null);
    const [id] = useState(() => `tip-${++tips}`);
    const button = useRef(null);
    const bubble = useRef(null);
    const shown = open || pinned;

    // The bubble is a popover: it sits in the top layer, above sheets and out of their transforms, at screen points.
    // It exists only while shown, so its words never join the name of a label it sits in.
    useLayoutEffect(() => {
        const tip = bubble.current;

        if (!shown || !tip || !button.current) {
            setPlace(null);

            return;
        }

        tip.matches(":popover-open") || tip.showPopover();
        const anchor = button.current.getBoundingClientRect();
        const box = tip.getBoundingClientRect();
        const margin = 8;
        const left = Math.min(
            Math.max(margin, anchor.left + anchor.width / 2 - box.width / 2),
            window.innerWidth - box.width - margin,
        );
        const below = anchor.bottom + 6;
        const top =
            below + box.height > window.innerHeight - margin ? anchor.top - box.height - 6 : below;

        setPlace({ left, top });
    }, [shown]);

    useEffect(() => {
        if (!pinned) {
            return;
        }

        const close = (event) => {
            if (event.type === "keydown" && event.key !== "Escape") {
                return;
            }

            if (event.type === "pointerdown" && button.current?.contains(event.target)) {
                return;
            }

            if (event.type === "keydown") {
                event.stopPropagation();
                button.current?.focus();
            }

            setPinned(false);
            setOpen(false);
        };

        document.addEventListener("pointerdown", close, true);
        document.addEventListener("keydown", close, true);
        window.addEventListener("scroll", close, true);

        return () => {
            document.removeEventListener("pointerdown", close, true);
            document.removeEventListener("keydown", close, true);
            window.removeEventListener("scroll", close, true);
        };
    }, [pinned]);

    return html`<span class="info-tip">
        <button
            type="button"
            class="info-tip-button"
            ref=${button}
            aria-label=${`About ${label}`}
            aria-expanded=${shown ? "true" : "false"}
            aria-describedby=${shown ? id : undefined}
            onClick=${(event) => {
                event.preventDefault();
                event.stopPropagation();
                setPinned(!pinned);
            }}
            onPointerEnter=${(event) => event.pointerType === "mouse" && setOpen(true)}
            onPointerLeave=${(event) => event.pointerType === "mouse" && setOpen(false)}
        >
            <${Icon} name="info" size=${15} stroke=${1.8} />
        </button>
${
    shown &&
    html`<span
                class="info-tip-bubble"
                id=${id}
                role="tooltip"
                popover="manual"
                ref=${bubble}
                style=${place ? `left:${place.left}px;top:${place.top}px` : "visibility:hidden"}
                >${children}</span
            >`
}
    </span>`;
}

const PROSE_CATEGORIES = new Set(["Project", "General", "Other", "Custom"]);

/**
 * A titled set of chips with All and None in its head, a count of what is picked, and a filter once the set is long.
 * All and None act on the chips the filter shows that can change. `items`: `{ key, label, on, tone, note, title,
 * disabled, skipAll, section }`; `onChange(keys, on)` gets every key that a tap changes, so All is one update. When
 * `collapsible` is true and at least two named sections exist, each section gets an accordion header with its own All
 * and None. `allowAll = false` hides the top-level All button; `maxAdd` disables a category All that would exceed it.
 */
export function ChipSet({
    title,
    info,
    badge,
    items,
    onChange,
    disabled = false,
    filterAt = 12,
    empty,
    collapsible = false,
    allowAll = true,
    maxAdd = undefined,
    openSections = undefined,
    sectionSwitch = false,
    invertSectionSwitch = false,
}) {
    const [query, setQuery] = useState("");
    const [toggled, setToggled] = useState({});

    useEffect(() => {
        if (!openSections || openSections.length === 0) {
            return;
        }

        setToggled((prev) => {
            const next = { ...prev };
            let changed = false;

            for (const name of openSections) {
                if (next[name] !== true) {
                    next[name] = true;
                    changed = true;
                }
            }

            return changed ? next : prev;
        });
    }, [openSections]);
    const needle = query.trim().toLowerCase();
    const shown = needle
        ? items.filter(({ key, label }) => `${key} ${label ?? ""}`.toLowerCase().includes(needle))
        : items;
    // All and None leave alone what cannot change, and All skips what cannot work here (a dim or skipAll chip).
    const open = shown.filter((item) => !item.disabled);
    const wanted = open.filter((item) => item.tone !== "dim" && !item.skipAll);
    const picked = items.filter(({ on }) => on).length;

    const set = (on) => {
        const keys = (on ? wanted : open).filter((item) => item.on !== on).map(({ key }) => key);

        if (keys.length > 0) {
            onChange(keys, on);
        }
    };

    const long = items.length >= filterAt;
    const all = html`<${AllNone}
        label=${`${title}${needle ? " shown" : ""}`}
        canAll=${wanted.some(({ on }) => !on)}
        canNone=${open.some(({ on }) => on)}
        allowAll=${allowAll}
        onPick=${set}
    />`;

    const renderItem = (item) => html`<${ChipPick}
        key=${item.key}
        dataKey=${item.key}
        label=${item.label ?? item.key}
        on=${item.on}
        tone=${item.tone}
        title=${item.title}
        disabled=${item.disabled}
        onToggle=${(on) => onChange([item.key], on)}
        >${item.note && html`<span class="chip-note">${item.note}</span>`}<//
    >`;

    const sections = [];

    for (const item of shown) {
        const heading = item.section ?? "";
        const last = sections[sections.length - 1];

        if (last && last.heading === heading) {
            last.items.push(item);
        } else {
            sections.push({ heading, items: [item] });
        }
    }

    const isAccordion = collapsible && sections.filter((section) => section.heading).length >= 2;
    const hasAnyActive =
        isAccordion &&
        needle === "" &&
        sections.some(({ items: group }) => group.some((item) => item.on || item.tone === "warn"));

    return html`<fieldset class="chip-set" disabled=${disabled}>
        <legend class="chip-set-head">
            <span class="chip-set-title">${title}</span>
            ${info && html`<${InfoTip} label=${title}>${info}<//>`}
            ${badge}
            <span class="chip-set-count">${picked}/${items.length}</span>
            ${!long && all}
        </legend>
        ${
            long &&
            html`<div class="chip-set-tools">
                <input
                    type="search"
                    class="chip-set-filter"
                    placeholder="Filter"
                    aria-label=${`Filter ${title}`}
                    value=${query}
                    onInput=${(event) => setQuery(event.currentTarget.value)}
                />
                ${all}
            </div>`
        }
        ${
            shown.length === 0
                ? html`<div class="chips">
                      <span class="muted small">
                          ${needle ? "Nothing matches." : (empty ?? "None yet.")}
                      </span>
                  </div>`
                : sections.map(({ heading, items: group }, index) => {
                      if (!isAccordion || !heading) {
                          return html`<div key=${`${heading}-${index}`} class="chip-set-group">
                              ${heading && html`<div class="chip-set-subhead">${heading}</div>`}
                              <div class="chips">${group.map(renderItem)}</div>
                          </div>`;
                      }

                      const defaultOpen =
                          group.some((item) => item.on || item.tone === "warn") ||
                          (!hasAnyActive && index === 0);
                      const isOpen =
                          needle !== ""
                              ? true
                              : Object.hasOwn(toggled, heading)
                                ? toggled[heading]
                                : defaultOpen;
                      const catPicked = group.filter(({ on }) => on).length;
                      const catOpen = group.filter((item) => !item.disabled);
                      const catWanted = catOpen.filter(
                          (item) => item.tone !== "dim" && !item.skipAll,
                      );
                      const catToAdd = catWanted.filter((item) => !item.on);
                      const catToRemove = catOpen.filter((item) => item.on);
                      const canCatAll =
                          catToAdd.length > 0 &&
                          (maxAdd === undefined || catToAdd.length <= maxAdd);
                      const canCatNone = catToRemove.length > 0;
                      const isFolderName = !PROSE_CATEGORIES.has(heading);
                      const sectionBadge = group.find((item) => item.sectionBadge)?.sectionBadge;
                      const switchOn = invertSectionSwitch
                          ? catPicked < group.length
                          : catPicked > 0;

                      return html`<div key=${heading} class="chip-set-group">
                          <div class="chip-set-cat-head">
                              <button
                                  type="button"
                                  class="chip-set-cat-toggle"
                                  aria-expanded=${isOpen ? "true" : "false"}
                                  onClick=${() =>
                                      setToggled((prev) => ({ ...prev, [heading]: !isOpen }))}
                              >
                                  <${Icon} name="chevron" size=${14} />
                                  <span
                                      class=${
                                          isFolderName
                                              ? "chip-set-cat-name mono"
                                              : "chip-set-cat-name"
                                      }
                                      >${heading}</span
                                  >
                                  ${
                                      sectionBadge &&
                                      html`<span class="chip-set-cat-badge">${sectionBadge}</span>`
                                  }
                                  <span class="chip-set-count"
                                      >${
                                          invertSectionSwitch ? group.length - catPicked : catPicked
                                      }/${group.length}</span
                                  >
                              </button>
                              <div class="chip-set-cat-actions">
                                  ${
                                      sectionSwitch
                                          ? html`<${Switch}
                                                on=${switchOn}
                                                disabled=${disabled || catOpen.length === 0}
                                                label=${`Toggle all in ${heading}`}
                                                onChange=${() => {
                                                    const nextOn = !switchOn;
                                                    const targetAction = invertSectionSwitch
                                                        ? !nextOn
                                                        : nextOn;
                                                    const keys = (
                                                        targetAction ? catToAdd : catToRemove
                                                    ).map(({ key }) => key);

                                                    if (keys.length > 0) {
                                                        onChange(keys, targetAction);
                                                    }
                                                }}
                                            />`
                                          : html`<${AllNone}
                                                label=${`${heading} ${title}`}
                                                canAll=${canCatAll}
                                                canNone=${canCatNone}
                                                onPick=${(on) => {
                                                    const keys = (on ? catToAdd : catToRemove).map(
                                                        ({ key }) => key,
                                                    );

                                                    if (keys.length > 0) {
                                                        onChange(keys, on);
                                                    }
                                                }}
                                            />`
                                  }
                              </div>
                          </div>
                          ${isOpen && html`<div class="chips">${group.map(renderItem)}</div>`}
                      </div>`;
                  })
        }
    </fieldset>`;
}

/** All and None for a set of choices (design.md): every multi-select set has them, acting on what is shown. */
export function AllNone({ label, canAll, canNone, allowAll = true, onPick }) {
    return html`<span class="chip-set-all">
        ${
            allowAll &&
            html`<button
                type="button"
                class="button small"
                disabled=${!canAll}
                aria-label=${`Pick all ${label}`}
                onClick=${() => onPick(true)}
            >
                All
            </button>`
        }
        <button
            type="button"
            class="button small"
            disabled=${!canNone}
            aria-label=${`Pick no ${label}`}
            onClick=${() => onPick(false)}
        >
            None
        </button>
    </span>`;
}

/**
 * Tabs over parts of one sheet (design.md): one row that scrolls sideways on a phone. Arrow keys, Home and End move
 * between tabs and pick the one they reach, as a tab list does; only the current tab is in the Tab order. `tabs`:
 * `{ id, label, count }`. The panel is the caller's, named by `tabPanelId(prefix)` and labelled by its tab.
 */
export function Tabs({ label, prefix, tabs, current, onPick }) {
    const row = useRef(null);

    const move = (event) => {
        const index = tabs.findIndex(({ id }) => id === current);
        const next = {
            ArrowRight: index + 1,
            ArrowLeft: index - 1,
            Home: 0,
            End: tabs.length - 1,
        }[event.key];

        if (next === undefined) {
            return;
        }

        event.preventDefault();
        const tab = tabs[(next + tabs.length) % tabs.length];

        onPick(tab.id);
        requestAnimationFrame(() =>
            row.current?.querySelector(`#${prefix}-tab-${tab.id}`)?.focus(),
        );
    };

    return html`<div class="tabs" role="tablist" aria-label=${label} ref=${row} onKeyDown=${move}>
        ${tabs.map(
            ({ id, label: words, count }) => html`<button
                key=${id}
                type="button"
                role="tab"
                id=${`${prefix}-tab-${id}`}
                aria-selected=${id === current ? "true" : "false"}
                aria-controls=${tabPanelId(prefix)}
                tabindex=${id === current ? 0 : -1}
                class=${id === current ? "on" : ""}
                onClick=${() => onPick(id)}
            >
                ${words}${count !== undefined && html`<span class="tab-count">${count}</span>`}
            </button>`,
        )}
    </div>`;
}

/** The id of the panel that `Tabs` with this prefix controls. */
export const tabPanelId = (prefix) => `${prefix}-panel`;

function useSubSheetBehavior(sheetRef, focusRef, returnFocusTo, onClose) {
    useBack(true, onClose);
    useDragToClose(sheetRef, { dir: "down", onClose, enabled: BOTTOM_SHEETS.matches });

    useEffect(() => {
        const onKey = (event) => {
            // A dialog opened from it and holding focus (a Scratch's model picker) closes first.
            const dialog = event.target.closest?.('[role="dialog"]');

            if (dialog && dialog !== sheetRef.current && !sheetRef.current?.contains(dialog)) {
                return;
            }

            if (event.key === "Escape" && !composing(event) && !event.defaultPrevented) {
                event.preventDefault();
                event.stopPropagation();
                onClose();
            }
        };

        document.addEventListener("keydown", onKey, true);

        return () => document.removeEventListener("keydown", onKey, true);
    }, [onClose]);

    useEffect(() => {
        const coarse = matchMedia("(pointer: coarse)").matches;
        const target = !coarse && focusRef?.current ? focusRef.current : sheetRef.current;

        target?.focus({ preventScroll: true });

        return () => {
            if (returnFocusTo?.current?.isConnected) {
                requestAnimationFrame(() => returnFocusTo.current?.focus({ preventScroll: true }));
            }
        };
    }, []);
}

/**
 * A stacked dialog above an open sheet or Settings (design.md): slides up from the bottom on a phone with drag-to-close
 * and renders as a centered modal on desktop. Captures Escape and browser back without closing the sheet underneath.
 */
export function SubSheet({
    title,
    icon = null,
    subtitle,
    wide = false,
    sheetClass = "",
    toolbar = null,
    headActions = null,
    footer = null,
    focusRef,
    returnFocusTo,
    onClose,
    children,
}) {
    const sheetRef = useRef(null);

    useSubSheetBehavior(sheetRef, focusRef, returnFocusTo, onClose);
    const classes = ["sheet", wide ? "wide" : "", "bot-subsheet", sheetClass]
        .filter(Boolean)
        .join(" ");

    return html`<div
        class="overlay bot-subsheet-overlay"
        onMouseDown=${scrimPress(onClose)}
        onTouchStart=${(event) => event.stopPropagation()}
    >
        <section
            class=${classes}
            ref=${sheetRef}
            role="dialog"
            aria-modal="true"
            aria-label=${title}
            tabindex="-1"
        >
            <header class="sheet-head">
                <div class="grip" aria-hidden="true"></div>
                <button
                    type="button"
                    class="icon-button sheet-back"
                    aria-label="Back"
                    onClick=${onClose}
                >
                    <${Icon} name="back" size=${18} />
                </button>
                <div class="bot-subsheet-title">
                    <h2>${icon && html`<${Icon} name=${icon} size=${20} />`}${title}</h2>
                    ${
                        subtitle &&
                        html`<span class="bot-instructions-head-sub mono">${subtitle}</span>`
                    }
                </div>
                ${headActions}
                <button type="button" class="icon-button" aria-label="Close" onClick=${onClose}>
                    <${Icon} name="close" />
                </button>
            </header>
            ${toolbar}
            <div class="sheet-body">${children}</div>
            ${footer}
        </section>
    </div>`;
}

/**
 * Close a lightweight anchored menu popover on outside pointerdown, capture-phase Escape (restoring focus to the
 * trigger), ancestor scroll (ignoring scrolls inside the menu itself), or window resize.
 */
export function useMenuDismiss(open, wrapRef, menuRef, onClose) {
    const closeRef = useRef(onClose);

    closeRef.current = onClose;

    useEffect(() => {
        if (!open) {
            return undefined;
        }

        const onPointerDown = (event) => {
            if (!wrapRef.current?.contains(event.target)) {
                closeRef.current();
            }
        };

        const onKeyDown = (event) => {
            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                closeRef.current();
                wrapRef.current?.querySelector?.("button")?.focus({ preventScroll: true });
            }
        };

        const onScroll = (event) => {
            if (
                menuRef?.current &&
                event.target instanceof Node &&
                menuRef.current.contains(event.target)
            ) {
                return;
            }

            if (
                wrapRef.current &&
                event.target instanceof Node &&
                event.target !== document &&
                !event.target.contains(wrapRef.current)
            ) {
                return;
            }

            closeRef.current();
        };

        const onResize = () => closeRef.current();
        let scrollArmed = false;
        const armScroll = requestAnimationFrame(() => {
            scrollArmed = true;
            window.addEventListener("scroll", onScroll, { capture: true, passive: true });
        });

        document.addEventListener("pointerdown", onPointerDown);
        document.addEventListener("keydown", onKeyDown, true);
        window.addEventListener("resize", onResize, { passive: true });

        return () => {
            cancelAnimationFrame(armScroll);
            document.removeEventListener("pointerdown", onPointerDown);
            document.removeEventListener("keydown", onKeyDown, true);

            if (scrollArmed) {
                window.removeEventListener("scroll", onScroll, true);
            }

            window.removeEventListener("resize", onResize);
        };
    }, [open]);
}

/** Position an anchored `.sb-menu` in fixed viewport coordinates synchronously before paint, flipping upward near the bottom edge. */
export function useMenuPosition(open, wrapRef, menuRef) {
    useLayoutEffect(() => {
        const menuEl = menuRef.current;

        if (!open || !wrapRef.current || !menuEl) {
            return;
        }

        const trigger = wrapRef.current.getBoundingClientRect();
        const menu = menuEl.getBoundingClientRect();
        const pad = 8;
        const width = menu.width || 168;
        const height = menu.height || 140;
        const left = Math.max(
            pad,
            Math.min(window.innerWidth - width - pad, Math.round(trigger.right - width)),
        );
        const spaceBelow = window.innerHeight - trigger.bottom - pad;
        const openUp = spaceBelow < height + 2 && trigger.top > spaceBelow;
        const rawTop = openUp ? trigger.top - height - 2 : trigger.bottom + 2;
        const top = Math.max(pad, Math.min(window.innerHeight - height - pad, Math.round(rawTop)));

        menuEl.style.top = `${top}px`;
        menuEl.style.left = `${left}px`;
    }, [open]);
}

/**
 * Anchored popover menu (design.md): fixed-position, flips upward near the viewport edge, closes on Escape / outside
 * tap / ancestor scroll / phone Back, and supports ArrowUp/ArrowDown/Home/End keyboard navigation across menu items.
 */
export function PopoverMenu({
    open,
    onClose,
    label,
    className = "",
    wrapClass = "",
    trigger,
    children,
}) {
    const wrapRef = useRef(null);
    const menuRef = useRef(null);

    useBack(open, onClose);
    useMenuDismiss(open, wrapRef, menuRef, onClose);
    useMenuPosition(open, wrapRef, menuRef);

    const visibleItems = () =>
        menuRef.current
            ? [...menuRef.current.querySelectorAll('[role^="menuitem"]:not(:disabled)')].filter(
                  (el) => getComputedStyle(el).display !== "none",
              )
            : [];

    // When opened via keyboard (trigger holds :focus-visible), focus the first menu item so arrows work immediately.
    useEffect(() => {
        if (!open) {
            return undefined;
        }

        const triggerBtn = wrapRef.current?.querySelector?.("button");

        if (!triggerBtn?.matches?.(":focus-visible")) {
            return undefined;
        }

        const frame = requestAnimationFrame(() => {
            visibleItems()[0]?.focus({ preventScroll: true });
        });

        return () => cancelAnimationFrame(frame);
    }, [open]);

    const onWrapKeyDown = (event) => {
        if (!open || !menuRef.current) {
            return;
        }

        const keys = ["ArrowDown", "ArrowUp", "Home", "End"];

        if (!keys.includes(event.key)) {
            return;
        }

        const items = visibleItems();

        if (items.length === 0) {
            return;
        }

        event.preventDefault();
        event.stopPropagation();
        const current = items.indexOf(document.activeElement);
        let next = 0;

        if (event.key === "ArrowDown") {
            next = current < 0 ? 0 : (current + 1) % items.length;
        } else if (event.key === "ArrowUp") {
            next = current <= 0 ? items.length - 1 : current - 1;
        } else if (event.key === "End") {
            next = items.length - 1;
        }

        items[next]?.focus({ preventScroll: true });
    };

    const wrapClasses = ["sb-menu-wrap", wrapClass].filter(Boolean).join(" ");
    const menuClasses = ["sb-menu", className].filter(Boolean).join(" ");

    return html`<div class=${wrapClasses} ref=${wrapRef} onKeyDown=${onWrapKeyDown}>
        ${trigger}
        ${
            open &&
            html`<div
                ref=${menuRef}
                class=${menuClasses}
                role="menu"
                aria-label=${label}
                onClick=${(event) => event.stopPropagation()}
            >
                ${children}
            </div>`
        }
    </div>`;
}
