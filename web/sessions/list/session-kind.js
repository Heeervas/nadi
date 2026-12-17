// Pure session presentation helpers: monochrome SVG kind, clean display titles, live state, and fork grouping.

const LEADING_TITLE_MARKER = /^(?:🟢|🟠|🔴|🤖|✅|⏸️|⏸|⏳|🗑️|🗑|⏰|⚡|🔄|🗓️|🗓)\s+/u;

const STATUS_FROM_MARKER = {
    "✅": "close",
    "⏸️": "later",
    "⏸": "later",
    "⏳": "waiting",
    "🗑️": "drop",
    "🗑": "drop",
};

const EFFORT_FROM_MARKER = {
    "🟢": "small",
    "🟠": "medium",
    "🔴": "large",
};

/** Strip a known leading auto-title emoji marker for display beside the monochrome SVG rail. */
export function stripLeadingTitleMarker(raw) {
    if (typeof raw !== "string") {
        return "";
    }

    const trimmed = raw.trim();

    if (!trimmed) {
        return "";
    }

    const cleaned = trimmed.replace(LEADING_TITLE_MARKER, "").trim();

    return cleaned || trimmed;
}

/** Clean display title for a session (preserves original raw title for tooltips/search/copy). */
export function displaySessionTitle(session, fallback = "New session") {
    const raw = session?.title;

    if (typeof raw !== "string" || !raw.trim()) {
        return fallback;
    }

    return stripLeadingTitleMarker(raw);
}

/** Parse a stored title into plain-text body plus optional detected status/effort markers for RenameSheet. */
export function parseTitleNaming(rawTitle) {
    const trimmed = typeof rawTitle === "string" ? rawTitle.trim() : "";
    const match = /^(🟢|🟠|🔴|🤖|✅|⏸️|⏸|⏳|🗑️|🗑)\s+(.+)$/u.exec(trimmed);

    if (!match) {
        return { body: trimmed, status: "open", effort: null };
    }

    const marker = match[1];
    const body = match[2].trim();

    return {
        body: body || trimmed,
        status: STATUS_FROM_MARKER[marker] ?? "open",
        effort: EFFORT_FROM_MARKER[marker] ?? null,
    };
}

const NAMING_STATUSES = new Set(["open", "close", "later", "waiting", "drop"]);
const EFFORT_KEYS = new Set(["small", "medium", "large"]);

const TAG_EFFORT_TOKENS = {
    s: "small",
    small: "small",
    m: "medium",
    med: "medium",
    medium: "medium",
    l: "large",
    large: "large",
    "-": null,
    none: null,
    clear: null,
};

const TAG_STATUS_TOKENS = {
    o: "open",
    open: "open",
    d: "close",
    done: "close",
    close: "close",
    closed: "close",
    p: "later",
    later: "later",
    pause: "later",
    paused: "later",
    w: "waiting",
    wait: "waiting",
    waiting: "waiting",
    x: "drop",
    drop: "drop",
    dropped: "drop",
};

const STATUS_LABELS = {
    open: "Open",
    close: "Done",
    later: "Later",
    waiting: "Waiting",
    drop: "Drop",
};

const EFFORT_LABELS = {
    small: "Small",
    medium: "Medium",
    large: "Large",
};

const MANUAL_STATUS_ICONS = {
    close: "checkCircle",
    later: "pauseCircle",
    waiting: "clock",
    drop: "dropCircle",
};

/** Resolve `{ body, status, effort, hasStructured }` from structured `session.naming` or a legacy marker title. */
export function resolveSessionNaming(session) {
    if (session?.naming && typeof session.naming === "object") {
        const body =
            typeof session.naming.body === "string" && session.naming.body.trim()
                ? session.naming.body.trim()
                : parseTitleNaming(session.title ?? "").body;
        const status =
            typeof session.naming.status === "string" && NAMING_STATUSES.has(session.naming.status)
                ? session.naming.status
                : "open";
        const rawEffort = session.naming.effort;
        const effort =
            EFFORT_FROM_MARKER[rawEffort] ??
            (typeof rawEffort === "string" && EFFORT_KEYS.has(rawEffort) ? rawEffort : null);

        return { body, status, effort, hasStructured: true };
    }

    const parsed = parseTitleNaming(session?.title ?? "");

    return {
        ...parsed,
        hasStructured: parsed.status !== "open" || parsed.effort !== null,
    };
}

