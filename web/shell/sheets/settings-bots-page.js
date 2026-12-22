// Settings → Bots & permissions → Bots: tick bots, set Model, Thinking, Fast, Proactivity and More on all of them, and
// send it with the page's one Save (`/api/bots/settings`). A bot whose change fails keeps it in the draft, with why.
import { useEffect, useRef, useState } from "preact/hooks";
import { Face, faceOf } from "../../faces/face.js";
import {
    BotModelPickerModal,
    DefaultSpeedLine,
    ModelPickerControls,
    ModelPickerTrigger,
} from "../../bots/settings/bot-model.js";
import {
    BotProactivity,
    effectiveProactivityModel,
    LEVELS,
    patchOf,
    shown,
} from "../../bots/settings/bot-proactivity.js";
import { RecipientChips } from "../../bots/settings/bot-delegation.js";
import { botsById } from "../../bots/settings/group-sheets.js";
import { ModelSelectionControls } from "../../models/model.js";
import { adjustedThinking, ModelChip, modelKey } from "../../models/model-picker.js";
import { api, attempt, openSheet, store } from "../../sessions/stream/store.js";
import { SubSheet, SwitchLine } from "../controls.js";
import { html, Icon, Loader } from "../ui.js";
import { FieldError, SaveBar, useSettingsDraft } from "./settings-form.js";
import { BotsPermissionsPage } from "./settings-pages.js";
import { isUnrestrictedOwner } from "../../onboarding/state.js";

/** The draft's fields; `level` and `proactivity*` save as the server's `proactivity`. */
const FIELDS = [
    "model",
    "thinking",
    "speed",
    "level",
    "proactivityModel",
    "proactivityThinking",
    "proactivitySpeed",
    "samskara",
    "delegates",
];
const SERVER_FIELD = {
    level: "proactivity",
    proactivityModel: "proactivity",
    proactivityThinking: "proactivity",
    proactivitySpeed: "proactivity",
};
const OM_NO_NULL = new Set(["model", "thinking", "speed"]);
const DELEGATION = [
    ["nobody", "Nobody"],
    ["selected", "Selected"],
    ["all", "All"],
];

/**
 * Delegates as one draft string `useSettingsDraft` can compare: "all", "nobody" or "selected:" and sorted names. An
 * empty list is Nobody, as the server stores it.
 */
const SELECTED = "selected:";
const delegatesValue = ({ mode, names }) =>
    mode === "selected" && names.length > 0 ? SELECTED + JSON.stringify([...names].sort()) : mode;

/** A Selected value's names; null for All or Nobody. */
const namesOf = (value) =>
    value.startsWith(SELECTED) ? JSON.parse(value.slice(SELECTED.length)) : null;

const keyOf = (id, field) => `${id}:${field}`;
const serverField = (field) => SERVER_FIELD[field] ?? field;
const findModel = (key) => (store.state.models ?? []).find((model) => modelKey(model) === key);

/** What the server has, as flat values by `id:field`. */
function savedOf(rows) {
    const saved = {};

    for (const row of rows) {
        const values = {
            model: row.model.value,
            thinking: row.thinking.value,
            speed: row.speed,
            ...shown(row.proactivity),
            samskara: row.samskara,
            delegates: delegatesValue(row.delegates),
        };

        for (const field of FIELDS) {
            saved[keyOf(row.id, field)] = values[field];
        }
    }

    return saved;
}

/** The changed draft values as the route's `{ changes: [{ id, patch }] }`. */
function changesOf(edits) {
    const patches = new Map();

    for (const [key, value] of Object.entries(edits)) {
        const [id, field] = key.split(":");
        const patch = patches.get(id) ?? {};

        if (serverField(field) === "proactivity") {
            patch.proactivity = { ...patch.proactivity, ...patchOf({ [field]: value }) };
        } else if (field === "delegates") {
            patch.delegates = namesOf(value) ?? value;
        } else {
            patch[field] = value;
        }

        patches.set(id, patch);
    }

    return [...patches].map(([id, patch]) => ({ id: Number(id), patch }));
}

