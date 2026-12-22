// Edit bot → Skills, Tools and MCP: Recommend asks the owner's classifier about this tab and fills only the unsaved
// draft (server: src/server/nadi/bots/recommend.ts). Add fills the draft at once and names every gain in a Delta ledger row
// with Undo; Replace first shows a ledger sheet (mode change, Gain, Lost, Kept) and changes nothing until "Put in
// draft". An answer counts only for the bot, tab, mode, revision and draft it was asked for: an edit,
// a mode switch, an applied template, or the start of a Save, reload or close drops it before any setter runs.
import { useEffect, useRef, useState } from "preact/hooks";
import { ChipPick, InfoTip, SubSheet } from "../../shell/controls.js";
import { downloadGeneratedFile } from "../../shell/downloads.js";
import { api, store } from "../../sessions/stream/store.js";
import { html, Icon } from "../../shell/ui.js";
import {
    applyMcpRemovals,
    applySkillRemovals,
    applyToolRemovals,
    autoEquipFilename,
    fillMcp,
    fillSkills,
    fillTools,
    formatAutoEquipTxt,
    removableMcp,
    removableSkills,
    removableTools,
    tabWithoutPlan,
} from "./recommend-fill.js";

const TABS = new Set(["skills", "tools", "mcp"]);
const WORDS = { skills: "skills", tools: "tools", mcp: "MCP tools" };
const SENT = {
    skills: "each skill's name, a short description and its category (after Organize skills, also each category's description)",
    tools: "each tool group's label and tool names",
    mcp: "each MCP server and subgroup's name, description and tool names",
};
const MODES = [
    { id: "add", label: "Add" },
    { id: "replace", label: "Replace" },
];
const INLINE = 4;
const DROPPED = "Result dropped: this tab changed while it ran.";

/** The tab's draft as the sheet holds it: what an answer is bound to, and what Undo puts back. */
function draftOf(core, tab) {
    if (tab === "skills") {
        return core.skillsState.draft;
    }

    return tab === "tools" || tab === "extensions" ? core.local : core.mcpState;
}

function setDraft(core, tab, value) {
    if (tab === "skills") {
        core.setSkillsState((prev) => (prev.draft ? { ...prev, draft: value } : prev));

        return;
    }

    if (tab === "tools" || tab === "extensions") {
        core.setLocal(value);
    } else {
        core.setMcpState({ ...value, seedGrants: core.mcpState.seedGrants });
    }
}

/** The tools system capabilities bring, as the catalogue's permission rows list them. */
function systemTools(catalogue) {
    const names = new Set();

    for (const row of catalogue?.recommended ?? []) {
        if (row.kind === "permission") {
            for (const member of row.members ?? []) {
                for (const name of member.tools ?? []) {
                    names.add(name);
                }
            }
        }
    }

    return names;
}

/** Tools Recommend never adds: system capability tools and explicit-only tools, as the catalogue lists them. */
function neverList(catalogue) {
    const names = systemTools(catalogue);

    for (const { name } of catalogue?.explicitOnly ?? []) {
        names.add(name);
    }

    return (name) => names.has(name);
}

function installedTools(core, model) {
    const system = systemTools(core.catalogue);

    return new Set(
        [...model.groupedTools, ...model.otherTools]
            .filter(({ name, available }) => available && !system.has(name))
            .map(({ name }) => name),
    );
}

function toolsFill(core, answer, mode) {
    const model = core.localModel(core.local);
    // What Save grants as a working tool: installed, and not a system capability's (those come with their switch).
    const installed = installedTools(core, model);

    return fillTools(core.local, answer, mode, {
        derived: model.derived,
        usable: (name) => installed.has(name),
        never: neverList(core.catalogue),
        saved: answer.saved,
    });
}

function savedMcpGrants(core) {
    const view = core.toolsView;

    return core.mcpState.seedGrants ?? view.profileDefaults?.mcpGrants ?? view.mcp.grants;
}

function fillFor(core, tab, answer, mode, skillsOverride = null) {
    if (tab === "skills") {
        const state = skillsOverride ?? core.skillsState;
        const catalogue = (state.view?.available ?? []).map(({ name }) => name);

        return fillSkills(state.draft, answer, mode, catalogue);
    }

    if (tab === "tools" || tab === "extensions") {
        return toolsFill(core, answer, mode);
    }

    const view = core.toolsView;

    return fillMcp(core.mcpState.text, answer, mode, {
        savedGrants: savedMcpGrants(core),
        original: view.mcp.grants,
    });
}

function removalsFor(core, tab, answer, draftOverride = null, skillsOverride = null) {
    const suggested = answer?.suggestedRemovals ?? [];

    if (suggested.length === 0) {
        return [];
    }

    if (tab === "skills") {
        const state = skillsOverride ?? core.skillsState;
        const catalogue = (state.view?.available ?? []).map(({ name }) => name);

        return removableSkills(draftOverride ?? state.draft, suggested, catalogue);
    }

    if (tab === "tools" || tab === "extensions") {
        const local = draftOverride ?? core.local;

        if (!local || core.catalogue === null) {
            return [];
        }

        const model = core.localModel(local);
        const installed = installedTools(core, model);

        return removableTools(local, suggested, {
            derived: model.derived,
            usable: (name) => installed.has(name),
        });
    }

    const mcp = draftOverride ?? core.mcpState;

    return removableMcp(mcp.text, suggested, savedMcpGrants(core));
}

