// What Recommend's answer does to one tab's draft in Edit bot, and the names its ledger shows. No imports, so Node tests
// run it as is. Each ledger is a difference of effective access, never the raw picks. Skills compares the draft before
// and after the fill. Tools and MCP compare the original session as saved now with what Save of the filled draft would
// give it, so the ledger also names what an earlier edit in the draft, or a group that grew since, adds or removes.

const unique = (list) => [...new Set(list)];

function minus(list, other) {
    const set = new Set(other);

    return list.filter((item) => !set.has(item));
}

function both(list, other) {
    const set = new Set(other);

    return list.filter((item) => set.has(item));
}

/** Highest score first, then by name; names without a score last. */
function byScore(names, scores = {}) {
    return [...names].sort(
        (left, right) => (scores[right] ?? -1) - (scores[left] ?? -1) || left.localeCompare(right),
    );
}

function ledger(before, after, scores) {
    return {
        gained: byScore(minus(after, before), scores),
        lost: byScore(minus(before, after), scores),
        kept: both(after, before).sort((left, right) => left.localeCompare(right)),
    };
}

/** MCP grant text as Save parses it: one per line or comma, keeping a saved entry with a literal comma whole. */
export function mcpGrants(text, savedGrants) {
    const entries = text.split("\n").flatMap((line) => {
        const entry = line.trim();

        // A literal comma in a saved glob must not turn into a grant to another server.
        return savedGrants.includes(entry) ? [entry] : entry.split(",").map((part) => part.trim());
    });

    return [...new Set(entries.filter(Boolean))];
}

const SKILL_MODE_WORDS = { all: "All skills", allow: "Only these", deny: "All except these" };

/** The skill names a draft gives the bot out of `names`: preloads are admitted by Save in every mode. */
function admittedSkills(draft, names) {
    if (draft.mode === "all") {
        return names;
    }

    const preloads = new Set(draft.preloadSkills);
    const list = new Set(draft.mode === "allow" ? draft.allowList : draft.denyList);

    return names.filter((name) =>
        draft.mode === "allow"
            ? list.has(name) || preloads.has(name)
            : !list.has(name) || preloads.has(name),
    );
}

/**
 * Skills: Add never switches mode or takes access away (All: no change; Only these: adds the picks; All except
 * these: only takes picks off the list). Replace sets Only these to the picks, the preloads and the `routers/` skills.
 * Returns `{ note }` when nothing changes, else `{ next, modeChange, gained, lost, kept }`.
 */
export function fillSkills(draft, answer, mode, catalogue) {
    if (mode === "add" && draft.mode === "all") {
        return { note: "All skills already includes them." };
    }

    let next;

    if (mode === "add") {
        next =
            draft.mode === "allow"
                ? { ...draft, allowList: unique([...draft.allowList, ...answer.picks]) }
                : { ...draft, denyList: minus(draft.denyList, answer.picks) };
    } else {
        next = {
            ...draft,
            mode: "allow",
            allowList: unique([...answer.picks, ...draft.preloadSkills, ...answer.keep]),
        };
    }

    const names = unique([
        ...catalogue,
        ...draft.allowList,
        ...draft.denyList,
        ...draft.preloadSkills,
        ...next.allowList,
    ]);
    const diff = ledger(admittedSkills(draft, names), admittedSkills(next, names), answer.scores);
    const modeChange =
        next.mode === draft.mode
            ? null
            : `Mode ${SKILL_MODE_WORDS[draft.mode]} → ${SKILL_MODE_WORDS[next.mode]}: new skills will no longer be admitted automatically.`;

    if (modeChange === null && diff.gained.length === 0 && diff.lost.length === 0) {
        return { note: mode === "add" ? "Nothing to add." : "Same set as now." };
    }

    return { next: { ...next, dirty: true }, modeChange, ...diff };
}

/**
 * Tools, while "Use default working tools" is off: adds the picked exact names as explicit picks, skipping excluded
 * ones and the never-list; Replace also takes off explicit picks that were assessed and rejected, unless a group of
 * the draft still brings them. Groups and exclusions are never changed. `derived` (a Set) is what the draft's groups
 * bring today, `usable(name)` whether Save would grant an installed working tool, `never(name)` the client's
 * never-list, and `saved` the original session's tools now (the ledger's baseline).
 */