/** The draft keys a save did not change, with the server's reason. */
function failuresOf(outcomes, edits) {
    const failed = {};

    for (const outcome of outcomes) {
        if (outcome.status !== "failed") {
            continue;
        }

        for (const field of FIELDS.filter((each) => serverField(each) === outcome.field)) {
            const key = keyOf(outcome.id, field);

            if (Object.hasOwn(edits, key)) {
                failed[key] = { reason: outcome.reason, value: edits[key] };
            }
        }
    }

    return failed;
}

/** The same value for every bot, or undefined when they differ (or there are none). */
function shared(rows, read, field) {
    const values = rows.map((row) => read(row.id, field));

    return values.every((value) => value === values[0]) ? values[0] : undefined;
}

const intersect = (lists) =>
    lists.length === 0
        ? []
        : lists.reduce((kept, list) => kept.filter((item) => list.includes(item)));

/** Whether new chats start Fast; null follows the default model's speed. */
const isFast = (speed) => (speed ?? store.state.server?.defaultModel?.speed) === "fast";

/** The `agent` a `ModelChip` and `ModelSelectionControls` read, for one bot or several ("Mixed" where they differ). */
function agentFor(rows, read) {
    const running = rows.map((row) => findModel(read(row.id, "model") ?? row.model.effective));
    const levels = intersect(running.map((model) => model?.levels ?? []));
    const fastSupported =
        rows.length > 0 && running.every((model) => model?.fastSupported === true && !model.signIn);
    const key = shared(rows, read, "model");
    const thinking = shared(rows, read, "thinking");
    const speed = shared(rows, read, "speed");
    let model = { modelId: "mixed" };
    let modelName = rows.length === 0 ? "Model" : "Mixed";

    if (key === null) {
        model = { modelId: "default" };
        modelName = "Default model";
    } else if (key !== undefined) {
        model = {
            provider: key.slice(0, key.indexOf("/")),
            modelId: key.slice(key.indexOf("/") + 1),
        };
        modelName = findModel(key)?.name;
    }

    return {
        model,
        modelName,
        available:
            typeof key !== "string" || (findModel(key) !== undefined && !findModel(key).signIn),
        reasoning: levels.length > 0 && running.every((entry) => entry?.reasoning === true),
        levels,
        thinkingLevel: thinking ?? undefined,
        thinkingMixed: rows.length > 0 && thinking === undefined,
        speed: speed ?? "normal",
        effectiveSpeed: fastSupported && isFast(speed) ? "fast" : "normal",
        fastSupported,
    };
}

/** "gpt-6.2-sol" for "spartan-route/codex/gpt-6.2-sol-412kcontext". */
function modelWords(key) {
    if (key === null) {
        return "default model";
    }

    return key
        .split("/")
        .at(-1)
        .replace(/-\d+kcontext$/, "");
}

const onOff = (on) => (on ? "on" : "off");

/** "default thinking" or "default speed" where a value went back to the default, else nothing. */
const toDefault = (value, other, words) => (value === null && other !== null ? words : null);

/** `delegates all → reviewer, cto`; a long list by its count, unless both sides would then read the same. */
function delegatesLine(before, after) {
    const words = (value, short) => {
        const names = namesOf(value);

        if (names === null) {
            return value;
        }

        if (short && names.length > 3) {
            return `${names.length} bots`;
        }

        return names.join(", ") || "none";
    };

    let line = `delegates ${words(before, true)} → ${words(after, true)}`;

    if (words(before, true) === words(after, true)) {
        line = `delegates ${words(before, false)} → ${words(after, false)}`;
    }

    return line;
}

/** `proactivity model global model → faux-2`; full specs when shortened names collide. */
export function proactivityModelLine(before, after) {
    const short = (key) => (key === null ? "global model" : modelWords(key));
    const left = short(before);
    const right = short(after);

    return left === right
        ? `proactivity model ${before ?? "global model"} → ${after ?? "global model"}`
        : `proactivity model ${left} → ${right}`;
}

