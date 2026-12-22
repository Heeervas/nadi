const DRAFT_P = "pocket.draft.";
const PASTE_P = "pocket.pastes.";
const LEGACY_META_KEY = "nadi.draftMeta";
const DRAFT_META_KEY = "nadi.draftMeta.v2";
const DIFF_META_KEY = "nadi.diffViewedMeta";
const VIEWED_P = "nadi.viewed.";
const DRAFT_KEY = /^(?:home|[1-9]\d{0,15}|chat-[1-9]\d{0,15})$/;
const CONV_KEY = /^[1-9]\d{0,15}$/;
const PASTED = /\[Pasted text #(\d+)[^\]\n]*\]/g;
const RESERVED = new Set(["__proto__", "constructor", "prototype"]);
const encoder = new TextEncoder();

let io = { api: null, readPreference: null };
let syncUser = null;
let hydrateSeq = 0;
const viewedCache = new Map();
const listeners = { drafts: new Set(), viewed: new Set() };

function safe(fn, fb = null) {
    try {
        return fn();
    } catch {
        return fb;
    }
}

export function lwwWins(inVal, inAt, curVal, curAt) {
    if (curVal === undefined || inAt > curAt) {
        return true;
    }

    if (inAt < curAt || inVal === curVal) {
        return false;
    }

    if (inVal === "" || curVal === "") {
        return inVal === "";
    }

    return inVal > curVal;
}

const canSyncUser = (u) => Boolean(u && u.role !== "viewer" && u.sessions === undefined);
const validDraft = (k, t) =>
    !RESERVED.has(k) && DRAFT_KEY.test(k) && encoder.encode(t).length <= 16384;
const readDraft = (k) => safe(() => localStorage.getItem(DRAFT_P + k)) ?? "";
const setItem = (k, v) =>
    safe(() => (v ? localStorage.setItem(k, v) : localStorage.removeItem(k), true), false);

const sub = (set, fn) => {
    set.add(fn);

    return () => set.delete(fn);
};

function expandForSync(key, text) {
    if (!PASTED.test(text)) {
        PASTED.lastIndex = 0;

        return text;
    }

    PASTED.lastIndex = 0;
    const pastes = safe(() => JSON.parse(localStorage.getItem(PASTE_P + key) ?? "null"));

    if (!pastes || typeof pastes !== "object") {
        return null;
    }

    let ok = true;
    const expanded = text.replace(PASTED, (_whole, n) => {
        if (typeof pastes[n] === "string") {
            return pastes[n];
        }

        ok = false;

        return "";
    });

    return ok ? expanded : null;
}

const readJson = (k) => {
    const raw = safe(() => localStorage.getItem(k));

    return raw === null ? undefined : safe(() => JSON.parse(raw));
};

const okAt = ([k, at]) => !RESERVED.has(k) && Number.isSafeInteger(at) && at > 0;
const parseDraftMeta = (p) => ({
    user: typeof p?.user === "string" ? p.user : null,
    synced: p?.synced === true,
    times: Object.fromEntries(
        Object.entries(p?.times ?? {}).filter((e) => DRAFT_KEY.test(e[0]) && okAt(e)),
    ),
});
const sanitizeViewedTimes = (raw) =>
    Object.fromEntries(
        Object.entries(raw ?? {})
            .filter(([id, m]) => CONV_KEY.test(id) && m && typeof m === "object")
            .map(([id, m]) => [id, Object.fromEntries(Object.entries(m).filter(okAt))]),
    );

let diffMeta = null;
let legacyDiffFallback = false;

function loadDraftMeta() {
    const current = readJson(DRAFT_META_KEY);
    const legacy = current === undefined ? readJson(LEGACY_META_KEY) : undefined;

    if (current !== undefined || legacy === undefined) {
        return parseDraftMeta(current);
    }

    const nextDraft = parseDraftMeta(legacy);
    const hasDiff = safe(() => localStorage.getItem(DIFF_META_KEY)) !== null;
    const diffOk =
        hasDiff ||
        setItem(
            DIFF_META_KEY,
            JSON.stringify((diffMeta = sanitizeViewedTimes(legacy?.viewedTimes))),
        );

    if (setItem(DRAFT_META_KEY, JSON.stringify(nextDraft)) && diffOk) {
        safe(() => localStorage.removeItem(LEGACY_META_KEY));
    } else if (!diffOk) {
        legacyDiffFallback = true;
    }

    return nextDraft;
}

let draftMeta = loadDraftMeta();

function getViewedTimes() {
    if (diffMeta !== null) {
        return diffMeta;
    }

    const current = readJson(DIFF_META_KEY);
    const legacy = current === undefined ? readJson(LEGACY_META_KEY) : undefined;

    legacyDiffFallback = legacy !== undefined;

    return (diffMeta = sanitizeViewedTimes(current ?? legacy?.viewedTimes));
}

function saveDraftMeta() {
    draftMeta.times = Object.fromEntries(
        Object.entries(draftMeta.times)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 128),
    );
    setItem(DRAFT_META_KEY, JSON.stringify(draftMeta));
}

