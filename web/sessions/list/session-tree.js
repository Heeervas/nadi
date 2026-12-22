import { compareTreeSiblings, isActiveSession, parentIdOf } from "./session-kind.js";

/** A top row's branches: none. One array for all of them, so a memoized row sees the same value each time. */
const NO_BRANCHES = Object.freeze([]);

/** Linked sessions under one row: active ones first, then the rest, newest first in each. Row fields only. */
const SIBLINGS = { isActive: isActiveSession, tieOf: (session) => session.id ?? 0 };

function buildFamily(session, children, count, excludeRecencyIds) {
    const family = [];
    const pending = [{ session, branches: NO_BRANCHES, descendants: count(session.id) }];
    let updatedAt = session.updatedAt;

    while (pending.length > 0) {
        const row = pending.pop();
        const descendants = children.get(row.session.id);

        family.push(row);

        if (!excludeRecencyIds?.has(row.session.id)) {
            updatedAt = Math.max(updatedAt, row.session.updatedAt);
        }

        for (let index = descendants.length - 1; index >= 0; index--) {
            pending.push({
                session: descendants[index],
                branches: [...row.branches, index < descendants.length - 1],
                descendants: count(descendants[index].id),
            });
        }
    }

    return { family, updatedAt };
}

// Presentation only: linked and delegated chats stay independent sessions. The list and workspace numbers
// (`store.js`) share this order, so it reads nothing but the rows.
export function sessionForest(
    shown,
    { pinned = [], folders = false, excludeRecencyIds = null } = {},
) {
    const byId = new Map(shown.map((session) => [session.id, session]));
    const pins = new Set(pinned);
    const parents = new Map();

    for (const session of shown) {
        const parent = byId.get(parentIdOf(session));

        if (
            parent &&
            parent.id !== session.id &&
            !pins.has(session.id) &&
            (!folders || parent.cwd === session.cwd)
        ) {
            parents.set(session.id, parent.id);
        }
    }

    // Stored links should be acyclic, but malformed input must not hide rows or loop forever. noid: a session whose
    // links are known to end at a root is not walked again (taking links away never makes a loop), so a long chain
    // costs its length, not its length squared.
    const ends = new Set();

    for (const session of shown) {
        const seen = new Set([session.id]);
        let at = parents.get(session.id);

        while (at !== undefined && !ends.has(at)) {
            if (seen.has(at)) {
                parents.delete(session.id);
                break;
            }

            seen.add(at);
            at = parents.get(at);
        }

        if (at === undefined || ends.has(at)) {
            for (const each of seen) {
                ends.add(each);
            }
        }
    }

    const children = new Map(shown.map((session) => [session.id, []]));

    for (const session of shown) {
        const parent = parents.get(session.id);

        if (parent !== undefined) {
            children.get(parent).push(session);
        }
    }

    for (const kids of children.values()) {
        kids.sort((a, b) => compareTreeSiblings(a, b, SIBLINGS));
    }

    // How many rows a row has under it, at any depth: what folding it hides. noid: worked out without recursion, so a
    // chain of links however long cannot run out of stack.
    const counted = new Map();

    const count = (id) => {
        const stack = [id];

        while (stack.length > 0) {
            const at = stack.at(-1);
            const waiting = children.get(at).filter((child) => !counted.has(child.id));

            if (waiting.length > 0) {
                stack.push(...waiting.map((child) => child.id));
            } else {
                stack.pop();
                counted.set(
                    at,
                    children.get(at).reduce((sum, child) => sum + 1 + counted.get(child.id), 0),
                );
            }
        }

        return counted.get(id);
    };

    const rows = new Map();
    const roots = [];

    for (const session of shown) {
        if (parents.has(session.id)) {
            continue;
        }

        const { family, updatedAt } = buildFamily(session, children, count, excludeRecencyIds);

        rows.set(session.id, family);
        roots.push({ ...session, updatedAt });
    }

    roots.sort((a, b) => b.updatedAt - a.updatedAt);

    return { roots, rows };
}

/** A list of rows in tree order without those under a folded row (`folded`: the ids folded). */
export function unfolded(rows, folded) {
    const out = [];
    let under = null;

    for (const row of rows) {
        const depth = row.branches.length;

        if (under !== null && depth > under) {
            continue;
        }

        under = row.descendants > 0 && folded.has(row.session.id) ? depth : null;
        out.push(row);
    }

    return out;
}

const MEMORY_LABELS = { read: "Read", none: "Off", write: "Write" };

const positiveNumber = (value) => typeof value === "number" && Number.isFinite(value) && value > 0;
const nonEmptyString = (value) => typeof value === "string" && value.trim() !== "";

/** Compact dollar cost in tabular mono, or empty when absent/zero. */
export function formatCost(amount) {
    if (!positiveNumber(amount)) {
        return "";
    }

    return amount >= 100 ? `$${amount.toFixed(0)}` : `$${amount.toFixed(2)}`;
}