/** One mono line for a bot's staged change: `gpt-6.2-sol · medium → gpt-6.3-astra · high`. */
function changeLine(before, after) {
    const summary = (values, other) =>
        [
            modelWords(values.model),
            values.thinking ?? toDefault(values.thinking, other.thinking, "default thinking"),
            values.speed === "fast"
                ? "Fast"
                : toDefault(values.speed, other.speed, "default speed"),
        ]
            .filter(Boolean)
            .join(" · ");
    const lines = [];

    if (["model", "thinking", "speed"].some((field) => before[field] !== after[field])) {
        // Only the new side says "default", where a value went back to it.
        lines.push(`${summary(before, before)} → ${summary(after, before)}`);
    }

    if (before.level !== after.level) {
        lines.push(`proactivity ${before.level} → ${after.level}`);
    }

    if (before.proactivityModel !== after.proactivityModel) {
        lines.push(proactivityModelLine(before.proactivityModel, after.proactivityModel));
    }

    if (before.proactivityThinking !== after.proactivityThinking) {
        lines.push(
            `proactivity thinking ${before.proactivityThinking ?? "global"} → ${after.proactivityThinking ?? "global"}`,
        );
    }

    if (before.proactivitySpeed !== after.proactivitySpeed) {
        lines.push(
            `proactivity speed ${before.proactivitySpeed ?? "global"} → ${after.proactivitySpeed ?? "global"}`,
        );
    }

    if (before.samskara !== after.samskara) {
        lines.push(`samskara ${onOff(before.samskara)} → ${onOff(after.samskara)}`);
    }

    if (before.delegates !== after.delegates) {
        lines.push(delegatesLine(before.delegates, after.delegates));
    }

    return lines.join(", ");
}

/** The route's list: null while it loads, with the error when it could not. */
function useBotList() {
    const [list, setList] = useState(null);
    const [loadError, setLoadError] = useState(null);

    const load = async () => {
        try {
            setList(await api("bots/settings"));
            setLoadError(null);
        } catch (caught) {
            setLoadError(caught.message ?? String(caught));
        }
    };

    useEffect(() => void load(), []);

    return { list, setList, loadError, load };
}

/** Run `refresh` when a bot's sheet, opened over the page, closes: that bot may have changed there. */
function useRefreshAfterBotSheet(refresh) {
    const botSheetOpen = store.state.sheet?.type === "bot";
    const wasOpen = useRef(false);

    useEffect(() => {
        if (wasOpen.current && !botSheetOpen) {
            void attempt(refresh);
        }

        wasOpen.current = botSheetOpen;
    }, [botSheetOpen]);
}

/** A row's id is its main chat's; that chat's session carries the bot's name and face. */
function rowsOf(list) {
    const sessions = store.state.sessions;

    return (list?.bots ?? []).flatMap((row) => {
        const bot = sessions.find((session) => session.id === row.id && session.bot)?.bot;

        return bot ? [{ ...row, bot }] : [];
    });
}

/** A Model applied to the file whose main chat did not follow, by bot: the server's reason. */
const chatFailuresOf = (outcomes) =>
    Object.fromEntries(
        outcomes
            .filter((outcome) => outcome.chat === "failed")
            .map((outcome) => [outcome.id, outcome.reason]),
    );

/** The open sub-sheet: the model picker for some bots, or More. */
function usePageSheet() {
    const [sheet, setSheet] = useState(null);

    return {
        sheet,
        openPicker: (targets, event) =>
            setSheet({
                kind: "model",
                targets,
                subtitle: targets.length > 1 ? `${targets.length} bots` : targets[0].bot.name,
                trigger: { current: event.currentTarget },
            }),
        openMore: (event) => setSheet({ kind: "more", trigger: { current: event.currentTarget } }),
        closeSheet: () => setSheet(null),
    };
}