function saveDiffMeta() {
    const trimmedViewed = Object.entries(getViewedTimes())
        .map(([id, map]) => {
            const entries = Object.entries(map)
                .sort((a, b) => b[1] - a[1])
                .slice(0, 500);

            return [id, Object.fromEntries(entries), entries[0]?.[1] ?? 0];
        })
        .filter(([, map]) => Object.keys(map).length > 0)
        .sort((a, b) => b[2] - a[2])
        .slice(0, 64);

    diffMeta = Object.fromEntries(trimmedViewed.map(([id, map]) => [id, map]));

    if (setItem(DIFF_META_KEY, JSON.stringify(diffMeta)) && legacyDiffFallback) {
        legacyDiffFallback = false;
        safe(() => localStorage.removeItem(LEGACY_META_KEY));
    }
}

const okPath = (p) =>
    typeof p === "string" &&
    !RESERVED.has(p) &&
    p.length > 0 &&
    p.length <= 512 &&
    !p.includes("\0");
const okViewed = ([p, v]) => okPath(p) && typeof v === "string" && v.length > 0 && v.length <= 256;
const sanitizeViewed = (v) =>
    v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).filter(okViewed).slice(0, 500))
        : {};

const isRetryableError = (err) => !(err?.status >= 400 && err.status < 500);

function createQueue(delayMs, send, restore, onAck) {
    let [timer, sending, pending, gen] = [null, false, {}, 0];

    const schedule = () => {
        clearTimeout(timer);
        timer = setTimeout(() => void flushQueue(false), delayMs);
    };

    const canFlush = (keepalive) =>
        (!sending || keepalive) &&
        Boolean(syncUser) &&
        Boolean(io.api) &&
        Object.keys(pending).length > 0;

    async function flushQueue(keepalive = false) {
        clearTimeout(timer);
        timer = null;

        if (!canFlush(keepalive)) {
            return;
        }

        const [batch, target, myGen] = [pending, syncUser, gen];

        [pending, sending] = [{}, true];

        try {
            const res = await send(target, batch, {
                signal: AbortSignal.timeout(20_000),
                keepalive,
            });

            if (myGen === gen && syncUser === target) {
                onAck(batch, res);
            }
        } catch (err) {
            if (myGen === gen && syncUser === target && isRetryableError(err)) {
                restore(pending, batch);
            }
        } finally {
            if (myGen === gen) {
                sending = false;
                void (
                    !keepalive &&
                    syncUser === target &&
                    Object.keys(pending).length &&
                    schedule()
                );
            }
        }
    }

    return {
        pending: () => pending,
        put: (k, v, now = false) => {
            pending[k] = v;
            void (syncUser && io.api && (now ? flushQueue(false) : schedule()));
        },
        flush: flushQueue,
        clear: () => {
            gen++;
            sending = false;
            clearTimeout(timer);
            [timer, pending] = [null, {}];
        },
    };
}