/** Parse `/tag` tokens against `current` `{ status, effort }`; returns `null` for an empty argument. */
export function parseTagCommand(arg, current = { status: "open", effort: null }) {
    const trimmed = typeof arg === "string" ? arg.trim() : "";

    if (trimmed === "") {
        return null;
    }

    let status = current?.status ?? "open";
    let effort = current?.effort ?? null;

    for (const token of trimmed.split(/\s+/)) {
        const key = token.toLowerCase();

        if (key === "reset") {
            status = "open";
            effort = null;
        } else if (Object.hasOwn(TAG_EFFORT_TOKENS, key)) {
            effort = TAG_EFFORT_TOKENS[key];
        } else if (Object.hasOwn(TAG_STATUS_TOKENS, key)) {
            status = TAG_STATUS_TOKENS[key];
        } else {
            throw new Error(
                `Unknown tag “${token}”. Use s, m, l, -, or open, done, later, wait, drop.`,
            );
        }
    }

    return { status, effort };
}

/** Short toast summary for a saved `/tag` update. */
export function formatTagSummary({ status, effort }) {
    const parts = [];

    if (effort !== null && Object.hasOwn(EFFORT_LABELS, effort)) {
        parts.push(EFFORT_LABELS[effort]);
    }

    parts.push(STATUS_LABELS[status] ?? "Open");

    return `Tagged: ${parts.join(" · ")}`;
}

/** Compute the composer action for `/tag <arg>` on `session`. */
export function planTagCommand(arg, session) {
    const trimmed = typeof arg === "string" ? arg.trim() : "";

    if (trimmed === "") {
        return { type: "open-rename" };
    }

    const current = resolveSessionNaming(session);
    const next = parseTagCommand(trimmed, current);

    if (current.body === "") {
        return { type: "needs-title", message: "Add a title first to save tags." };
    }

    return {
        type: "update",
        patch: { title: current.body, naming: next },
        message: formatTagSummary(next),
    };
}

/** Build an `updateSession` patch for `/name <title>` that preserves existing structured status/effort. */
export function buildRenamePatch(title, session) {
    const current = resolveSessionNaming(session);

    if (current.status !== "open" || current.effort !== null) {
        return {
            title,
            naming: { status: current.status, effort: current.effort },
        };
    }

    return { title };
}

function routineKind(kind) {
    if (kind === "oneshot") {
        return { kind: "routine-oneshot", icon: "calendar", label: "One-shot routine" };
    }

    if (kind === "webhook") {
        return { kind: "routine-webhook", icon: "link", label: "Webhook routine" };
    }

    if (kind === "script") {
        return { kind: "routine-script", icon: "bolt", label: "Script routine" };
    }

    return { kind: "routine-recurring", icon: "repeat", label: "Recurring routine" };
}

/** Monochrome SVG kind metadata derived from structured session fields rather than title emojis. */
export function sessionKind(session) {
    if (session?.bot !== undefined) {
        return { kind: "infinite", icon: "infinity", label: "Infinite session" };
    }

    if (session?.routine !== undefined) {
        return routineKind(session.routineKind);
    }

    if (session?.groupRoom !== undefined) {
        return { kind: "group", icon: "users", label: "Group room" };
    }

    if (session?.forkedFrom !== undefined) {
        return { kind: "fork", icon: "fork", label: "Fork" };
    }

    // A bot's chat its person did not start from its sidebar: a hand-off, a linked start, or one a bot began.
    if (
        session?.linkedFrom !== undefined ||
        session?.delegatedFrom !== undefined ||
        (session?.profileId !== undefined && session?.botSidebarSession !== true)
    ) {
        return { kind: "delegation", icon: "bot", label: "Delegation" };
    }

    return { kind: "chat", icon: "chat", label: "Session" };
}

/** A session handed work by another (the Delegations lens). */
export const isDelegation = (session) => sessionKind(session).kind === "delegation";

/** The parent of a linked, delegated or bot-started row in the session list. */
export const parentIdOf = (session) =>
    session.linkedFrom?.id ?? session.delegatedFrom?.id ?? session.botStartedFrom;

/**
 * Presentation rules for Effort (Collector Foil Rarity + quiet diamond gem on M/L; Small stays blank)
 * and Manual Status (swap left SVG on plain chats; keep kind SVG left + quiet right SVG on forks/routines/delegations).
 */
export function sessionNamingPresentation(session) {
    const kind = sessionKind(session);

    if (kind.kind === "infinite") {
        return {
            kind,
            status: "open",
            effort: null,
            effortCue: null,
            leftIcon: kind.icon,
            rightStatusIcon: null,
            swapLeftIcon: false,
            titleClass: "",
            foilClass: "",
            statusLabel: null,
            effortLabel: null,
        };
    }

    const naming = resolveSessionNaming(session);
    const status = naming.status;
    const effort = naming.effort;
    const statusIcon = MANUAL_STATUS_ICONS[status] ?? null;
    const swapLeftIcon = kind.kind === "chat" && statusIcon !== null;
    const effortCue = effort === "medium" || effort === "large" ? effort : null;

    return {
        kind,
        status,
        effort,
        effortCue,
        leftIcon: swapLeftIcon ? statusIcon : kind.icon,
        rightStatusIcon: !swapLeftIcon ? statusIcon : null,
        swapLeftIcon,
        titleClass:
            status === "close" ? "is-manual-done" : status === "drop" ? "is-manual-drop" : "",
        foilClass:
            effort === "medium" ? "is-foil-medium" : effort === "large" ? "is-foil-large" : "",
        statusLabel: status !== "open" ? (STATUS_LABELS[status] ?? null) : null,
        effortLabel: effortCue ? (EFFORT_LABELS[effortCue] ?? null) : null,
    };
}

