// Generated from src/server/extensions/nadi-radar/grid.tsx by scripts/build-tsx.mjs — do not edit directly.
import { h } from "preact";
import { useRef, useState } from "preact/hooks";
const cellsOf = ({ col, row, w }) => Array.from({ length: w }, (_, i) => row * 3 + col + i);

// Cards arrive newest first. Explicit desktop positions stay fixed; unplaced cards fill open slots from the top.
function positions(cards) {
    const placed = new Map();
    const occupied = new Set();

    for (const { id, layout } of cards) {
        if (layout?.row === undefined || layout.col === undefined) {
            continue;
        }

        const { col, row } = layout;
        const w = Math.min(layout.w ?? 1, 3 - col);
        const cells = cellsOf({ col, row, w });

        if (!cells.some((cell) => occupied.has(cell))) {
            cells.forEach((cell) => occupied.add(cell));
            placed.set(id, { col, row, w });
        }
    }

    for (const { id, layout } of cards) {
        if (!placed.has(id)) {
            const w = Math.max(1, Math.min(3, layout?.w ?? 1));
            const free = firstFree(occupied, { col: 0, row: 0, w }) ?? { col: 0, row: 99, w };

            cellsOf(free).forEach((cell) => occupied.add(cell));
            placed.set(id, free);
        }
    }

    return placed;
}

function firstFree(occupied, { row, w }) {
    for (; row <= 99; row++) {
        for (let col = 0; col + w <= 3; col++) {
            const slot = { row, col, w };

            if (!cellsOf(slot).some((cell) => occupied.has(cell))) {
                return slot;
            }
        }
    }
}

function compactBelow(next, occupied, id, fromRow) {
    const below = [...next.entries()]
        .filter(([other, slot]) => other !== id && slot.row > fromRow)
        .sort(([, a], [, b]) => a.row - b.row || a.col - b.col);

    for (const [other, slot] of below) {
        const free = firstFree(occupied, { col: 0, row: fromRow, w: slot.w });

        if (free && free.row < slot.row) {
            cellsOf(slot).forEach((cell) => occupied.delete(cell));
            cellsOf(free).forEach((cell) => occupied.add(cell));
            next.set(other, free);
        }
    }
}

// Reserve all unaffected spans before finding new homes for the target's neighbours.
// Resizes (`pullUp`) also pull cards from lower rows into open slots on or below the resized row.
function place(cards, slots, id, target, pullUp = false) {
    const next = new Map(slots);
    const occupied = new Set(cellsOf(target));
    const displaced = [];

    next.set(id, target);

    for (const [other, slot] of slots) {
        if (other === id) {
            continue;
        }

        const cells = cellsOf(slot);

        if (cells.some((cell) => occupied.has(cell))) {
            displaced.push([other, slot]);
        } else {
            cells.forEach((cell) => occupied.add(cell));
        }
    }

    displaced.sort(([, a], [, b]) => a.row - b.row || a.col - b.col);

    for (const [other, slot] of displaced) {
        const free = firstFree(occupied, slot);

        if (!free) {
            return null;
        }

        next.set(other, free);
        cellsOf(free).forEach((cell) => occupied.add(cell));
    }

    if (pullUp) {
        compactBelow(next, occupied, id, target.row);
    }

    const updates = [];

    // Freeze implicit neighbours too so reload restores the exact desktop layout.
    for (const card of cards) {
        const { col, row, w } = next.get(card.id);
        const old = card.layout;

        if (row > 99) {
            return null;
        }

        if (old?.col !== col || old.row !== row || (old.w ?? 1) !== w) {
            updates.push({ id: card.id, col, row, w });
        }
    }

    return updates;
}

const mobileOrder = (card) => card.layout?.order ?? Infinity;