const draftQueue = createQueue(
    400,
    (user, drafts, opts) => io.api("ui-state/drafts", { user, drafts }, opts),
    (p, b) =>
        Object.entries(b).forEach(
            ([k, e]) => (!p[k] || p[k].updatedAt < e.updatedAt) && (p[k] = e),
        ),
    (batch, res) => {
        let dirty = false;

        for (const [k, sent] of Object.entries(batch)) {
            const ack = res?.drafts?.[k];

            if (
                ack &&
                Number.isSafeInteger(ack.updatedAt) &&
                draftMeta.times[k] === sent.updatedAt &&
                !draftQueue.pending()[k]
            ) {
                draftMeta.times[k] = ack.updatedAt;
                dirty = true;
            }
        }

        void (dirty && saveDraftMeta());
    },
);

const viewedQueue = createQueue(
    150,
    async (user, b, opts) => {
        const out = {};

        for (const [conversationId, marks] of Object.entries(b)) {
            out[conversationId] = await io.api(
                "ui-state/diff-viewed",
                { user, conversationId, marks },
                opts,
            );
        }

        return out;
    },
    (p, b) => {
        for (const [id, marks] of Object.entries(b)) {
            const dst = (p[id] ??= {});

            for (const [path, m] of Object.entries(marks)) {
                if (!dst[path] || dst[path].updatedAt < m.updatedAt) {
                    dst[path] = m;
                }
            }
        }
    },
    (batch, res) => {
        const viewedTimes = getViewedTimes();
        let dirty = false;

        for (const [id, marks] of Object.entries(batch)) {
            const applied = res?.[id]?.marks;
            const pendingConv = viewedQueue.pending()[id];

            for (const [path, sent] of Object.entries(marks)) {
                const ack = applied?.[path];

                if (
                    ack &&
                    Number.isSafeInteger(ack.updatedAt) &&
                    viewedTimes[id]?.[path] === sent.updatedAt &&
                    !pendingConv?.[path]
                ) {
                    viewedTimes[id][path] = ack.updatedAt;
                    dirty = true;
                }
            }
        }

        void (dirty && saveDiffMeta());
    },
);

const validRemoteDraft = (k, e) =>
    !RESERVED.has(k) &&
    DRAFT_KEY.test(k) &&
    typeof e?.text === "string" &&
    Number.isSafeInteger(e.updatedAt) &&
    e.updatedAt >= 0;

function applyOneDraft(key, entry, fromHello) {
    if (!validRemoteDraft(key, entry)) {
        return false;
    }

    const localAt = draftMeta.times[key] ?? 0;
    const localRaw = readDraft(key);
    const localSync = expandForSync(key, localRaw);
    const curVal = localAt > 0 || localRaw !== "" ? (localSync ?? localRaw) : undefined;
    const pending = draftQueue.pending();

    if (lwwWins(entry.text, entry.updatedAt, curVal, localAt)) {
        draftMeta.times[key] = entry.updatedAt;
        void (pending[key]?.updatedAt <= entry.updatedAt && delete pending[key]);
        setItem(PASTE_P + key, "");
        setItem(DRAFT_P + key, entry.text);
        listeners.drafts.forEach((fn) => fn(key));

        return true;
    }

    if (
        fromHello &&
        localSync !== null &&
        validDraft(key, localSync) &&
        lwwWins(localSync, localAt, entry.text, entry.updatedAt)
    ) {
        pending[key] = { text: localSync, updatedAt: localAt };
    }

    return false;
}

