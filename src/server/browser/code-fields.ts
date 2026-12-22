import { setTimeout as wait } from "node:timers/promises";
import { BrowserError } from "./backend.ts";
import {
    TYPING_CLEAR_SCRIPT,
    TYPING_FIELD_SCRIPT,
    TYPING_FOCUS_BOX_SCRIPT,
    TYPING_STATE_SCRIPT,
} from "./page-scripts.ts";

type CodeIO = {
    evaluate(expression: string): Promise<unknown>;
    press(key: string): Promise<void>;
    navigated(): boolean;
    checkStopped?(): void;
};

/** Where typing a code stands (`TYPING_STATE_SCRIPT`). */
type TypingState = {
    at: number;
    values: string[] | null;
    submitted: boolean;
    failed?: boolean;
    idle?: boolean;
};

/** A row of code boxes (`TYPING_FIELD_SCRIPT`): what its boxes held before typing. */
type CodeRow = { box: false; field?: boolean } | { box: true; before: string[]; clicked: number };

/** A letter or digit: what codes are made of. */
const CODE_CHARACTER = /^[\p{L}\p{N}]$/u;

/**
 * How many letters and digits of `code` a row of boxes kept, -1 for all: box by box from the first box typing changed
 * (a widget may send focus back to the first empty box), else the box it began in (`from`). A row with fewer boxes,
 * boxes that kept an old code, or a box that took two does not hold it. Case aside; a box that shows a mask (•)
 * counts as kept when it changed, or when it was selected for the key (`replace`).
 */
function keptOf(
    code: readonly string[],
    values: readonly string[],
    before: readonly string[],
    from: number,
    replace: boolean,
): number {
    const changed = values.findIndex((each, index) => each !== before[index]);
    const start = changed === -1 ? from : Math.min(changed, from);

    return code.findIndex((each, index) => {
        const held = values[start + index];

        return (
            !holds(held, each) ||
            (!replace && !CODE_CHARACTER.test(held!) && held === before[start + index])
        );
    });
}

/** Whether a box holds one character of a code: that character (case aside), or a mask (•) in its place. */
function holds(held: string | undefined, character: string): boolean {
    if (held === undefined || [...held].length !== 1) {
        return false;
    }

    return !CODE_CHARACTER.test(held) || held.toLowerCase() === character.toLowerCase();
}

/** Detect split codes in either engine; widgets can move focus after the target click. */
export async function detectCodeRow(
    evaluate: CodeIO["evaluate"],
    text: string,
    clicked: boolean,
): Promise<CodeRow> {
    if (text.length <= 1) {
        return { box: false };
    }

    const field = async () =>
        (await evaluate(TYPING_FIELD_SCRIPT).catch(() => ({ box: false }))) as CodeRow;
    const row = await field();

    if (!clicked || (row.box === false && row.field === true)) {
        return row;
    }

    await wait(30);

    return field();
}

async function typingState(io: Pick<CodeIO, "evaluate">, select: boolean): Promise<TypingState> {
    const state = await io
        .evaluate(`(${TYPING_STATE_SCRIPT})(${String(select)})`)
        .catch(() => undefined);

    return (
        (state as TypingState | undefined) ?? {
            at: -1,
            values: null,
            submitted: false,
            failed: true,
        }
    );
}

async function clearTail(io: CodeIO, before: string[], from: number, label: string) {
    // Replacing a code: the old one goes first, so the page never holds old digits with new ones (a widget that
    // sends once every box is full would send them). As edits, then, for a widget that puts values back, with
    // Backspace from the last of them; a code that still cannot be cleared is not typed over.
    if (before.slice(from).some((each) => each !== "")) {
        await io
            .evaluate(`(${TYPING_CLEAR_SCRIPT})(${String(from)}, ${String(before.length - from)})`)
            .catch(() => false);
        await wait(30);

        if ((await typingState(io, false)).values?.slice(from).some((each) => each !== "")) {
            const last = before.length - 1;

            await io.evaluate(`(${TYPING_FOCUS_BOX_SCRIPT})(${String(last)})`).catch(() => false);

            for (let presses = 0; presses < 2 * (before.length - from); presses++) {
                io.checkStopped?.();
                await io.press("Backspace");
                await wait(30);

                if (
                    !(await typingState(io, false)).values?.slice(from).some((each) => each !== "")
                ) {
                    break;
                }
            }

            if ((await typingState(io, false)).values?.slice(from).some((each) => each !== "")) {
                throw new BrowserError(
                    `Nothing was typed into ${label}: its boxes hold an old code that could not be cleared.`,
                );
            }
        }
    }
}

// A widget can temporarily leave no box focused. Wait for the next box or the final code after each key.
async function waitAfterKey(
    io: CodeIO,
    state: TypingState,
    replace: boolean,
    movedOn: (state: TypingState) => boolean,
    ready: (state: TypingState) => boolean,
): Promise<TypingState> {
    for (let waited = 0; waited < 300 && !movedOn(state); waited += 30) {
        await wait(30);
        state = await typingState(io, replace);

        if (movedOn(state) || ready(state)) {
            break;
        }
    }

    return state;
}