function moveButtons(nadi, at, sorted, save) {
    const move = (to) => {
        const next = sorted.slice();

        next.splice(to, 0, ...next.splice(at, 1));
        save(
            next.flatMap((card, order) =>
                mobileOrder(card) === order ? [] : [{ id: card.id, order }],
            ),
        );
    };

    return [-1, 1].map((step) => {
        const label = step < 0 ? "Move up" : "Move down";

        return h(
            "button",
            {
                type: "button",
                class: "icon-button radar-icon-btn radar-move",
                key: step,
                disabled: !sorted[at + step],
                "aria-label": label,
                title: label,
                onClick: () => move(at + step),
            },
            h(nadi.Icon, { name: step < 0 ? "chevron-up" : "down", size: 16 }),
        );
    });
}

function target(event) {
    const cell = document
        .elementFromPoint(event.clientX, event.clientY)
        ?.getAttribute("data-radar-cell");

    return cell ? Number(cell) : -1;
}

function resized(slot, width) {
    const w = Math.max(1, Math.min(3, width));

    return { col: Math.min(slot.col, 3 - w), row: slot.row, w };
}

function keyboard(event, slot, edit) {
    const step = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].indexOf(event.key);

    if (step < 0) {
        return;
    }

    event.preventDefault();
    const by = step % 2 ? 1 : -1;

    if (event.shiftKey && step < 2) {
        edit(resized(slot, slot.w + by), true);
    } else {
        edit({
            ...slot,
            col: slot.col + (step < 2 ? by : 0),
            row: slot.row + (step >= 2 ? by : 0),
        });
    }
}

function useGrip(nadi, busy) {
    const [over, setOver] = useState(null);

    const controls = (slot, edit) => {
        const label = `Card width: ${slot.w} of 3 columns (click to resize)`;
        const onKeyDown = (event) => keyboard(event, slot, edit);

        return h(
            "span",
            { class: "radar-grid-tools" },
            h(
                "button",
                {
                    type: "button",
                    class: "icon-button radar-icon-btn",
                    "data-part": "radar-drag-handle",
                    title: "Move card (drag or use arrow keys)",
                    "aria-label": "Move card",
                    "aria-keyshortcuts": "Shift+ArrowLeft Shift+ArrowRight",
                    "aria-disabled": busy,
                    onPointerDown: (event) => {
                        if (!busy && event.button === 0) {
                            event.currentTarget.setPointerCapture(event.pointerId);
                            setOver(-1);
                        }
                    },
                    onPointerMove: (event) => over !== null && setOver(target(event)),
                    onLostPointerCapture: () => setOver(null),
                    onPointerCancel: () => setOver(null),
                    onPointerUp: (event) => {
                        const cell = target(event);

                        setOver(null);

                        if (over !== null && cell >= 0) {
                            edit({
                                ...slot,
                                col: Math.min(cell % 3, 3 - slot.w),
                                row: Math.floor(cell / 3),
                            });
                        }
                    },
                    onKeyDown: onKeyDown,
                },
                h(nadi.Icon, { name: "grip", size: 16 }),
            ),
            h(
                "button",
                {
                    type: "button",
                    class: "icon-button radar-icon-btn",
                    "data-part": "radar-resize-btn",
                    title: label,
                    "aria-label": label,
                    "aria-keyshortcuts": "Shift+ArrowLeft Shift+ArrowRight",
                    "aria-disabled": busy,
                    onClick: () => edit(resized(slot, (slot.w % 3) + 1), true),
                    onKeyDown: onKeyDown,
                },
                h(nadi.Icon, { name: "compact", size: 16 }),
            ),
        );
    };

    return { controls, over };
}