function applyRemovalsFor(core, tab, draft, keys) {
    if (keys.length === 0) {
        return draft;
    }

    if (tab === "skills") {
        return applySkillRemovals(draft, keys);
    }

    if (tab === "tools" || tab === "extensions") {
        const model = core.localModel(draft);

        return applyToolRemovals(draft, keys, { derived: model.derived });
    }

    const next = applyMcpRemovals(draft.text, keys, savedMcpGrants(core));

    return next.edited ? { ...draft, edited: true, text: next.text } : draft;
}

/** Why the button is off on this tab, or undefined. */
function offReason(core, tab, model) {
    if (!model) {
        return "Set a classifier model in Settings → Function models.";
    }

    if (tab === "skills") {
        return core.skillsState.draft ? undefined : "Loading skills…";
    }

    if (core.local === null || core.toolsView === null || core.coreSource === null) {
        return "Loading tools…";
    }

    if (tab === "tools" && core.local.usesDefaults) {
        return "Turn off “Default working tools” first. Recommend picks tools one by one and never turns it off.";
    }

    return tab === "tools" && core.catalogue === null ? "Tool groups did not load." : undefined;
}

/** A ledger row: its label, then mono names, the first four inline and the rest behind a Fold toggle. */
function NameRow({ label, names = [], widens = false, action = null }) {
    const [open, setOpen] = useState(false);
    const long = names.length > INLINE;
    const shown = open || !long ? names : names.slice(0, INLINE);

    return html`<div class=${widens ? "tg-delta-row widens" : "tg-delta-row"}>
        <div class="tg-delta-head">
            <span class="tg-delta-label">${label}</span>
            ${
                long &&
                html`<button
                    type="button"
                    class="tg-delta-toggle"
                    aria-expanded=${open ? "true" : "false"}
                    onClick=${() => setOpen((value) => !value)}
                >
                    <span>${open ? "Less" : `+${names.length - INLINE} more`}</span>
                    <${Icon} name="chevron" size=${13} />
                </button>`
            }
            ${action}
        </div>
        ${names.length > 0 && html`<p class="mono small tg-delta-names">${shown.join(", ")}</p>`}
    </div>`;
}

/** Kept: always there with its count; its names open through a Fold row. */
function KeptRow({ names }) {
    const [open, setOpen] = useState(false);

    return html`<div class="tg-delta-row">
        <div class="chip-set-cat-head bot-recommend-kept">
            <button
                type="button"
                class="chip-set-cat-toggle"
                aria-expanded=${open ? "true" : "false"}
                onClick=${() => setOpen((value) => !value)}
            >
                <${Icon} name="chevron" size=${14} />
                <span class="chip-set-cat-name">Kept · ${names.length}</span>
            </button>
        </div>
        ${
            open &&
            names.length > 0 &&
            html`<p class="mono small tg-delta-names">${names.join(", ")}</p>`
        }
    </div>`;
}

/** After a fill: what the draft gained and lost, with Undo while the draft is still the filled one. */
function FilledLedger({ tab, ledger, canUndo, onUndo }) {
    const undo =
        canUndo && html`<button type="button" class="text-action" onClick=${onUndo}>Undo</button>`;
    const counts = [
        ledger.gained.length > 0 ? `${ledger.gained.length} added` : "",
        ledger.lost.length > 0 ? `${ledger.lost.length} removed` : "",
    ].filter(Boolean);

    return html`<div class="tg-delta bot-recommend-ledger" data-part="recommend-ledger">
        <${NameRow}
            label=${`${tab === "skills" ? "Recommended" : "After Save"} · ${counts.join(", ") || "mode changed"}`}
            names=${ledger.gained}
            widens=${tab !== "skills" && ledger.gained.length > 0}
            action=${undo}
        />
        ${ledger.modeChange && html`<${NameRow} widens label=${ledger.modeChange} />`}
        ${
            ledger.lost.length > 0 &&
            html`<${NameRow}
                label=${`Removed · ${ledger.lost.length}`}
                names=${ledger.lost}
            />`
        }
    </div>`;
}

/** Replace's ledger sheet: nothing reaches the draft until Put in draft. */
function ReplaceSheet({ tab, fill, model, onPut, onClose }) {
    const changes = fill.gained.length + fill.lost.length;

    return html`<${SubSheet}
        title=${`Replace ${WORDS[tab]}`}
        subtitle=${model}
        onClose=${onClose}
        footer=${html`<div class="sheet-actions">
            <button type="button" class="button" onClick=${onClose}>Cancel</button>
            <button type="button" class="button primary" onClick=${onPut}>
                Put in draft (${changes})
            </button>
        </div>`}
    >
        <div class="tg-delta bot-recommend-replace" data-part="recommend-replace">
            ${fill.modeChange && html`<${NameRow} widens label=${fill.modeChange} />`}
            <${NameRow}
                label=${`Gain · ${fill.gained.length}`}
                names=${fill.gained}
                widens=${tab !== "skills" && fill.gained.length > 0}
            />
            <${NameRow} label=${`Lost · ${fill.lost.length}`} names=${fill.lost} />
            <${KeptRow} names=${fill.kept} />
        </div>
    <//>`;
}

/**
 * Edit bot's core state holds one: it moves when a Save, a reload or an applied template starts, and a Recommend answer
 * asked before that is dropped. A ref, so the check sees it at once, before any render.
 */