/** The list, the draft over it, the ticks and the open sub-sheet. */
function useBotsPage() {
    const { list, setList, loadError, load } = useBotList();
    const [failures, setFailures] = useState({});
    const [chatFailed, setChatFailed] = useState({});
    const [ticked, setTicked] = useState([]);
    const saved = list === null ? {} : savedOf(list.bots);

    // Reconcile inside the page: applied values become saved, then a rejected Save keeps only the failed edits dirty.
    const send = async (edits) => {
        const { outcomes } = await api("bots/settings", { changes: changesOf(edits) });
        const failed = failuresOf(outcomes, edits);
        // In `FIELDS` order, as each row's `data-setting`, so the Save bar's Go to finds the row.
        const order = (key) => FIELDS.indexOf(key.slice(key.indexOf(":") + 1));
        const [first] = Object.keys(failed).sort((a, b) => order(a) - order(b));

        setList(await api("bots/settings"));
        setFailures(failed);
        setChatFailed(chatFailuresOf(outcomes));

        if (first !== undefined) {
            throw Object.assign(new Error(failed[first].reason), { field: first });
        }
    };

    const form = useSettingsDraft(saved, { send });
    const read = (id, field) => form.value(keyOf(id, field));

    // Clean fields take the fresh values; an edit a save already applied is dropped, so it cannot write back later.
    // A bot gone from the list (archived in its sheet) drops its edits too.
    const refresh = async () => {
        const fresh = await api("bots/settings");
        const next = savedOf(fresh.bots);

        for (const key of Object.keys(saved)) {
            const gone = !Object.hasOwn(next, key);

            if (gone || (next[key] !== saved[key] && !form.isChanged(key))) {
                form.set(key, saved[key]);
            }
        }

        setList(fresh);
    };

    useRefreshAfterBotSheet(refresh);
    const rows = rowsOf(list);
    const tickedRows = rows.filter((row) => ticked.includes(row.id));

    // A field a bot cannot take (`locked`) is left out for that bot; Om only refuses null on chat model/thinking/speed.
    const stage = (targets, field, valueFor) => {
        for (const row of targets) {
            const value = typeof valueFor === "function" ? valueFor(row) : valueFor;

            if (
                row.locked[serverField(field)] === undefined &&
                !(value === null && row.main && OM_NO_NULL.has(field))
            ) {
                form.set(keyOf(row.id, field), value);
            }
        }
    };

    /** The reason a save left on this key, while the draft still holds the value that failed. */
    const failure = (key) =>
        form.isChanged(key) && failures[key]?.value === form.value(key)
            ? failures[key].reason
            : undefined;

    return {
        list,
        loadError,
        retry: load,
        rows,
        form,
        read,
        saved,
        stage,
        failure,
        chatFailed,
        ticked,
        tickedRows,
        toggle: (id) =>
            setTicked((was) =>
                was.includes(id) ? was.filter((each) => each !== id) : [...was, id],
            ),
        tickAll: (on) => setTicked(on ? rows.map((row) => row.id) : []),
        ...usePageSheet(),
    };
}