function shortenHome(raw, home) {
    if (typeof home === "string" && home !== "" && raw.startsWith(home)) {
        return `~${raw.slice(home.length)}`;
    }

    return raw.replace(/^\/home\/[^/]+/, "~").replace(/^\/root(?=\/|$)/, "~");
}

/** Collapse home prefix and trim deep paths to the last two segments for 1-line display. */
export function compactFolder(path, home) {
    if (!nonEmptyString(path)) {
        return "";
    }

    const short = shortenHome(path.trim(), home);

    if (short.length <= 28) {
        return short;
    }

    const parts = short.split("/").filter(Boolean);

    return parts.length <= 2 ? short : `…/${parts.slice(-2).join("/")}`;
}

function normalizeEnv(raw) {
    if (typeof raw !== "string") {
        return null;
    }

    const lower = raw.trim().toLowerCase();

    if (lower === "host") {
        return "Host";
    }

    return lower === "computer" ? "Computer" : null;
}

function workerKind(node, key, label, profile = {}) {
    const role = node.role ?? profile.role;
    const target = node.botName ?? profile.botName ?? profile.agent;

    return {
        key,
        label,
        ...(typeof role === "string" ? { role } : {}),
        ...(target ? { target } : {}),
    };
}

/** Unified delegated-work kind (`Quick` / `Session` / `Bot`), or null for plain/root/fork/host edges. */
export function delegatedKindOf(node) {
    if (!node) {
        return null;
    }

    if (node.edge === "subagent") {
        return workerKind(node, "quick", "Quick", node.agent ?? node.subagent);
    }

    if (node.edge === "linked") {
        return workerKind(node, "session", "Session", {
            ...node.live?.linkedFrom,
            botName: node.live?.workerBot?.name,
        });
    }

    if (node.edge === "delegation") {
        return node.botName
            ? { key: "bot", label: "Bot", target: node.botName }
            : { key: "bot", label: "Bot" };
    }

    return null;
}

/** Resolve `Host` or `Computer` strictly from existing authorized projections; never guess. */
export function delegatedEnvOf(node) {
    if (!node) {
        return null;
    }

    const live = node.live;
    const sources = [
        node.place,
        node.agent?.place,
        node.subagent?.place,
        live?.placement?.env,
        live?.worktree?.environment,
        live?.worksFor?.kind,
        live?.bot?.kind,
    ];

    for (const source of sources) {
        const env = normalizeEnv(source);

        if (env !== null) {
            return env;
        }
    }

    return null;
}

/** Worktree metadata projected on a session node (`branch`, `source`, `release`, `released`). */
export function delegatedWorktreeOf(node) {
    const wt = node?.live?.worktree ?? node?.worktree;

    if (!wt || typeof wt !== "object" || !nonEmptyString(wt.branch)) {
        return null;
    }

    const release =
        wt.release === "released" || wt.release === "releasing" ? wt.release : undefined;

    return {
        branch: wt.branch,
        source: typeof wt.source === "string" ? wt.source : undefined,
        release,
        released: release !== undefined,
    };
}

function costCandidatesOf(obj) {
    return obj ? [obj.cost, obj.spent] : [];
}

/** Resolve numeric spend/cost and optional budget from existing authorized projections. */
export function delegatedCostOf(node, { isCurrent = false, currentSpend } = {}) {
    const candidates = [
        ...costCandidatesOf(node),
        ...costCandidatesOf(node?.agent),
        ...costCandidatesOf(node?.live),
        isCurrent ? currentSpend?.spent : undefined,
    ];
    const amount = candidates.find(positiveNumber);
    const liveBudget = node?.live?.budget;
    const rawBudget = liveBudget ?? (isCurrent ? currentSpend?.budget : undefined);

    return { amount, budget: positiveNumber(rawBudget) ? rawBudget : undefined };
}

/** Compact unboxed context strip under a delegated or worktree node: env + branch or compact folder. */
export function delegatedContextOf(node, home) {
    const env = delegatedEnvOf(node);
    const worktree = delegatedWorktreeOf(node);
    const fullFolder = node?.folder ?? node?.live?.placement?.folder ?? node?.live?.cwd ?? "";

    return {
        env,
        branch: worktree?.branch ?? "",
        folder: compactFolder(fullFolder, home),
        fullFolder,
        worktree,
    };
}

function safeMemoryLabel(node) {
    const raw = node?.memory ?? node?.live?.memory ?? node?.agent?.memory;

    if (typeof raw === "string" && Object.hasOwn(MEMORY_LABELS, raw)) {
        return MEMORY_LABELS[raw];
    }

    return node?.live?.samskaraOff === true ? "Off" : "";
}

