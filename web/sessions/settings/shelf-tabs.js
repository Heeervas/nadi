// Shared Shelf & People tabs (`PinsTab`, `NotesTab`, `SharedCards`) plus cold-session entry jumping.
import { useEffect, useState } from "preact/hooks";
import { personColor } from "../../bots/avatar.js";
import { html, Icon, Loader, timeAgo } from "../../shell/ui.js";
import {
    actionsFor,
    api,
    attempt,
    canSteer,
    insertIntoComposer,
    navigate,
    store,
    storedJSON,
    storeJSON,
    uiOf,
    viewSynced,
} from "../stream/store.js";
import { jumpToEntry } from "../transcript/chat.js";

// Plain text only: no Radar module, action handlers, HTML or widget runtime in People.
function sharedBlock(block) {
    switch (block.type) {
        case "header":
            return [block.title, block.subtitle, block.badge, block.meta]
                .filter(Boolean)
                .join(" · ");
        case "draft":
            return html`<details><summary>${block.title}</summary>${block.text}</details>`;
        case "checklist":
            return block.items.map(
                ({ done, label }) => html`<div>${done ? "☑" : "☐"} ${label}</div>`,
            );
        case "kpi-row":
        case "key-value":
            return (block.items ?? block.rows).map(
                ({ label, value, delta }) => html`<div>${label}: ${value} ${delta}</div>`,
            );
    }
}

function SharedCards({ roomId }) {
    const [cards, setCards] = useState(null);

    useEffect(() => {
        const controller = new AbortController();
        const { signal } = controller;

        api(`c/${roomId}/shared-cards`, undefined, { signal }).then(
            (result) => !signal.aborted && setCards(result.cards),
            () => !signal.aborted && setCards(false),
        );

        return () => controller.abort();
    }, [roomId]);

    if (cards === null) {
        return html`<${Loader} label="Loading shared cards" />`;
    }

    if (!cards) {
        return html`<p class="error" role="alert">Could not load shared cards.</p>`;
    }

    const updated = (when) => (/^\d+[mhd]$/.test(when) ? `${when} ago` : when);

    return (
        cards.length > 0 &&
        html`<strong>Shared cards</strong>
        ${cards.map(
            (card) => html`<article class="pin" key=${card.id} data-part="shared-card">
            <div class="pin-main pin-text">
                <div class="pin-meta muted">${card.category} · updated ${updated(timeAgo(card.contentUpdatedAt))}</div>
                <strong>${card.title}</strong>
                ${card.summary && html`<div>${card.summary}</div>`}
                ${card.blocks.map((block) => html`<div>${sharedBlock(block)}</div>`)}
            </div>
        </article>`,
        )}`
    );
}

export function PinsTab({ roomId, onShowChat, items, onPickPin, sourceOf, emptyText }) {
    const provided = Array.isArray(items);
    const { users } = store.state;
    const pins = provided ? items : [...(uiOf(roomId).view.pins ?? [])].reverse();
    const by = (id) => users.find((user) => user.id === id)?.name ?? "someone";

    return html`<div class="pin-list">
        ${!provided && roomId != null && html`<${SharedCards} key=${roomId} roomId=${roomId} />`}
        ${
            pins.length === 0 &&
            html`<p class="muted">
            ${
                emptyText ??
                "Nothing pinned yet. Pin a reply of Pi's or a chat message to keep it at hand for everyone here."
            }
        </p>`
        }
        ${pins.map((pin) => {
            const key = provided ? `${pin.conversationId}:${pin.id}` : pin.id;
            const source = sourceOf?.(pin);

            const onOpen = () => {
                if (onPickPin) {
                    onPickPin(pin);
                } else if (pin.entryId !== undefined) {
                    jumpToEntry(pin.entryId);
                } else {
                    onShowChat(pin.chatId);
                }
            };

            return html`<div class="pin" key=${key}>
                <button class="pin-main" onClick=${onOpen}>
                    <div class="pin-meta">
                        <span
                            class="chat-name"
                            style=${`--who:${pin.author === "Pi" ? "var(--brand)" : personColor(users.find((user) => user.name === pin.author)?.id ?? pin.author)}`}
                        >
                            ${pin.author}
                        </span>
                        <span class="muted">
                            ${pin.chatId ? "in chat" : "in the conversation"} · pinned by ${by(pin.by)} ${timeAgo(pin.at)}
                        </span>
                    </div>
                    ${source}
                    <div class="pin-text">${pin.text}</div>
                </button>
                ${
                    !provided &&
                    html`<button
                        class="icon-button small"
                        title="Unpin"
                        aria-label="Unpin"
                        onClick=${() => attempt(() => actionsFor(roomId).pin(pin.entryId !== undefined ? { entryId: pin.entryId } : { chatId: pin.chatId }))}
                    >
                        <${Icon} name="close" size=${12} />
                    </button>`
                }
            </div>`;
        })}
    </div>`;
}

const notesKey = (id) => `pocket.notesDraft.${id}`;

/** A conversation's unsaved notes edit, `{ text, base }` (the version it began from), or null. */
function keptNotes(id) {
    const kept = storedJSON(notesKey(id));

    return typeof kept?.text === "string" && Number.isInteger(kept.base) ? kept : null;
}

