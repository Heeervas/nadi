// Settings, as pi-web-desktop has them: a large dialog over the app, its pages in groups down the left and the
// page chosen beside them, under a head that says where you are (Settings / Models / Providers). Each page is the
// sheet it stands for, drawn in place (`SheetEmbed`): what it opens (a sign-in, a picker) comes over Settings. On a
// phone it fills the screen: the list first, then a page, with back to the list.
import { useEffect, useRef, useState } from "preact/hooks";
import { useBack } from "../back.js";
import { triggersOn } from "../../sessions/composer/commands.js";
import {
    ExtensionSettingsPage,
    extensionMenuItems,
    extensionSettingsPages,
    safeMode,
} from "../../extensions/extension-ui.js";
import { CamofoxSettings } from "../../extensions/settings/camofox.js";
import { InfoTip, SubSheet, tabPanelId, Tabs } from "../controls.js";
import { sheetBody } from "../../extensions/sheets.js";
import {
    api,
    attempt,
    closeSettings,
    collab,
    guardSettingsLeave,
    openSettings,
    restartServer,
    store,
} from "../../sessions/stream/store.js";
import {
    Boundary,
    BOTTOM_SHEETS,
    html,
    Icon,
    Loader,
    scrimPress,
    SheetEmbed,
    SheetInfo,
    useMatches,
} from "../ui.js";
import { activeForm, SaveBar, useSettingsDialogFocus, useSettingsDraft } from "./settings-form.js";
import { ServerUpdates } from "./server-updates.js";
import { botPages } from "./settings-bots-page.js";
import { ComputerPage } from "../../computer/computer.js";
import { MemorySettingsPage, settingsMemoryAvailable } from "../../sessions/context/memory.js";
import { defaultsKept } from "../../models/model.js";
import { onboardingAvailable, restartOnboardingFromSettings } from "../../onboarding/onboarding.js";
import { isUnrestrictedOwner, syncOnboarding } from "../../onboarding/state.js";
import { ImagesPage, TaskModelsPage, VoicePage } from "./settings-model-pages.js";
import {
    ChatsSidebarPage,
    DefaultModelPage,
    ExperimentalPage,
    MemoryEngine,
} from "./settings-pages.js";
import { Row } from "./settings-rows.js";

const EXTENSIONS_GROUP = "From extensions";

/** The extension pages Settings places itself, by id: the group they belong to, and the name they go by there. */
const EXTENSION_PLACES = {
    "ext:nadi-skill-organize:skills": { group: "Tools & skills" },
    "ext:nadi-tools-ui:tools": { group: "Tools & skills" },
    "ext:antigravity:antigravity": { group: "Tools & skills" },
    "ext:secrets:secrets": { group: "Tools & skills" },
    "ext:nadi-external-history:history": { group: "Memory & data" },
    "ext:session-cleanup:session-cleanup": { group: "Memory & data", label: "Cleanup & retention" },
};

/**
 * The group an extension names (lower case) when it is not one Settings has now: what Settings called its groups
 * before, and what the built-in extensions said.
 */
const GROUP_ALIASES = {
    general: "You",
    connections: "Tools & skills",
    tools: "Tools & skills",
    skills: "Tools & skills",
    data: "Memory & data",
    memory: "Memory & data",
    history: "Memory & data",
    server: "System",
    people: "People & automation",
    automation: "People & automation",
    bots: "Bots & permissions",
    permissions: "Bots & permissions",
};

/** The pages in the order of the tree: a page not named here follows the ones that are, in the order it came. */
const PAGE_ORDER = [
    "hooks",
    "people",
    "invite",
    "extensions",
    "ext:nadi-skill-organize:skills",
    "ext:nadi-tools-ui:tools",
    "mcp",
    "browser",
    "ext:antigravity:antigravity",
    "ext:secrets:secrets",
    "memory",
    "ext:nadi-external-history:history",
    "ext:session-cleanup:session-cleanup",
];