function safePermissionsLabel(node) {
    const raw = node?.permissions ?? node?.live?.permissions ?? node?.agent?.permissions;

    if (nonEmptyString(raw)) {
        return raw.trim().slice(0, 80);
    }

    if (Array.isArray(raw)) {
        return raw
            .filter(nonEmptyString)
            .slice(0, 6)
            .map((each) => each.trim())
            .join(", ");
    }

    return "";
}

function safeModelLabel(node) {
    const runsOn = node?.agent?.runsOn ?? node?.subagent?.runsOn;

    if (runsOn?.name) {
        const thinking =
            runsOn.thinking && runsOn.thinking !== "off" ? ` · ${runsOn.thinking}` : "";

        return `${runsOn.name}${thinking}`;
    }

    return typeof node?.live?.model === "string" ? node.live.model : "";
}

function worktreeDetailLabel(wt) {
    if (wt.release === "released") {
        return `${wt.branch} · released (read-only)`;
    }

    return wt.release === "releasing" ? `${wt.branch} · releasing` : wt.branch;
}

function pushDetail(rows, key, label, value, mono = false) {
    if (value) {
        rows.push({ key, label, value, mono });
    }
}

function pushPlacementDetails(rows, ctx, home) {
    pushDetail(rows, "env", "Env", ctx.env);

    if (ctx.worktree) {
        pushDetail(rows, "worktree", "Branch", worktreeDetailLabel(ctx.worktree), true);

        if (ctx.worktree.source && ctx.worktree.source !== ctx.fullFolder) {
            pushDetail(rows, "source", "Repo", compactFolder(ctx.worktree.source, home), true);
        }
    }

    pushDetail(rows, "folder", "Folder", compactFolder(ctx.fullFolder, home), true);
}

function pushRuntimeDetails(rows, node, cost) {
    pushDetail(rows, "memory", "Memory", safeMemoryLabel(node));
    pushDetail(rows, "permissions", "Permissions", safePermissionsLabel(node), true);
    pushDetail(rows, "model", "Model", safeModelLabel(node), true);

    if (cost.amount !== undefined) {
        const cap = cost.budget ? ` / ${formatCost(cost.budget)}` : "";

        pushDetail(rows, "cost", "Cost", `${formatCost(cost.amount)}${cap}`, true);
    }

    const tool = node?.live?.approval?.tool;
    const waiting = node?.waitingLabel ?? (tool ? `Approve ${tool}` : "");

    pushDetail(rows, "waiting", "Waiting", waiting);
}

/** Safe, non-private secondary metadata pairs for the on-demand expandable drawer. */
export function delegatedDetailsOf(node, { home, isCurrent = false, currentSpend } = {}) {
    const rows = [];
    const kind = delegatedKindOf(node);
    const ctx = delegatedContextOf(node, home);
    const cost = delegatedCostOf(node, { isCurrent, currentSpend });
    const profile = kind?.target ?? node?.botName;

    pushDetail(rows, "role", "Role", kind?.role, true);

    if (profile && profile !== node?.title) {
        pushDetail(rows, "profile", "Profile", profile);
    }

    pushDetail(rows, "from", "From", node?.senderBotName);
    pushPlacementDetails(rows, ctx, home);
    pushRuntimeDetails(rows, node, cost);

    return rows;
}

function stopFlagsOf(node, { opens, host, steers }) {
    if (!steers || host) {
        return { canStopAgent: false, canStopTask: false, canStopSession: false };
    }

    const hasAgent = Boolean(node?.agent);
    const canStopAgent = Boolean(node?.agent?.busy);
    const canStopTask = !hasAgent && Boolean(node?.stopPath);
    const canStopSession =
        !hasAgent && !canStopTask && opens && node?.edge === "linked" && node?.state === "working";

    return { canStopAgent, canStopTask, canStopSession };
}

function canReplyNode(node, worktree, { opens, isCurrent, host, steers }) {
    return (
        steers && opens && !host && !isCurrent && !worktree?.released && node?.unavailable !== true
    );
}

function canAcceptNode(node, worktree, { opens, host, steers }) {
    return (
        steers &&
        opens &&
        !host &&
        Boolean(worktree) &&
        !worktree.released &&
        node?.state !== "working"
    );
}

/** Uniform inline action eligibility across quick, session, and bot_delegate nodes. */
export function delegatedActionsOf(node, opts) {
    const worktree = delegatedWorktreeOf(node);
    const stop = stopFlagsOf(node, opts);
    const agent = node?.agent;
    const canHide = Boolean(opts.steers && agent && !agent.busy && !agent.reporting);
    const reviewId = node?.reviewDelegationId ?? node?.delegationId;
    const canDismiss = Boolean(opts.steers && node?.reviewPending && reviewId);

    return {
        ...stop,
        canStop: stop.canStopAgent || stop.canStopTask || stop.canStopSession,
        canReply: canReplyNode(node, worktree, opts),
        canAccept: canAcceptNode(node, worktree, opts),
        canHide,
        canDismiss,
        worktree,
    };
}