// With no room, the edit stays while the panel is open.
const keepNotes = (id, kept) => storeJSON(notesKey(id), kept);

function NotesConflictBanner({ by, onUseTheirs, onKeepMine }) {
    return html`<div class="error-box small">
        ${by ?? "Someone"} saved the notes while you were editing.
        <button class="link small" onClick=${onUseTheirs}>Use theirs</button>
        ${" · "}
        <button class="link small" onClick=${onKeepMine}>Keep mine</button>
    </div>`;
}

function NotesActions({
    by,
    at,
    editing,
    saving,
    changedMeanwhile,
    showSend,
    text,
    onCancel,
    onSave,
}) {
    const status = by ? `Saved by ${by} ${timeAgo(at)}` : "Not saved yet";

    return html`<div class="row">
        <span class="muted small grow">
            ${status}${editing ? " · unsaved changes" : ""}
        </span>
        ${
            showSend &&
            canSteer() &&
            text &&
            !editing &&
            html`<button
                class="button small"
                onClick=${() => insertIntoComposer(`Shared notes:\n\n${text}\n\n`)}
            >
                Send to Pi
            </button>`
        }
        ${editing && html`<button class="button small ghost" onClick=${onCancel}>Cancel</button>`}
        <button
            class="button small primary"
            disabled=${!editing || saving || changedMeanwhile}
            onClick=${onSave}
        >
            ${saving ? "Saving…" : "Save"}
        </button>
    </div>`;
}

/**
 * Shared notes editor. Reused by Session Shelf, People, and Bot Home anchor notes: unsaved edits stay in
 * `pocket.notesDraft.<id>` until saved or cancelled, surviving tab switches, closes, and reloads.
 */
export function NotesTab({
    roomId: conversationId,
    notes: providedNotes,
    onSave,
    showSend = true,
    hint,
}) {
    const notes = providedNotes !== undefined ? providedNotes : uiOf(conversationId).notes;
    const { users } = store.state;
    const [kept, setKept] = useState(() => keptNotes(conversationId));
    const [saving, setSaving] = useState(false);

    if (notes == null) {
        return html`<${Loader} label="Loading notes" />`;
    }

    const draft = kept?.text ?? null;
    const base = kept?.base ?? notes.rev;
    const editing = draft !== null;
    const changedMeanwhile = editing && notes.rev !== base;
    const by = notes.by ? (users.find((user) => user.id === notes.by)?.name ?? "someone") : null;

    const setDraft = (text, from = base) => {
        const next = text === null ? null : { text, base: from };

        keepNotes(conversationId, next);
        setKept(next);
    };

    const save = async (rev = base) => {
        const id = conversationId;
        const text = draft;

        setSaving(true);
        const saved = await attempt(() =>
            onSave ? onSave(text, rev) : actionsFor(id).saveNotes(text, rev),
        );

        setSaving(false);

        if (saved && keptNotes(id)?.text === text) {
            keepNotes(id, null);
            setKept((now) => (now?.text === text ? null : now));
        }
    };

    return html`<p class="muted small">
        ${hint ?? "One page of notes for everyone here: the plan, decisions, who does what. Pi does not see it unless you send it."}
    </p>
    ${
        changedMeanwhile &&
        html`<${NotesConflictBanner}
            by=${by}
            onUseTheirs=${() => setDraft(null)}
            onKeepMine=${() => save(notes.rev)}
        />`
    }
    <textarea
        class="notes"
        rows=${providedNotes !== undefined ? "6" : "10"}
        value=${editing ? draft : notes.text}
        placeholder="Write the plan here…"
        onInput=${(event) => setDraft(event.currentTarget.value, editing ? base : notes.rev)}
    ></textarea>
    <${NotesActions}
        by=${by}
        at=${notes.at}
        editing=${editing}
        saving=${saving}
        changedMeanwhile=${changedMeanwhile}
        showSend=${showSend}
        text=${notes.text}
        onCancel=${() => setDraft(null)}
        onSave=${() => save()}
    />`;
}

let cancelPendingJump = null;

/**
 * Open a destination session and jump to `entryId` once its live view hydrates (no fixed timeout).
 * Cancels immediately if the user navigates elsewhere, opens a Bot Home draft, or the session is missing.
 */
export function scheduleEntryJump(conversationId, entryId) {
    cancelPendingJump?.();
    cancelPendingJump = null;

    let active = true;
    let unsub = null;

    const cancel = () => {
        active = false;
        unsub?.();
        unsub = null;

        if (cancelPendingJump === cancel) {
            cancelPendingJump = null;
        }
    };

    const tryJump = (state) => {
        if (!active) {
            return;
        }

        if (
            state.conversationId !== conversationId ||
            state.profileDraft !== null ||
            state.missing
        ) {
            cancel();

            return;
        }

        const view = state.view;
        const confirmed =
            view.conversation?.id === conversationId &&
            (view.order.includes(entryId) || viewSynced(conversationId));

        if (!confirmed) {
            return;
        }

        cancel();
        requestAnimationFrame(() => {
            if (store.state.conversationId === conversationId && !store.state.missing) {
                jumpToEntry(entryId);
            }
        });
    };

    cancelPendingJump = cancel;
    navigate(conversationId);
    unsub = store.subscribe(tryJump);
    tryJump(store.state);
}
