// One draft and one Save for a Settings page (design.md, "Settings pages"). A page keeps what the server has (`saved`),
// the hook keeps only what was changed (`edits`), so a field nobody touched follows the server's pushes and one that
// was edited is never overwritten. A page that is changed shows `SaveBar`; Settings asks the form on the page before
// anything leaves it (`activeForm`).
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { api } from "../../sessions/stream/store.js";
import { html } from "../ui.js";

/** How long "Saved" stays in the bar. */
const SAVED_MS = 1800;
/** The form-level error: one the server did not tie to a field of this page. */
const WHOLE_FORM = "_";

/** The form on the open page, which Settings asks before leaving it: `{ dirty(), save(), discard() }`. */
let active = null;

export const activeForm = () => active;

const sameValue = (left, right) => left === right;

/** Say which field a failed save is about: the server's `field`, or the only field sent. */
function failedField(caught, sentKeys, edits) {
    const named = caught.field ?? (sentKeys.length === 1 ? sentKeys[0] : undefined);

    return Object.hasOwn(edits, named) ? named : WHOLE_FORM;
}

/**
 * The draft of one page. `saved` maps each setting to what the server has now; `toPatch(edits)` turns the changed
 * ones into `{ patch, errors }` (errors by key keep the request from going); `send(patch)` is the one request
 * (`POST /api/settings` unless the page saves elsewhere); `onSaved(reply, patch)` hears its answer.
 * A value of `null` in the draft is a choice (put the default back), not "unchanged".
 */
export function useSettingsDraft(saved, { toPatch, send, onSaved } = {}) {
    const [edits, setEdits] = useState({});
    const [errors, setErrors] = useState({});
    const [status, setStatus] = useState("idle");
    // What was just saved, until the server's push shows it: no flicker back to the old value in between.
    const [acked, setAcked] = useState({});
    const live = useRef(null);
    const timer = useRef(0);

    // A hold ends once the server's value moves off what it was before that save: its push arrived, or a later change.
    const held = Object.fromEntries(
        Object.entries(acked).filter(([key, ack]) => sameValue(saved[key], ack.from)),
    );

    const heldCount = Object.keys(held).length;

    useEffect(() => {
        // Forget ended holds, so one cannot come back if the server's value later returns to its old one.
        if (heldCount !== Object.keys(acked).length) {
            setAcked(held);
        }
    });

    const savedOf = (key) => {
        const ack = held[key];

        return ack ? ack.to : saved[key];
    };

    const changed = Object.keys(edits).filter((key) => !sameValue(edits[key], savedOf(key)));
    const dirty = changed.length > 0;
    const saving = status === "saving";

    live.current = { edits, saved, savedOf, changed, saving, toPatch, send, onSaved };

    const replaceEdits = (next) => {
        // Settings reads `dirty()` in the same tick as a Discard or a finished Save, before a render.
        live.current.edits = next;
        live.current.changed = Object.keys(next).filter(
            (key) => !sameValue(next[key], live.current.savedOf(key)),
        );
        setEdits(next);
    };

    const set = (key, value) => {
        // The request in flight carries the draft as it was: an edit now would be dropped by its answer.
        if (live.current.saving) {
            return;
        }

        const next = { ...live.current.edits };

        if (sameValue(value, live.current.savedOf(key))) {
            delete next[key];
        } else {
            next[key] = value;
        }

        replaceEdits(next);

        if (errors[key] || errors[WHOLE_FORM]) {
            setErrors({ ...errors, [key]: undefined, [WHOLE_FORM]: undefined });
        }

        if (status === "error" || status === "saved") {
            setStatus("idle");
        }
    };

    const discard = () => {
        clearTimeout(timer.current);
        replaceEdits({});
        setErrors({});
        setStatus("idle");
    };

    const save = async () => {
        const now = live.current;

        if (now.saving || now.changed.length === 0) {
            return now.changed.length === 0;
        }

        const changedEdits = Object.fromEntries(now.changed.map((key) => [key, now.edits[key]]));
        const { patch, errors: invalid = {} } = now.toPatch
            ? now.toPatch(changedEdits)
            : { patch: changedEdits };

        if (Object.keys(invalid).length > 0) {
            setErrors(invalid);
            setStatus("error");

            return false;
        }

        setErrors({});
        setStatus("saving");

        try {
            const reply = await (now.send ?? ((body) => api("settings", body)))(patch);
            // A push that came before this reply already shows the change: nothing to hold.
            const next = Object.fromEntries(
                now.changed
                    .filter((key) => live.current.saved[key] === saved[key])
                    .map((key) => [key, { from: saved[key], to: now.edits[key] }]),
            );

            const kept = Object.fromEntries(
                Object.entries(held).filter(([key]) => !now.changed.includes(key)),
            );

            setAcked({ ...kept, ...next });
            replaceEdits({});
            now.onSaved?.(reply, patch);
            setStatus("saved");
            clearTimeout(timer.current);
            timer.current = setTimeout(() => setStatus("idle"), SAVED_MS);

            return true;
        } catch (caught) {
            const key = failedField(caught, Object.keys(patch), now.edits);

            setErrors({ [key]: caught.message ?? String(caught) });
            setStatus("error");

            return false;
        }
    };

    live.current.api = { dirty: () => live.current.changed.length > 0, save, discard };

    // Settings asks the form on the open page before leaving it.
    useEffect(() => {
        const form = {
            dirty: () => live.current.changed.length > 0,
            save: () => live.current.api.save(),
            discard: () => live.current.api.discard(),
        };

        active = form;

        return () => {
            clearTimeout(timer.current);

            if (active === form) {
                active = null;
            }
        };
    }, []);

    // Ctrl or Cmd+S saves while there is something to save. Esc never discards.
    useEffect(() => {
        if (!dirty) {
            return undefined;
        }

        const onKey = (event) => {
            if (
                (event.ctrlKey || event.metaKey) &&
                !event.altKey &&
                event.key.toLowerCase() === "s"
            ) {
                event.preventDefault();
                void live.current.api.save();
            }
        };

        addEventListener("keydown", onKey);

        return () => removeEventListener("keydown", onKey);
    }, [dirty]);

    return {
        value: (key) => (Object.hasOwn(edits, key) ? edits[key] : savedOf(key)),
        isChanged: (key) => changed.includes(key),
        saving,
        set,
        dirty,
        changed,
        status,
        errors,
        discard,
        save,
    };
}