export function fillTools(local, answer, mode, { derived, usable, never, saved }) {
    const picks = answer.picks.filter((name) => !never(name));
    // Removing a pick a group still brings would change nothing now, and drop access only when the group goes.
    const rejected = minus(answer.assessed, picks).filter((name) => !derived.has(name));
    const excluded = new Set(local.excludeTools);
    const effective = (draft) =>
        unique([...draft.explicitTools, ...derived]).filter(
            (name) => !excluded.has(name) && usable(name),
        );
    const before = effective(local);
    const adding = picks.filter((name) => !before.includes(name) && !excluded.has(name));
    const kept = mode === "replace" ? minus(local.explicitTools, rejected) : local.explicitTools;
    const next = {
        ...local,
        explicitTools: unique([...kept, ...adding]),
        localEdited: true,
    };
    const after = effective(next);
    const draftChange = ledger(before, after, answer.scores);

    if (draftChange.gained.length === 0 && draftChange.lost.length === 0) {
        return { note: mode === "add" ? "Nothing to add." : "Same set as now." };
    }

    return { next, modeChange: null, ...ledger(saved ?? before, after, answer.scores) };
}

const EXACT_GRANT = /^[^:,*\s]+:[^:,*\s]+$/;

/** `*` matches any run of characters; nothing else is special (`mcp/grants.ts` `toolMatcher`). */
function globMatches(glob, name) {
    const pattern = glob
        .split("*")
        .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*");

    return new RegExp(`^${pattern}$`).test(name);
}

/** Whether a whole-server or glob line already grants `server:tool` (`mcp/grants.ts` `matchMcpGrants`). */
export function covered(grants, grant) {
    const [server, tool] = grant.split(":");

    return (
        !grants.includes(`!${grant}`) &&
        grants.some((entry) => {
            const [name, glob] = entry.split(":");

            return name === server && (glob === undefined || globMatches(glob, tool));
        })
    );
}

export function standingMcpGrant(grants, key) {
    return grants.find((entry) => entry !== key && covered([entry], key));
}

/** Edit exact picks and denies without changing the standing grants or other stored entries. */
export function toggleMcpTools(grants, keys, on) {
    const next = new Set(grants);

    for (const key of keys) {
        const standing = standingMcpGrant(grants, key);

        if (on) {
            next.delete(`!${key}`);

            if (!standing) {
                next.add(key);
            }
        } else if (standing) {
            next.add(`!${key}`);
        } else {
            next.delete(key);
        }
    }

    return [...next];
}

export function mcpDiff({ added, removed }) {
    return {
        grantsAdded: added.filter((entry) => !entry.startsWith("!")),
        grantsRemoved: removed.filter((entry) => !entry.startsWith("!")),
        deniesAdded: added.filter((entry) => entry.startsWith("!")).map((entry) => entry.slice(1)),
        deniesRemoved: removed
            .filter((entry) => entry.startsWith("!"))
            .map((entry) => entry.slice(1)),
    };
}

/** Add: the picks go after the draft as typed, one per line. */
function appendLines(text, lines) {
    const head = text.trimEnd();

    return head === "" ? lines.join("\n") : [head, ...lines].join("\n");
}

/** Replace: only a line holding a removed grant changes; every other line stays as typed. */
function withoutGrants(text, removing, savedGrants) {
    const gone = new Set(removing);

    return text
        .split("\n")
        .flatMap((line) => {
            const entry = line.trim();

            if (gone.has(entry)) {
                return [];
            }

            const parts = entry.split(",").map((part) => part.trim());

            if (savedGrants.includes(entry) || !parts.some((part) => gone.has(part))) {
                return [line];
            }

            const rest = parts.filter((part) => part !== "" && !gone.has(part));
            const indent = line.slice(0, line.length - line.trimStart().length);

            return rest.length === 0 ? [] : [indent + rest.join(", ")];
        })
        .join("\n");
}

/**
 * MCP: Add appends exact `server:tool` picks that no line already grants. Replace also removes exact lines that were
 * assessed and rejected; whole-server, glob, hidden, unknown and unassessed lines stay. `savedGrants` are the saved
 * entries (a literal comma stays whole), `original` the original session's grants now (the ledger's baseline).
 */
