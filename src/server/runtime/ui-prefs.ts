import { HttpError } from "./errors.ts";

/** Owner workflow UI preferences persisted in config.json and synced across the owner's devices via `hello`. */
export interface UiPrefs {
    omOpensDraft?: boolean;
    botRecentCount?: 2 | 3 | 5 | 8;
    botDelegations?: boolean;
    showThinking?: boolean;
    speed?: boolean;
    inlineFiles?: boolean;
    group?: "recent" | "priority" | "folder";
    folderHidden?: boolean;
    specialAnimations?: boolean;
    botLaunch?: "off" | "quick" | "expressive";
}

const UI_PREF_RECENT_COUNTS = new Set([2, 3, 5, 8]);
const UI_PREF_GROUPS = new Set(["recent", "priority", "folder"]);
const UI_PREF_BOT_LAUNCHES = new Set(["off", "quick", "expressive"]);
const UI_PREF_BOOL_KEYS = new Set([
    "omOpensDraft",
    "botDelegations",
    "showThinking",
    "speed",
    "inlineFiles",
    "folderHidden",
    "specialAnimations",
]);

function validateUiPrefEntry(key: string, value: unknown): boolean {
    if (UI_PREF_BOOL_KEYS.has(key)) {
        return typeof value === "boolean";
    }

    if (key === "botRecentCount") {
        return typeof value === "number" && UI_PREF_RECENT_COUNTS.has(value);
    }

    if (key === "group") {
        return typeof value === "string" && UI_PREF_GROUPS.has(value);
    }

    if (key === "botLaunch") {
        return typeof value === "string" && UI_PREF_BOT_LAUNCHES.has(value);
    }

    return false;
}

/** Strict validation for HTTP `POST /api/settings` `{ uiPrefs }` patches. */
export function parseUiPrefsPatch(raw: unknown): UiPrefs {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        throw new HttpError(400, "uiPrefs must be an object.");
    }

    const entries = Object.entries(raw as Record<string, unknown>);

    if (entries.length === 0) {
        throw new HttpError(400, "uiPrefs must include at least one preference.");
    }

    const parsed: Record<string, unknown> = {};

    for (const [key, value] of entries) {
        if (!validateUiPrefEntry(key, value)) {
            throw new HttpError(400, `Invalid uiPrefs entry: ${key}.`);
        }

        parsed[key] = value;
    }

    return parsed as UiPrefs;
}

/** Tolerant sanitizer when reading `uiPrefs` from disk so unknown or corrupt keys never break startup. */
export function sanitizeUiPrefs(raw: unknown): UiPrefs | undefined {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        return undefined;
    }

    const cleaned: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (validateUiPrefEntry(key, value)) {
            cleaned[key] = value;
        }
    }

    return Object.keys(cleaned).length > 0 ? (cleaned as UiPrefs) : undefined;
}