/** The built-in menu rows Settings does not repeat: another page of Settings has them, or (Evals) it is its own page. */
const MENU_ROWS_LEFT_OUT = new Set([
    "antigravity:antigravity",
    "session-cleanup:cleanup",
    "nadi-evals:evals",
    "nadi-evals-ui:evals",
]);

/** The extension sheet that Settings shows as a page of its own: MCP servers. */
const MCP_MENU_KEY = "nadi-mcp:mcp-servers";

function memorySettingsEntry() {
    if (!settingsMemoryAvailable()) {
        return false;
    }

    return {
        id: "memory",
        icon: "memory",
        label: "Memory",
        about: "Which engine keeps what Pi learns, and what it keeps.",
        page: MemoryPage,
    };
}

function MemoryPage() {
    return html`<${MemoryEngine} /><${MemorySettingsPage} />`;
}

function peoplePages(owner, me) {
    return [
        triggersOn() &&
            me?.role !== "viewer" && {
                id: "hooks",
                icon: "link",
                label: "Webhooks and watches",
                about: "Incoming webhooks and GitHub watches.",
                sheet: { type: "hooks" },
            },
        collab()
            ? {
                  id: "people",
                  icon: "users",
                  label: "People",
                  about: "Who can use this server, and invites.",
                  sheet: { type: "people" },
              }
            : {
                  id: "invite",
                  icon: "phone",
                  label: "Other devices",
                  about: "Sign in another device of yours.",
                  sheet: { type: "invite" },
              },
    ];
}

function toolPages(owner) {
    return [
        {
            id: "extensions",
            icon: "plug",
            label: "Extensions",
            about: "Modules that add to Pi and to the app.",
            badge: extensionsBadge(),
            sheet: { type: "extensions" },
        },
        owner && {
            id: "browser",
            icon: "globe",
            label: "Browser",
            about: "The browser bots use.",
            page: BrowserPage,
        },
    ];
}

/** The Extensions page's badge: that this tab loads none of their browser parts (safe mode). */
const extensionsBadge = () => (safeMode() ? "off here" : "");

/** The browser's own settings: what Extensions showed under Camofox, as it was. */
function BrowserPage() {
    return html`<${CamofoxSettings} owner=${store.state.me?.role === "owner"} />`;
}

const extensionPageNamed = (id) => extensionSettingsPages().find((each) => each.id === id);

/** The server's page: what the owner does to the server itself. */
function ServerPage() {
    const { server, settings } = store.state;
    const cleanup = extensionPageNamed("ext:session-cleanup:session-cleanup");
    // One restart for one click.
    const [restarting, setRestarting] = useState(false);

    return html`<div class="settings-rows">
        <${ServerUpdates} Row=${Row} focus=${settings.focus} />
        ${
            server?.supervised &&
            html`<${Row}
                title="Restart server"
                about="Apply server code changes; running work resumes."
            >
                <button
                    class="button small"
                    disabled=${restarting}
                    onClick=${() => {
                        setRestarting(true);
                        attempt(restartServer).finally(() => setRestarting(false));
                    }}
                >
                    Restart
                </button>
            <//>`
        }
        ${
            cleanup &&
            html`<${Row}
                title="Database storage"
                about="Purge removed sessions and compact the database on the next restart. It is part of Cleanup & retention."
            >
                <button class="button small" onClick=${() => openSettings(cleanup.id)}>Open</button>
            <//>`
        }
    </div>`;
}

/** Computer, and under it the variables bots set per Host workspace (they were Secrets' Workspace env tab). */
function ComputerSettingsPage() {
    const variables = extensionPageNamed("ext:secrets:secrets");

    return html`<${ComputerPage}>${
        variables &&
        html`<section class="settings-host-variables" aria-labelledby="host-variables">
            <h3 class="label" id="host-variables">Host variables</h3>
            <${ExtensionSettingsPage} ...${variables.props} tab="env" />
        </section>`
    }<//>`;
}