/** Model, Thinking and Fast for one bot or several, in the app's picker: it stages, never saves. */
function BulkModelPicker({ page, targets, subtitle, trigger, onClose }) {
    const agent = agentFor(targets, page.read);
    const model = shared(targets, page.read, "model");

    const configure = ({ speed, thinkingLevel }) => {
        if (speed !== undefined) {
            page.stage(targets, "speed", speed);
        }

        if (thinkingLevel !== undefined) {
            page.stage(targets, "thinking", thinkingLevel);
        }

        return true;
    };

    const pick = (key) => {
        page.stage(targets, "model", key);

        if (key !== null) {
            // As Edit bot does: a default thinking stays default, a set one moves to a level the new model has.
            page.stage(targets, "thinking", (row) => {
                const thinking = page.read(row.id, "thinking");

                return thinking === null ? null : adjustedThinking(findModel(key).levels, thinking);
            });
        }
    };

    // Om's model, thinking and speed live in its chat, which has no default: a default goes to the others.
    const others = targets.filter((row) => !row.main);
    const thinking = shared(targets, page.read, "thinking");
    const speed = shared(targets, page.read, "speed");

    return html`<${BotModelPickerModal}
        models=${store.state.models ?? []}
        current=${model === undefined ? false : model}
        allowDefault=${others.length > 0}
        subtitle=${subtitle}
        returnFocusTo=${trigger}
        onPick=${pick}
        onClose=${onClose}
        controls=${html`<${ModelSelectionControls}
            agent=${agent}
            speedId=${targets.map((row) => row.id).join(",")}
            speedAllowed=${true}
            configure=${configure}
            thinking=${{
                reasoning: agent.reasoning,
                levels: agent.levels,
                // The pill shows a value it does not know by its name: "Mixed".
                value: agent.thinkingMixed ? "mixed" : thinking,
                allowDefault: others.length > 0,
                onChange: (thinkingLevel) => configure({ thinkingLevel }),
                onReset: () => page.stage(others, "thinking", null),
            }}
        />
        ${
            others.length > 0 &&
            html`<${DefaultSpeedLine}
                speed=${speed}
                disabled=${others.every((row) => page.read(row.id, "speed") === null)}
                onReset=${() => page.stage(others, "speed", null)}
            />`
        }`}
    />`;
}

/** A switch for the ticked bots; while they differ it is off, with "Mixed" after its words. */
function BulkSwitch({ page, field, label }) {
    const value = shared(page.tickedRows, page.read, field);

    return html`<div class=${value === undefined ? "bots-mixed" : ""}>
        <${SwitchLine}
            label=${label}
            on=${value === true}
            onChange=${(on) => page.stage(page.tickedRows, field, on)}
        />
    </div>`;
}

/** Can delegate to for the ticked bots: a mode, and under Selected one recipient at a time for all of them. */
function BulkDelegates({ page }) {
    // Selected only shows the chips; a chip tap moves each ticked bot to Selected with its own names and that one.
    const [picking, setPicking] = useState(false);
    const rows = page.tickedRows;
    const listOf = (row) => namesOf(page.read(row.id, "delegates")) ?? [];
    const lists = rows.map((row) => [row, listOf(row)]);
    const modes = new Set(rows.map((row) => page.read(row.id, "delegates").split(":")[0]));
    let mode = modes.size === 1 ? [...modes][0] : undefined;

    if (picking) {
        mode = "selected";
    }

    const self = (row) => row.bot.name.toLowerCase();
    // A bot is never its own recipient: it does not count, and a tap skips it.
    const holders = (name) => lists.filter(([row]) => self(row) !== name);
    const names = new Set(lists.flatMap(([, list]) => list));
    const on = [...names].filter((name) => holders(name).every(([, list]) => list.includes(name)));

    const choose = (next) => {
        setPicking(next === "selected");

        if (next !== "selected") {
            page.stage(rows, "delegates", next);
        }
    };

    const toggle = (name, pick) =>
        page.stage(rows, "delegates", (row) => {
            const kept = listOf(row).filter((old) => old !== name);

            if (self(row) === name) {
                return page.read(row.id, "delegates");
            }

            return delegatesValue({ mode: "selected", names: pick ? [...kept, name] : kept });
        });

    return html`<div class="field">
        <div class="label" id="bots-delegates-label">Can delegate to</div>
        <div class="segmented" role="group" aria-labelledby="bots-delegates-label">
            ${DELEGATION.map(
                ([key, label]) => html`<button
                    key=${key}
                    type="button"
                    class=${mode === key ? "on" : ""}
                    aria-pressed=${mode === key}
                    onClick=${() => choose(key)}
                >
                    ${label}
                </button>`,
            )}
        </div>
        ${
            mode === "selected" &&
            html`<${RecipientChips}
                bots=${botsById()}
                sender=${rows.length === 1 ? rows[0].bot : undefined}
                names=${on}
                partial=${[...names].filter((name) => !on.includes(name))}
                onToggle=${toggle}
            />`
        }
    </div>`;
}