/** Working collector-sheen CSS classes tinted by Effort rarity tier (Small/Infinite stay theme accent). */
export function workingSheenClass(session, working) {
    if (!working) {
        return "";
    }

    const { foilClass } = sessionNamingPresentation(session);

    return foilClass ? `is-working-sheen ${foilClass}` : "is-working-sheen";
}

/** Subtle title class for manual Done/Drop states (`""` for Open/Later/Waiting/Infinite). */
export function sessionTitleStatusClass(session) {
    return sessionNamingPresentation(session).titleClass;
}

/** Unified visual state for left monochrome SVG tint, working sheen, and right status badge. */
export function sessionVisualState(mark, { steers = true } = {}) {
    const shape = (mark?.shape ?? "seen").split(" ")[0];

    if (shape === "waiting") {
        return {
            state: "waiting",
            working: false,
            waiting: true,
            failed: false,
            unread: false,
            badge: steers ? "Approve" : "Waiting",
        };
    }

    if (shape === "working") {
        return {
            state: "working",
            working: true,
            waiting: false,
            failed: false,
            unread: false,
            badge: null,
        };
    }

    if (shape === "failed") {
        return {
            state: "failed",
            working: false,
            waiting: false,
            failed: true,
            unread: false,
            badge: "Failed",
        };
    }

    if (shape === "fresh") {
        return {
            state: "unread",
            working: false,
            waiting: false,
            failed: false,
            unread: true,
            badge: null,
        };
    }

    return {
        state: "idle",
        working: false,
        waiting: false,
        failed: false,
        unread: false,
        badge: null,
    };
}

/** Deterministic staggered negative animation-delay so simultaneous working rows sweep organically. */
export function sheenDelayStyle(sessionId) {
    const num = Math.abs(Number(sessionId) || 0);
    const offset = ((num * 0.73) % 2.5).toFixed(2);

    return `--sheen-delay:-${offset}s`;
}

/** Most recently updated first; the higher id first on a tie. */
export function compareSessionRecency(a, b) {
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || (b.id ?? 0) - (a.id ?? 0);
}

/** Whether Pi works in a session itself: a run, or its subagents. */
export function atWork(session) {
    const counts = session?.subagents ?? {};

    return session?.busy === true || (counts.working ?? 0) + (counts.waiting ?? 0) > 0;
}

/** A session with something going on: waiting for you, at work, or failed. Row fields only. */
export function isActiveSession(session) {
    return (
        session?.archived !== true &&
        (session?.waiting === true || atWork(session) || session?.failed === true)
    );
}

/**
 * Siblings in a tree, the same everywhere: the way to the current one first, then what is going on (waiting, working,
 * failed), then history; newest first in each. `tieOf`, when given, breaks a tie the higher first; otherwise the
 * order they came in stays.
 */
export function compareTreeSiblings(
    a,
    b,
    { isCurrent = () => false, isActive = () => false, recencyOf, tieOf } = {},
) {
    const rank = (node) => (isCurrent(node) ? 0 : isActive(node) ? 1 : 2);
    const recency = recencyOf ?? ((node) => node.updatedAt ?? 0);

    return (
        rank(a) - rank(b) ||
        recency(b) - recency(a) ||
        (tieOf === undefined ? 0 : tieOf(b) - tieOf(a))
    );
}

/**
 * Group unarchived forks under their visible parents in `list`. Guarantees every input session renders exactly once:
 * - Pinned forks stay top-level.
 * - Parents in `excludedParentIds` (e.g. sessions with linked children) do not swallow forks.
 * - By default only 1-level forks nest: a fork of a nested fork stays top-level, so flat twigs never hide grandchildren.
 *   With `nested`, every fork nests under its parent at any depth (render with `ForkTwigs`' `childrenOf`), and a cycle
 *   leaves its sessions top-level.
 * Forks under a parent come newest first. With `currentId`, the way to the current session comes first, then active
 * ones (`isActive`), each newest first.
 */