function systemPages(owner) {
    if (!owner) {
        return [];
    }

    return [
        {
            id: "server",
            icon: "monitor",
            label: "Server",
            about: "This Nadi server.",
            page: ServerPage,
        },
        {
            id: "computer",
            icon: "monitor",
            label: "Computer",
            about: "Check or recreate the shared computer, and its host variables.",
            page: ComputerSettingsPage,
        },
        onboardingAvailable() && {
            id: "onboarding-restart",
            icon: "sparkle",
            label: "Start setup again",
            run: () => attempt(restartOnboardingFromSettings),
        },
    ];
}

function modelPages(owner) {
    if (!owner) {
        return [];
    }

    return [
        defaultsKept() && {
            id: "default-model",
            icon: "sparkle",
            label: "Default model",
            about: "What new sessions and bots start with.",
            sheet: { type: "model", id: "default", forDefault: true },
            page: DefaultModelPage,
            props: { sheet: { type: "model", id: "default", forDefault: true } },
        },
        {
            id: "providers",
            icon: "key",
            label: "Providers",
            about: "Provider sign-ins and subagent model allowlist.",
            sheet: { type: "providers" },
        },
        {
            id: "task-models",
            icon: "pencil",
            label: "Task models",
            about: "Models for naming sessions, summarizing long chats and classifying.",
            page: TaskModelsPage,
        },
        {
            id: "images",
            icon: "eye",
            label: "Images",
            about: "How bots get the images they are sent, and the model that makes them.",
            page: ImagesPage,
        },
        {
            id: "transcription",
            icon: "mic",
            label: "Voice",
            about: "Speech to text, and reading replies aloud.",
            page: VoicePage,
        },
    ];
}

/** Pages Settings can open and the nav does not list: the account menu has them. */
function unlistedPages() {
    return [
        {
            id: "shortcuts",
            icon: "keyboard",
            label: "Keyboard shortcuts",
            about: "Every key the app knows.",
            sheet: { type: "shortcuts" },
            group: "You",
        },
    ];
}

/**
 * The pages, in groups: `{ title, pages: [{ id, icon, label, about, sheet | page | run, badge }] }`. A page is a sheet
 * drawn in place, or a component; rows that extensions add run what they do, as the menu's rows did.
 */
function groupsOf() {
    const { me } = store.state;
    const owner = me?.role === "owner";
    const groups = [
        {
            title: "You",
            pages: [
                {
                    id: "appearance",
                    icon: "palette",
                    label: "Appearance",
                    about: "Theme, colors, layout and motion, on this device.",
                    sheet: { type: "appearance" },
                },
                {
                    id: "chats",
                    icon: "chats",
                    label: "Chats & sidebar",
                    about: "How chats and the sidebar behave.",
                    page: ChatsSidebarPage,
                },
                collab() && {
                    id: "notifications",
                    icon: "bell",
                    label: "Notifications",
                    about: "Push alerts for chats, subagents, routines and failures.",
                    sheet: { type: "notifications" },
                },
                {
                    id: "name",
                    icon: "pencil",
                    label: "Profile",
                    about: "Your display name and avatar.",
                    sheet: { type: "name" },
                },
            ],
        },
        { title: "Models", pages: modelPages(owner) },
        {
            title: "Usage",
            pages: [
                {
                    id: "spend",
                    icon: "coin",
                    label: "Spend & budgets",
                    about: owner ? "Usage spend and budget limits." : "What Pi spent for you.",
                    sheet: { type: "spend" },
                },
                isUnrestrictedOwner(me) && {
                    id: "limits",
                    icon: "sliders",
                    label: "Limits",
                    page: LimitsPage,
                },
            ],
        },
        { title: "People & automation", pages: peoplePages(owner, me) },
        { title: "Tools & skills", pages: toolPages(owner) },
        { title: "Memory & data", pages: [memorySettingsEntry()] },
        { title: "Bots & permissions", pages: botPages(me) },
        { title: "System", pages: systemPages(owner) },
        {
            title: "Experimental",
            pages: [
                isUnrestrictedOwner(me) && {
                    id: "experimental",
                    icon: "sliders",
                    label: "Experimental",
                    about: "Settings still being tried. Some repeat the ones on their own page.",
                    page: ExperimentalPage,
                },
            ],
        },
        { title: EXTENSIONS_GROUP, pages: [] },
    ];

    return withExtensionPages(groups)
        .map((group) => ({
            ...group,
            pages: orderedPages(group.pages.filter(Boolean)),
        }))
        .filter((group) => group.pages.length > 0);
}