/** Resolved Proactivity model capabilities + shared thinking/speed across ticked bots. */
function proactivityControlsFor(rows, read) {
    const models = store.state.models ?? [];
    const server = store.state.server ?? {};
    const globalSpec = server.proactivityModel || null;
    const globalThinking = server.proactivityThinking || null;
    const globalSpeed = server.proactivitySpeed ?? "normal";
    const running = rows.map((row) =>
        effectiveProactivityModel(models, {
            proactivityModel: read(row.id, "proactivityModel"),
            globalModel: globalSpec,
            botModel: findModel(read(row.id, "model") ?? row.model.effective),
        }),
    );
    const levels = intersect(running.map((model) => model?.levels ?? []));
    const fastSupported =
        rows.length > 0 && running.every((model) => model?.fastSupported === true && !model.signIn);
    const model = shared(rows, read, "proactivityModel");
    const thinking = shared(rows, read, "proactivityThinking");
    const speed = shared(rows, read, "proactivitySpeed");
    const anyThinking = rows.some((row) => read(row.id, "proactivityThinking") !== null);
    const reasoning =
        (levels.length > 0 && running.every((entry) => entry?.reasoning === true)) || anyThinking;
    const effectiveSpeed =
        fastSupported && speed !== undefined && (speed ?? globalSpeed) === "fast"
            ? "fast"
            : "normal";

    return {
        globalSpec,
        globalThinking,
        globalSpeed,
        model,
        thinking,
        speed,
        levels,
        reasoning,
        fastSupported,
        effectiveSpeed,
        thinkingSupported: thinking === null || thinking === undefined || levels.includes(thinking),
    };
}

/** Proactivity model for the ticked bots inside More: opens a sibling picker and never touches ordinary model/thinking. */
function BulkProactivityModel({ info, onOpen }) {
    const models = store.state.models ?? [];
    const triggerThinking =
        info.thinking === undefined
            ? "Mixed"
            : (info.thinking ?? (info.reasoning ? info.globalThinking : null));

    return html`<div class="field">
        <div class="label icon-title"><${Icon} name="pulse" size=${14} /> Proactivity model</div>
        <${ModelPickerTrigger}
            models=${models}
            value=${info.model === undefined ? false : info.model}
            defaultLabel="Use global Proactivity model"
            defaultHint=${info.globalSpec ?? "bot’s model"}
            thinking=${triggerThinking}
            effectiveSpeed=${info.effectiveSpeed}
            label="Proactivity model"
            onOpen=${(event) => onOpen(event.currentTarget)}
        />
    </div>`;
}