async function insertCode(
    io: CodeIO,
    code: string[],
    before: string[],
    label: string,
    replace: boolean,
    movedOn: (state: TypingState) => boolean,
    from: number,
) {
    let state = await typingState(io, replace);
    // What changed from here on is the code's doing: boxes this cleared are where it goes.
    const baseline = state.values ?? before;
    // The code starts in the box that has focus (the widget may have moved it from the one clicked).
    const start = state.at;
    // What each box a key went to held once the widget moved on: a row that empties itself after the last key
    // (a PIN pad that submits and resets) is judged by these.
    const landed: string[] = [];

    for (const [index, character] of code.entries()) {
        io.checkStopped?.();

        // The page took the code before its end (more characters than the row has boxes): the rest is not typed,
        // which would go into the next step, or be sent again.
        if (index > 0 && movedOn(state)) {
            throw new BrowserError(
                `The page submitted ${label} after ${index} of ${code.length} characters, so the rest was not typed: it sent what its boxes held then, before the code was complete.`,
            );
        }

        if (state.at < 0) {
            throw new BrowserError(
                `Typed ${index} of ${code.length} characters into ${label}: ${io.navigated() ? "the page changed while typing" : "focus left the field"}, so the rest was not typed.`,
            );
        }

        const at = state.at;

        await io.press(character);

        state = await waitAfterKey(io, state, replace, movedOn, (current) =>
            index === code.length - 1
                ? keptOf(code, current.values!, baseline, start, replace) === -1
                : current.at >= 0 && current.at !== at,
        );

        landed.push(state.values?.[at] ?? "");
    }

    return { state, baseline, start, landed };
}

function codeEntry(text: string, label: string, clicked: number, boxes: number) {
    const code = [...text].filter((each) => CODE_CHARACTER.test(each));

    if (code.length === 0) {
        throw new BrowserError(
            `Nothing was typed into ${label}: its boxes take letters and digits, and "${text}" has none.`,
            { rejected: true },
        );
    }

    // A code longer than its row: the boxes would keep the wrong part of it, or the page send that. Nothing is typed.
    // The boxes the code takes: from the one clicked, or from the row's first for a code as long as the row
    // (wherever the widget sent focus since).
    const from = code.length >= boxes ? 0 : Math.max(0, clicked);

    // A code longer than the boxes from there on: they would keep the wrong part of it, or the page send that.
    if (code.length > boxes - from) {
        throw new BrowserError(
            `Nothing was typed into ${label}: the code has ${String(code.length)} letters and digits, and its row ${String(boxes - from)} boxes${from > 0 ? ` from the one clicked on` : ""}.`,
            { rejected: true },
        );
    }

    return { code, from };
}

/** Type one key per box; stop if the page took the code so a following Enter cannot send it again. */
export async function typeCode(
    io: CodeIO,
    text: string,
    label: string,
    { before, clicked }: Extract<CodeRow, { box: true }>,
    replace: boolean,
    enter: boolean,
): Promise<boolean> {
    const { code, from } = codeEntry(text, label, clicked, before.length);

    if (replace) {
        await clearTail(io, before, from, label);
    }

    if (from !== clicked || (replace && before.slice(from).some((each) => each !== ""))) {
        await io.evaluate(`(${TYPING_FOCUS_BOX_SCRIPT})(${String(from)})`).catch(() => false);
        await wait(30);
    }

    // Whether the page took the code: a form submitted, a load started, or the row gone. A page that could not be
    // read is that only when a load started; otherwise the read failed, and nothing can be said.
    const movedOn = (now: TypingState) => {
        if (now.failed === true && !io.navigated()) {
            throw new BrowserError(`Could not read the page while typing into ${label}.`);
        }

        return now.submitted || now.values === null || io.navigated();
    };

    const { state, baseline, start, landed } = await insertCode(
        io,
        code,
        before,
        label,
        replace,
        movedOn,
        from,
    );

    if (movedOn(state)) {
        return true;
    }

    const values = state.values!;
    // The row was emptied once the code was complete, after every key but the last went in (a PIN pad that
    // submits and resets).
    const reset =
        values.every((each) => each === "") &&
        code.slice(0, -1).every((each, index) => holds(landed[index], each));

    if (reset) {
        return true;
    }

    const kept = keptOf(code, values, baseline, start, replace);

    if (kept !== -1) {
        throw new BrowserError(
            `Typed ${code.length} characters into ${label}, but the page kept ${kept} of ${code.length} characters.`,
        );
    }

    // Some widgets submit the code a moment after its last digit: when Enter is to follow, a while for that, as
    // Enter would send it again.
    for (let waited = 0; enter && waited < 300; waited += 30) {
        await wait(30);

        if (movedOn(await typingState(io, false))) {
            return true;
        }
    }

    return false;
}

/** A widget that rebuilt its row may leave no box focused. Send Enter from the last box as a person would. */
export async function focusCodeBeforeSubmit(
    evaluate: CodeIO["evaluate"],
    row: Extract<CodeRow, { box: true }>,
): Promise<void> {
    if ((await typingState({ evaluate }, false)).idle === true) {
        await evaluate(`(${TYPING_FOCUS_BOX_SCRIPT})(${String(row.before.length - 1)})`).catch(
            () => false,
        );
    }
}