function applyRemoteDrafts(remote, fromHello) {
    let dirty = Object.entries(remote).reduce(
        (d, [k, e]) => applyOneDraft(k, e, fromHello) || d,
        false,
    );

    if (fromHello) {
        const local = safe(() => Object.keys(localStorage), [])
            .filter((k) => k.startsWith(DRAFT_P))
            .map((k) => k.slice(DRAFT_P.length));

        for (const key of new Set([...Object.keys(draftMeta.times), ...local])) {
            const raw = readDraft(key);
            const at = draftMeta.times[key] ?? 0;
            const text = expandForSync(key, raw);
            const canUpload = at > 0 || (!draftMeta.synced && raw !== "");

            if (
                !Object.hasOwn(remote, key) &&
                canUpload &&
                text !== null &&
                validDraft(key, text)
            ) {
                draftMeta.times[key] = at > 0 ? at : Date.now();
                draftQueue.pending()[key] = { text, updatedAt: draftMeta.times[key] };
                dirty = true;
            }
        }
    }

    void (dirty && saveDraftMeta());
}

const validMark = (path, mark) =>
    okPath(path) &&
    typeof mark?.print === "string" &&
    mark.print.length <= 256 &&
    Number.isSafeInteger(mark.updatedAt) &&
    mark.updatedAt >= 0;

function mergeOneMark(id, path, mark, state, fromHello) {
    if (!validMark(path, mark)) {
        return false;
    }

    const localAt = state.times[path] ?? 0;
    const localPrint = Object.hasOwn(state.current, path) ? state.current[path] : "";
    const curVal = localAt > 0 || localPrint !== "" ? localPrint : undefined;

    if (lwwWins(mark.print, mark.updatedAt, curVal, localAt)) {
        state.times[path] = mark.updatedAt;
        state.changed = true;
        void (
            state.pending[id]?.[path]?.updatedAt <= mark.updatedAt && delete state.pending[id][path]
        );

        if (mark.print) {
            state.next[path] = mark.print;
        } else {
            delete state.next[path];
        }

        return true;
    }

    if (fromHello && lwwWins(localPrint, localAt, mark.print, mark.updatedAt)) {
        (state.pending[id] ??= {})[path] = { print: localPrint, updatedAt: localAt };
    }

    return false;
}

function mergeConvMarks(id, marks, fromHello) {
    const current = readDiffViewed(id);
    const state = {
        current,
        next: { ...current },
        times: (getViewedTimes()[id] ??= {}),
        pending: viewedQueue.pending(),
        changed: false,
    };
    let metaDirty = false;

    for (const [path, mark] of Object.entries(marks ?? {})) {
        metaDirty = mergeOneMark(id, path, mark, state, fromHello) || metaDirty;
    }

    if (state.changed) {
        viewedCache.set(id, state.next);
        setItem(VIEWED_P + id, Object.keys(state.next).length ? JSON.stringify(state.next) : "");
        listeners.viewed.forEach((fn) => fn(id));
    }

    return metaDirty;
}

function collectConvViewed(id, remoteConv, pending) {
    const active = readDiffViewed(id);
    const times = (getViewedTimes()[id] ??= {});
    let dirty = false;

    for (const path of new Set([...Object.keys(times), ...Object.keys(active)])) {
        if (!okPath(path) || Object.hasOwn(remoteConv, path)) {
            continue;
        }

        const at = times[path] ?? 0;
        const print = Object.hasOwn(active, path) ? active[path] : "";

        if (at > 0 || (!draftMeta.synced && print !== "")) {
            times[path] = at > 0 ? at : Date.now();
            (pending[id] ??= {})[path] = { print, updatedAt: times[path] };
            dirty = true;
        }
    }

    return dirty;
}

function collectLocalViewed(remote) {
    const pending = viewedQueue.pending();
    const convs = new Set([
        ...Object.keys(getViewedTimes()),
        ...safe(() => Object.keys(localStorage), [])
            .filter((k) => k.startsWith(VIEWED_P))
            .map((k) => k.slice(VIEWED_P.length)),
    ]);
    let dirty = false;

    for (const id of convs) {
        if (CONV_KEY.test(id)) {
            dirty = collectConvViewed(id, remote[id] ?? {}, pending) || dirty;
        }
    }

    return dirty;
}