/** A group's pages: the ones the tree names in its order, then the rest as they came. */
function orderedPages(pages) {
    const rank = (page) => {
        const at = PAGE_ORDER.indexOf(page.id);

        return at === -1 ? PAGE_ORDER.length : at;
    };

    return pages
        .map((page, at) => ({ page, at }))
        .sort((a, b) => rank(a.page) - rank(b.page) || a.at - b.at)
        .map(({ page }) => page);
}

/** An extension's Settings page as Settings shows it: the tabs the page keeps here, and the name it goes by. */
function placedPage(added) {
    const place = EXTENSION_PLACES[added.id];
    const page = place?.label ? { ...added, label: place.label } : added;

    // Secrets' Workspace env tab is on the Computer page now: the page that is left shows its one tab plain.
    if (added.id === "ext:secrets:secrets") {
        const [first] = (added.tabs ?? []).filter((tab) => tab.id !== "env");

        return { ...page, tabs: undefined, info: first?.info };
    }

    return page;
}

/** The group of Settings an extension's page goes to: where Settings places it, else the one it names, else none. */
function groupOfExtensionPage(groups, added) {
    const wanted = (EXTENSION_PLACES[added.id]?.group ?? added.group).trim().toLowerCase();
    const named = GROUP_ALIASES[wanted] ?? wanted;

    return groups.find((group) => group.title.toLowerCase() === named.toLowerCase());
}

/**
 * Put what extensions add in: their menu rows, which run, and their pages, which draw in place, under the group each
 * names or Settings gives it (when Settings has it), else From extensions. The MCP servers sheet is a page; the built-in rows another page repeats, and Evals, are left out.
 */
function withExtensionPages(groups) {
    const fallback = groups.find((group) => group.title === EXTENSIONS_GROUP);
    const tools = groups.find((group) => group.title === "Tools & skills");
    const rows = [];

    for (const each of extensionMenuItems()) {
        const [module, id] = each.key.split(":");

        if (each.key === MCP_MENU_KEY) {
            tools.pages.push({
                id: "mcp",
                icon: "plug",
                label: "MCP servers",
                about: "Outside tool servers bots can use.",
                sheet: { type: "ext", module, sheetId: id },
            });
        } else if (!MENU_ROWS_LEFT_OUT.has(each.key)) {
            rows.push({
                id: `ext:${each.key}`,
                icon: "tiles",
                label: each.label,
                run: () => {
                    closeSettings();
                    each.run();
                },
            });
        }
    }

    fallback.pages = rows;

    for (const added of extensionSettingsPages()) {
        const group = groupOfExtensionPage(groups, added) ?? fallback;

        group.pages.push(placedPage(added));
    }

    return groups;
}