export function useRecommendCut() {
    const cut = useRef(null);

    cut.current ??= {
        count: 0,
        cut() {
            this.count += 1;
        },
    };

    return cut.current;
}

/**
 * What an answer was asked for. An edit, a mode switch, an applied template, another click, or the start of a Save or
 * reload (`core.recommendCut`) or of a close (the store's sheet goes) since makes it stale.
 */
function boundNow(rec, core, tab, mode) {
    const now = rec.latest.current;

    return {
        token: (rec.token.current += 1),
        cut: core.recommendCut.count,
        sheet: store.state.sheet,
        tab,
        mode,
        id: now.id,
        epoch: now.epoch,
        revision: now.revision,
        hash: now.hashOf(tab),
    };
}

function stillBound(rec, core, bound) {
    const now = rec.latest.current;

    return (
        bound.token === rec.token.current &&
        bound.cut === core.recommendCut.count &&
        bound.sheet === store.state.sheet &&
        bound.mode === now.modes[bound.tab] &&
        bound.id === now.id &&
        bound.epoch === now.epoch &&
        bound.revision === now.revision &&
        bound.hash === now.hashOf(bound.tab)
    );
}

function applyFill(rec, core, bound, fill) {
    const snapshot = draftOf(core, bound.tab);

    setDraft(core, bound.tab, fill.next);
    rec.setLedgers((current) => ({
        ...current,
        [bound.tab]: { ...fill, snapshot, applied: JSON.stringify(fill.next), epoch: bound.epoch },
    }));
}

function onAnswer(rec, core, bound, answer) {
    if (rec.token.current === -1) {
        return;
    }

    if (!stillBound(rec, core, bound)) {
        if (rec.latest.current.tab === bound.tab) {
            rec.say(bound.tab, { kind: "muted", text: DROPPED });
        }

        return;
    }

    if (answer.status !== "answered") {
        rec.say(bound.tab, { kind: "error", text: answer.message });

        return;
    }

    const fill = fillFor(core, bound.tab, answer, bound.mode);
    const suggestedRemovals =
        bound.mode === "add"
            ? removalsFor(core, bound.tab, answer, fill.next ?? draftOf(core, bound.tab))
            : [];

    rec.setRemovals((current) => ({ ...current, [bound.tab]: suggestedRemovals }));

    if (fill.note !== undefined) {
        rec.say(bound.tab, { kind: "muted", text: fill.note });
    } else if (bound.mode === "add") {
        applyFill(rec, core, bound, fill);
    } else {
        rec.setReview({ bound, fill });
    }
}

/** Known no-ops send nothing: a blocked preload, or Add while Skills is on All skills. */
function skillsNoOp(core, draft, mode) {
    if (core.blockedPreloads(draft).length > 0) {
        return {
            kind: "error",
            text: "A preloaded skill is blocked by this list. Use Allow or Remove below first; the draft was not changed.",
        };
    }

    return mode === "add" && draft.mode === "all"
        ? { kind: "muted", text: "All skills already includes every skill." }
        : undefined;
}

function startRecommend(rec, core, { id, tab, mode, model }) {
    const noOp = tab === "skills" ? skillsNoOp(core, draftOf(core, tab), mode) : undefined;

    if (noOp !== undefined) {
        rec.say(tab, noOp);

        return;
    }

    const bound = boundNow(rec, core, tab, mode);

    rec.setBusy(tab);
    rec.say(tab, undefined);
    api(`bots/${id}/recommend`, { tab, mode, model, revision: bound.revision })
        .then(
            (answer) => onAnswer(rec, core, bound, answer),
            (failure) => {
                if (bound.token === rec.token.current) {
                    rec.say(tab, { kind: "error", text: failure.message ?? "Recommend failed." });
                }
            },
        )
        .finally(() => {
            if (bound.token === rec.token.current) {
                rec.setBusy(null);
            }
        });
}

/**
 * Recommend's state for the whole sheet: the mode, notice and ledger of each tab, the open Replace sheet, and the
 * token of the answer on its way. The epoch moves on each reload and each Save (`useEpoch`).
 */
function useRecommend(id, tab, core) {
    const [modes, setModes] = useState({ skills: "add", tools: "add", mcp: "add" });
    const [busy, setBusy] = useState(null);
    const [notices, setNotices] = useState({});
    const [ledgers, setLedgers] = useState({});
    const [removals, setRemovals] = useState({});
    const [review, setReview] = useState(null);
    const token = useRef(0);
    const latest = useRef(null);
    const epoch = useEpoch(core);
    const hashOf = (name) => JSON.stringify(draftOf(core, name) ?? null);
    const say = (name, value) => setNotices((current) => ({ ...current, [name]: value }));

    latest.current = {
        ...{ id, tab, epoch, modes, hashOf },
        revision: core.boundRevision ?? null,
    };

    // Closing the sheet drops whatever answer is still on its way, without a word.
    useEffect(
        () => () => {
            token.current = -1;
        },
        [],
    );

    // A ledger names what one fill did: any later change to that tab's draft (an edit, a reload, an applied template)
    // clears it, as Undo does, so it never stands beside a draft it no longer describes.
    useEffect(() => {
        const stale = [...TABS].filter(
            (name) => ledgers[name] !== undefined && hashOf(name) !== ledgers[name].applied,
        );

        if (stale.length > 0) {
            setLedgers((current) => ({
                ...current,
                ...Object.fromEntries(stale.map((name) => [name, undefined])),
            }));
        }
    });

    return {
        ...{
            modes,
            setModes,
            busy,
            setBusy,
            notices,
            ledgers,
            setLedgers,
            removals,
            setRemovals,
            review,
            setReview,
        },
        ...{ token, latest, epoch, hashOf, say },
    };
}