/** More: Proactivity model, Include Samskara automatically, and Can delegate to, for the ticked bots. */
function MoreSheet({ page, trigger, onClose }) {
    const [pickerTrigger, setPickerTrigger] = useState(null);
    const rows = page.tickedRows;
    const count = rows.length;
    const info = proactivityControlsFor(rows, page.read);

    const pick = (key) => {
        page.stage(rows, "proactivityModel", key);
        const next = key !== null ? findModel(key) : null;

        if (next) {
            page.stage(rows, "proactivityThinking", (row) => {
                const current = page.read(row.id, "proactivityThinking");

                return current === null ? null : adjustedThinking(next.levels, current);
            });
        }
    };

    return html`<${SubSheet}
            title="More"
            subtitle=${`${count} ${count === 1 ? "bot" : "bots"}`}
            returnFocusTo=${trigger}
            onClose=${onClose}
        >
            <${BulkProactivityModel} info=${info} onOpen=${setPickerTrigger} />
            ${
                page.list.samskaraOptOut &&
                html`<${BulkSwitch}
                    page=${page}
                    field="samskara"
                    label="Include Samskara automatically"
                />`
            }
            <${BulkDelegates} page=${page} />
        <//>
        ${
            pickerTrigger &&
            html`<${BotModelPickerModal}
                models=${store.state.models ?? []}
                current=${info.model === undefined ? false : info.model}
                allowDefault=${true}
                defaultLabel="Use global Proactivity model"
                subtitle=${`Proactivity model · ${count} ${count === 1 ? "bot" : "bots"}`}
                returnFocusTo=${{ current: pickerTrigger }}
                onPick=${pick}
                onClose=${() => setPickerTrigger(null)}
                controls=${html`<${ModelPickerControls}
                    speedId=${`proactivity-${rows.map((row) => row.id).join(",")}`}
                    speed=${{
                        value: info.speed,
                        inherited: info.globalSpeed,
                        supported: info.fastSupported,
                        resetDisabled: rows.every(
                            (row) => page.read(row.id, "proactivitySpeed") === null,
                        ),
                        onChange: (speed) => page.stage(rows, "proactivitySpeed", speed),
                        onReset: () => page.stage(rows, "proactivitySpeed", null),
                    }}
                    thinking=${{
                        reasoning: info.reasoning,
                        levels: info.levels,
                        value: count > 0 && info.thinking === undefined ? "mixed" : info.thinking,
                        supported: info.thinkingSupported,
                        allowDefault: true,
                        onChange: (level) => page.stage(rows, "proactivityThinking", level),
                        onReset: () => page.stage(rows, "proactivityThinking", null),
                    }}
                />`}
            />`
        }`;
}

function SelectionBar({ page }) {
    const box = useRef(null);
    const count = page.tickedRows.length;
    const all = count > 0 && count === page.rows.length;
    const none = count === 0;

    useEffect(() => {
        box.current.indeterminate = !none && !all;
    });

    return html`<div class="bots-bar" data-part="bots-selection-bar">
        <label class="bot-check bots-bar-all">
            <input
                ref=${box}
                type="checkbox"
                checked=${all}
                aria-label="Select all"
                onChange=${() => page.tickAll(!all)}
            />
            <span class="mono bots-count">${count} selected</span>
        </label>
        <div class="bots-bar-controls">
            <${ModelChip}
                agent=${agentFor(page.tickedRows, page.read)}
                label="Selected bots model"
                disabled=${none}
                onOpen=${(event) => page.openPicker(page.tickedRows, event)}
            />
            <${BotProactivity}
                owner=${true}
                compact=${true}
                disabled=${none}
                value=${{
                    level: shared(page.tickedRows, page.read, "level"),
                    proactivityModel: shared(page.tickedRows, page.read, "proactivityModel"),
                }}
                onChange=${(patch) => {
                    for (const [field, val] of Object.entries(patch)) {
                        page.stage(page.tickedRows, field, val);
                    }
                }}
            />
        </div>
        <button type="button" class="button small" disabled=${none} onClick=${page.openMore}>
            More
        </button>
    </div>`;
}

/** Under the name: why the last save failed, else what is staged, else what the bot cannot take. */
function RowLine({ page, row }) {
    const failed = FIELDS.map((field) => keyOf(row.id, field)).find((key) => page.failure(key));

    if (failed) {
        return html`<${FieldError} form=${{ errors: { [failed]: page.failure(failed) } }} name=${failed} />`;
    }

    const values = (read) =>
        Object.fromEntries(FIELDS.map((field) => [field, read(row.id, field)]));
    const staged = changeLine(
        values((id, field) => page.saved[keyOf(id, field)]),
        values(page.read),
    );

    if (staged) {
        return html`<span class="bots-line mono muted">${staged}</span>`;
    }

    if (page.chatFailed[row.id]) {
        return html`<div class="error" role="alert">${page.chatFailed[row.id]}</div>`;
    }

    const locks = [...new Set(Object.values(row.locked))].join(" ");

    return locks && html`<span class="bots-line muted">${locks}</span>`;
}