export function Settings() {
    const { settings } = store.state;
    const phone = useMatches(BOTTOM_SHEETS);
    const dialog = useRef(null);
    const body = useRef(null);
    const groups = groupsOf();
    const pages = [
        ...groups.flatMap((group) =>
            group.pages
                .filter((each) => !each.run)
                .map((each) => ({ ...each, group: group.title })),
        ),
        ...unlistedPages(),
    ];
    // Wide, a page always shows (the first, at first); on a phone, the list until one is chosen.
    const current = pages.find((each) => each.id === settings.page) ?? (phone ? null : pages[0]);
    // Leaving a page with unsaved changes asks first (`leave`); every way out of a page goes through it.
    const [asking, setAsking] = useState(null);
    const [leaving, setLeaving] = useState(false);
    const where = useRef(null);
    const asked = useRef(false);

    where.current = { page: settings.page, tab: settings.tab, label: current?.label };

    // True when it took `action` to ask about it: the question's answers run it, or drop it.
    const leave = useRef((action, target) => {
        const here = where.current;
        const form = activeForm();
        const staying = target && target.page === here.page && target.tab === here.tab;

        if (!form?.dirty() || staying) {
            return false;
        }

        setAsking({ action, label: here.label });

        return true;
    }).current;

    const go = (action, target) => {
        if (!leave(action, target)) {
            action();
        }
    };

    const choose = (id) => go(() => store.set({ settings: { page: id } }), { page: id });
    const type = current?.sheet?.type ?? current?.id;
    const Page = current?.page;
    // An extension's page with tabs: the tab is in the route (`settings.tab`), the first one until one is picked.
    const tab = current?.tabs?.find((each) => each.id === settings.tab) ?? current?.tabs?.[0];
    const info = tab?.info ?? current?.info;
    const pickTab = (id) => store.set({ settings: { page: current.id, tab: id } });
    const closeNow = () => store.set({ settings: null });
    const toList = () => store.set({ settings: { page: null } });

    // Back is vetoed while the page has unsaved changes, and asks instead.
    useBack(true, closeSettings, () => !leave(closeNow, null));
    useBack(
        phone && current !== null,
        () => choose(null),
        () => !leave(toList, { page: null }),
    );

    useEffect(() => guardSettingsLeave(leave), [leave]);

    asked.current = asking !== null;

    const stay = () => setAsking(null);

    const answer = async (how) => {
        const { action } = asking;
        const form = activeForm();

        if (how === "discard") {
            form?.discard();
        } else {
            setLeaving(true);

            const saved = await form?.save();

            setLeaving(false);

            if (!saved) {
                // The page shows what failed (the bar, the field).
                setAsking(null);

                return;
            }
        }

        setAsking(null);
        action();
    };

    // Esc closes Settings, unless a sheet it opened is over it (that sheet takes its own Esc).
    useEffect(() => {
        if (isUnrestrictedOwner(store.state.me) && !store.state.onboarding?.loaded) {
            void syncOnboarding({ autoOpen: false });
        }

        const onKey = (event) => {
            if (
                event.key === "Escape" &&
                !event.isComposing &&
                event.keyCode !== 229 &&
                !store.state.sheet &&
                !store.state.launcher &&
                !store.state.onboarding?.open &&
                !asked.current
            ) {
                closeSettings();
            }
        };

        addEventListener("keydown", onKey);

        return () => removeEventListener("keydown", onKey);
    }, []);

    // Keys go to Settings when it opens, and back to what had them when it closes.
    useSettingsDialogFocus(dialog, () => !store.state.sheet);

    // A new page starts at its top.
    useEffect(() => body.current?.scrollTo(0, 0), [current?.id]);

    return html`<div
        class="overlay settings-overlay"
        data-part="scrim"
        data-for="settings"
        onMouseDown=${scrimPress(closeSettings)}
    >
        <section
            class="settings-dialog"
            data-part="settings"
            role="dialog"
            aria-modal="true"
            aria-label="Settings"
            tabindex="-1"
            ref=${dialog}
        >
            <header class="settings-head">
                ${
                    phone &&
                    current &&
                    html`<button
                        class="icon-button"
                        aria-label="Back to Settings"
                        onClick=${() => choose(null)}
                    >
                        <${Icon} name="back" size=${18} />
                    </button>`
                }
                <nav class="settings-crumbs" aria-label="Where you are">
                    <span class="crumb-root">Settings</span>
                    ${
                        current &&
                        html`<span class="crumb-sep" aria-hidden="true">/</span>
                            <span class="crumb-group">${current.group}</span>
                            <span class="crumb-sep" aria-hidden="true">/</span>
                            <span class="crumb-current" aria-current="page">${current.label}</span>`
                    }
                    ${phone && info && html`<${InfoTip} label=${current.label}>${info}<//>`}
                </nav>
                <button
                    class="icon-button"
                    aria-label="Close Settings"
                    title="Close (Esc)"
                    onClick=${closeSettings}
                >
                    <${Icon} name="close" />
                </button>
            </header>
            <div class="settings-split">
                ${
                    (!phone || !current) &&
                    html`<nav class="settings-nav" aria-label="Settings pages">
                        ${groups.map(
                            (group) => html`<div class="settings-nav-section" key=${group.title}>
                                <div class="settings-nav-group">${group.title}</div>
                                ${group.pages.map(
                                    (each) => html`<button
                                        key=${each.id}
                                        type="button"
                                        class="settings-nav-item"
                                        data-page=${each.id}
                                        aria-current=${current?.id === each.id ? "page" : undefined}
                                        onClick=${each.run ? () => go(each.run, null) : () => choose(each.id)}
                                    >
                                        <${Icon} name=${each.icon} path=${each.iconPath} size=${16} />
                                        <span class="settings-nav-label">${each.label}</span>
                                        ${
                                            each.badge &&
                                            html`<span class="settings-nav-badge">${each.badge}</span>`
                                        }
                                        ${
                                            phone &&
                                            html`<${Icon}
                                                name="chevron"
                                                size=${14}
                                                class="settings-nav-chevron"
                                            />`
                                        }
                                    </button>`,
                                )}
                            </div>`,
                        )}
                    </nav>`
                }
                ${
                    current &&
                    html`<div class="settings-body" ref=${body}>
                        <div
                            class="settings-page"
                            key=${current.id}
                            data-page=${current.id}
                            data-tab=${tab?.id}
                        >
                            ${
                                (!phone || current.about) &&
                                html`<div class="settings-page-head">
                                    <div class="settings-page-title">
                                        <h2>${current.label}</h2>
                                        ${
                                            info &&
                                            html`<${InfoTip} label=${current.label}>
                                                ${info}
                                            <//>`
                                        }
                                    </div>
                                    ${current.about && html`<p>${current.about}</p>`}
                                </div>`
                            }
                            ${
                                tab &&
                                html`<div class="settings-page-tabs">
                                    <${Tabs}
                                        label=${current.label}
                                        prefix="settings-tab"
                                        tabs=${current.tabs}
                                        current=${tab.id}
                                        onPick=${pickTab}
                                    />
                                </div>`
                            }
                            <${SheetEmbed.Provider} value=${{ type }}>
                                <${SheetInfo.Provider} value=${{ type, closing: false }}>
                                    <${Boundary} reset=${current.id}>
                                        ${
                                            tab
                                                ? html`<div
                                                      class="settings-tab-panel"
                                                      role="tabpanel"
                                                      id=${tabPanelId("settings-tab")}
                                                      aria-labelledby=${`settings-tab-tab-${tab.id}`}
                                                  >
                                                      <${Page} ...${current.props} tab=${tab.id} />
                                                  </div>`
                                                : Page
                                                  ? html`<${Page} ...${current.props} />`
                                                  : sheetBody(current.sheet)
                                        }
                                    <//>
                                <//>
                            <//>
                        </div>
                    </div>`
                }
            </div>
        </section>
        ${
            asking &&
            html`<${SubSheet}
                title=${`Save changes to ${asking.label}?`}
                sheetClass="settings-leave"
                onClose=${stay}
                footer=${html`<div class="sheet-actions">
                    <button class="button" type="button" disabled=${leaving} onClick=${stay}>
                        Stay
                    </button>
                    <button
                        class="button danger"
                        type="button"
                        disabled=${leaving}
                        onClick=${() => answer("discard")}
                    >
                        Discard
                    </button>
                    <button
                        class="button primary"
                        type="button"
                        disabled=${leaving}
                        onClick=${() => answer("save")}
                    >
                        ${leaving ? "Saving…" : "Save"}
                    </button>
                </div>`}
            >
                <p class="muted">This page has changes that are not saved yet.</p>
            <//>`
        }
    </div>`;
}

const LIMIT_GROUPS = {
    compaction: "Compaction",
    toolOutput: "Tool output",
    tools: "Tools",
    gates: "Gate scripts and webhooks",
    messages: "Messages and instructions",
    content: "What the model reads",
};
const limitNumber = new Intl.NumberFormat();

function limitValueText(limit, value) {
    if (value === 0 && limit.zero) {
        return `0 (${limit.zero})`;
    }

    return `${limitNumber.format(value)} ${limit.unit}`;
}

function limitRangeText(limit) {
    const range = `${limitNumber.format(limit.min)}–${limitNumber.format(limit.max)} ${limit.unit}`;

    return limit.zero ? `${range}, or 0 (${limit.zero})` : range;
}

function validLimitDraft(limit, draft) {
    const value = Number(draft);

    return (
        /^\d+$/.test(draft) &&
        Number.isSafeInteger(value) &&
        ((value === 0 && Boolean(limit.zero)) || (value >= limit.min && value <= limit.max))
    );
}

/** A limit in the page's draft: its text, or `null` for "back to the default" (not the same as unchanged). */
function LimitRow({ limit, form }) {
    const id = `limit-${limit.key}`;
    const value = form.value(limit.key);
    const toDefault = value === null;
    const changed = form.isChanged(limit.key);
    const error = form.errors[limit.key];

    return html`<div class="limit-row">
        <${Row}
            title=${html`<label for=${id}>${limit.label}</label>`}
            about=${html`<span id=${`${id}-values`}>
                Default: <span class="mono">${limitValueText(limit, limit.default)}</span>
                ${changed && html` · Current: <span class="mono">${limitValueText(limit, limit.value)}</span>`}
            </span>`}
            footer=${html`<div class="field limit-edit">
                <input
                    id=${id}
                    class="mono"
                    type="text"
                    inputmode="numeric"
                    autocomplete="off"
                    data-setting=${limit.key}
                    disabled=${form.saving}
                    aria-describedby=${`${id}-values${error ? ` ${id}-error` : ""}`}
                    aria-invalid=${error ? "true" : undefined}
                    value=${toDefault ? String(limit.default) : value}
                    onInput=${(event) => form.set(limit.key, event.currentTarget.value)}
                />
                <button
                    class="button"
                    type="button"
                    aria-label=${`Default ${limit.label}`}
                    disabled=${form.saving || (limit.overridden ? toDefault : !changed)}
                    onClick=${() => form.set(limit.key, limit.overridden ? null : String(limit.default))}
                >
                    Default
                </button>
            </div>
            ${error && html`<div id=${`${id}-error`} class="error" role="alert">${error}</div>`}`}
        >
            <${InfoTip} label=${limit.label}>
                ${limit.description} ${limit.applies}. ${limitRangeText(limit)}.
            <//>
        <//>
    </div>`;
}

/** What the Limits page sends: the changed limits as whole numbers, `null` where the default is wanted. */
function limitsPatch(limits, edits) {
    const sent = {};
    const errors = {};

    for (const [key, value] of Object.entries(edits)) {
        const limit = limits.find((each) => each.key === key);
        const text = value === null ? null : value.trim();

        if (text === null) {
            sent[key] = null;
        } else if (validLimitDraft(limit, text)) {
            sent[key] = Number(text);
        } else {
            errors[key] = `Enter a whole number: ${limitRangeText(limit)}.`;
        }
    }

    return { patch: { limits: sent }, errors };
}

function limitsByGroup(limits) {
    const groups = new Map();

    for (const limit of limits) {
        if (!groups.has(limit.group)) {
            groups.set(limit.group, []);
        }

        groups.get(limit.group).push(limit);
    }

    return groups;
}

function modelCompactionText(model) {
    if (!model.enabled) {
        return "Compaction off";
    }

    if (model.compactsAt === null) {
        return "Context window unavailable";
    }

    return html`Compacts at <span class="mono">${limitNumber.format(model.compactsAt)} tokens (${model.compactsAtPercent}%)</span>
        <br />Blocks at <span class="mono">${limitNumber.format(model.blocksAt)} tokens (${model.blocksAtPercent}%)</span> · Keeps <span class="mono">${limitNumber.format(model.keepRecentTokens)} tokens</span> recent`;
}

function ModelCompaction({ models }) {
    const [open, setOpen] = useState(false);
    const fold = models.length > 15;

    return html`<section aria-labelledby="limit-models-heading">
        <h3 id="limit-models-heading" class="label">Compaction by model</h3>
        ${
            fold &&
            html`<div class="chip-set-cat-head">
            <button
                class="chip-set-cat-toggle"
                type="button"
                aria-expanded=${open}
                aria-controls="limits-models"
                onClick=${() => setOpen(!open)}
            >
                <${Icon} name="chevron" size=${14} />
                <span>Models (<span class="mono">${models.length}</span>)</span>
            </button>
        </div>`
        }
        <div id="limits-models" hidden=${fold && !open}>
            ${models.map(
                (model) => html`<${Row}
                key=${model.model}
                title=${html`<span class="mono">${model.name || model.model}</span>`}
                about=${html`${modelCompactionText(model)}<br />Largest single tool result: <span class="mono">${
                    model.toolResultCeilingBytes == null
                        ? "Unavailable"
                        : `${limitNumber.format(model.toolResultCeilingBytes)} bytes`
                }</span>`}
            />`,
            )}
            ${models.length === 0 && html`<p class="muted small">No available models</p>`}
        </div>
    </section>`;
}

function LimitsPage() {
    const [page, setPage] = useState(null);
    const [error, setError] = useState(null);
    const [retry, setRetry] = useState(0);
    const limits = page?.limits ?? [];
    const form = useSettingsDraft(
        Object.fromEntries(limits.map((limit) => [limit.key, String(limit.value)])),
        {
            toPatch: (edits) => limitsPatch(limits, edits),
            onSaved: (reply) => setPage(reply),
        },
    );

    useEffect(() => {
        const controller = new AbortController();

        setError(null);
        api("settings/limits", undefined, { signal: controller.signal }).then(setPage, (caught) => {
            if (!controller.signal.aborted) {
                setError(caught.message);
            }
        });

        return () => controller.abort();
    }, [retry]);

    if (error) {
        return html`<div class="error" role="alert">${error}</div>
            <button class="button" type="button" onClick=${() => setRetry(retry + 1)}>Retry</button>`;
    }

    if (!page) {
        return html`<${Loader} label="Loading limits" />`;
    }

    return html`<div class="settings-limits">
        ${Array.from(
            limitsByGroup(page.limits),
            ([group, limits]) => html`<section
            key=${group}
            aria-labelledby=${`limits-${group}-heading`}
        >
            <h3 class="label" id=${`limits-${group}-heading`}>
                ${Object.hasOwn(LIMIT_GROUPS, group) ? LIMIT_GROUPS[group] : group}
            </h3>
            <div class="settings-rows">
                ${limits.map(
                    (limit) => html`<${LimitRow} key=${limit.key} limit=${limit} form=${form} />`,
                )}
            </div>
        </section>`,
        )}
        <${ModelCompaction} models=${page.compaction} />
        <${SaveBar} form=${form} />
    </div>`;
}