/** Focus the Settings dialog synchronously on mount unless a child already holds focus, and restore on close. */
export function useSettingsDialogFocus(dialogRef, canRestore) {
    useLayoutEffect(() => {
        const before = document.activeElement;
        const box = dialogRef.current;

        if (box && !box.contains(before)) {
            box.focus({ preventScroll: true });
        }

        return () => {
            if (before?.isConnected && !box?.contains(before) && canRestore()) {
                before.focus({ preventScroll: true });
            }
        };
    }, []);
}

/** Scroll a field of the page into view and put the focus in it. */
function goToField(key) {
    const field = document.querySelector(`.settings-body [data-setting="${key}"]`);
    const control = field?.matches("input, select, textarea, button")
        ? field
        : field?.querySelector("input, select, textarea, button");

    control?.scrollIntoView({ block: "center" });
    control?.focus({ preventScroll: true });
}

/** A field's error, under it. */
export function FieldError({ form, name }) {
    const text = form.errors[name];

    return text && html`<div class="error" role="alert">${text}</div>`;
}

/**
 * The bar at the foot of a changed page: Discard and Save, or what the save is doing. It stays while there are
 * changes, while saving, and for a moment after "Saved".
 */
export function SaveBar({ form }) {
    const { dirty, status, changed, errors, discard, save } = form;

    if (!dirty && status !== "saving" && status !== "saved") {
        return null;
    }

    const failed = status === "error";
    const saving = status === "saving";
    const fieldKey = changed.find((key) => errors[key]);
    const wholeFormError = errors[WHOLE_FORM];
    let words = "Unsaved changes";

    if (saving) {
        words = "Saving…";
    } else if (!dirty) {
        words = "Saved";
    } else if (failed) {
        words = `${changed.length} ${changed.length === 1 ? "change" : "changes"} not saved`;
    }

    return html`<div class="settings-savebar" data-part="settings-savebar" data-state=${status}>
        <div class="settings-savebar-words">
            <span role="status">${words}</span>
            ${
                failed &&
                fieldKey &&
                html`<button class="text-action" type="button" onClick=${() => goToField(fieldKey)}>
                    Go to
                </button>`
            }
            ${wholeFormError && html`<span class="error" role="alert">${wholeFormError}</span>`}
        </div>
        ${
            (dirty || saving) &&
            html`<div class="settings-savebar-actions">
                <button class="button" type="button" disabled=${saving} onClick=${discard}>
                    Discard
                </button>
                <button class="button primary" type="button" disabled=${saving} onClick=${save}>
                    Save
                </button>
            </div>`
        }
    </div>`;
}