function useResize(busy) {
    const [preview, setPreview] = useState(null);
    const drag = useRef(null);

    const cancel = () => {
        drag.current = null;
        setPreview(null);
    };

    const handle = (slot, edit) => {
        const left = slot.col === 2 && slot.w === 1;

        const span = (x) => {
            const { start, pitch } = drag.current;

            return resized(slot, slot.w + Math.round((x - start) / pitch));
        };

        return h("div", {
            "data-part": "radar-resize-handle",
            "data-edge": left ? "left" : "right",
            "aria-hidden": "true",
            onPointerDown: (event) => {
                if (busy || drag.current || event.button !== 0) {
                    return;
                }

                const grid = event.currentTarget.closest(".radar-grid");
                const gap = parseFloat(getComputedStyle(grid).columnGap);
                const pitch = (grid.getBoundingClientRect().width + gap) / 3;

                event.currentTarget.setPointerCapture(event.pointerId);
                drag.current = {
                    pointer: event.pointerId,
                    start: event.clientX,
                    pitch: left ? -pitch : pitch,
                };
                setPreview(slot);
            },
            onPointerMove: (event) => {
                if (drag.current?.pointer === event.pointerId) {
                    setPreview(span(event.clientX));
                }
            },
            onPointerUp: (event) => {
                if (drag.current?.pointer === event.pointerId) {
                    const next = span(event.clientX);

                    cancel();
                    edit(next, true);
                }
            },
            onPointerCancel: cancel,
            onLostPointerCapture: cancel,
        });
    };

    return { handle, preview };
}

function useLayoutSave(nadi, apply) {
    const [busy, setBusy] = useState(false);

    const save = async (updates) => {
        if (busy) {
            return;
        }

        setBusy(true);

        try {
            await nadi.api("cards/layout", { updates });
            apply(updates);
        } catch (failure) {
            nadi.notify(
                "error",
                failure instanceof Error ? failure.message : "Could not move card.",
            );
        } finally {
            setBusy(false);
        }
    };

    return { busy, save };
}

export function PinnedGrid({ cards, nadi, apply, draw }) {
    const slots = positions(cards);
    const rows = Math.min(100, Math.max(...Array.from(slots.values(), (slot) => slot.row)) + 2);
    const sorted = [...cards].sort((a, b) => mobileOrder(a) - mobileOrder(b));
    const { busy, save } = useLayoutSave(nadi, apply);
    const { controls, over } = useGrip(nadi, busy);
    const { handle, preview } = useResize(busy);

    const change =
        (id, slot) =>
        (next, pullUp = false) => {
            const { col, row, w } = next;

            if (
                busy ||
                col < 0 ||
                row < 0 ||
                col + w > 3 ||
                (col === slot.col && row === slot.row && w === slot.w)
            ) {
                return;
            }

            const updates = place(cards, slots, id, next, pullUp);

            if (!updates) {
                nadi.notify("error", "No room for this layout in the first 100 rows.");

                return;
            }

            void save(updates);
        };

    // CSS, not DOM moves: even a keyed insertBefore can reload a live iframe.
    return h(
        "div",
        { class: "radar-list radar-grid", "aria-busy": busy },
        cards.map((card) => {
            const slot = slots.get(card.id);
            const at = sorted.indexOf(card);
            const edit = change(card.id, slot);

            return h(
                "div",
                {
                    key: card.id,
                    class: "radar-tile",
                    style: {
                        order: at,
                        "--column": `${slot.col + 1} / span ${slot.w}`,
                        "--row": String(slot.row + 1),
                    },
                },
                draw(card, [controls(slot, edit), ...moveButtons(nadi, at, sorted, save)]),
                handle(slot, edit),
            );
        }),
        preview &&
            h("div", {
                class: "radar-resize-preview",
                style: {
                    gridColumn: `${preview.col + 1} / span ${preview.w}`,
                    gridRow: preview.row + 1,
                },
            }),
        over !== null &&
            Array.from({ length: rows * 3 }, (_, i) =>
                h("div", {
                    key: i,
                    "data-radar-cell": i,
                    class: over === i ? "on" : "",
                    style: { gridColumn: (i % 3) + 1, gridRow: Math.floor(i / 3) + 1 },
                }),
            ),
    );
}