function BotRow({ page, row }) {
    const { name } = row.bot;
    const [, levelLabel, levelIcon] = LEVELS.find(([key]) => key === page.read(row.id, "level"));
    const proMeta = [
        page.read(row.id, "proactivityModel"),
        page.read(row.id, "proactivityThinking"),
        page.read(row.id, "proactivitySpeed") === "fast" ? "Fast" : null,
    ].filter(Boolean);
    const failed = FIELDS.map((field) => keyOf(row.id, field)).find((key) => page.failure(key));
    const open = (autoEquip) => openSheet({ type: "bot", id: row.id, autoEquip });

    return html`<div class="bots-row" role="listitem" data-bot-id=${row.id} data-setting=${failed}>
        <label class="bot-check bots-row-who">
            <input
                type="checkbox"
                checked=${page.ticked.includes(row.id)}
                aria-label=${`Select ${name}`}
                onChange=${() => page.toggle(row.id)}
            />
            <${Face} ...${faceOf(row.bot)} size=${28} label=${name} />
            <span class="bots-row-name">
                <strong>${name}</strong>
                <${RowLine} page=${page} row=${row} />
            </span>
        </label>
        <div class="bots-row-settings">
            <${ModelChip}
                agent=${agentFor([row], page.read)}
                label=${`${name} model`}
                onOpen=${(event) => page.openPicker([row], event)}
            />
            <span
                class="bots-row-level muted small"
                title=${proMeta.length ? `Proactivity · ${proMeta.join(" · ")}` : "Proactivity"}
            >
                <${Icon} ...${levelIcon} size=${14} />
                ${levelLabel}
            </span>
        </div>
        <div class="bots-row-actions">
            <button
                type="button"
                class="icon-button"
                aria-label=${`Open ${name}`}
                title="Open"
                onClick=${() => open(false)}
            >
                <${Icon} name="pencil" size=${16} />
            </button>
            <button
                type="button"
                class="icon-button"
                aria-label=${`Auto-equip ${name}`}
                title="Auto-equip"
                onClick=${() => open(true)}
            >
                <${Icon} name="wrench" size=${16} />
            </button>
        </div>
    </div>`;
}

function PageSheet({ page }) {
    const { sheet } = page;

    if (sheet?.kind === "model") {
        return html`<${BulkModelPicker}
            page=${page}
            targets=${sheet.targets}
            subtitle=${sheet.subtitle}
            trigger=${sheet.trigger}
            onClose=${page.closeSheet}
        />`;
    }

    return (
        sheet?.kind === "more" &&
        html`<${MoreSheet} page=${page} trigger=${sheet.trigger} onClose=${page.closeSheet} />`
    );
}

export function BotsSettingsPage() {
    const page = useBotsPage();

    if (page.list === null) {
        return page.loadError
            ? html`<div class="error" role="alert">${page.loadError}</div>
                  <button class="button" type="button" onClick=${page.retry}>Retry</button>`
            : html`<${Loader} label="Loading bots" />`;
    }

    if (page.rows.length === 0) {
        return html`<p class="muted">No bots</p>`;
    }

    return html`<${SelectionBar} page=${page} />
        <div class="bots-list" role="list" aria-label="Bots">
            ${page.rows.map((row) => html`<${BotRow} key=${row.id} page=${page} row=${row} />`)}
        </div>
        <${SaveBar} form=${page.form} />
        <${PageSheet} page=${page} />`;
}

/** Settings → Bots & permissions, for the unscoped owner (the routes are theirs alone). */
export function botPages(me) {
    if (!isUnrestrictedOwner(me)) {
        return [];
    }

    return [
        {
            id: "bots-permissions",
            icon: "shield",
            label: "Bot approvals",
            about: "What bots may do on their own, and who approves a risky call.",
            page: BotsPermissionsPage,
        },
        { id: "bots", icon: "bot", label: "Bots", page: BotsSettingsPage },
    ];
}
