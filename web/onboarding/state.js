// First-run setup state and server API actions (`docs/maintaining/onboarding.md`).
import { api, closeSettings, dismiss, notify, store } from "../sessions/stream/store.js";
import { mainBot } from "../extensions/nadi.js";
import { isOmMoveError } from "./placement-errors.js";

export const ONBOARDING_STEPS = [
    { id: "model", label: "Model", title: "Connect a model", required: true },
    { id: "where", label: "Workspace", title: "Where bots work", required: false },
    { id: "browser", label: "Browser", title: "Browser", required: false },
    { id: "memory", label: "Memory", title: "Memory", required: false },
    { id: "om", label: "Om", title: "Set up Om", required: true },
    { id: "phone", label: "Phone", title: "Phone", required: false },
];

const PLACEMENT_KEY = "nadi.onboarding.placement";

function readSavedPlacement() {
    try {
        const saved = sessionStorage.getItem(PLACEMENT_KEY);

        return saved === "host" || saved === "docker" ? saved : null;
    } catch {
        return null;
    }
}

export function emptyOnboarding() {
    return {
        supported: false,
        loaded: false,
        open: false,
        doneScreen: false,
        show: false,
        showReminder: false,
        state: null,
        omSessionId: null,
        omModel: null,
        omPlacement: null,
        workPlacement: null,
    };
}

/** Only the unrestricted owner can use first-run setup; never guests or session-scoped invites. */
export function isUnrestrictedOwner(me = store.state.me) {
    return me?.role === "owner" && !Array.isArray(me?.sessions);
}

/** Whether Settings should show "Start setup again" for this owner and server. */
export function onboardingAvailable(state = store.state) {
    return (
        isUnrestrictedOwner(state.me) &&
        state.onboarding?.supported === true &&
        state.onboarding?.omSessionId !== null
    );
}

const historySources = "external-history/sources";

async function registerHistory(candidate) {
    try {
        return (await api(historySources, { ...candidate, enabled: true })).source;
    } catch (error) {
        if (error.status !== 409) {
            throw error;
        }

        // Retry only the same corpus, never an unrelated source that owns the ID.
        const { sources } = await api(historySources);
        const expected = { mode: "live", ...candidate };
        const keys = ["id", "path", "harness", "mode", "snapshotDir", "snapshotLabel"];

        return sources.find((s) => s.enabled && keys.every((k) => s[k] === expected[k]));
    }
}

export async function connectHistory(candidates) {
    const selected = candidates.filter(
        (c) => c.status === "ready" && !c.alreadyConfigured && c.checked,
    );

    if (!selected.length) {
        return false;
    }

    const botId = mainBot()?.bot.id;

    if (!botId) {
        throw new Error("Om isn't available. Retry or uncheck prior chats.");
    }

    if (!(await api(historySources)).extensionEnabled) {
        await api("extensions/nadi-external-history.ts", { enabled: true });
    }

    const additions = [];

    for (const candidate of selected) {
        const source = await registerHistory(candidate);

        if (source) {
            additions.push({ sourceId: source.id, pathDigest: source.pathDigest });
        } else {
            notify("error", candidate.label + ": source ID in use. Check Settings.");
        }
    }

    if (!additions.length) {
        return false;
    }

    const url = `external-history/bots/${encodeURIComponent(botId)}/grants`;
    const { grants } = await api(url);
    const { sources, extensionEnabled } = await api(historySources);
    const valid = grants.filter((g) =>
        sources.some((s) => s.id === g.sourceId && s.pathDigest === g.pathDigest),
    );
    const merged = new Map([...valid, ...additions].map((g) => [g.sourceId, g]));
    const saved = await api(url, { grants: [...merged.values()] }, { method: "PUT" });

    return (
        extensionEnabled &&
        additions.some((g) =>
            saved.grants.some((s) => s.sourceId === g.sourceId && s.pathDigest === g.pathDigest),
        )
    );
}