/**
 * A number that moves when the sheet's saved defaults are seeded again (each reload and each Save replace
 * `profileDefaults`), but not when This chat is refreshed, which keeps them.
 */
function useEpoch(core) {
    const seed = core.toolsView?.profileDefaults ?? core.toolsView;
    const seen = useRef({ seed, count: 0 });

    if (seen.current.seed !== seed) {
        seen.current = { seed, count: seen.current.count + 1 };
    }

    return `${core.resetCount}:${seen.current.count}`;
}

function RecommendHead({ rec, tab, model, off, onRun }) {
    const mode = rec.modes[tab];

    return html`<div class="bot-recommend-row">
        <button
            type="button"
            class="button small"
            disabled=${off !== undefined || rec.busy !== null}
            onClick=${onRun}
        >
            ${rec.busy === tab ? "Recommending…" : "Recommend"}
        </button>
        <div class="segmented" role="radiogroup" aria-label="Recommend mode">
            ${MODES.map(
                (each) => html`<button
                    key=${each.id}
                    type="button"
                    role="radio"
                    class=${mode === each.id ? "on" : ""}
                    aria-checked=${String(mode === each.id)}
                    onClick=${() => rec.setModes((current) => ({ ...current, [tab]: each.id }))}
                >
                    ${each.label}
                </button>`,
            )}
        </div>
        <${InfoTip} label="Recommend">
            ${model ? `Asks ${model} about this bot's ${WORDS[tab]}. ` : ""}It sends this bot's
            name, description and whole instructions, plus ${SENT[tab]}; never files, other bots
            or current grants. Add only adds; Replace shows what changes first. Nothing is saved
            until you tap Save.
        <//>
    </div>`;
}

function Notice({ notice }) {
    const error = notice.kind === "error";

    return html`<p
        class=${error ? "error small" : "muted small"}
        role=${error ? "alert" : "status"}
    >
        ${notice.text}
    </p>`;
}

/**
 * The Recommend row of the Skills and the local/MCP editors in Tools → Advanced. Closing the editor drops an answer still on its way.
 */
export function BotRecommend({ id, tab, core }) {
    const model = store.state.server?.classifyModel ?? null;
    const rec = useRecommend(id, tab, core);

    if (!TABS.has(tab)) {
        return null;
    }

    const ledger = rec.ledgers[tab]?.epoch === rec.epoch ? rec.ledgers[tab] : undefined;
    const off = offReason(core, tab, model);
    const run = () => startRecommend(rec, core, { id, tab, mode: rec.modes[tab], model });

    const putInDraft = () => {
        const { bound, fill } = rec.review;

        rec.setReview(null);

        if (stillBound(rec, core, bound)) {
            applyFill(rec, core, bound, fill);
        } else {
            rec.say(bound.tab, { kind: "muted", text: DROPPED });
        }
    };

    const undo = () => {
        setDraft(core, tab, ledger.snapshot);
        rec.setLedgers((current) => ({ ...current, [tab]: undefined }));
    };

    const suggested = rec.removals[tab] ?? [];

    const applySuggestedRemoval = (keys) => {
        const next = applyRemovalsFor(core, tab, draftOf(core, tab), keys);

        setDraft(core, tab, next);
        rec.setRemovals((current) => ({
            ...current,
            [tab]: (current[tab] ?? []).filter((item) => !keys.includes(item)),
        }));
    };

    return html`<div class="bot-recommend" data-part="recommend">
        <${RecommendHead} rec=${rec} tab=${tab} model=${model} off=${off} onRun=${run} />
        ${off !== undefined && html`<p class="muted small">${off}</p>`}
        ${rec.notices[tab] !== undefined && html`<${Notice} notice=${rec.notices[tab]} />`}
        ${
            ledger !== undefined &&
            html`<${FilledLedger}
                tab=${tab}
                ledger=${ledger}
                canUndo=${rec.hashOf(tab) === ledger.applied}
                onUndo=${undo}
            />`
        }
        ${
            suggested.length > 0 &&
            html`<${SuggestedRemovalsRow}
                items=${suggested}
                onRemove=${applySuggestedRemoval}
            />`
        }
        ${
            rec.review !== null &&
            html`<${ReplaceSheet}
                tab=${rec.review.bound.tab}
                fill=${rec.review.fill}
                model=${model}
                onPut=${putInDraft}
                onClose=${() => rec.setReview(null)}
            />`
        }
    </div>`;
}

function SuggestedRemovalsRow({ items, onRemove }) {
    const [picked, setPicked] = useState([]);
    const activePicked = picked.filter((name) => items.includes(name));
    const toggle = (name, on) =>
        setPicked((current) =>
            on ? [...new Set([...current, name])] : current.filter((x) => x !== name),
        );

    return html`<div class="bot-recommend-removals" data-part="recommend-removals">
        <div class="tg-delta-head">
            <span class="tg-delta-label">Suggested removals · optional (${items.length})</span>
            ${
                activePicked.length > 0 &&
                html`<button
                    type="button"
                    class="text-action"
                    onClick=${() => {
                        onRemove(activePicked);
                        setPicked([]);
                    }}
                >
                    Remove (${activePicked.length})
                </button>`
            }
        </div>
        <div class="chips">
            ${items.map(
                (name) => html`<${ChipPick}
                    key=${name}
                    label=${name}
                    on=${activePicked.includes(name)}
                    onToggle=${(on) => toggle(name, on)}
                />`,
            )}
        </div>
    </div>`;
}

const EQUIP_TABS = [
    { id: "mcp", title: "MCP" },
    { id: "skills", title: "Skills" },
    { id: "extensions", title: "Extensions" },
    { id: "tools", title: "Tools" },
];

function groupEquipNames(tabId, names, skillCategories) {
    const groups = new Map();

    for (const name of names) {
        let label = "Other";

        if (tabId === "skills") {
            label = skillCategories.get(name) ?? "General";
        } else if (tabId === "mcp") {
            const sep = name.indexOf(":");
            const server = sep === -1 ? name : name.slice(0, sep);
            const tool = sep === -1 ? "" : name.slice(sep + 1);
            const dash = tool.lastIndexOf("-");
            const rawPrefix = dash > 0 ? tool.slice(0, dash).replace(/^legacy-/i, "") : "";
            const lead = server.includes("-")
                ? server.slice(0, server.indexOf("-") + 1).toLowerCase()
                : "";
            const prefix =
                lead && rawPrefix.toLowerCase().startsWith(lead)
                    ? rawPrefix.slice(lead.length)
                    : rawPrefix;

            label = prefix ? `${server} · ${prefix}` : server;
        } else {
            label = tabId === "extensions" ? "Extensions" : "Tools";
        }

        const list = groups.get(label);

        if (list) {
            list.push(name);
        } else {
            groups.set(label, [name]);
        }
    }

    return [...groups.entries()].map(([label, items]) => ({ label, items }));
}

function pillarSummaryStat(entry, mode) {
    if (!entry) {
        return "—";
    }

    if (entry.error) {
        return "Unavailable";
    }

    const { fill, removals } = entry;
    const hasFill = fill && fill.note === undefined;
    const added = hasFill ? fill.gained.length : 0;
    const lost = mode === "replace" && hasFill ? fill.lost.length : 0;
    const opt = mode === "add" ? removals.length : 0;
    const parts = [
        added > 0 ? `+${added}` : "",
        lost > 0 ? `−${lost}` : "",
        opt > 0 ? `${opt} opt` : "",
    ].filter(Boolean);

    return parts.length > 0 ? parts.join(" · ") : "No change";
}

function AutoEquipPillarPanel({
    id,
    entry,
    mode,
    pickedRemovals,
    skillCategories,
    onToggleRemovals,
}) {
    const [openGroups, setOpenGroups] = useState({});

    if (!entry) {
        return html`<p class="muted small">No changes.</p>`;
    }

    if (entry.error) {
        return html`<p class="error small">${entry.error}</p>`;
    }

    const { fill, removals } = entry;
    const hasFill = fill && fill.note === undefined;
    const pickedSet = new Set(pickedRemovals);
    const removalGroups =
        mode === "add" && removals.length > 0 ? groupEquipNames(id, removals, skillCategories) : [];
    const allRemPicked = removals.length > 0 && removals.every((name) => pickedSet.has(name));

    return html`<div class="bot-equip-panel" data-equip-tab=${id}>
        ${
            hasFill
                ? html`<div class="tg-delta">
                      ${fill.modeChange && html`<${NameRow} widens label=${fill.modeChange} />`}
                      ${
                          fill.gained.length > 0 &&
                          html`<${NameRow}
                              label=${`+${fill.gained.length} added`}
                              names=${fill.gained}
                              widens=${id !== "skills"}
                          />`
                      }
                      ${
                          mode === "replace" &&
                          fill.lost.length > 0 &&
                          html`<${NameRow}
                              label=${`−${fill.lost.length} removed`}
                              names=${fill.lost}
                          />`
                      }
                      ${mode === "replace" && html`<${KeptRow} names=${fill.kept} />`}
                  </div>`
                : html`<p class="muted small">${fill?.note ?? "No changes."}</p>`
        }
        ${
            removalGroups.length > 0 &&
            html`<div class="bot-recommend-removals">
                <div class="bot-section-kicker-row">
                    <span class="tg-delta-label">Optional removals (${removals.length})</span>
                    <button
                        type="button"
                        class="text-action"
                        data-part="equip-select-all-removals"
                        onClick=${() => onToggleRemovals(id, removals, !allRemPicked)}
                    >
                        ${allRemPicked ? "Clear all" : `Select all (${removals.length})`}
                    </button>
                </div>
                <div class="sheet-list">
                    ${removalGroups.map(({ label, items }) => {
                        const groupKey = `${id}:${label}`;
                        const isOpen = Boolean(openGroups[groupKey]);
                        const pickedCount = items.filter((name) => pickedSet.has(name)).length;
                        const allGroupOn = pickedCount === items.length;

                        return html`<div key=${groupKey} class="bot-equip-acc">
                            <div class="bot-equip-acc-head">
                                <button
                                    type="button"
                                    class="bot-tool-family-toggle"
                                    aria-expanded=${String(isOpen)}
                                    onClick=${() =>
                                        setOpenGroups((prev) => ({
                                            ...prev,
                                            [groupKey]: !isOpen,
                                        }))}
                                >
                                    <${Icon} name=${isOpen ? "down" : "chevron"} size=${13} />
                                    <span class="bot-tool-family-label">${label}</span>
                                    <span class="bot-tool-family-count"
                                        >${pickedCount}/${items.length}</span
                                    >
                                </button>
                                <input
                                    type="checkbox"
                                    aria-label=${`Select all optional removals in ${label}`}
                                    checked=${allGroupOn}
                                    onChange=${(event) =>
                                        onToggleRemovals(id, items, event.currentTarget.checked)}
                                />
                            </div>
                            ${
                                isOpen &&
                                html`<div class="chips bot-equip-acc-chips">
                                    ${items.map(
                                        (name) => html`<${ChipPick}
                                            key=${name}
                                            label=${name}
                                            on=${pickedSet.has(name)}
                                            onToggle=${(on) => onToggleRemovals(id, [name], on)}
                                        />`,
                                    )}
                                </div>`
                            }
                        </div>`;
                    })}
                </div>
            </div>`
        }
    </div>`;
}

function AutoEquipSheet({ plan, model, botName, onApply, onClose }) {
    const [picked, setPicked] = useState({ mcp: [], skills: [], extensions: [], tools: [] });
    const firstActive =
        EQUIP_TABS.find(({ id }) => {
            const entry = plan.tabs[id];

            return (
                entry &&
                !entry.error &&
                ((entry.fill && entry.fill.note === undefined) || entry.removals.length > 0)
            );
        })?.id ?? "mcp";
    const [activePillar, setActivePillar] = useState(firstActive);
    const skillCategories = new Map(
        (plan.loadedSkills?.view?.available ?? []).map(({ name, category }) => [
            name,
            category ?? "General",
        ]),
    );

    const onToggleRemovals = (tab, names, on) =>
        setPicked((current) => {
            const set = new Set(current[tab] ?? []);

            for (const name of names) {
                if (on) {
                    set.add(name);
                } else {
                    set.delete(name);
                }
            }

            return { ...current, [tab]: [...set] };
        });

    const changeCount = EQUIP_TABS.reduce((sum, { id }) => {
        const entry = plan.tabs[id];
        const fill = entry?.fill;
        const added = fill && fill.note === undefined ? fill.gained.length : 0;
        const lost =
            plan.mode === "replace" && fill && fill.note === undefined
                ? fill.lost.length
                : (picked[id]?.length ?? 0);
        const modeFlip = fill?.modeChange ? 1 : 0;

        return sum + added + lost + (added + lost === 0 ? modeFlip : 0);
    }, 0);

    const exportTxt = () => {
        const text = formatAutoEquipTxt({
            botName,
            model,
            plan,
            picked,
            tabs: EQUIP_TABS,
            groupNames: (tabId, names) => groupEquipNames(tabId, names, skillCategories),
            summaryStat: pillarSummaryStat,
        });

        downloadGeneratedFile({ filename: autoEquipFilename(botName), content: text });
    };

    return html`<${SubSheet}
        title=${plan.mode === "add" ? "Auto-equip preview" : "Auto-equip · Replace"}
        subtitle=${model}
        onClose=${onClose}
        headActions=${html`<button
            type="button"
            class="icon-button"
            data-part="equip-export-txt"
            aria-label="Export preview as .txt"
            title="Export preview as .txt"
            onClick=${exportTxt}
        >
            <${Icon} name="download" size=${18} />
        </button>`}
        footer=${html`<div class="sheet-actions">
            <button type="button" class="button" onClick=${onClose}>Cancel</button>
            <button
                type="button"
                class="button primary"
                disabled=${changeCount === 0}
                onClick=${() => onApply(picked)}
            >
                Apply to draft (${changeCount})
            </button>
        </div>`}
    >
        <div class="bot-equip-preview" data-part="auto-equip-sheet">
            <div class="bot-pillar-strip" role="tablist" aria-label="Auto-equip sections">
                ${EQUIP_TABS.map(({ id, title }) => {
                    const stat = pillarSummaryStat(plan.tabs[id], plan.mode);

                    return html`<button
                        key=${id}
                        type="button"
                        role="tab"
                        aria-selected=${String(activePillar === id)}
                        class=${`bot-pillar-btn${activePillar === id ? " on" : ""}`}
                        data-equip-pillar=${id}
                        onClick=${() => setActivePillar(id)}
                    >
                        <span class="bot-pillar-name">${title}</span>
                        <span class="bot-pillar-stat">${stat}</span>
                    </button>`;
                })}
            </div>
            <div class="bot-equip-body">
                <${AutoEquipPillarPanel}
                    key=${activePillar}
                    id=${activePillar}
                    entry=${plan.tabs[activePillar]}
                    mode=${plan.mode}
                    pickedRemovals=${picked[activePillar] ?? []}
                    skillCategories=${skillCategories}
                    onToggleRemovals=${onToggleRemovals}
                />
            </div>
        </div>
    <//>`;
}