function applyRemoteViewed(remote, fromHello) {
    let dirty = false;

    for (const [id, marks] of Object.entries(remote)) {
        if (CONV_KEY.test(id) && marks && typeof marks === "object") {
            dirty = mergeConvMarks(id, marks, fromHello) || dirty;
        }
    }

    if (fromHello) {
        dirty = collectLocalViewed(remote) || dirty;
    }

    void (dirty && saveDiffMeta());
}

async function hydrate(target, seq) {
    try {
        const data = await io.api("ui-state", undefined, { signal: AbortSignal.timeout(20_000) });

        if (seq !== hydrateSeq || syncUser !== target) {
            return false;
        }

        applyRemoteDrafts(data?.drafts ?? {}, true);
        applyRemoteViewed(data?.diffViewed ?? {}, true);

        if (!draftMeta.synced) {
            draftMeta.synced = true;
            saveDraftMeta();
        }

        uiState.flush(false);

        return true;
    } catch {
        // Retry on next hello; local warm cache stays active offline.
        return false;
    }
}

export const drafts = {
    get: (id) => readDraft(String(id ?? "home")),
    set: (id, text) => {
        const [key, value] = [String(id ?? "home"), typeof text === "string" ? text : ""];

        if (value === readDraft(key)) {
            return;
        }

        setItem(DRAFT_P + key, value);
        const at = Math.max(Date.now(), (draftMeta.times[key] ?? 0) + 1);

        draftMeta.times[key] = at;
        saveDraftMeta();
        const syncText = expandForSync(key, value);

        if (syncText === null || !validDraft(key, syncText)) {
            delete draftQueue.pending()[key];

            return;
        }

        draftQueue.put(key, { text: syncText, updatedAt: at }, syncText === "");
    },
    onChange: (fn) => sub(listeners.drafts, fn),
};

export function readDiffViewed(id) {
    const key = String(id ?? "");

    if (!key) {
        return {};
    }

    if (!viewedCache.has(key)) {
        const raw = safe(() =>
            io.readPreference
                ? io.readPreference(VIEWED_P + key)
                : localStorage.getItem(VIEWED_P + key),
        );

        viewedCache.set(key, sanitizeViewed(safe(() => (raw ? JSON.parse(raw) : {}), {})));
    }

    return { ...viewedCache.get(key) };
}

export function setDiffViewed(id, path, print) {
    const key = String(id ?? "");

    if (!key || !okPath(path)) {
        return readDiffViewed(key);
    }

    const next = readDiffViewed(key);
    const prevPrint = Object.hasOwn(next, path) ? next[path] : "";
    const nextPrint =
        typeof print === "string" && print.length > 0 && print.length <= 256 ? print : "";

    if (nextPrint) {
        next[path] = nextPrint;
    } else {
        delete next[path];
    }

    viewedCache.set(key, next);
    setItem(VIEWED_P + key, Object.keys(next).length ? JSON.stringify(next) : "");

    if (nextPrint !== prevPrint) {
        const times = (getViewedTimes()[key] ??= {});
        const at = Math.max(Date.now(), (times[path] ?? 0) + 1);

        times[path] = at;
        saveDiffMeta();

        if (CONV_KEY.test(key)) {
            const pendingConv = viewedQueue.pending()[key];

            viewedQueue.put(
                key,
                { ...pendingConv, [path]: { print: nextPrint, updatedAt: at } },
                false,
            );
        }
    }

    return { ...next };
}