export async function connectSkillFolders(candidates) {
    const picked = candidates.filter((c) => !c.builtin && !c.alreadyConfigured && c.checked);

    if (!picked.length) {
        return false;
    }

    const current = await api("skill-folders");
    const existing = (current?.folders ?? []).map((each) => each.path);
    const next = [...new Set([...existing, ...picked.map((c) => c.path)])].slice(
        0,
        current?.limits?.max ?? 16,
    );

    if (next.length === existing.length) {
        return false;
    }

    await api("skill-folders", { revision: current.revision, folders: next }, { method: "PUT" });

    return true;
}

export function stepById(id) {
    return ONBOARDING_STEPS.find((step) => step.id === id) ?? ONBOARDING_STEPS[0];
}

export function stepIndex(id) {
    const idx = ONBOARDING_STEPS.findIndex((step) => step.id === id);

    return idx < 0 ? 0 : idx;
}

/** Normalize `where.omPlacement` with a safe read-only fallback if a server omits it. */
export function normalizeOmPlacement(where) {
    const raw = where?.omPlacement;

    if (raw && typeof raw === "object") {
        return {
            current: raw.current ?? null,
            changeable: Boolean(raw.changeable),
            pending: raw.pending ?? null,
            reason: typeof raw.reason === "string" ? raw.reason : "",
        };
    }

    return {
        current: where?.om ?? null,
        changeable: false,
        pending: null,
        reason: "Om stays where it is for now.",
    };
}

export function placementLabel(placement) {
    if (placement === "docker") {
        return "Docker";
    }

    if (placement === "host") {
        return "Host";
    }

    return "not set";
}

export function formatSkipReason(item) {
    if (item.reason === "name") {
        return `${item.name} (name already exists)`;
    }

    if (item.reason === "file") {
        return `${item.name} (starter file already exists)`;
    }

    if (item.reason === "dependency") {
        const deps =
            Array.isArray(item.workers) && item.workers.length > 0
                ? item.workers.join(", ")
                : "workers";

        return `${item.name} (waiting on ${deps})`;
    }

    return `${item.name} (skipped)`;
}

/** Pack IDs that start pre-checked on a fresh setup when not already installed. */
export function defaultSelectedPacks(packs, { isNew }) {
    if (!isNew || !Array.isArray(packs)) {
        return new Set();
    }

    return new Set(
        packs
            .filter(
                (pack) =>
                    pack?.defaultSelected === true &&
                    Array.isArray(pack.bots) &&
                    pack.bots.length > 0 &&
                    !pack.bots.every((bot) => bot.nameExists || bot.fileExists),
            )
            .map((pack) => pack.id),
    );
}

const READ_ONLY_STARTERS = new Set(["reviewer", "scout"]);

export function isReadOnlyStarter(bot) {
    return READ_ONLY_STARTERS.has(String(bot?.name ?? "").toLowerCase());
}

export function uniqueBrowserBots(packList) {
    return [
        ...new Set(
            packList
                .flatMap((pack) => pack.bots)
                .filter((bot) => bot.requiresBrowser)
                .map((bot) => bot.name),
        ),
    ];
}

function isValidPayload(data) {
    return Boolean(
        data &&
        typeof data === "object" &&
        typeof data.show === "boolean" &&
        typeof data.showReminder === "boolean",
    );
}

function patchOnboarding(patch) {
    store.set((state) => ({
        onboarding: {
            ...state.onboarding,
            ...(typeof patch === "function" ? patch(state.onboarding) : patch),
        },
    }));
}

let placementSeq = 0;

function writeSavedPlacement(value) {
    try {
        if (value) {
            sessionStorage.setItem(PLACEMENT_KEY, value);
        } else {
            sessionStorage.removeItem(PLACEMENT_KEY);
        }
    } catch {
        // Storage blocked: keep choice in tab state only.
    }
}