function draftSnapshot(core, loadedSkills) {
    return {
        tools: core.local,
        mcp: core.mcpState.text,
        skills: core.skillsState.draft ?? loadedSkills?.draft ?? null,
    };
}

function sameDrafts(a, b) {
    return a.tools === b.tools && a.mcp === b.mcp && a.skills === b.skills;
}

function sameApplied(current, after) {
    for (const [tabId, expected] of Object.entries(after)) {
        if (current[tabId] !== expected) {
            return false;
        }
    }

    return true;
}

/**
 * One-click Auto-equip across Skills, Tools and MCP in parallel. Additive by default, with optional
 * low-fit removals surfaced in the preview sheet and Undo after applying.
 */
export function BotAutoEquip({ id, botName, core }) {
    const model = store.state.server?.classifyModel ?? null;
    const [mode, setMode] = useState("add");
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState(null);
    const [plan, setPlan] = useState(null);
    const [undoSnap, setUndoSnap] = useState(null);
    const token = useRef(0);
    const liveDrafts = useRef(null);
    const started = useRef(false);
    const epoch = useEpoch(core);

    liveDrafts.current = draftSnapshot(core, core.skillsState);

    useEffect(
        () => () => {
            token.current = -1;
        },
        [],
    );

    useEffect(() => {
        setUndoSnap(null);
        setNotice(null);
    }, [id, epoch]);

    const ready = core.local !== null && core.toolsView !== null && core.coreSource !== null;
    const off = !model
        ? "Set a classifier model in Settings → Function models."
        : !ready
          ? "Loading…"
          : undefined;

    const run = async () => {
        const myToken = (token.current += 1);
        const cut = core.recommendCut.count;
        const sheet = store.state.sheet;

        setBusy(true);
        setNotice(null);

        try {
            const loadedSkills = core.skillsState.draft
                ? core.skillsState
                : await core.ensureSkillsLoaded();
            const baseSnap = draftSnapshot(core, loadedSkills);

            if (
                token.current !== myToken ||
                core.recommendCut.count !== cut ||
                store.state.sheet !== sheet
            ) {
                setNotice({ kind: "muted", text: DROPPED });

                return;
            }

            if (
                !sameDrafts(
                    baseSnap,
                    draftSnapshot(
                        {
                            local: liveDrafts.current.tools,
                            mcpState: { text: liveDrafts.current.mcp },
                            skillsState: { draft: liveDrafts.current.skills },
                        },
                        loadedSkills,
                    ),
                )
            ) {
                setNotice({
                    kind: "muted",
                    text: "Settings changed while Auto-equip was running — run Auto-equip again.",
                });

                return;
            }

            const result = await api(`bots/${id}/recommend`, {
                tab: "all",
                mode,
                model,
                revision: core.boundRevision ?? null,
            });

            if (
                token.current !== myToken ||
                core.recommendCut.count !== cut ||
                store.state.sheet !== sheet
            ) {
                setNotice({ kind: "muted", text: DROPPED });

                return;
            }

            if (
                !sameDrafts(
                    baseSnap,
                    draftSnapshot(
                        {
                            local: liveDrafts.current.tools,
                            mcpState: { text: liveDrafts.current.mcp },
                            skillsState: { draft: liveDrafts.current.skills },
                        },
                        loadedSkills,
                    ),
                )
            ) {
                setNotice({
                    kind: "muted",
                    text: "Settings changed while Auto-equip was running — run Auto-equip again.",
                });

                return;
            }

            if (result.status !== "answered" || !result.skills || !result.tools || !result.mcp) {
                setNotice({ kind: "error", text: result.message ?? "Auto-equip failed." });

                return;
            }

            const tabs = {};

            for (const { id: tabId } of EQUIP_TABS) {
                const answer = result[tabId];
                const unplanned = tabWithoutPlan(core, tabId, answer, loadedSkills);

                if (unplanned) {
                    tabs[tabId] = unplanned;
                    continue;
                }

                const fill = fillFor(
                    core,
                    tabId,
                    answer,
                    mode,
                    tabId === "skills" ? loadedSkills : null,
                );
                const baseDraft =
                    fill.next ?? (tabId === "skills" ? loadedSkills.draft : draftOf(core, tabId));
                const removals =
                    mode === "add"
                        ? removalsFor(
                              core,
                              tabId,
                              answer,
                              baseDraft,
                              tabId === "skills" ? loadedSkills : null,
                          )
                        : [];

                tabs[tabId] = { fill, removals, answer };
            }

            setPlan({ mode, cut, sheet, tabs, loadedSkills, baseSnap });
        } catch (failure) {
            if (token.current === myToken) {
                setNotice({ kind: "error", text: failure.message ?? "Auto-equip failed." });
            }
        } finally {
            if (token.current === myToken) {
                setBusy(false);
            }
        }
    };

    // Settings → Bots opens the sheet with `autoEquip`: run once, as soon as Auto-equip can.
    useEffect(() => {
        if (store.state.sheet?.autoEquip === true && off === undefined && !started.current) {
            started.current = true;
            void run();
        }
    }, [off]);

    const applyPlan = (pickedRemovals) => {
        if (!plan) {
            return;
        }

        const current = plan;

        setPlan(null);

        if (current.cut !== core.recommendCut.count || current.sheet !== store.state.sheet) {
            setNotice({ kind: "muted", text: DROPPED });

            return;
        }

        if (
            !sameDrafts(
                current.baseSnap,
                draftSnapshot(
                    {
                        local: liveDrafts.current.tools,
                        mcpState: { text: liveDrafts.current.mcp },
                        skillsState: { draft: liveDrafts.current.skills },
                    },
                    current.loadedSkills,
                ),
            )
        ) {
            setNotice({
                kind: "muted",
                text: "Settings changed while Auto-equip was open — run Auto-equip again.",
            });

            return;
        }

        const snapshots = {};
        const afterSnapshots = {};
        const summary = [];
        let localWorking = draftOf(core, "tools");
        let localChanged = false;
        const localOriginal = localWorking;

        for (const { id: tabId, title } of EQUIP_TABS) {
            const entry = current.tabs[tabId];

            if (!entry || entry.error) {
                continue;
            }

            if (tabId === "tools" || tabId === "extensions") {
                if (!localWorking) {
                    continue;
                }

                let next = localWorking;

                if (entry.fill && entry.fill.note === undefined && entry.fill.next) {
                    const fill =
                        localWorking === localOriginal
                            ? entry.fill
                            : entry.answer && !localWorking.usesDefaults && core.catalogue !== null
                              ? fillTools(localWorking, entry.answer, current.mode, {
                                    derived: core.localModel(localWorking).derived,
                                    usable: (name) =>
                                        installedTools(core, core.localModel(localWorking)).has(
                                            name,
                                        ),
                                    never: neverList(core.catalogue),
                                    saved: entry.answer.saved,
                                })
                              : entry.fill;

                    if (fill && fill.note === undefined && fill.next) {
                        next = fill.next;
                    }
                }

                const toRemove = current.mode === "add" ? (pickedRemovals[tabId] ?? []) : [];

                if (toRemove.length > 0) {
                    next = applyRemovalsFor(core, tabId, next, toRemove);
                }

                if (next !== localWorking) {
                    localWorking = next;
                    localChanged = true;
                    const added = entry.fill?.gained?.length ?? 0;
                    const removed =
                        current.mode === "replace"
                            ? (entry.fill?.lost?.length ?? 0)
                            : toRemove.length;
                    const parts = [
                        added > 0 ? `+${added}` : "",
                        removed > 0 ? `−${removed}` : "",
                    ].filter(Boolean);

                    summary.push(`${title}${parts.length > 0 ? ` (${parts.join(" ")})` : ""}`);
                }

                continue;
            }

            const base =
                tabId === "skills"
                    ? (core.skillsState.draft ?? current.loadedSkills?.draft)
                    : draftOf(core, tabId);

            if (!base) {
                continue;
            }

            let next = entry.fill && entry.fill.note === undefined ? entry.fill.next : base;
            const toRemove = current.mode === "add" ? (pickedRemovals[tabId] ?? []) : [];

            if (toRemove.length > 0) {
                next = applyRemovalsFor(core, tabId, next, toRemove);
            }

            if (next !== base) {
                snapshots[tabId] = base;
                afterSnapshots[tabId] = next;
                setDraft(core, tabId, next);
                const added = entry.fill?.gained?.length ?? 0;
                const removed =
                    current.mode === "replace" ? (entry.fill?.lost?.length ?? 0) : toRemove.length;
                const parts = [
                    added > 0 ? `+${added}` : "",
                    removed > 0 ? `−${removed}` : "",
                ].filter(Boolean);

                summary.push(`${title}${parts.length > 0 ? ` (${parts.join(" ")})` : ""}`);
            }
        }

        if (localChanged) {
            snapshots.tools = localOriginal;
            afterSnapshots.tools = localWorking;
            setDraft(core, "tools", localWorking);
        }

        if (summary.length > 0) {
            setUndoSnap({ before: snapshots, after: afterSnapshots });
            setNotice({ kind: "muted", text: `Draft updated: ${summary.join(" · ")}.` });
        } else {
            setNotice({ kind: "muted", text: "No changes applied." });
        }
    };

    const undoAvailable = Boolean(undoSnap && sameApplied(liveDrafts.current, undoSnap.after));

    const undo = () => {
        if (!undoSnap || !sameApplied(liveDrafts.current, undoSnap.after)) {
            setUndoSnap(null);

            return;
        }

        for (const [tabId, snap] of Object.entries(undoSnap.before)) {
            setDraft(core, tabId, snap);
        }

        setUndoSnap(null);
        setNotice({ kind: "muted", text: "Auto-equip undone." });
    };

    return html`<div class="bot-auto-equip" data-part="auto-equip">
        <div class="bot-recommend-row">
            <button
                type="button"
                class="button small"
                disabled=${off !== undefined || busy}
                onClick=${run}
            >
                ${busy ? "Auto-equipping…" : "Auto-equip"}
            </button>
            <div class="segmented" role="radiogroup" aria-label="Auto-equip mode">
                ${MODES.map(
                    (each) => html`<button
                        key=${each.id}
                        type="button"
                        role="radio"
                        class=${mode === each.id ? "on" : ""}
                        aria-checked=${String(mode === each.id)}
                        onClick=${() => setMode(each.id)}
                    >
                        ${each.label}
                    </button>`,
                )}
            </div>
            <${InfoTip} label="Auto-equip">
                ${model ? `Asks ${model} ` : "Asks the classifier "}in parallel across Skills,
                Tools and MCP. Add only adds (and lets you tick optional removals in the preview);
                Replace replaces from scratch. Nothing is saved until you tap Save.
            <//>
            ${
                undoAvailable &&
                html`<button type="button" class="text-action" onClick=${undo}>Undo</button>`
            }
        </div>
        ${off !== undefined && !model && html`<p class="muted small">${off}</p>`}
        ${notice !== null && html`<${Notice} notice=${notice} />`}
        ${
            plan !== null &&
            html`<${AutoEquipSheet}
                plan=${plan}
                model=${model}
                botName=${botName}
                onApply=${applyPlan}
                onClose=${() => setPlan(null)}
            />`
        }
    </div>`;
}