export function fillMcp(text, answer, mode, { savedGrants, original }) {
    const grants = mcpGrants(text, savedGrants);
    const adding = answer.picks.filter(
        (grant) =>
            EXACT_GRANT.test(grant) && !grants.includes(`!${grant}`) && !covered(grants, grant),
    );
    const removing =
        mode === "replace"
            ? grants.filter(
                  (grant) =>
                      EXACT_GRANT.test(grant) &&
                      answer.assessed.includes(grant) &&
                      !answer.picks.includes(grant),
              )
            : [];
    const kept = removing.length > 0 ? withoutGrants(text, removing, savedGrants) : text;
    const nextText = adding.length > 0 ? appendLines(kept, adding) : kept;
    const after = mcpGrants(nextText, savedGrants);
    const draftChange = ledger(grants, after, answer.scores);

    if (draftChange.gained.length === 0 && draftChange.lost.length === 0) {
        return { note: mode === "add" ? "Nothing to add." : "Same set as now." };
    }

    return {
        next: { edited: true, text: nextText },
        modeChange: null,
        ...ledger(original, after, answer.scores),
    };
}

/** Currently admitted non-preloaded skills that the classifier flagged as low-fit. */
export function removableSkills(draft, suggested, catalogue) {
    if (!draft || !suggested?.length) {
        return [];
    }

    const names = unique([
        ...catalogue,
        ...draft.allowList,
        ...draft.denyList,
        ...draft.preloadSkills,
    ]);
    const admitted = new Set(admittedSkills(draft, names));
    const preloads = new Set(draft.preloadSkills);

    return unique(suggested).filter((name) => admitted.has(name) && !preloads.has(name));
}

export function applySkillRemovals(draft, keys) {
    if (!draft || keys.length === 0) {
        return draft;
    }

    if (draft.mode === "allow") {
        return { ...draft, allowList: minus(draft.allowList, keys), dirty: true };
    }

    return {
        ...draft,
        mode: "deny",
        denyList: unique([...draft.denyList, ...keys]),
        dirty: true,
    };
}

/** Currently active non-default local tools that the classifier flagged as low-fit. */
export function removableTools(local, suggested, { derived, usable }) {
    if (!local || local.usesDefaults || !suggested?.length) {
        return [];
    }

    const excluded = new Set(local.excludeTools);
    const active = new Set(
        unique([...local.explicitTools, ...derived]).filter(
            (name) => !excluded.has(name) && usable(name),
        ),
    );

    return unique(suggested).filter((name) => active.has(name));
}

export function applyToolRemovals(local, keys, { derived }) {
    if (!local || keys.length === 0) {
        return local;
    }

    const viaGroup = keys.filter((key) => derived.has(key));

    return {
        ...local,
        explicitTools: minus(local.explicitTools, keys),
        excludeTools: unique([...local.excludeTools, ...viaGroup]),
        localEdited: true,
    };
}

/** Currently covered MCP tools that the classifier flagged as low-fit. */
export function removableMcp(text, suggested, savedGrants) {
    if (!suggested?.length) {
        return [];
    }

    const grants = mcpGrants(text, savedGrants);

    return unique(suggested).filter((key) => EXACT_GRANT.test(key) && covered(grants, key));
}

export function applyMcpRemovals(text, keys, savedGrants) {
    if (keys.length === 0) {
        return { edited: false, text };
    }

    const grants = mcpGrants(text, savedGrants);
    const exact = keys.filter((key) => grants.includes(key));
    const denies = keys
        .filter((key) => standingMcpGrant(grants, key) !== undefined && !grants.includes(`!${key}`))
        .map((key) => `!${key}`);
    const stripped = exact.length > 0 ? withoutGrants(text, exact, savedGrants) : text;
    const nextText = denies.length > 0 ? appendLines(stripped, denies) : stripped;

    return { edited: nextText !== text, text: nextText };
}

/** Server names that currently have at least one positive MCP grant entry. */
export function connectedMcpServers(grants) {
    const servers = new Set();

    for (const entry of grants) {
        if (!entry || entry.startsWith("!")) {
            continue;
        }

        const sep = entry.indexOf(":");

        servers.add(sep === -1 ? entry : entry.slice(0, sep));
    }

    return servers;
}

/** Disconnect an MCP server cleanly: strip every grant, glob, and `!` deny belonging to it. */
export function disconnectMcpServer(text, server, savedGrants) {
    const grants = mcpGrants(text, savedGrants);
    const removing = grants.filter((entry) => {
        const raw = entry.startsWith("!") ? entry.slice(1) : entry;

        return raw === server || raw.startsWith(`${server}:`);
    });

    if (removing.length === 0) {
        return { edited: false, text };
    }

    const nextText = withoutGrants(text, removing, savedGrants);

    return { edited: nextText !== text, text: nextText };
}