export function setWorkPlacement(value) {
    const next = value === "host" || value === "docker" ? value : null;

    writeSavedPlacement(next);
    patchOnboarding({ workPlacement: next });
}

export function setOnboardingOmPlacement(omPlacement) {
    placementSeq += 1;
    patchOnboarding({ omPlacement: omPlacement ? normalizeOmPlacement({ omPlacement }) : null });
}

export function dismissOmMoveErrors() {
    for (const { id, level, message } of store.state.notices) {
        if (level === "error" && isOmMoveError(message)) {
            dismiss(id);
        }
    }
}

export async function saveOmPlacement(placement) {
    const seq = ++placementSeq;
    const updated = normalizeOmPlacement({
        omPlacement: await api("onboarding/om-placement", { placement }),
    });

    if (seq === placementSeq) {
        patchOnboarding({ omPlacement: updated });

        if (!updated.pending) {
            dismissOmMoveErrors();
        }
    }

    if (!updated.pending && updated.changeable) {
        setWorkPlacement(null);
    }

    return updated;
}

function syncedOmPlacement(data, prev, placementVersion) {
    if (placementVersion !== placementSeq) {
        return prev.omPlacement;
    }

    return data.omPlacement ? normalizeOmPlacement({ omPlacement: data.omPlacement }) : null;
}

function applyView(data, extra = {}, placementVersion = null) {
    patchOnboarding((prev) => ({
        supported: true,
        loaded: true,
        show: Boolean(data.show),
        showReminder: Boolean(data.showReminder),
        state: data.state ?? null,
        omSessionId: data.omSessionId ?? null,
        omModel: Object.hasOwn(data, "omModel") ? (data.omModel ?? null) : prev.omModel,
        ...(placementVersion !== null
            ? { omPlacement: syncedOmPlacement(data, prev, placementVersion) }
            : {}),
        workPlacement: prev.workPlacement ?? readSavedPlacement(),
        ...extra,
    }));
}

let syncSeq = 0;

/**
 * Read `GET /api/onboarding`. When `autoOpen` is true and `show` is true, opens the wizard automatically.
 * Guests, session-scoped users, and older servers without `/api/onboarding` see nothing.
 */
export async function syncOnboarding({ autoOpen = false, throwOnError = false } = {}) {
    if (!isUnrestrictedOwner()) {
        patchOnboarding(emptyOnboarding());

        return null;
    }

    const seq = ++syncSeq;
    const pSeq = placementSeq;

    try {
        const data = await api("onboarding");

        if (seq !== syncSeq || !isUnrestrictedOwner()) {
            return null;
        }

        if (!isValidPayload(data)) {
            patchOnboarding({ ...emptyOnboarding(), loaded: true });

            return null;
        }

        applyView(data, autoOpen && data.show ? { open: true, doneScreen: false } : {}, pSeq);

        return data;
    } catch (error) {
        if (seq !== syncSeq) {
            return null;
        }

        if (error?.status === 404 || error?.status === 403) {
            patchOnboarding({ ...emptyOnboarding(), loaded: true });

            return null;
        }

        patchOnboarding({ loaded: true });

        if (throwOnError) {
            throw error;
        }

        return null;
    }
}

/** Claim a fresh setup run (`show: true, state: null`) before any sign-in or change. */
export async function startOnboarding() {
    try {
        const data = await api("onboarding/start", {});

        applyView(data);

        return data;
    } catch (error) {
        if (error?.status === 409) {
            const fresh = await syncOnboarding({ autoOpen: false });

            if (fresh?.state && !fresh.state.finished) {
                return fresh;
            }

            patchOnboarding({ open: false, doneScreen: false });

            return null;
        }

        throw error;
    }
}