export function groupDirectForks(
    list,
    {
        pinnedIds = [],
        excludedParentIds = null,
        nested = false,
        currentId = undefined,
        isActive = undefined,
    } = {},
) {
    const pinned = new Set(pinnedIds);
    const excluded =
        excludedParentIds instanceof Set ? excludedParentIds : new Set(excludedParentIds ?? []);
    const byId = new Map(list.map((session) => [session.id, session]));

    // The visible parent a session may nest under, before depth rules.
    const parentOf = (session) => {
        const parentId = session?.forkedFrom?.id;

        return parentId === undefined ||
            parentId === session.id ||
            pinned.has(session.id) ||
            excluded.has(parentId) ||
            !byId.has(parentId)
            ? null
            : parentId;
    };

    // Determine which sessions stay as top-level roots first: a session can only nest under a true root parent.
    const canNestUnder = (session) => {
        const parentId = parentOf(session);

        if (parentId === null) {
            return null;
        }

        if (nested) {
            // Up the chain to a root; a loop back means no root, so the session stays top-level.
            const seen = new Set([session.id]);

            for (let at = parentId; at !== null; at = parentOf(byId.get(at))) {
                if (seen.has(at)) {
                    return null;
                }

                seen.add(at);
            }

            return parentId;
        }

        // Never nest under a parent that itself would nest (prevents grandchildren disappearing and guards 2-cycles).
        return parentOf(byId.get(parentId)) === null ? parentId : null;
    };

    const childrenByParent = new Map();
    const nestedIds = new Set();

    for (const session of list) {
        const parentId = canNestUnder(session);

        if (parentId === null) {
            continue;
        }

        nestedIds.add(session.id);

        if (!childrenByParent.has(parentId)) {
            childrenByParent.set(parentId, []);
        }

        childrenByParent.get(parentId).push(session);
    }

    // The current session and the forks it hangs under, up to its root.
    const spine = new Set();

    for (let at = currentId; at !== undefined && nestedIds.has(at) && !spine.has(at);) {
        spine.add(at);
        at = byId.get(at)?.forkedFrom?.id;
    }

    const order = {
        isCurrent: (session) => spine.has(session.id),
        isActive: isActive ?? (() => false),
        tieOf: (session) => session.id ?? 0,
    };

    for (const kids of childrenByParent.values()) {
        kids.sort((a, b) => compareTreeSiblings(a, b, order));
    }

    return {
        roots: list.filter((session) => !nestedIds.has(session.id)),
        childrenByParent,
        nestedIds,
    };
}

/**
 * The forks under `id` at any depth (`groupDirectForks`' `childrenByParent`), nearest first; what their collapsed pill
 * shows (`forkBranchState`); and whether the branch opens by itself: one of them is open, works, needs you, or unread.
 */
export function forkBranch(childrenByParent, id, markOf, currentId) {
    const forks = [...(childrenByParent.get(id) ?? [])];

    for (let at = 0; at < forks.length; at++) {
        forks.push(...(childrenByParent.get(forks[at].id) ?? []));
    }

    const state = forks.length > 0 ? forkBranchState(forks, markOf) : null;
    const hasUnread = forks.some((fork) => (markOf(fork)?.shape ?? "").startsWith("fresh"));

    return {
        forks,
        state,
        opens: state !== null || hasUnread || forks.some((fork) => fork.id === currentId),
    };
}

/** Highest-priority status among collapsed fork twigs: waiting > failed > working > null. */
export function forkBranchState(children, markOf) {
    let working = false;
    let failed = false;

    for (const child of children) {
        const shape = (markOf(child)?.shape ?? "seen").split(" ")[0];

        if (shape === "waiting") {
            return "waiting";
        }

        if (shape === "failed") {
            failed = true;
        } else if (shape === "working") {
            working = true;
        }
    }

    if (failed) {
        return "failed";
    }

    return working ? "working" : null;
}

/** Only real anchors and their profile chats have bot controls. */
export function profileAnchorOf(session, sessions) {
    if (session?.bot !== undefined) {
        return session;
    }

    return session?.profileId === undefined
        ? undefined
        : sessions.find(({ bot }) => bot?.id === session.profileId);
}

/** For display only. Execution never changes whose approvals or bot controls apply. */
export function displayBotOf(session, anchors) {
    const worker = session?.workerBot;

    if (!worker) {
        return Array.isArray(anchors)
            ? profileAnchorOf(session, anchors)
            : ownerBotOf(session, anchors);
    }

    const anchor = Array.isArray(anchors)
        ? anchors.find(({ bot }) => bot?.id === worker.id)
        : anchors.get(worker.id);

    return anchor ?? { bot: worker };
}

/** Resolve the bot anchor session that owns or started `session`, if any. */
export function ownerBotOf(session, botsById) {
    if (!session || !botsById) {
        return null;
    }

    const botId =
        session.bot?.id ??
        session.profileId ??
        session.groupRoom?.botId ??
        session.worksFor?.id ??
        session.forkedFrom?.ownerBot?.botId;

    return botId ? (botsById.get(botId) ?? null) : null;
}