/** Filename for an exported Auto-equip preview `.txt`. */
export function autoEquipFilename(botName, now = new Date()) {
    const slug =
        String(botName ?? "")
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "") || "bot";
    const date = now.toISOString().slice(0, 10);

    return `auto-equip-${slug}-${date}.txt`;
}

/** Format an Auto-equip preview plan as plain `.txt` for auditing, sharing, or pasting. */
export function formatAutoEquipTxt({
    botName = "",
    model = "",
    plan,
    picked = {},
    tabs = [
        { id: "mcp", title: "MCP" },
        { id: "skills", title: "Skills" },
        { id: "extensions", title: "Extensions" },
        { id: "tools", title: "Tools" },
    ],
    groupNames,
    summaryStat,
}) {
    const lines = [
        "Auto-equip preview",
        ...(botName ? [`Bot: ${botName}`] : []),
        `Mode: ${plan.mode === "replace" ? "Replace" : "Add"}`,
        ...(model ? [`Model: ${model}`] : []),
        "",
    ];

    const scoreSuffix = (scores, name) =>
        scores && Object.hasOwn(scores, name) && scores[name] !== undefined
            ? ` (score ${scores[name]})`
            : "";

    for (const { id, title } of tabs) {
        const entry = plan.tabs?.[id];
        const stat = summaryStat ? summaryStat(entry, plan.mode) : "";

        lines.push(`=== ${title}${stat ? ` (${stat})` : ""} ===`);

        if (!entry) {
            lines.push("No changes.", "");
            continue;
        }

        if (entry.error) {
            lines.push(`Error: ${entry.error}`, "");
            continue;
        }

        const { fill, removals = [], answer } = entry;
        const scores = answer?.scores;
        const hasFill = fill && fill.note === undefined;

        if (!hasFill) {
            lines.push(fill?.note ?? "No changes.");
        } else {
            if (fill.modeChange) {
                lines.push(`Note: ${fill.modeChange}`);
            }

            if (fill.gained.length > 0) {
                lines.push(`Added (+${fill.gained.length}):`);

                for (const name of fill.gained) {
                    lines.push(`  - ${name}${scoreSuffix(scores, name)}`);
                }
            }

            if (plan.mode === "replace" && fill.lost.length > 0) {
                lines.push(`Removed (-${fill.lost.length}):`);

                for (const name of fill.lost) {
                    lines.push(`  - ${name}${scoreSuffix(scores, name)}`);
                }
            }

            if (plan.mode === "replace" && fill.kept.length > 0) {
                lines.push(`Kept (${fill.kept.length}):`);

                for (const name of fill.kept) {
                    lines.push(`  - ${name}`);
                }
            }
        }

        if (plan.mode === "add" && removals.length > 0) {
            const pickedSet = new Set(picked[id] ?? []);
            const groups = groupNames
                ? groupNames(id, removals)
                : [{ label: title, items: removals }];

            lines.push(`Optional removals (${removals.length}, ${pickedSet.size} selected):`);

            for (const { label, items } of groups) {
                lines.push(`  [${label}]`);

                for (const name of items) {
                    const mark = pickedSet.has(name) ? "x" : " ";

                    lines.push(`  - [${mark}] ${name}${scoreSuffix(scores, name)}`);
                }
            }
        }

        lines.push("");
    }

    return `${lines.join("\n").trimEnd()}\n`;
}

/** A tab Auto-equip cannot fill from this answer, as its preview shows it; null when it can. */
export function tabWithoutPlan(core, tabId, answer, loadedSkills) {
    const toolTab = tabId === "tools" || tabId === "extensions";

    if (!answer) {
        return tabId === "extensions"
            ? { fill: { note: "Nothing to add." }, removals: [] }
            : { error: "Unavailable." };
    }

    if (answer.status !== "answered") {
        return { error: answer?.message ?? "Unavailable." };
    }

    if (tabId === "skills" && !loadedSkills?.draft) {
        return { fill: { note: "Skills did not load." }, removals: [] };
    }

    if (toolTab && core.local.usesDefaults) {
        return {
            fill: {
                note: "Default working tools is on. Turn it off in Advanced to pick individual tools.",
            },
            removals: [],
        };
    }

    if (toolTab && core.catalogue === null) {
        return { fill: { note: "Tool groups did not load." }, removals: [] };
    }

    return null;
}