/** Move `back`, `continue`, or `skip` on the current step; rereads state on `409`. */
export async function advanceOnboarding(step, action) {
    try {
        const data = await api("onboarding", {
            step,
            action,
            useDefault: step === "model" && action === "continue",
        });
        const finished = data.state?.finished === true;

        if (finished) {
            writeSavedPlacement(null);
        }

        applyView(data, finished ? { open: true, doneScreen: true } : { doneScreen: false });

        return data;
    } catch (error) {
        if (error?.status === 409) {
            await syncOnboarding({ autoOpen: false }).catch(() => {});
        }

        throw error;
    }
}

/** Pause setup via `POST /api/onboarding/finish-later` and close the wizard. */
export async function finishOnboardingLater() {
    const current = store.state.onboarding?.state;

    if (!current || current.finished) {
        patchOnboarding({ open: false, doneScreen: false });

        return null;
    }

    try {
        const data = await api("onboarding/finish-later", {});

        applyView(data, { open: false, doneScreen: false });

        return data;
    } catch (error) {
        if (error?.status === 409) {
            const fresh = await syncOnboarding({ autoOpen: false }).catch(() => null);

            if (!fresh?.state || fresh.state.finished) {
                patchOnboarding({ open: false, doneScreen: false });

                return null;
            }
        }

        throw error;
    }
}

/** Clicking the "Finish setup" reminder card rereads `GET /api/onboarding` and opens the saved step. */
export async function openOnboardingFromReminder() {
    const data = await syncOnboarding({ autoOpen: false, throwOnError: true });

    if (data?.state && !data.state.finished) {
        store.set((state) => ({
            sheet: null,
            settings: null,
            drawer: false,
            launcher: false,
            onboarding: {
                ...state.onboarding,
                open: true,
                doneScreen: false,
            },
        }));
    }

    return data;
}

/** Dismiss the "Finish setup" reminder card without clearing progress. */
export async function dismissOnboardingReminder() {
    try {
        const data = await api("onboarding/dismiss-reminder", {});

        applyView(data);

        return data;
    } catch (error) {
        if (error?.status === 409) {
            await syncOnboarding({ autoOpen: false }).catch(() => {});

            return null;
        }

        throw error;
    }
}

let restartingSetup = false;

/** Settings → "Start setup again": clears progress and opens step 1 manually. */
export async function restartOnboardingFromSettings() {
    if (restartingSetup) {
        return null;
    }

    restartingSetup = true;

    try {
        const data = await api("onboarding/restart", {});

        setWorkPlacement(null);

        closeSettings();
        store.set((state) => ({
            sheet: null,
            drawer: false,
            launcher: false,
            onboarding: {
                ...state.onboarding,
                supported: true,
                loaded: true,
                open: true,
                doneScreen: false,
                show: Boolean(data.show),
                showReminder: Boolean(data.showReminder),
                state: data.state ?? null,
                omSessionId: data.omSessionId ?? null,
            },
        }));

        // Refresh `omModel` from GET /api/onboarding (writes omit `omModel`).
        void syncOnboarding({ autoOpen: false });

        return data;
    } finally {
        restartingSetup = false;
    }
}

export function closeOnboardingDone() {
    setWorkPlacement(null);
    patchOnboarding({ open: false, doneScreen: false });
}

let initialized = false;
let checkedKey = null;

/** Watch `store` for unrestricted owner sign-in and server restarts to trigger initial onboarding check. */
export function initOnboarding() {
    if (initialized) {
        return;
    }

    initialized = true;

    const check = (state) => {
        if (!isUnrestrictedOwner(state.me)) {
            checkedKey = null;

            if (
                state.onboarding?.supported ||
                state.onboarding?.open ||
                state.onboarding?.showReminder
            ) {
                patchOnboarding(emptyOnboarding());
            }

            return;
        }

        const key = `${state.me.id}:${state.server?.build ?? ""}`;

        if (key !== checkedKey) {
            checkedKey = key;
            void syncOnboarding({ autoOpen: true });
        }
    };

    store.subscribe(check);
    check(store.state);
}