export function writeDiffViewed(id, viewed) {
    const key = String(id ?? "");

    if (!key) {
        return;
    }

    const prev = readDiffViewed(key);
    const clean = sanitizeViewed(viewed);
    const times = (getViewedTimes()[key] ??= {});
    const delta = {};

    for (const path of new Set([...Object.keys(prev), ...Object.keys(clean)])) {
        const nextPrint = Object.hasOwn(clean, path) ? clean[path] : "";
        const prevPrint = Object.hasOwn(prev, path) ? prev[path] : "";

        if (nextPrint !== prevPrint) {
            const at = Math.max(Date.now(), (times[path] ?? 0) + 1);

            times[path] = at;
            delta[path] = { print: nextPrint, updatedAt: at };
        }
    }

    viewedCache.set(key, clean);
    setItem(VIEWED_P + key, Object.keys(clean).length ? JSON.stringify(clean) : "");

    if (Object.keys(delta).length > 0) {
        saveDiffMeta();

        if (CONV_KEY.test(key)) {
            viewedQueue.put(key, { ...viewedQueue.pending()[key], ...delta }, false);
        }
    }
}

export const onDiffViewedChange = (fn) => sub(listeners.viewed, fn);

function clearLocalCaches() {
    viewedCache.clear();
    draftMeta = { user: null, synced: false, times: {} };
    diffMeta = {};
    legacyDiffFallback = false;
    safe(() => {
        localStorage.removeItem(DRAFT_META_KEY);
        localStorage.removeItem(DIFF_META_KEY);
        localStorage.removeItem(LEGACY_META_KEY);
        Object.keys(localStorage).forEach((k) => {
            if (k.startsWith(DRAFT_P) || k.startsWith(PASTE_P) || k.startsWith(VIEWED_P)) {
                localStorage.removeItem(k);
            }
        });
    });
}

function adoptIdentity(user) {
    const nextId = typeof user?.id === "string" ? user.id : null;
    const eligible = canSyncUser(user);
    const switched =
        nextId === null ||
        (draftMeta.user !== null && draftMeta.user !== nextId) ||
        (syncUser !== null && syncUser !== nextId);

    if (switched || (!eligible && draftMeta.user === null)) {
        hydrateSeq++;
        syncUser = null;
        draftQueue.clear();
        viewedQueue.clear();
        clearLocalCaches();
    }

    if (nextId !== null && draftMeta.user !== nextId) {
        draftMeta.user = nextId;
        saveDraftMeta();
    }

    if (eligible) {
        syncUser = nextId;
    } else {
        syncUser = null;
        draftQueue.clear();
        viewedQueue.clear();
    }
}

export const uiState = {
    configure: (next) => (io = { ...io, ...next }),
    identify: adoptIdentity,
    /** Fetch what the server has: resolves to whether it came. */
    hello: (user) => {
        adoptIdentity(user);

        if (syncUser && io.api) {
            const seq = ++hydrateSeq;

            return hydrate(syncUser, seq);
        }

        return undefined;
    },
    receive: (d) => {
        if (!syncUser || !d || typeof d !== "object") {
            return;
        }

        void (d.drafts && typeof d.drafts === "object" && applyRemoteDrafts(d.drafts, false));
        void (
            d.diffViewed &&
            typeof d.diffViewed === "object" &&
            applyRemoteViewed(d.diffViewed, false)
        );
    },
    reset: (clear = false) => {
        hydrateSeq++;
        syncUser = null;
        draftQueue.clear();
        viewedQueue.clear();
        void (clear ? clearLocalCaches() : viewedCache.clear());
    },
    flush: (keepalive = false) => {
        void draftQueue.flush(keepalive);
        void viewedQueue.flush(keepalive);
    },
};

if (typeof document !== "undefined") {
    document.addEventListener(
        "visibilitychange",
        () => document.visibilityState === "hidden" && uiState.flush(true),
    );
}

if (typeof addEventListener === "function") {
    addEventListener("pagehide", () => uiState.flush(true));
    addEventListener("storage", (event) => {
        const key = event.key;

        if (!key || !draftMeta.user) {
            return;
        }

        if (key.startsWith(DRAFT_P)) {
            listeners.drafts.forEach((fn) => fn(key.slice(DRAFT_P.length)));
        } else if (key.startsWith(VIEWED_P)) {
            const id = key.slice(VIEWED_P.length);

            viewedCache.delete(id);
            listeners.viewed.forEach((fn) => fn(id));
        }
    });
}
