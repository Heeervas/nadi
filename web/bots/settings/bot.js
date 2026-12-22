import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { ChipSet, InfoTip, SubSheet, SwitchLine, Tabs, tabPanelId } from "../../shell/controls.js";
import { hasBotSections } from "../../extensions/extension-ui.js";
import { AgentFileSheet, BotTextFields } from "./bot-agent-file.js";
import { BotDelegationTab, delegationWrite } from "./bot-delegation.js";
import { FileBotName, useFileBotRename } from "./bot-rename.js";
import { BotManageTab, NewBotPlacement, useWorkspaceEdit } from "./bot-manage.js";
import { BotBasicsModel, BotModelPickerModal, modelKey } from "./bot-model.js";
import { BotAutoEquip, BotRecommend, useRecommendCut } from "./bot-recommend.js";
import { BotProactivity, useBotProactivity } from "./bot-proactivity.js";
import { botSaveProgress, saveBotFollowUps, saveBotPolicy } from "./bot-sheet-save.js";
import {
    basicsSaveField,
    BotExtensionTab,
    BotSheetFooter,
    BOT_SAVE_FIELDS,
    useBotSheetClose,
} from "./bot-sheet-shell.js";
import {
    BotGrantScreen,
    BotToolAdvanced,
    extensionToolNames,
    RoomCapabilities,
    toolExceptions,
} from "./bot-tools.js";
import { covered, mcpDiff, mcpGrants, toggleMcpTools } from "./recommend-fill.js";
import { SkillFoldersList } from "../../extensions/settings/skill-folders.js";
import { Face } from "../../faces/face.js";
import { EYES, SHAPES, SKINS } from "../../faces/params.js";
import { appearanceSummary, LookOverlay, openLookPanel } from "../../appearance/look-panel.js";
import {
    actions,
    api,
    attempt,
    closeSheet,
    navigate,
    notify,
    openProfileDraft,
    openSettings,
    store,
    uid,
} from "../../sessions/stream/store.js";
import { copyText, html, Icon, Markdown, Sheet } from "../../shell/ui.js";
export { BotModelPickerModal, modelKey };

const COLORS = [
    "#7aa2f7",
    "#9ece6a",
    "#ff9e64",
    "#bb9af7",
    "#7dcfff",
    "#f7768e",
    "#e0af68",
    "#2ac3de",
];

const BOT_TABS = [
    { id: "tools", label: "Tools" },
    { id: "skills", label: "Skills" },
    { id: "delegation", label: "Delegation" },
    { id: "extensions", label: "Extensions" },
    { id: "manage", label: "Manage" },
];

export const BOT_CAPABILITIES = {
    intercomDirect: {
        label: "Direct intercom",
        info: "Send to a bot’s original chat outside the current team.",
    },
    mail: { label: "Bot mail", info: "Send and receive messages and delegations with other bots." },
    botSettings: { label: "Change own settings", info: "Edit this bot's own settings." },
    sessionTools: {
        label: "Session tools",
        info: "Acts as owner on host sessions: list, read, start, message, stop and schedule sessions.",
    },
    sessionHistory: {
        label: "Session history",
        info: "Read other chats of this bot (read-only), only in messages you write in its own chat.",
    },
    sessionHistoryPi: {
        label: "Other Pi sessions",
        info: "Session history also reads Pi sessions this bot did not start.",
    },
    desktop: { label: "Desktop", info: "View and control the shared Computer desktop." },
};

const SKILL_MODES = [
    { id: "all", label: "All skills" },
    { id: "allow", label: "Only these" },
    { id: "deny", label: "All except these" },
];

function savedTemplateBinding(toolsView) {
    return toolsView?.profileDefaults?.template;
}

function displayedInstructions(file, toolsView, view, id, instructions) {
    if (file === undefined) {
        return instructions;
    }

    if (toolsView?.instructions !== undefined) {
        return toolsView.instructions;
    }

    return view.conversation?.id === id ? (view.agent?.instructions ?? "") : "";
}

function fileKeyOrigin(keys, fileKeys) {
    if (!fileKeys) {
        return null;
    }

    const values = keys.map((key) => fileKeys[key]);

    if (values.includes("linked")) {
        return "linked";
    }

    if (values.includes("shared")) {
        return "shared";
    }

    return null;
}

function FileKeyNote({ keys, fileKeys }) {
    const origin = fileKeyOrigin(keys, fileKeys);

    if (!origin) {
        return null;
    }

    return html`<span class="bot-key-origin">
        <span class="chip-note">shared</span>
        <${InfoTip} label="Shared file key">
            ${
                origin === "linked"
                    ? "Shared on purpose (@): saving here changes the list Pi reads too."
                    : "Nadi uses the file's shared list. Saving here keeps your change in the app's settings section of the file."
            }
        <//>
    </span>`;
}

function appSaveReason(bot, toolsView) {
    if (bot.main) {
        return "The main bot saves its policy defaults in Nadi.";
    }

    if (bot.file === undefined) {
        return "This bot has no agent file.";
    }

    if (toolsView?.profileDefaults?.fileUnavailable || toolsView?.profileDefaults?.file?.readOnly) {
        return "This bot's agent file is not writable here.";
    }

    return "These defaults have not been moved into the agent file.";
}

function BotSaveSource({ bot, toolsView }) {
    if (toolsView === null) {
        return bot.file === undefined
            ? null
            : html`<p class="bot-file muted label-info"><code>${shortPath(bot.file)}</code></p>`;
    }

    const source = toolDefaultsSource(toolsView);

    if (source === "file" && bot.file !== undefined) {
        return html`<p class="bot-file muted label-info" data-part="bot-save-source">
            <span>Profile defaults: agent file</span>
            <code>${shortPath(bot.file)}</code>
            <${InfoTip} label="Profile defaults: agent file">
                <span>Tool, MCP, skill, model and thinking defaults save to the file.</span>
                <span> Edits apply to new chats; tools and MCP also update the original session.</span>
            <//>
        </p>`;
    }

    return html`<p class="bot-file muted label-info" data-part="bot-save-source">
        <span>Profile defaults: Nadi</span>
        ${bot.file !== undefined && html`<code>${shortPath(bot.file)}</code>`}
        <${InfoTip} label="Profile defaults: Nadi">${appSaveReason(bot, toolsView)}<//>
    </p>`;
}

function basicsSnapshot(bot, view, id) {
    return {
        name: bot?.name ?? "",
        role: bot?.role ?? "",
        instructions:
            bot !== undefined && view.conversation?.id === id
                ? (view.agent?.instructions ?? "")
                : "",
        color: bot?.color ?? COLORS[Math.floor(Math.random() * COLORS.length)],
        skin: bot?.skin ?? "",
        eyes: bot?.eyes ?? "",
        shape: bot?.shape ?? "",
        avatar: bot?.avatar ? { ...bot.avatar } : undefined,
    };
}

function localDraftFrom(view) {
    const defaults = view.profileDefaults;

    return {
        usesDefaults: defaults ? defaults.usesDefaults : view.usesDefaults,
        explicitTools: [...(defaults?.tools ?? [])],
        toolGroups: [...(defaults?.toolGroups ?? [])],
        excludeTools: [...(defaults?.excludeTools ?? [])],
        localEdited: false,
    };
}

function skillNames(text) {
    return [
        ...new Set(
            text
                .split(/[,\n]/)
                .map((name) => name.trim())
                .filter(Boolean),
        ),
    ];
}

function toggleItems(list, keys, on) {
    return on ? [...new Set([...list, ...keys])] : list.filter((item) => !keys.includes(item));
}

function sameFolderPaths(left, right) {
    return (
        left.length === right.length && left.every((row, index) => row.path === right[index]?.path)
    );
}

function skillDraftFrom(view) {
    const mode = view.mode ?? "all";
    const allowList = mode === "allow" ? [...(view.skills ?? [])] : [];
    const denyList = mode === "deny" ? [...(view.excludeSkills ?? [])] : [];
    const preloadSkills = [...(view.preloadSkills ?? [])];
    const folderRows = [...(view.folders?.rows ?? [])];
    const initialBlocked =
        mode === "allow"
            ? preloadSkills.filter((name) => !allowList.includes(name))
            : mode === "deny"
              ? preloadSkills.filter((name) => denyList.includes(name))
              : [];

    return {
        mode,
        allowList,
        denyList,
        preloadSkills,
        folderRows,
        initialBlocked,
        dirty: false,
        foldersDirty: false,
    };
}

export function blockedPreloadsFor(draft) {
    if (!draft || draft.mode === "all") {
        return [];
    }

    return draft.initialBlocked.filter((name) => {
        if (!draft.preloadSkills.includes(name)) {
            return false;
        }

        return draft.mode === "allow"
            ? !draft.allowList.includes(name)
            : draft.denyList.includes(name);
    });
}

function modelDraftFrom(file) {
    if (!file) {
        return { model: null, thinking: null };
    }

    return {
        model: file.model === "inherit" ? null : (file.model ?? null),
        thinking: file.thinking ?? null,
    };
}

function modelValidation(view, draft, models) {
    const inherited = modelKey(view?.file?.inheritedModel ?? (view?.file ? null : view?.model));
    const effective = models.find((item) => modelKey(item) === (draft.model ?? inherited));
    const levels = effective?.levels ?? [];
    const supported = draft.thinking === null || levels.includes(draft.thinking);
    const available = draft.model === null || (effective !== undefined && !effective.signIn);

    return { supported, available, levels, effective };
}

function planCoreSave(core) {
    const savedMcpGrants = core.mcpState.seedGrants ?? profileMcpGrants(core.toolsView);
    const body = buildCoreSaveBody({
        source: core.coreSource,
        revision: core.boundRevision,
        local: core.local,
        systemTouched: core.systemTouched,
        mcpEdited: core.mcpState.edited,
        grantText: core.mcpState.text,
        savedMcpGrants,
        codemodeEdited: core.codemodeState.edited,
        codemodeText: core.codemodeState.text,
        modelDirty: core.modelDirty,
        modelDraft: core.modelDraft,
        savedModel: core.savedModel,
        skillsDirty: core.skillsDirty,
        foldersDirty: core.foldersDirty,
        skillsDraft: core.skillsState.draft,
        fromTemplate: core.appliedTemplate !== null,
    });

    return { body, delegation: core.delegation };
}

function buildCoreSaveBody({
    source,
    revision,
    local,
    systemTouched,
    mcpEdited,
    grantText,
    savedMcpGrants,
    codemodeEdited,
    codemodeText,
    modelDirty,
    modelDraft,
    savedModel,
    skillsDirty,
    foldersDirty,
    skillsDraft,
    fromTemplate = false,
}) {
    const body = {};
    let hasFields = false;

    if (local?.localEdited) {
        hasFields = true;
        body.replaceLocal = true;

        if (local.usesDefaults) {
            body.tools = null;

            if (local.excludeTools.length > 0) {
                body.excludeTools = local.excludeTools;
            }
        } else {
            if (local.explicitTools.length > 0 || local.toolGroups.length === 0) {
                body.tools = local.explicitTools;
            }

            if (local.toolGroups.length > 0) {
                body.toolGroups = local.toolGroups;
            }

            if (local.excludeTools.length > 0) {
                body.excludeTools = local.excludeTools;
            }
        }
    }

    if (Object.keys(systemTouched).length > 0) {
        hasFields = true;
        body.system = { ...systemTouched };
    }

    if (mcpEdited) {
        hasFields = true;
        body.mcp = mcpGrants(grantText, savedMcpGrants);
    }

    if (codemodeEdited) {
        hasFields = true;
        body.codemodeTools = codemodeText
            .split(",")
            .map((name) => name.trim())
            .filter(Boolean);
    }

    if (modelDirty && source === "file") {
        if (modelDraft.model !== savedModel.model) {
            hasFields = true;
            body.model = modelDraft.model;
        }

        if (modelDraft.thinking !== savedModel.thinking) {
            hasFields = true;
            body.thinking = modelDraft.thinking;
        }
    }

    if (skillsDirty && skillsDraft) {
        hasFields = true;

        if (skillsDraft.mode === "all") {
            body.skills = { mode: "all", preloadSkills: skillsDraft.preloadSkills };
        } else if (skillsDraft.mode === "allow") {
            body.skills = {
                mode: "allow",
                skills: skillsDraft.allowList,
                preloadSkills: skillsDraft.preloadSkills,
            };
        } else {
            body.skills = {
                mode: "deny",
                excludeSkills: skillsDraft.denyList,
                preloadSkills: skillsDraft.preloadSkills,
            };
        }
    }

    if (foldersDirty && skillsDraft && source === "file") {
        hasFields = true;
        body.skillFolders = skillsDraft.folderRows.map((row) => row.path);
    }

    if (!hasFields) {
        return null;
    }

    // The server then refuses to write a linked shared key and moves only these fields onto the chat.
    if (fromTemplate) {
        body.fromTemplate = true;
    }

    return source === "file" ? { revision, ...body } : body;
}

function resetLocalDraftFromRecipe(recipe, toolsView) {
    if (!recipe) {
        return localDraftFrom(toolsView);
    }

    return {
        ...localDraftFrom({
            profileDefaults: {
                ...recipeLocalPicks(recipe, toolsView),
                excludeTools: recipe.excludeTools,
            },
        }),
        fromRecipe: true,
    };
}

function profileMcpGrants(view) {
    return view.profileDefaults?.mcpGrants ?? view.mcp.grants;
}

/**
 * "Apply template…": the recipe's exact picks as an unsaved draft; Save writes them like any edit.
 * A key linked to the file's shared list (`@tools`) stays as it is: a template never changes it.
 */
function recipeToolDrafts(view, recipe, isMain) {
    const saved = view.profileDefaults?.system ?? view.system;
    const system = Object.entries(recipe.system ?? {}).filter(
        ([key, on]) =>
            key !== "chatSearch" && Boolean(saved[key]) !== on && !(isMain && key === "mail"),
    );
    const fileKeys = view.profileDefaults?.fileKeys ?? {};
    const linked = ["tools", "excludeTools", "mcp"].filter((key) => fileKeys[key] === "linked");
    const localLinked = linked.includes("tools") || linked.includes("excludeTools");

    return {
        local: localLinked
            ? null
            : { ...resetLocalDraftFromRecipe(recipe, view), localEdited: true },
        mcp: linked.includes("mcp") ? null : { edited: true, text: recipe.mcp.join("\n") },
        system: Object.fromEntries(system),
        linked,
    };
}

function activeBotChatId(editing, id) {
    const { conversationId, profileDraft, sessions } = store.state;
    const current = sessions.find((session) => session.id === conversationId);

    if (
        profileDraft ||
        current === undefined ||
        editing === undefined ||
        (current.id !== id && current.profileId !== editing.bot.id)
    ) {
        return undefined;
    }

    return current.id;
}

function useBotCoreState({ id, bot, owner, activeChatId }) {
    const [toolsView, setToolsView] = useState(null);
    const [delegationDraft, setDelegationDraft] = useState(null);
    const [toolsError, setToolsError] = useState("");
    const [catalogue, setCatalogue] = useState(null);
    const [local, setLocal] = useState(null);
    const [systemTouched, setSystemTouched] = useState({});
    const [mcpState, setMcpState] = useState({ edited: false, text: "" });
    const [codemodeState, setCodemodeState] = useState({ edited: false, text: "" });
    const [modelView, setModelView] = useState(null);
    const [modelDraft, setModelDraft] = useState({ model: null, thinking: null });
    const [skillsState, setSkillsState] = useState({
        loaded: false,
        loading: false,
        error: "",
        view: null,
        draft: null,
        foldersLoading: false,
        foldersError: "",
        autoOpenSections: [],
    });
    const [boundRevision, setBoundRevision] = useState(undefined);
    const [conflict, setConflict] = useState(null);
    const [resetCount, setResetCount] = useState(0);
    const [templates, setTemplates] = useState(null);
    const [appliedTemplate, setAppliedTemplate] = useState(null);
    const [templateLinked, setTemplateLinked] = useState([]);
    const coreSourceRef = useRef(null);
    const boundRevisionRef = useRef(undefined);
    const skillsRevRef = useRef(undefined);
    const folderPreviewTokenRef = useRef(0);
    const toolsViewRef = useRef(null);
    const recommendCut = useRecommendCut();

    const toolsUrl = `bots/${id}/tools`;
    const query =
        activeChatId === undefined ? "" : `?conversationId=${encodeURIComponent(activeChatId)}`;

    const retryCatalogue = async () => {
        try {
            setCatalogue(await api("tool-groups"));
        } catch {
            setCatalogue(null);
        }
    };

    const applyToolsSeed = useCallback((view, preserveChat = false) => {
        setAppliedTemplate(null);
        setTemplateLinked([]);

        if (!preserveChat) {
            setDelegationDraft(null);
        }

        const defaults = view.profileDefaults;
        const source = toolDefaultsSource(view);
        const rev = source === "file" ? (defaults?.file?.revision ?? null) : undefined;
        const savedGrants = defaults?.mcpGrants ?? view.mcp.grants;
        const savedCodemode = defaults?.codemodeTools ?? view.configuredCodemodeTools ?? [];

        coreSourceRef.current = source;
        boundRevisionRef.current = rev;
        setToolsView((prev) => {
            const next =
                preserveChat && prev
                    ? {
                          ...view,
                          thisChat: prev.thisChat,
                          delegationReadiness: prev.delegationReadiness,
                      }
                    : view;

            toolsViewRef.current = next;

            return next;
        });
        setLocal(localDraftFrom(view));
        setSystemTouched({});
        setMcpState({ edited: false, text: savedGrants.join("\n") });
        setCodemodeState({ edited: false, text: savedCodemode.join(", ") });
        setBoundRevision(rev);
    }, []);

    const checkRevisionDrift = useCallback((incomingRev, source, currentRev) => {
        if (
            source === "file" &&
            typeof incomingRev === "string" &&
            typeof currentRev === "string" &&
            incomingRev !== currentRev
        ) {
            setConflict({
                kind: "stale",
                message: "The agent file changed while this sheet was open.",
            });

            return true;
        }

        return false;
    }, []);

    const loadAll = useCallback(
        async (includeSkills = false, { resetSkills = false } = {}) => {
            if (!bot || !owner) {
                return;
            }

            setToolsError("");
            setConflict(null);

            if (resetSkills) {
                skillsRevRef.current = undefined;
                folderPreviewTokenRef.current += 1;
                setSkillsState({
                    loaded: false,
                    loading: false,
                    error: "",
                    view: null,
                    draft: null,
                    foldersLoading: false,
                    foldersError: "",
                    autoOpenSections: [],
                });
            }

            const [toolsRes, groupsRes, modelRes, skillsRes, templatesRes] =
                await Promise.allSettled([
                    api(`${toolsUrl}${query}`),
                    api("tool-groups"),
                    bot.file !== undefined
                        ? api(`bots/${id}/model`)
                        : api(`profile-sessions/${id}/preview`),
                    includeSkills ? api(`bots/${id}/skills`) : Promise.resolve(null),
                    api("tool-templates"),
                ]);

            let loadedSource = null;
            let loadedRev = undefined;

            if (toolsRes.status === "fulfilled") {
                const view = toolsRes.value;

                loadedSource = toolDefaultsSource(view);
                loadedRev =
                    loadedSource === "file"
                        ? (view.profileDefaults?.file?.revision ?? null)
                        : undefined;
                applyToolsSeed(view, false);
            } else {
                coreSourceRef.current = null;
                boundRevisionRef.current = undefined;
                setToolsError(toolsRes.reason?.message ?? "Could not load bot tools.");
            }

            setCatalogue(groupsRes.status === "fulfilled" ? groupsRes.value : null);

            setTemplates(templatesRes.status === "fulfilled" ? templatesRes.value : null);

            if (modelRes.status === "fulfilled") {
                setModelView(modelRes.value);
                setModelDraft(modelDraftFrom(modelRes.value.file));
                checkRevisionDrift(modelRes.value.file?.revision, loadedSource, loadedRev);
            } else if (modelRes.reason?.status === 404) {
                setModelView({ notFound: true });
                setModelDraft({ model: null, thinking: null });
            } else {
                setModelView({ error: modelRes.reason?.message ?? "Could not load model." });
                setModelDraft({ model: null, thinking: null });
            }

            if (includeSkills) {
                if (skillsRes.status === "fulfilled" && skillsRes.value !== null) {
                    const view = skillsRes.value;

                    skillsRevRef.current = view.revision;
                    folderPreviewTokenRef.current += 1;
                    setSkillsState({
                        loaded: true,
                        loading: false,
                        error: "",
                        view,
                        draft: skillDraftFrom(view),
                        foldersLoading: false,
                        foldersError: "",
                        autoOpenSections: [],
                    });
                    checkRevisionDrift(view.revision, loadedSource, loadedRev);
                } else if (skillsRes.status === "rejected") {
                    skillsRevRef.current = undefined;
                    setSkillsState({
                        loaded: false,
                        loading: false,
                        error: skillsRes.reason?.message ?? "Could not load skills.",
                        view: null,
                        draft: null,
                        foldersLoading: false,
                        foldersError: "",
                        autoOpenSections: [],
                    });
                }
            } else if (skillsRevRef.current !== undefined) {
                checkRevisionDrift(skillsRevRef.current, loadedSource, loadedRev);
            }
        },
        [id, bot?.file, owner, toolsUrl, query, applyToolsSeed, checkRevisionDrift],
    );

    useEffect(() => {
        if (bot && owner) {
            coreSourceRef.current = null;
            boundRevisionRef.current = undefined;
            void loadAll(false, { resetSkills: true });
        }
    }, [id, owner]);

    const loadSkills = useCallback(() => {
        if (!bot || !owner) {
            return Promise.resolve(null);
        }

        folderPreviewTokenRef.current += 1;
        setSkillsState((prev) => ({
            ...prev,
            loading: true,
            error: "",
            foldersLoading: false,
            foldersError: "",
        }));

        return api(`bots/${id}/skills`).then(
            (view) => {
                skillsRevRef.current = view.revision;
                checkRevisionDrift(view.revision, coreSourceRef.current, boundRevisionRef.current);

                let resolvedDraft = skillDraftFrom(view);

                setSkillsState((prev) => {
                    resolvedDraft =
                        prev.draft?.dirty || prev.draft?.foldersDirty
                            ? prev.draft
                            : skillDraftFrom(view);

                    return {
                        loaded: true,
                        loading: false,
                        error: "",
                        view,
                        draft: resolvedDraft,
                        foldersLoading: false,
                        foldersError: "",
                        autoOpenSections: [],
                    };
                });

                return { view, draft: resolvedDraft };
            },
            (failure) => {
                skillsRevRef.current = undefined;
                setSkillsState((prev) => ({
                    ...prev,
                    loaded: false,
                    loading: false,
                    error: failure.message ?? "Could not load skills.",
                    foldersLoading: false,
                }));

                return null;
            },
        );
    }, [id, bot, owner, checkRevisionDrift]);

    const ensureSkillsLoaded = useCallback(() => {
        if (skillsState.draft) {
            return Promise.resolve({ view: skillsState.view, draft: skillsState.draft });
        }

        return loadSkills();
    }, [skillsState.draft, skillsState.view, loadSkills]);

    const previewSkillFolders = useCallback(
        async (nextRows, { validateAdd = false } = {}) => {
            if (!bot || !owner || bot.file === undefined) {
                return;
            }

            const savedRows = skillsState.view?.folders?.rows ?? [];
            const nextPaths = nextRows.map((row) => row.path);
            const savedPaths = savedRows.map((row) => row.path);
            const dirty = !sameFolderPaths(nextRows, savedRows);
            // `GET /api/bots/:id/skills?folder=` cannot encode an empty draft when saved folders exist.
            const shouldFetch = nextPaths.length > 0 || savedPaths.length === 0;
            const token = ++folderPreviewTokenRef.current;

            setSkillsState((prev) =>
                prev.draft
                    ? {
                          ...prev,
                          draft: validateAdd
                              ? prev.draft
                              : { ...prev.draft, folderRows: nextRows, foldersDirty: dirty },
                          foldersLoading: shouldFetch,
                          foldersError: "",
                      }
                    : prev,
            );

            if (!shouldFetch) {
                return;
            }

            const qs =
                nextPaths.length > 0
                    ? `?${new URLSearchParams(nextPaths.map((path) => ["folder", path])).toString()}`
                    : "";

            try {
                const previewView = await api(`bots/${id}/skills${qs}`);

                if (token !== folderPreviewTokenRef.current) {
                    return;
                }

                checkRevisionDrift(
                    previewView.revision,
                    coreSourceRef.current,
                    boundRevisionRef.current,
                );
                setSkillsState((prev) => {
                    if (!prev.view || !prev.draft) {
                        return prev;
                    }

                    const oldNames = new Set(
                        (prev.view.available ?? []).map((skill) => skill.name),
                    );
                    const addedSections = [
                        ...new Set(
                            (previewView.available ?? [])
                                .filter((skill) => !oldNames.has(skill.name))
                                .map((skill) => skill.category ?? "General"),
                        ),
                    ];

                    return {
                        ...prev,
                        view: {
                            ...prev.view,
                            available: previewView.available,
                            catalogueUnavailable: previewView.catalogueUnavailable,
                            preloadCheck: previewView.preloadCheck,
                            notices: previewView.notices,
                        },
                        draft: {
                            ...prev.draft,
                            folderRows: previewView.folders?.rows ?? nextRows,
                            foldersDirty: !sameFolderPaths(
                                previewView.folders?.rows ?? nextRows,
                                prev.view.folders?.rows ?? [],
                            ),
                        },
                        foldersLoading: false,
                        foldersError: "",
                        autoOpenSections:
                            addedSections.length > 0 ? addedSections : prev.autoOpenSections,
                    };
                });
            } catch (failure) {
                if (token !== folderPreviewTokenRef.current) {
                    return;
                }

                const message = failure.message ?? "Could not preview skills for these folders.";

                setSkillsState((prev) => ({
                    ...prev,
                    foldersLoading: false,
                    foldersError: validateAdd ? "" : message,
                }));

                if (validateAdd) {
                    throw failure;
                }
            }
        },
        [id, bot?.file, owner, skillsState.view?.folders?.rows, checkRevisionDrift],
    );

    const refreshThisChat = useCallback(() => {
        if (activeChatId === undefined) {
            return;
        }

        // Refresh read-only chat exposure and live file delegates without touching drafts or revision.
        attempt(async () => {
            const fresh = await api(`${toolsUrl}${query}`);

            setToolsView((current) =>
                current === null
                    ? current
                    : {
                          ...current,
                          thisChat: fresh.thisChat,
                          delegationReadiness: fresh.delegationReadiness,
                      },
            );
        });
    }, [activeChatId, toolsUrl, query]);

    const coreSource = toolsView ? toolDefaultsSource(toolsView) : null;
    const savedModel = modelDraftFrom(modelView?.file);
    const canEditModel =
        coreSource === "file" &&
        !modelView?.notFound &&
        !modelView?.fileReadOnly &&
        Boolean(modelView?.file) &&
        typeof modelView?.file?.revision === "string";
    const modelDirty =
        canEditModel &&
        (modelDraft.model !== savedModel.model || modelDraft.thinking !== savedModel.thinking);
    const skillsDirty = Boolean(skillsState.draft?.dirty);
    const foldersDirty = Boolean(skillsState.draft?.foldersDirty);
    const systemDirty = Object.keys(systemTouched).length > 0;
    const delegation = delegationWrite(delegationDraft, toolsView?.delegation);
    const coreDirty =
        delegation !== null ||
        Boolean(local?.localEdited) ||
        systemDirty ||
        mcpState.edited ||
        codemodeState.edited ||
        modelDirty ||
        skillsDirty ||
        foldersDirty;

    const reloadAll = useCallback(
        (preserveSkillsTab) => {
            recommendCut.cut();
            setResetCount((value) => value + 1);

            return loadAll(preserveSkillsTab, { resetSkills: !preserveSkillsTab });
        },
        [loadAll, recommendCut],
    );

    const syncAfterCoreSave = useCallback(
        (nextView, savedModelValues, savedSkillsMode, savedFolders = false) => {
            const nextRev = nextView.profileDefaults?.file?.revision;

            applyToolsSeed(nextView, true);

            if (savedModelValues && modelView?.file) {
                setModelView((prev) =>
                    prev?.file
                        ? {
                              ...prev,
                              file: {
                                  ...prev.file,
                                  model: savedModelValues.model,
                                  thinking: savedModelValues.thinking,
                                  revision: nextRev ?? prev.file.revision,
                              },
                          }
                        : prev,
                );
                setModelDraft(savedModelValues);
            } else if (nextRev && modelView?.file) {
                setModelView((prev) =>
                    prev?.file ? { ...prev, file: { ...prev.file, revision: nextRev } } : prev,
                );
            }

            if ((savedSkillsMode || savedFolders) && skillsState.view) {
                const updatedSkills = nextView.profileDefaults?.skills;

                skillsRevRef.current = nextRev ?? skillsState.view.revision;
                setSkillsState((prev) => {
                    if (!prev.view) {
                        return prev;
                    }

                    const savedFolderRows = savedFolders
                        ? [...(prev.draft?.folderRows ?? prev.view.folders?.rows ?? [])]
                        : (prev.view.folders?.rows ?? []);
                    const nextFolders = prev.view.folders
                        ? { ...prev.view.folders, rows: savedFolderRows }
                        : prev.view.folders;
                    const nextSkillsView = {
                        ...prev.view,
                        ...(savedSkillsMode ? (updatedSkills ?? {}) : {}),
                        folders: nextFolders,
                        revision: nextRev ?? prev.view.revision,
                    };

                    return {
                        ...prev,
                        view: nextSkillsView,
                        draft: savedSkillsMode
                            ? skillDraftFrom(nextSkillsView)
                            : prev.draft
                              ? { ...prev.draft, folderRows: savedFolderRows, foldersDirty: false }
                              : skillDraftFrom(nextSkillsView),
                    };
                });
            } else if (nextRev && skillsState.view) {
                skillsRevRef.current = nextRev;
                setSkillsState((prev) =>
                    prev.view ? { ...prev, view: { ...prev.view, revision: nextRev } } : prev,
                );
            }
        },
        [applyToolsSeed, modelView?.file, skillsState.view],
    );

    const syncInstructions = useCallback((instructions) => {
        setToolsView((prev) => (prev ? { ...prev, instructions } : prev));
    }, []);

    const applyTemplate = (templateId) => {
        const entry = templates?.templates?.find((item) => item.id === templateId);

        if (!entry || toolsView === null) {
            return;
        }

        recommendCut.cut();
        const next = recipeToolDrafts(toolsView, entry.recipe, bot?.main === true);

        setLocal(next.local ?? localDraftFrom(toolsView));
        setMcpState(next.mcp ?? { edited: false, text: profileMcpGrants(toolsView).join("\n") });
        setSystemTouched(next.system);
        setAppliedTemplate(templateId);
        setTemplateLinked(next.linked);

        const kitSkills = entry.recipe.skills;
        const kitExclude = entry.recipe.excludeSkills;
        const skillsLinked = toolsView.profileDefaults?.fileKeys?.skills === "linked";

        if (!skillsLinked && (kitSkills !== undefined || kitExclude !== undefined)) {
            const applySkillsToDraft = (draft) => {
                if (!draft) {
                    return draft;
                }

                if (kitSkills !== undefined) {
                    return {
                        ...draft,
                        mode: "allow",
                        allowList: [...new Set([...kitSkills, ...draft.preloadSkills])],
                        dirty: true,
                    };
                }

                return {
                    ...draft,
                    mode: "deny",
                    denyList: kitExclude.filter((name) => !draft.preloadSkills.includes(name)),
                    dirty: true,
                };
            };

            if (skillsState.draft) {
                setSkillsState((prev) => ({ ...prev, draft: applySkillsToDraft(prev.draft) }));
            } else {
                void ensureSkillsLoaded().then(() => {
                    setSkillsState((prev) =>
                        prev.draft ? { ...prev, draft: applySkillsToDraft(prev.draft) } : prev,
                    );
                });
            }
        }
    };

    const revertToolDraft = () => {
        recommendCut.cut();
        setLocal(localDraftFrom(toolsView));
        setSystemTouched({});
        setMcpState({ edited: false, text: profileMcpGrants(toolsView).join("\n") });
        setAppliedTemplate(null);
        setTemplateLinked([]);
    };

    const markDelegationSaved = (view) => {
        setDelegationDraft(null);
        syncAfterCoreSave(view, null, null);
    };

    const advanceDelegationRevision = (before, after) => {
        setDelegationDraft((draft) =>
            draft?.revision === before ? { ...draft, revision: after } : draft,
        );
    };

    return {
        toolsView,
        delegationDraft,
        setDelegationDraft,
        delegation,
        markDelegationSaved,
        advanceDelegationRevision,
        toolsError,
        catalogue,
        retryCatalogue,
        templates,
        appliedTemplate,
        templateLinked,
        applyTemplate,
        revertToolDraft,
        recommendCut,
        // Recommend gets these through the sheet's state, so it never imports this module back.
        localModel: (draft) => buildLocalModel(toolsView, draft, catalogue),
        blockedPreloads: blockedPreloadsFor,
        local,
        setLocal,
        systemTouched,
        setSystemTouched,
        mcpState,
        setMcpState,
        codemodeState,
        setCodemodeState,
        modelView,
        modelDraft,
        setModelDraft,
        savedModel,
        canEditModel,
        modelDirty,
        skillsState,
        setSkillsState,
        skillsDirty,
        foldersDirty,
        previewSkillFolders,
        coreSource,
        boundRevision,
        coreDirty,
        conflict,
        setConflict,
        resetCount,
        loadSkills,
        ensureSkillsLoaded,
        refreshThisChat,
        reloadAll,
        syncAfterCoreSave,
        syncInstructions,
    };
}

function useSamskaraReadout(id, profileOn) {
    const extensions = store.state.server?.extensions;
    const active = extensions?.includes("nadi-samskara") === true;
    const [preview, setPreview] = useState(null);

    useEffect(() => {
        let current = true;

        setPreview(null);

        if (active) {
            api(`x/nadi-samskara/session/${id}`).then(
                (data) => {
                    if (current) {
                        setPreview(data);
                    }
                },
                () => {
                    if (current) {
                        setPreview({ automaticContext: "Status unavailable" });
                    }
                },
            );
        }

        return () => {
            current = false;
        };
    }, [id, active, profileOn]);

    return { preview, inactive: extensions !== undefined && !active };
}

function BotSamskara({ id, profileOn, on, onChange, disabled }) {
    const { preview, inactive } = useSamskaraReadout(id, profileOn);
    const automatic = inactive ? "Samskara off" : (preview?.automaticContext ?? "Checking…");
    const toolsAvailable = inactive ? false : preview?.samskaraToolsAvailable;
    const granted =
        preview?.status === "off_profile" || preview?.status === "off_incognito"
            ? "Tools still available"
            : "Tools available";
    let tools = toolsAvailable ? granted : "No Samskara tools";

    if (toolsAvailable === undefined) {
        tools = preview === null ? "Checking…" : "Status unavailable";
    }

    return html`<div class="field">
        <${SwitchLine}
            label="Include Samskara automatically"
            info="Save to apply on the next model request, including in open chats. Tool grants stay the same."
            on=${on}
            onChange=${onChange}
            disabled=${disabled}
        />
        <div class="small muted">Automatic context: ${automatic}</div>
        <div class="small muted">Samskara tools: ${tools}</div>
    </div>`;
}

function botCoreSaveGuards(core, models) {
    const modelCheck = modelValidation(core.modelView, core.modelDraft, models);
    const blockedPreloads = blockedPreloadsFor(core.skillsState.draft);
    const maxPreload = core.skillsState.view?.preloadCheck?.maxSkills ?? 10;
    const preloadOverCount = (core.skillsState.draft?.preloadSkills.length ?? 0) > maxPreload;
    const missingFileRevision =
        core.coreSource === "file" && typeof core.boundRevision !== "string";
    const field = blockedCoreField(core, modelCheck, blockedPreloads, preloadOverCount);
    const coreBlocked = core.coreSource === null || missingFileRevision || field !== null;

    const message =
        missingFileRevision && core.coreDirty
            ? "This bot's agent file has no writable revision. Check the file before saving settings."
            : "";

    return { blockedPreloads, coreBlocked, message, modelCheck, field };
}

function blockedCoreField(core, modelCheck, blockedPreloads, preloadOverCount) {
    if (core.modelDirty && !modelCheck.available) {
        return BOT_SAVE_FIELDS.model;
    }

    if (core.modelDirty && !modelCheck.supported) {
        return BOT_SAVE_FIELDS.thinking;
    }

    if (core.skillsDirty && blockedPreloads.length > 0) {
        return BOT_SAVE_FIELDS.blockedPreload;
    }

    return core.skillsDirty && preloadOverCount ? BOT_SAVE_FIELDS.preload : null;
}

function botSaveBlock(bot, workspace, named, guards) {
    if (!bot) {
        return null;
    }

    if (!named) {
        return BOT_SAVE_FIELDS.name;
    }

    return workspace.valid ? guards.field : BOT_SAVE_FIELDS.workspace;
}

function botSaveLabel(bot, naming, saving) {
    if (!bot) {
        return naming ? "Naming it…" : "Make the bot";
    }

    return saving ? "Saving…" : "Save";
}

function botInstructionsSummary(bot, core, view, id, instructions) {
    const shownInstructions = displayedInstructions(
        bot?.file,
        core.toolsView,
        view,
        id,
        instructions,
    );
    const instructionsLoading =
        bot !== undefined &&
        core.toolsView === null &&
        core.toolsError === "" &&
        view.conversation?.id !== id;
    const instructionsPreview =
        shownInstructions
            .split(/\r?\n/)
            .map((line) => line.trim())
            .find(Boolean) ?? "";
    const instructionsLineCount =
        shownInstructions === "" ? 0 : shownInstructions.split(/\r?\n/).length;
    const instructionsMeta = instructionsLoading
        ? "Loading…"
        : `${instructionsLineCount} ${instructionsLineCount === 1 ? "line" : "lines"}${bot?.file !== undefined ? " · Read-only" : ""}`;

    return {
        shownInstructions,
        instructionsLoading,
        instructionsPreview:
            instructionsPreview || (instructionsLoading ? "Loading…" : "No instructions"),
        instructionsMeta,
    };
}

function useBotFollowUps(id, bot, extensionSaves, handleExtensionSave) {
    const [draft, setDraft] = useState(undefined);
    const pro = useBotProactivity(id, bot);
    const saved = bot?.defaultSpeed ?? null;
    const speed = draft === undefined ? saved : draft;
    const dirty = saved !== speed;
    const reset = () => (setDraft(undefined), pro.reset());

    const jobs = () => {
        const followUps = [...extensionSaves].map(([key, { run, title }]) => ({
            label: title,
            run,
            onSaved: () => handleExtensionSave(key, null),
            fieldForError: () => ({
                label: title,
                tab: "extensions",
                selector: `[data-bot-section="${CSS.escape(key)}"]`,
            }),
        }));

        if (dirty) {
            followUps.unshift({
                label: "Chat speed",
                run: () => api(`bots/${id}/model/speed`, { speed }),
                onSaved: () => setDraft(undefined),
                fieldForError: () => ({
                    label: "Chat speed",
                    selector: ".bot-model-fields .model-fast",
                }),
            });
        }

        return pro.dirty ? [pro.job(), ...followUps] : followUps;
    };

    return {
        jobs,
        reset,
        dirty: dirty || pro.dirty || extensionSaves.size > 0,
        speed,
        setSpeed: setDraft,
        proactivity: pro.value,
        setProactivity: pro.set,
    };
}

/** `id`: the bot's session, to change it; none to make a new one. */
export function BotSheet({ id, initialTab }) {
    const { sessions, view, models } = store.state;
    const editing = sessions.find((session) => session.id === id && session.bot !== undefined);
    const bot = editing?.bot;
    const owner = store.state.me?.role === "owner";
    const file = bot?.file;
    const activeChatId = activeBotChatId(editing, id);
    const [memoryDraft, setMemoryDraft] = useState(undefined);

    const [savedBasics, setSavedBasics] = useState(() => basicsSnapshot(bot, view, id));
    const [name, setName] = useState(savedBasics.name);
    const [role, setRole] = useState(savedBasics.role);
    const [instructions, setInstructions] = useState(savedBasics.instructions);
    const [instructionsEdited, setInstructionsEdited] = useState(false);
    const [instructionsOpen, setInstructionsOpen] = useState(false);
    const instructionsTriggerRef = useRef(null);
    const agentFileTriggerRef = useRef(null);
    const [agentFileOpen, setAgentFileOpen] = useState(false);
    const [agentFileBlocked, setAgentFileBlocked] = useState(false);
    const [kind, setKind] = useState(bot?.kind ?? "computer");
    const [folder, setFolder] = useState("");
    const workspace = useWorkspaceEdit(editing);
    const [color, setColor] = useState(savedBasics.color);
    const [skin, setSkin] = useState(savedBasics.skin);
    const [eyes, setEyes] = useState(savedBasics.eyes);
    const [shape, setShape] = useState(savedBasics.shape);
    const [avatar, setAvatar] = useState(savedBasics.avatar);
    const [avatarEdited, setAvatarEdited] = useState(false);
    const [lookOpen, setLookOpen] = useState(false);
    const [newId] = useState(() => uid().slice(0, 8));
    const faceId = bot?.id ?? newId;
    const [naming, setNaming] = useState(false);
    const [saving, setSaving] = useState(false);
    const [saveReport, setSaveReport] = useState(null);
    const validInitialTab = BOT_TABS.some(({ id: tabId }) => tabId === initialTab)
        ? initialTab
        : "tools";
    const [pickedTab, setTab] = useState(validInitialTab);
    const scrollRef = useRef(null);
    const [reloadingChat, setReloadingChat] = useState(false);
    const [reloadingSheet, setReloadingSheet] = useState(false);
    // Reactive dirty map of extension sections (`nadi.botSection`): extension-only edits enable Save.
    const [extensionSaves, setExtensionSaves] = useState(() => new Map());

    const core = useBotCoreState({ id, bot, owner, activeChatId });
    const extensions = hasBotSections() || (core.catalogue?.botExtensions?.length ?? 0) > 0;
    const tab = pickedTab === "extensions" && !extensions ? "tools" : pickedTab;

    useEffect(() => {
        if (
            pickedTab === "skills" &&
            bot !== undefined &&
            owner &&
            !core.skillsState.loaded &&
            !core.skillsState.loading
        ) {
            core.loadSkills();
        }
    }, [pickedTab, id, owner]);
    const fileMemory = core.modelView?.samskara;
    const profileMemoryOn = fileMemory?.memoryInjection ?? bot?.memoryInjection !== false;
    const memoryDirty = memoryDraft !== undefined;
    const changeMemory = (memoryInjection) =>
        setMemoryDraft(
            memoryInjection === profileMemoryOn
                ? undefined
                : { memoryInjection, fileRevision: fileMemory?.fileRevision },
        );
    const nextName = name.replace(/\s+/g, " ").trim();
    const named = nextName !== "";
    const fileRename = useFileBotRename({
        id,
        bot,
        owner,
        revision: core.boundRevision,
        name: nextName,
        savedName: savedBasics.name,
        setName,
    });
    const nameHint =
        bot === undefined ? "Leave it empty to name it for what it does" : "e.g. Researcher";
    const canMake = named || role.trim() !== "" || instructions.trim() !== "";

    const handleExtensionSave = useCallback((key, run, title) => {
        setExtensionSaves((prev) => {
            if (typeof run !== "function") {
                if (!prev.has(key)) {
                    return prev;
                }

                const next = new Map(prev);

                next.delete(key);

                return next;
            }

            if (prev.get(key)?.run === run) {
                return prev;
            }

            const next = new Map(prev);

            next.set(key, { run, title });

            return next;
        });
    }, []);

    const lastSeededInstructionsRef = useRef(undefined);
    const loadedInstructions = core.toolsView?.instructions;

    useEffect(() => {
        lastSeededInstructionsRef.current = undefined;
    }, [id, core.resetCount]);

    useEffect(() => {
        if (
            bot === undefined ||
            file !== undefined ||
            loadedInstructions === undefined ||
            loadedInstructions === lastSeededInstructionsRef.current
        ) {
            return;
        }

        lastSeededInstructionsRef.current = loadedInstructions;
        setSavedBasics((prev) =>
            prev.instructions === loadedInstructions
                ? prev
                : { ...prev, instructions: loadedInstructions },
        );

        if (!instructionsEdited) {
            setInstructions(loadedInstructions);
        }
    }, [bot, file, loadedInstructions, instructionsEdited]);

    const canEditInstructions =
        file === undefined && (core.toolsView !== null || view.conversation?.id === id);
    const instructionsDirty = canEditInstructions && instructions !== savedBasics.instructions;
    const basicsDirty =
        bot !== undefined &&
        ((file === undefined && (name !== savedBasics.name || role !== savedBasics.role)) ||
            instructionsDirty ||
            color !== savedBasics.color ||
            skin !== savedBasics.skin ||
            eyes !== savedBasics.eyes ||
            shape !== savedBasics.shape ||
            avatarEdited ||
            memoryDirty ||
            workspace.edited);

    const guards = botCoreSaveGuards(core, models);
    const pending = useBotFollowUps(id, bot, extensionSaves, handleExtensionSave);
    const anyDirty = basicsDirty || fileRename.dirty || core.coreDirty || pending.dirty;
    const canSave =
        bot === undefined
            ? workspace.valid && canMake
            : workspace.valid && named && anyDirty && !(core.coreDirty && guards.coreBlocked);
    const sheetBusy = saving || reloadingChat || reloadingSheet || agentFileOpen;
    const requestClose = useBotSheetClose({
        editing: bot !== undefined,
        dirty: anyDirty,
        saving: sheetBusy,
    });

    const openAgentFile = () => {
        if (anyDirty) {
            setAgentFileBlocked(true);
        } else {
            setAgentFileBlocked(false);
            setAgentFileOpen(true);
        }
    };

    const pickTab = (next) => {
        setTab(next);

        if (next === "skills" && !core.skillsState.loaded && !core.skillsState.loading) {
            core.loadSkills();
        }
    };

    const suggest = () => {
        setNaming(true);
        attempt(async () => setName((await api(`bots/${id}/name`, {})).name)).finally(() =>
            setNaming(false),
        );
    };

    const refreshFileSettings = () => {
        setReloadingSheet(true);

        return core
            .reloadAll(tab === "skills" || core.skillsState.loaded)
            .finally(() => setReloadingSheet(false));
    };

    const reloadFileAndDropEdits = () => {
        const snap = basicsSnapshot(bot, view, id);

        setSavedBasics(snap);
        setName(snap.name);
        fileRename.reset();
        setRole(snap.role);
        setInstructions(snap.instructions);
        setInstructionsEdited(false);
        setInstructionsOpen(false);
        lastSeededInstructionsRef.current = undefined;
        setColor(snap.color);
        setSkin(snap.skin);
        setEyes(snap.eyes);
        setShape(snap.shape);
        setAvatar(snap.avatar);
        setAvatarEdited(false);
        setMemoryDraft(undefined);
        workspace.reset();
        pending.reset();
        setExtensionSaves(new Map());
        setSaveReport(null);
        void refreshFileSettings();
    };

    const reloadChat = (targetChatId) => {
        if (targetChatId === undefined) {
            return;
        }

        const shouldReseed = !core.coreDirty && !basicsDirty && !pending.dirty;

        core.recommendCut.cut();
        setReloadingChat(true);
        attempt(async () => {
            await actions.reloadAgentFile(targetChatId);

            if (shouldReseed) {
                await core.reloadAll(tab === "skills" || core.skillsState.loaded);
            } else {
                core.refreshThisChat();
            }
        }).finally(() => setReloadingChat(false));
    };

    const saveNewBot = () => {
        setSaving(true);
        setNaming(!named);
        attempt(async () => {
            const made = await actions.createBot({
                name,
                role,
                color,
                skin,
                eyes,
                shape,
                ...(avatarEdited ? { avatar } : {}),
                ...workspace.request,
                id: newId,
                instructions,
                kind,
                ...(kind === "host" ? { folder } : {}),
            });

            closeSheet();
            navigate(made.id);
        }).finally(() => {
            setNaming(false);
            setSaving(false);
        });
    };

    const markBasicsSaved = () => {
        const nextAvatar = avatarEdited ? (avatar ? { ...avatar } : undefined) : savedBasics.avatar;

        setSavedBasics((prev) => ({
            name: file === undefined ? nextName : prev.name,
            role,
            instructions,
            color,
            skin,
            eyes,
            shape,
            avatar: nextAvatar,
        }));
        setAvatar(nextAvatar);
        setAvatarEdited(false);
        setMemoryDraft(undefined);
        setInstructionsEdited(false);
        lastSeededInstructionsRef.current = instructions;
        core.syncInstructions(instructions);
        workspace.markSaved();
    };

    const botDetailWrite = () => ({
        ...(file === undefined && nextName !== savedBasics.name ? { name: nextName } : {}),
        role,
        color,
        skin,
        eyes,
        shape,
        ...(avatarEdited ? { avatar } : {}),
        ...workspace.request,
        ...(instructionsDirty ? { instructions } : {}),
    });

    const nextSaveConflict = async () => {
        if (!core.coreDirty) {
            return null;
        }

        if (
            core.coreSource === "nadi" &&
            toolDefaultsSource(await api(`bots/${id}/tools`)) !== "nadi"
        ) {
            return {
                kind: "moved",
                message: "This bot's profile defaults moved to its agent file.",
            };
        }

        const revision = core.boundRevision;

        const writesFile = core.coreSource === "file" || core.delegation?.revision !== undefined;
        const expected = core.coreSource === "file" ? revision : core.delegation?.revision;

        if (writesFile && memoryDirty && memoryDraft.fileRevision !== expected) {
            return {
                kind: "stale",
                message: "The agent file changed before automatic Samskara could be saved.",
            };
        }

        return null;
    };

    const finishSave = (plan, afterSave) => {
        const skillsOnly =
            !fileRename.dirty &&
            !plan.delegation &&
            plan.body &&
            Object.keys(plan.body).every((key) =>
                ["revision", "skills", "skillFolders"].includes(key),
            );

        if (core.coreSource === "file" && activeChatId === id && (skillsOnly || core.modelDirty)) {
            notify(
                "info",
                "Saved. Tap to apply file to the original chat.",
                () => void attempt(() => actions.reloadAgentFile(id)),
            );
        } else {
            notify("info", "Saved.");
        }

        (afterSave ?? closeSheet)();
    };

    const saveExistingBot = async (afterSave) => {
        const conflict = await nextSaveConflict();

        if (conflict) {
            core.setConflict(conflict);

            return;
        }

        const plan = core.coreDirty ? planCoreSave(core) : { body: null };
        const followUps = pending.jobs();
        let fileRevision = memoryDraft?.fileRevision;
        const { job: rename, advance: advanceRename } = fileRename.prepare(() => {
            setName(nextName);
            setSavedBasics((prev) => ({ ...prev, name: nextName }));
        });

        if (basicsDirty) {
            const body = botDetailWrite();

            followUps.unshift({
                label: "Bot details",
                run: async () => {
                    const saved = await actions.updateBot(id, {
                        ...body,
                        ...(memoryDirty ? { ...memoryDraft, fileRevision } : {}),
                    });

                    advanceRename(saved.savedFileRevision, fileRevision);
                },
                onSaved: markBasicsSaved,
                fieldForError: (error) => basicsSaveField(error, body),
            });
        }

        const progress = botSaveProgress(plan, rename ? [...followUps, rename] : followUps);

        // Advance the Samskara draft only across writes made by this Save, including on partial failure.
        const rememberFileRevision = (revision, previous) => {
            advanceRename(revision, previous);

            if (revision !== undefined && memoryDirty) {
                fileRevision = revision;
                setMemoryDraft({ ...memoryDraft, fileRevision: revision });
            }
        };

        const firstError = await saveBotPolicy({ id, core, plan, progress, rememberFileRevision });
        const errors = firstError
            ? [firstError]
            : await saveBotFollowUps(followUps, progress, core.setConflict);

        if (rename && errors.length === 0) {
            errors.push(...(await saveBotFollowUps([rename], progress, core.setConflict)));
        }

        if (errors.length > 0) {
            setSaveReport(progress.report(errors.filter(({ inConflict }) => !inConflict)));
            notify("error", errors[0].reason);
        } else {
            finishSave(plan, afterSave);
        }
    };

    const save = (afterSave) => {
        if (bot === undefined) {
            saveNewBot();

            return;
        }

        if (!fileRename.confirm()) {
            return;
        }

        core.recommendCut.cut();
        setSaving(true);
        setSaveReport(null);
        void saveExistingBot(afterSave)
            .catch((error) => {
                const reason = error?.message ?? String(error);

                setSaveReport({ saved: [], pending: [], errors: [{ reason }] });
                notify("error", reason);
            })
            .finally(() => setSaving(false));
    };

    const field = (label, input) => html`<div class="field">
        <div class="label">${label}</div>
        ${input}
    </div>`;

    const fileKeys = core.toolsView?.profileDefaults?.fileKeys;
    const { shownInstructions, instructionsLoading, instructionsPreview, instructionsMeta } =
        botInstructionsSummary(bot, core, view, id, instructions);

    const openAppearance = () => {
        if (bot !== undefined && !anyDirty) {
            openLookPanel({ kind: "bot", id });
        } else {
            setLookOpen(true);
        }
    };

    const applyLookDraft = (draft) => {
        if (draft.color) {
            setColor(draft.color);
        }

        setSkin(draft.skin);
        setEyes(draft.eyes);
        setShape(draft.shape);

        if (draft.avatarEdited) {
            setAvatar(draft.avatar);
            setAvatarEdited(true);
        }
    };

    return html`<${Sheet}
        title=${bot === undefined ? "New bot" : `Edit ${bot.name}`}
        onClose=${requestClose}
        className="bot-sheet"
    >
        <div class="bot-sheet-scroll" ref=${scrollRef}>
            <fieldset class="bot-sheet-fieldset" disabled=${sheetBusy}>
                <div class="bot-preview">
                    <button
                        type="button"
                        class="bot-face-trigger"
                        aria-label="Change bot appearance"
                        title="Change appearance"
                        onClick=${openAppearance}
                    >
                        <${Face}
                            id=${faceId}
                            color=${color}
                            skin=${skin || undefined}
                            eyes=${eyes || undefined}
                            shape=${shape || undefined}
                            avatar=${avatar ?? undefined}
                            main=${bot?.main === true}
                            state="idle"
                            size=${88}
                            label=${name || "New bot"}
                        />
                    </button>
                    <div class="bot-appearance-meta">
                        <div class="label">Appearance</div>
                        <div class="bot-appearance-summary">
                            ${appearanceSummary({
                                id: faceId,
                                color,
                                avatar: avatar ?? undefined,
                                main: bot?.main === true,
                            })}
                        </div>
                        <button type="button" class="button small" onClick=${openAppearance}>Appearance</button>
                    </div>
                </div>
                ${bot !== undefined && owner && html`<${BotSaveSource} bot=${bot} toolsView=${core.toolsView} />`}
                ${field(
                    "Name",
                    file !== undefined
                        ? html`<${FileBotName}
                              name=${name}
                              editable=${fileRename.editable}
                              onInput=${fileRename.edit}
                          />`
                        : html`<div class="bot-name-field">
                            <input
                                autofocus
                                readonly=${bot?.main === true}
                                aria-label="Name"
                                value=${name}
                                maxlength="40"
                                placeholder=${nameHint}
                                onInput=${(event) => setName(event.currentTarget.value)}
                            />
                            ${
                                bot !== undefined &&
                                bot.main !== true &&
                                html`<button
                                    class="button"
                                    disabled=${naming}
                                    title="A name for what it does, from its role and instructions"
                                    onClick=${suggest}
                                >
                                    ${naming ? "Naming…" : "Name it for me"}
                                </button>`
                            }
                        </div>`,
                )}
                ${field(
                    "Role",
                    html`<input
                        aria-label="Role"
                        readonly=${file !== undefined}
                        value=${file === undefined ? role : bot.role}
                        maxlength="160"
                        placeholder="e.g. Finds things out and writes them up"
                        onInput=${(event) => setRole(event.currentTarget.value)}
                    />`,
                )}
                ${
                    bot !== undefined &&
                    owner &&
                    store.state.server?.samskaraOptOut === true &&
                    html`<${BotSamskara}
                        id=${activeChatId ?? id}
                        profileOn=${profileMemoryOn}
                        on=${memoryDraft?.memoryInjection ?? profileMemoryOn}
                        onChange=${changeMemory}
                        disabled=${file !== undefined && (fileMemory === undefined || bot.fileGone === true || bot.fileClaimReleased === true)}
                    />`
                }
                <${BotProactivity} bot=${bot} owner=${owner} botModel=${guards.modelCheck.effective} value=${pending.proactivity} onChange=${pending.setProactivity} />
                <${BotTextFields}
                    existing=${editing !== undefined}
                    instructions=${{
                        text: instructions,
                        preview: instructionsPreview,
                        meta: instructionsMeta,
                        triggerRef: instructionsTriggerRef,
                        open: () => setInstructionsOpen(true),
                        edit: (text) => {
                            setInstructions(text);
                            setInstructionsEdited(true);
                        },
                    }}
                    agentFile=${{
                        owner,
                        file,
                        triggerRef: agentFileTriggerRef,
                        open: openAgentFile,
                        blocked: agentFileBlocked && anyDirty,
                    }}
                />
                ${!editing && html`<${NewBotPlacement} kind=${kind} setKind=${setKind} folder=${folder} setFolder=${setFolder} />`}
                ${workspace.field}
                ${
                    bot !== undefined &&
                    owner &&
                    html`<${BotBasicsModel}
                        bot=${bot}
                        source=${core.coreSource}
                        modelView=${core.modelView}
                        draft=${core.modelDraft}
                        validation=${guards.modelCheck}
                        speed=${pending.speed}
                        setSpeed=${pending.setSpeed}
                        canEdit=${core.canEditModel}
                        note=${html`<${FileKeyNote} keys=${["model", "thinking"]} fileKeys=${fileKeys} />`}
                        disabled=${saving}
                        onChange=${core.setModelDraft}
                    />`
                }
                ${
                    bot !== undefined &&
                    owner &&
                    html`<${BotSettingsTabs}
                        editing=${editing}
                        id=${id}
                        tab=${tab}
                        setTab=${pickTab}
                        extensions=${extensions}
                        activeChatId=${activeChatId}
                        core=${core}
                        saving=${saving}
                        reloadingChat=${reloadingChat}
                        onReloadChat=${reloadChat}
                        onExtensionSave=${handleExtensionSave}
                        blockedPreloads=${guards.blockedPreloads}
                        fileKeys=${fileKeys}
                        anyDirty=${anyDirty}
                        canSave=${canSave}
                        onOpenComputer=${() => openSettings("computer")}
                        onSaveAndOpenComputer=${() => void save(() => openSettings("computer"))}
                    />`
                }
            </fieldset>
        </div>
        <${BotSheetFooter}
            conflict=${core.conflict}
            onReload=${reloadFileAndDropEdits}
            report=${saveReport}
            blockedMessage=${guards.message}
            blockedField=${botSaveBlock(bot, workspace, named, guards)}
            scrollRef=${scrollRef}
            pickTab=${pickTab}
            busy=${sheetBusy}
            onClose=${requestClose}
            saveDisabled=${naming || sheetBusy || !canSave}
            onSave=${() => save()}
            saveLabel=${botSaveLabel(bot, naming, saving)}
        />
        ${
            instructionsOpen &&
            html`<${BotInstructionsModal}
                file=${file}
                text=${shownInstructions}
                loading=${instructionsLoading}
                canEdit=${bot === undefined || canEditInstructions}
                returnFocusTo=${instructionsTriggerRef}
                onDone=${(next) => {
                    setInstructions(next);
                    setInstructionsEdited(true);
                    setInstructionsOpen(false);
                }}
                onClose=${() => setInstructionsOpen(false)}
            />`
        }
        ${
            agentFileOpen &&
            html`<${AgentFileSheet}
                id=${id}
                returnFocusTo=${agentFileTriggerRef}
                onClose=${() => setAgentFileOpen(false)}
                onSaved=${refreshFileSettings}
            />`
        }
        ${
            lookOpen &&
            html`<${LookOverlay}
                title="Bot appearance"
                id=${faceId}
                label=${name || "New bot"}
                isMain=${bot?.main === true}
                initial=${{ color, skin, eyes, shape, avatar, avatarEdited }}
                onApply=${applyLookDraft}
                onClose=${() => setLookOpen(false)}
            />`
        }
    <//>`;
}

function BotInstructionsModal({ file, text, loading, canEdit, returnFocusTo, onDone, onClose }) {
    const [viewMode, setViewMode] = useState("preview");
    const [localText, setLocalText] = useState(text);
    const [edited, setEdited] = useState(false);
    const editorRef = useRef(null);
    const readOnly = file !== undefined;

    useEffect(() => {
        if (!readOnly && !edited) {
            setLocalText(text);
        }
    }, [readOnly, edited, text]);

    if (readOnly) {
        const headActions = html`
            <button
                type="button"
                class="icon-button"
                aria-label="Copy instructions"
                title="Copy instructions"
                onClick=${() => {
                    copyText(text).then(
                        () => notify("info", "Copied."),
                        () => notify("error", "Could not copy."),
                    );
                }}
            >
                <${Icon} name="copy" size=${18} />
            </button>
        `;

        const toolbar = html`
            <div class="bot-instructions-bar">
                <span class="bot-instructions-path mono" title=${file}>${shortPath(file)}</span>
                <div
                    class="segmented bot-instructions-toggle"
                    role="tablist"
                    aria-label="Instructions view"
                >
                    <button
                        type="button"
                        role="tab"
                        class=${viewMode === "preview" ? "on" : ""}
                        aria-selected=${String(viewMode === "preview")}
                        onClick=${() => setViewMode("preview")}
                    >
                        Preview
                    </button>
                    <button
                        type="button"
                        role="tab"
                        class=${viewMode === "source" ? "on" : ""}
                        aria-selected=${String(viewMode === "source")}
                        onClick=${() => setViewMode("source")}
                    >
                        Instructions text
                    </button>
                </div>
            </div>
        `;

        return html`<${SubSheet}
            title="Instructions"
            wide=${true}
            sheetClass="bot-instructions-subsheet"
            toolbar=${toolbar}
            headActions=${headActions}
            returnFocusTo=${returnFocusTo}
            onClose=${onClose}
        >
            ${
                loading
                    ? html`<p class="muted small" role="status">Loading instructions…</p>`
                    : text === ""
                      ? html`<p class="muted small">No instructions.</p>`
                      : viewMode === "preview"
                        ? html`<div class="bot-instructions-preview-body">
                              <${Markdown} text=${text} breaks=${false} interactive=${false} />
                          </div>`
                        : html`<pre class="bot-instructions-source"><code>${text}</code></pre>`
            }
        <//>`;
    }

    const footer = html`<div class="bot-sheet-footer">
        <div class="sheet-actions">
            <button type="button" class="button" onClick=${onClose}>Cancel</button>
            <button
                type="button"
                class="button primary"
                disabled=${!canEdit}
                onClick=${() => onDone(localText)}
            >
                Done
            </button>
        </div>
    </div>`;

    return html`<${SubSheet}
        title="Instructions"
        wide=${true}
        sheetClass="bot-instructions-subsheet"
        footer=${footer}
        focusRef=${editorRef}
        returnFocusTo=${returnFocusTo}
        onClose=${onClose}
    >
        <textarea
            ref=${editorRef}
            class="bot-instructions-editor"
            aria-label="Instructions"
            value=${localText}
            disabled=${!canEdit}
            placeholder=${loading ? "Loading instructions…" : "e.g. Cite every source."}
            onInput=${(event) => {
                setLocalText(event.currentTarget.value);
                setEdited(true);
            }}
        ></textarea>
    <//>`;
}

function botTabCounts(core) {
    let tools;
    let extensions;

    if (core.toolsView !== null && core.local !== null) {
        const model = buildLocalModel(core.toolsView, core.local, core.catalogue);
        const extNames = extensionToolNames(core.catalogue);
        const excluded = new Set(core.local.excludeTools);

        const isOn = (tool) => {
            if (!tool.available || excluded.has(tool.name)) {
                return false;
            }

            return core.local.usesDefaults
                ? Boolean(tool.defaultOn)
                : core.local.explicitTools.includes(tool.name) || model.derived.has(tool.name);
        };

        const localOn = model.allTools.filter(
            (tool) => !extNames.has(tool.name) && isOn(tool),
        ).length;
        const savedMcp =
            core.toolsView.profileDefaults?.mcpGrants ?? core.toolsView.mcp.grants ?? [];
        const grants = mcpGrants(core.mcpState.text, core.mcpState.seedGrants ?? savedMcp);
        const mcpOn = grants.filter((entry) => !entry.startsWith("!")).length;

        tools = localOn + mcpOn;

        const botExts = core.catalogue?.botExtensions ?? [];

        if (botExts.length > 0) {
            const byName = new Map(model.allTools.map((tool) => [tool.name, tool]));

            extensions = botExts.filter((ext) =>
                (ext.tools ?? []).some(({ name }) => {
                    const row = byName.get(name);

                    return row !== undefined && isOn(row);
                }),
            ).length;
        }
    }

    let skills;
    const skillDraft = core.skillsState.draft;

    if (skillDraft) {
        const total = core.skillsState.view?.available?.length ?? 0;

        if (skillDraft.mode === "all") {
            skills = total > 0 ? total : "All";
        } else if (skillDraft.mode === "allow") {
            skills = new Set([...skillDraft.allowList, ...skillDraft.preloadSkills]).size;
        } else {
            skills = Math.max(0, total - skillDraft.denyList.length);
        }
    }

    let delegation;
    const delDraft = core.delegationDraft;

    if (delDraft) {
        if (delDraft.mode === "All") {
            delegation = "All";
        } else if (delDraft.mode === "Selected" && delDraft.names.length > 0) {
            delegation = delDraft.names.length;
        }
    } else if (core.toolsView?.delegation?.recipients === "all") {
        delegation = "All";
    } else if (core.toolsView?.delegation?.recipients?.length > 0) {
        delegation = core.toolsView.delegation.recipients.length;
    }

    return { tools, skills, delegation, extensions };
}

function BotSettingsTabs({
    editing,
    id,
    tab,
    setTab,
    extensions,
    activeChatId,
    core,
    saving,
    reloadingChat,
    onReloadChat,
    onExtensionSave,
    blockedPreloads,
    fileKeys,
    anyDirty,
    canSave,
    onOpenComputer,
    onSaveAndOpenComputer,
}) {
    const { bot } = editing;
    const counts = useMemo(
        () => botTabCounts(core),
        [
            core.toolsView,
            core.local,
            core.catalogue,
            core.mcpState.text,
            core.mcpState.seedGrants,
            core.skillsState.draft,
            core.skillsState.view,
            core.delegationDraft,
        ],
    );
    const tabs = (
        extensions ? BOT_TABS : BOT_TABS.filter(({ id: tabId }) => tabId !== "extensions")
    ).map((each) => (counts[each.id] !== undefined ? { ...each, count: counts[each.id] } : each));

    const extModel = useMemo(
        () =>
            core.toolsView !== null && core.local !== null
                ? buildLocalModel(core.toolsView, core.local, core.catalogue)
                : null,
        [core.toolsView, core.local, core.catalogue],
    );
    const onUpdateLocal = (patch) =>
        core.setLocal((current) => ({ ...current, ...patch, localEdited: true }));

    return html`<section class="bot-tabs">
        <${BotAutoEquip} key=${id} id=${id} botName=${bot?.name} core=${core} />
        <${Tabs}
            label="Bot settings"
            prefix="bot"
            tabs=${tabs}
            current=${tab}
            onPick=${setTab}
        />
        <div
            class="bot-tab-panel"
            role="tabpanel"
            id=${tabPanelId("bot")}
            aria-labelledby=${`bot-tab-${tab}`}
        >
            ${tab === "skills" && html`<${BotRecommend} key=${id} id=${id} tab=${tab} core=${core} />`}
            ${
                tab === "tools" &&
                html`<${BotToolsPanel}
                    botId=${id}
                    bot=${bot}
                    core=${core}
                    chatId=${activeChatId}
                    dirty=${anyDirty}
                    busy=${saving}
                    fileKeys=${fileKeys}
                />`
            }
            <${BotExtensionTab}
                key=${`${id}-${core.resetCount}`}
                bot=${bot}
                active=${tab === "extensions"}
                core=${core}
                model=${extModel}
                busy=${saving}
                onSave=${onExtensionSave}
                onUpdateLocal=${onUpdateLocal}
            />
            ${
                tab === "skills" &&
                html`<${BotSkillsTab}
                    id=${id}
                    bot=${bot}
                    source=${core.coreSource}
                    activeChatId=${activeChatId}
                    skillsState=${core.skillsState}
                    setSkillsState=${core.setSkillsState}
                    onPreviewFolders=${core.previewSkillFolders}
                    onRetry=${core.loadSkills}
                    onReloadOriginal=${() => onReloadChat(id)}
                    reloading=${reloadingChat}
                    blockedPreloads=${blockedPreloads}
                    fileKeys=${fileKeys}
                    anyDirty=${anyDirty}
                    canSave=${canSave}
                    onOpenComputer=${onOpenComputer}
                    onSaveAndOpenComputer=${onSaveAndOpenComputer}
                    disabled=${saving}
                />`
            }
            ${
                tab === "delegation" &&
                html`<${BotDelegationTab}
                    bot=${bot}
                    view=${core.toolsView?.delegation}
                    draft=${core.delegationDraft}
                    onChange=${core.setDelegationDraft}
                    error=${core.toolsError}
                />`
            }
            ${
                tab === "manage" &&
                html`<${BotManageTab}
                    editing=${editing}
                    id=${id}
                    core=${core}
                    activeChatId=${activeChatId}
                    reloadingChat=${reloadingChat}
                    onReloadChat=${onReloadChat}
                />`
            }
        </div>
    </section>`;
}

function usePreloadPreview(url, saved, names, folderPaths = [], foldersDirty = false) {
    const [preview, setPreview] = useState(null);
    const params = new URLSearchParams(names.map((name) => ["preload", name]));

    if (foldersDirty && folderPaths.length > 0) {
        for (const path of folderPaths) {
            params.append("folder", path);
        }
    }

    const query = params.toString();
    const key = `${saved.revision ?? "nadi"}:${query}`;
    const same =
        !foldersDirty &&
        JSON.stringify(names) === JSON.stringify(saved.preloadSkills) &&
        !saved.preloadCheck.failed.some(({ reason }) => reason === "Not in skills list");

    useEffect(() => {
        if (same || names.length === 0 || !query) {
            return;
        }

        let current = true;
        const timer = setTimeout(() => {
            api(`${url}?${query}`).then(
                ({ preloadCheck }) => {
                    if (current) {
                        setPreview({ key, check: preloadCheck });
                    }
                },
                () => {
                    if (current) {
                        setPreview({ key, error: true });
                    }
                },
            );
        }, 180);

        return () => {
            current = false;
            clearTimeout(timer);
        };
    }, [url, key, query, same, names.length]);

    if (same) {
        return { check: saved.preloadCheck };
    }

    return preview?.key === key ? preview : {};
}

function PreloadFeedback({ saved, names, preview, blocked }) {
    const { maxSkills, maxBytes } = saved.preloadCheck;
    const maxKib = maxBytes / 1024;
    const check = preview.check;
    const blockedErrors = blocked.map((name) => ({
        name,
        reason: "Blocked by this bot's skill list",
    }));
    const failed = [...blockedErrors, ...(check?.failed ?? [])];
    const overBudget = failed.some(
        ({ reason }) => reason === `Exceeds ${maxKib} KiB preload budget`,
    );
    const kib =
        names.length === 0
            ? "0"
            : check?.ok
              ? (check.totalBytes / 1024).toLocaleString(undefined, {
                    maximumFractionDigits: 1,
                })
              : "—";
    const meter = `${names.length} / ${maxSkills} skills · ${overBudget ? `>${maxKib}` : kib} / ${maxKib} KiB`;

    return html`<div class="skill-feedback" aria-live="polite">
        <p class="muted small">
            ${meter}${!check && !preview.error && names.length > blocked.length ? " · checking…" : ""}
        </p>
        ${preview.error && html`<p class="warn small">Could not check the preload size.</p>`}
        ${
            failed.length > 0 &&
            html`<div class="warn small">
                <p>Preload warning:</p>
                <ul>
                    ${failed.map(({ name, reason }) => html`<li key=${name}>${name}: ${reason}</li>`)}
                </ul>
            </div>`
        }
    </div>`;
}

function BotSkillsTab({
    id,
    bot,
    source,
    activeChatId,
    skillsState,
    setSkillsState,
    onPreviewFolders,
    onRetry,
    onReloadOriginal,
    reloading,
    blockedPreloads,
    fileKeys,
    anyDirty,
    canSave,
    onOpenComputer,
    onSaveAndOpenComputer,
    disabled,
}) {
    const [customInput, setCustomInput] = useState("");

    if (skillsState.loading && !skillsState.view) {
        return html`<p class="muted small" role="status">Loading skill catalogue…</p>`;
    }

    if (!skillsState.view) {
        return skillsState.error
            ? html`<div>
                  <p class="error" role="alert">${skillsState.error}</p>
                  <button class="button small" type="button" onClick=${onRetry}>Try again</button>
              </div>`
            : html`<p class="muted small" role="status">Loading skill catalogue…</p>`;
    }

    return html`<${BotSkillEditor}
        botId=${id}
        hasFile=${bot.file !== undefined}
        url=${`bots/${id}/skills`}
        saved=${skillsState.view}
        draft=${skillsState.draft}
        source=${source}
        canReloadOriginal=${source === "file" && activeChatId === id}
        onReloadOriginal=${onReloadOriginal}
        reloading=${reloading}
        blockedPreloads=${blockedPreloads}
        fileKeys=${fileKeys}
        foldersLoading=${skillsState.foldersLoading}
        foldersError=${skillsState.foldersError}
        onClearFoldersError=${() =>
            setSkillsState((prev) => (prev.foldersError ? { ...prev, foldersError: "" } : prev))}
        autoOpenSections=${skillsState.autoOpenSections}
        onPreviewFolders=${onPreviewFolders}
        anyDirty=${anyDirty}
        canSave=${canSave}
        onOpenComputer=${onOpenComputer}
        onSaveAndOpenComputer=${onSaveAndOpenComputer}
        disabled=${disabled}
        customInput=${customInput}
        setCustomInput=${setCustomInput}
        updateDraft=${(updater) =>
            setSkillsState((prev) =>
                prev.draft ? { ...prev, draft: { ...updater(prev.draft), dirty: true } } : prev,
            )}
    />`;
}

function skillCategoryRank(category) {
    if (category.startsWith("External · ")) {
        return -1;
    }

    if (category === "Project") {
        return 0;
    }

    if (category.startsWith("Project / ")) {
        return 1;
    }

    if (category === "General") {
        return 2;
    }

    if (category === "Other") {
        return 4;
    }

    if (category === "Custom") {
        return 5;
    }

    return 3;
}

function sortSkillItems(items) {
    return [...items].sort((a, b) => {
        const catA = a.section ?? "General";
        const catB = b.section ?? "General";
        const rankDiff = skillCategoryRank(catA) - skillCategoryRank(catB);

        if (rankDiff !== 0) {
            return rankDiff;
        }

        if (catA !== catB) {
            return catA.localeCompare(catB);
        }

        // Routers (`metadata.role: router`) lead their section: they send the reader to the others.
        if (Boolean(a.router) !== Boolean(b.router)) {
            return a.router ? -1 : 1;
        }

        return a.key.localeCompare(b.key);
    });
}

function BotSkillEditor({
    botId,
    hasFile,
    url,
    saved,
    draft,
    canReloadOriginal,
    onReloadOriginal,
    reloading,
    blockedPreloads,
    fileKeys,
    foldersLoading,
    foldersError,
    onClearFoldersError,
    autoOpenSections,
    onPreviewFolders,
    anyDirty,
    canSave,
    onOpenComputer,
    onSaveAndOpenComputer,
    disabled,
    customInput,
    setCustomInput,
    updateDraft,
}) {
    const [autoFlipped, setAutoFlipped] = useState(false);
    const [autoFlipPreloads, setAutoFlipPreloads] = useState([]);
    const blockedSet = new Set(blockedPreloads);
    const activePreloads = draft.preloadSkills.filter((name) => !blockedSet.has(name));
    const draftFolderPaths = (draft.folderRows ?? []).map((row) => row.path);
    const preview = usePreloadPreview(
        url,
        saved,
        activePreloads,
        draftFolderPaths,
        draft.foldersDirty,
    );
    const available = saved.available ?? [];
    const catalogueByName = new Map(available.map((skill) => [skill.name, skill]));
    const maxSkills = saved.preloadCheck.maxSkills;
    const remainingSlots = Math.max(0, maxSkills - draft.preloadSkills.length);

    const activeList =
        draft.mode === "allow" ? draft.allowList : draft.mode === "deny" ? draft.denyList : [];
    const extraListNames = activeList.filter((name) => !catalogueByName.has(name));
    const extraPreloadAllow =
        draft.mode === "allow"
            ? activePreloads.filter(
                  (name) => !catalogueByName.has(name) && !draft.allowList.includes(name),
              )
            : [];
    const listItems = sortSkillItems([
        ...available.map(({ name, description, category, sourceKind, router = false }) => {
            const preloaded = activePreloads.includes(name);
            const section = category ?? "General";
            const sectionBadge =
                sourceKind === "bot"
                    ? "bot dir"
                    : sourceKind === "global"
                      ? "global dir"
                      : undefined;
            const routerNote = router ? "router" : undefined;

            if (draft.mode === "all") {
                return {
                    key: name,
                    section,
                    sectionBadge,
                    router,
                    on: true,
                    note: preloaded ? "preload" : routerNote,
                    title: description ?? name,
                };
            }

            if (draft.mode === "allow") {
                const explicit = draft.allowList.includes(name);

                return {
                    key: name,
                    section,
                    sectionBadge,
                    router,
                    on: explicit || preloaded,
                    note: !explicit && preloaded ? "preload" : routerNote,
                    title: description ?? name,
                };
            }

            const denied = draft.denyList.includes(name);

            return {
                key: name,
                section,
                sectionBadge,
                router,
                on: denied && !preloaded,
                note: denied && preloaded ? "preload" : routerNote,
                title: description ?? name,
            };
        }),
        ...extraListNames.map((name) => {
            const preloaded = activePreloads.includes(name);

            return {
                key: name,
                section: "Custom",
                on: draft.mode === "allow" ? true : !preloaded,
                tone: saved.catalogueUnavailable ? undefined : "warn",
                note: saved.catalogueUnavailable ? undefined : "custom",
                title: saved.catalogueUnavailable ? name : `${name} · not in this catalogue`,
            };
        }),
        ...extraPreloadAllow.map((name) => ({
            key: name,
            section: "Custom",
            on: true,
            tone: saved.catalogueUnavailable ? undefined : "warn",
            note: "preload",
            title: `${name} · allowed because it is preloaded`,
        })),
    ]);

    const onListChange = (keys, on) => {
        if (draft.mode === "all") {
            if (on) {
                return;
            }

            const dropped = draft.preloadSkills.filter((name) => keys.includes(name));

            setAutoFlipped(true);
            setAutoFlipPreloads(dropped);
            updateDraft((current) => ({
                ...current,
                mode: "deny",
                denyList: toggleItems([], keys, true),
                preloadSkills: current.preloadSkills.filter((name) => !keys.includes(name)),
            }));

            return;
        }

        updateDraft((current) => {
            if (current.mode === "allow") {
                return {
                    ...current,
                    allowList: toggleItems(current.allowList, keys, on),
                    preloadSkills: on
                        ? current.preloadSkills
                        : current.preloadSkills.filter((name) => !keys.includes(name)),
                };
            }

            return {
                ...current,
                denyList: toggleItems(current.denyList, keys, on),
                preloadSkills: on
                    ? current.preloadSkills.filter((name) => !keys.includes(name))
                    : current.preloadSkills,
            };
        });
    };

    const addCustomNames = () => {
        const names = skillNames(customInput);

        if (names.length === 0) {
            return;
        }

        updateDraft((current) =>
            current.mode === "allow"
                ? { ...current, allowList: toggleItems(current.allowList, names, true) }
                : { ...current, denyList: toggleItems(current.denyList, names, true) },
        );
        setCustomInput("");
    };

    const preloadNames = [
        ...new Set([
            ...available.map(({ name }) => name),
            ...draft.preloadSkills,
            ...extraListNames,
        ]),
    ];
    const preloadItems = sortSkillItems(
        preloadNames.map((name) => {
            const picked = draft.preloadSkills.includes(name);
            const blocked = blockedSet.has(name);
            const info = catalogueByName.get(name);

            return {
                key: name,
                section: info ? (info.category ?? "General") : "Custom",
                on: picked,
                tone: blocked ? "warn" : undefined,
                note: blocked ? "blocked" : undefined,
                title: info?.description ?? name,
                disabled: !picked && remainingSlots === 0,
            };
        }),
    );

    const onPreloadChange = (keys, on) => {
        updateDraft((current) => {
            if (!on) {
                return {
                    ...current,
                    preloadSkills: current.preloadSkills.filter((name) => !keys.includes(name)),
                };
            }

            const slots = Math.max(0, maxSkills - current.preloadSkills.length);
            const additions = keys
                .filter((name) => !current.preloadSkills.includes(name))
                .slice(0, slots);

            return {
                ...current,
                preloadSkills: [...current.preloadSkills, ...additions],
            };
        });
    };

    const allowBlocked = (name) => {
        updateDraft((current) =>
            current.mode === "allow"
                ? { ...current, allowList: toggleItems(current.allowList, [name], true) }
                : { ...current, denyList: current.denyList.filter((item) => item !== name) },
        );
    };

    const removeBlocked = (name) => {
        updateDraft((current) => ({
            ...current,
            preloadSkills: current.preloadSkills.filter((item) => item !== name),
        }));
    };

    return html`<fieldset class="bot-tab-body skill-form" data-part="bot-skills" disabled=${disabled}>
        ${
            (hasFile || (draft.folderRows?.length ?? 0) > 0) &&
            html`<${SkillFoldersList}
                title="Folders"
                info="Extra folders loaded for this bot before Pi's built-in places. The Computer is one shared container, so bound folders are readable by any Computer bot's tools."
                rows=${draft.folderRows ?? []}
                limit=${saved.folders?.limits?.max ?? 8}
                editable=${Boolean(saved.folders?.editable)}
                readOnlyReason=${saved.folders?.why ?? ""}
                botId=${botId}
                busy=${foldersLoading}
                busyLabel=${foldersLoading ? "Updating catalogue…" : ""}
                externalError=${foldersError}
                onClearError=${onClearFoldersError}
                primaryAdd=${false}
                dirtyGuard=${anyDirty}
                canSaveAndOpen=${canSave}
                disabled=${disabled}
                onAdd=${(row) =>
                    onPreviewFolders([...(draft.folderRows ?? []), row], { validateAdd: true })}
                onRemove=${(path) =>
                    onPreviewFolders((draft.folderRows ?? []).filter((each) => each.path !== path))}
                onOpenComputer=${onOpenComputer}
                onSaveAndOpenComputer=${onSaveAndOpenComputer}
            />`
        }
        <div class="bot-skill-head">
            <span class="label label-info">
                <span>Skills</span>
                <${InfoTip} label="Skills">
                    Applies to new chats. Use Apply file to original chat to update it too.
                <//>
                <${FileKeyNote} keys=${["skills"]} fileKeys=${fileKeys} />
            </span>
            ${
                canReloadOriginal &&
                html`<span class="bot-reload-row">
                    <button
                        class="button small"
                        type="button"
                        disabled=${reloading}
                        onClick=${onReloadOriginal}
                    >
                        ${reloading ? "Applying…" : "Apply file to original chat"}
                    </button>
                    <${InfoTip} label="Apply file to original chat">
                        Reloads all of this bot's agent file settings into the original session.
                    <//>
                </span>`
            }
        </div>
        ${saved.notices?.length > 0 && html`<p class="warn small">${saved.notices.join(" ")}</p>`}
        ${
            saved.catalogueUnavailable &&
            html`<p class="warn small">Skill catalogue unavailable. You can still edit names.</p>`
        }
        <div class="segmented" role="radiogroup" aria-label="Skill access">
            ${SKILL_MODES.map(
                ({ id: modeId, label }) => html`<button
                    key=${modeId}
                    type="button"
                    role="radio"
                    class=${draft.mode === modeId ? "on" : ""}
                    aria-checked=${String(draft.mode === modeId)}
                    onClick=${() => {
                        setAutoFlipped(false);
                        setAutoFlipPreloads([]);
                        updateDraft((current) => ({ ...current, mode: modeId }));
                    }}
                >
                    ${label}
                </button>`,
            )}
        </div>
        ${
            autoFlipped &&
            draft.mode === "deny" &&
            html`<div class="bot-skill-flip-banner" role="status">
                <span class="small"
                    >Switched to <strong>All except these</strong> so you can exclude individual
                    skills.</span
                >
                <button
                    type="button"
                    class="text-action"
                    onClick=${() => {
                        const restore = autoFlipPreloads;

                        setAutoFlipped(false);
                        setAutoFlipPreloads([]);
                        updateDraft((current) => {
                            const max = saved.limits?.maxPreloadSkills ?? 16;
                            const merged = [...current.preloadSkills];

                            for (const name of restore) {
                                if (!merged.includes(name) && merged.length < max) {
                                    merged.push(name);
                                }
                            }

                            return {
                                ...current,
                                mode: "all",
                                denyList: [],
                                preloadSkills: merged,
                            };
                        });
                    }}
                >
                    Reset to All
                </button>
            </div>`
        }
        <${ChipSet}
            title=${
                draft.mode === "allow"
                    ? "Allowed skills"
                    : draft.mode === "deny"
                      ? "Excluded skills"
                      : "All skills"
            }
            info=${
                draft.mode === "allow"
                    ? "Only these skills are available to this bot."
                    : draft.mode === "deny"
                      ? "All skills except these are available, including future skills when none are excluded."
                      : "Every skill is active. Toggle any skill or folder off to exclude it."
            }
            empty="No skills."
            collapsible=${true}
            sectionSwitch=${true}
            invertSectionSwitch=${draft.mode === "deny"}
            openSections=${autoOpenSections}
            items=${listItems}
            onChange=${onListChange}
        />
        ${
            draft.mode !== "all" &&
            html`<div class="bot-skill-add">
                <input
                    aria-label="Add a skill name"
                    value=${customInput}
                    autocomplete="off"
                    autocapitalize="off"
                    spellcheck="false"
                    placeholder="Add a name (comma separated)"
                    onInput=${(event) => setCustomInput(event.currentTarget.value)}
                    onKeyDown=${(event) => {
                        if (event.key === "Enter") {
                            event.preventDefault();
                            addCustomNames();
                        }
                    }}
                />
                <button
                    type="button"
                    class="button small"
                    disabled=${customInput.trim() === ""}
                    onClick=${addCustomNames}
                >
                    Add
                </button>
            </div>`
        }
        ${
            blockedPreloads.length > 0 &&
            html`<div class="warn small bot-skill-blocked" role="alert">
                <p>
                    Preloaded skills blocked by this bot's list. Remove from preload or allow before
                    saving Skills:
                </p>
                <div class="bot-skill-blocked-list">
                    ${blockedPreloads.map(
                        (name) => html`<span key=${name} class="bot-skill-blocked-item">
                            <code>${name}</code>
                            <button
                                type="button"
                                class="button small"
                                onClick=${() => allowBlocked(name)}
                            >
                                Allow
                            </button>
                            <button
                                type="button"
                                class="button small"
                                onClick=${() => removeBlocked(name)}
                            >
                                Remove
                            </button>
                        </span>`,
                    )}
                </div>
            </div>`
        }
        <${ChipSet}
            title="Preload skills"
            info="Loaded into every new session of this bot. Picking a preload allows it automatically."
            empty="No skills."
            collapsible=${true}
            openSections=${autoOpenSections}
            allowAll=${false}
            maxAdd=${remainingSlots}
            items=${preloadItems}
            onChange=${onPreloadChange}
        />
        <${PreloadFeedback}
            saved=${saved}
            names=${draft.preloadSkills}
            preview=${preview}
            blocked=${blockedPreloads}
        />
    </fieldset>`;
}

function distinctEligible(list) {
    return [...new Set(list.filter(({ available }) => available).map(({ name }) => name))];
}

export function buildLocalModel(draft, local, catalogue) {
    const defaults = draft.profileDefaults;
    const knownGroups = catalogue?.groups ?? [];
    const recommended = (catalogue?.recommended ?? []).filter(
        ({ kind }) => kind === "plugin" || kind === "evals",
    );
    const builtInOrContributedTools = new Set(
        knownGroups
            .filter((group) => group.builtIn || (group.extensions?.length ?? 0) > 0)
            .flatMap((group) => (group.tools ?? []).map(({ name }) => name)),
    );
    const visiblePlugins = recommended.filter((row) => {
        if (row.kind === "evals" || local.toolGroups.includes(row.id)) {
            return true;
        }

        const members = [...new Set((row.members ?? []).map(({ name }) => name))];

        return (
            members.length === 0 || !members.every((name) => builtInOrContributedTools.has(name))
        );
    });

    const eligibleById = new Map();

    for (const group of knownGroups) {
        eligibleById.set(group.id, distinctEligible(group.tools ?? []));
    }

    for (const row of recommended) {
        eligibleById.set(
            row.id,
            distinctEligible((row.members ?? []).filter(({ type }) => type === "local")),
        );
    }

    const derived = new Set(local.toolGroups.flatMap((groupId) => eligibleById.get(groupId) ?? []));
    const excludedSet = new Set(local.excludeTools);
    const seedRows = new Set(
        (defaults?.rows ?? [])
            .filter(({ available, provenance }) => available && provenance?.[0] !== "excluded")
            .map(({ name }) => name),
    );

    const effectiveOn = (name, available) => {
        if (!available || excludedSet.has(name)) {
            return false;
        }

        if (local.usesDefaults) {
            return toolMap.get(name)?.defaultOn === true;
        }

        if (!local.localEdited && !local.fromRecipe && defaults?.rows) {
            return seedRows.has(name);
        }

        return local.explicitTools.includes(name) || derived.has(name);
    };

    const coveredByCatalogue = new Set([
        ...knownGroups.flatMap((group) => (group.tools ?? []).map(({ name }) => name)),
        ...recommended.flatMap((row) =>
            (row.members ?? []).filter(({ type }) => type === "local").map(({ name }) => name),
        ),
    ]);

    const toolMap = new Map();

    for (const tool of draft.tools ?? []) {
        toolMap.set(tool.name, tool);
    }

    for (const row of defaults?.rows ?? []) {
        if (!toolMap.has(row.name)) {
            toolMap.set(row.name, { name: row.name, available: row.available });
        }
    }

    for (const name of [...local.explicitTools, ...local.excludeTools]) {
        if (!toolMap.has(name)) {
            toolMap.set(name, { name, available: false });
        }
    }

    const allTools = [...toolMap.values()].sort(
        (a, b) => Number(!a.available) - Number(!b.available) || a.name.localeCompare(b.name),
    );
    const groupedTools =
        catalogue === null ? allTools : allTools.filter(({ name }) => coveredByCatalogue.has(name));
    const otherTools =
        catalogue === null ? [] : allTools.filter(({ name }) => !coveredByCatalogue.has(name));

    return {
        knownGroups,
        recommended,
        visiblePlugins,
        eligibleById,
        derived,
        excludedSet,
        effectiveOn,
        allTools,
        groupedTools,
        otherTools,
    };
}

function BotToolOptions({ core, model, onUpdateLocal, fileKeys }) {
    const { local, catalogue } = core;
    const knownGroups = new Set([
        ...(catalogue?.groups ?? []).map(({ id }) => id),
        ...(catalogue?.recommended ?? []).map(({ id }) => id),
    ]);
    const labelForGroup = (id) =>
        catalogue?.groups?.find((group) => group.id === id)?.label ??
        catalogue?.recommended?.find((group) => group.id === id)?.label ??
        id;

    return html`
        <${SwitchLine}
            label="Default working tools"
            info="Use standard working tools, or choose specific tools."
            on=${local.usesDefaults}
            disabled=${core.catalogue === null && local.toolGroups.length > 0}
            onChange=${(on) => onUpdateLocal({ usesDefaults: on })}
        />
        <${FileKeyNote} keys=${["tools", "excludeTools"]} fileKeys=${fileKeys} />
        ${
            !local.usesDefaults &&
            local.toolGroups.length > 0 &&
            html`<div class="field" data-part="saved-tool-groups">
                <span class="label label-info">
                    <span>Saved tool groups</span>
                    <${FileKeyNote} keys=${["toolGroups"]} fileKeys=${fileKeys} />
                </span>
                <div class="chips">
                    ${local.toolGroups.map((groupId) => {
                        const missing = catalogue !== null && !knownGroups.has(groupId);

                        return html`<button
                            key=${groupId}
                            type="button"
                            class=${`chip on${missing ? " warn" : ""}`}
                            data-saved-group=${groupId}
                            aria-label=${`Remove tool group ${groupId}`}
                            title=${missing ? `${groupId} (missing — click to revoke)` : `Remove ${groupId}`}
                            onClick=${() =>
                                onUpdateLocal({
                                    toolGroups: local.toolGroups.filter((id) => id !== groupId),
                                })}
                        >
                            <span>${labelForGroup(groupId)}${missing ? " · missing" : ""}</span>
                            <span aria-hidden="true">×</span>
                        </button>`;
                    })}
                </div>
            </div>`
        }
        ${
            local.usesDefaults &&
            html`<${ChipSet}
                title="Dormant exclusions"
                info="Exclude tools that are not on by default, in case the defaults change."
                allowAll=${false}
                items=${defaultExclusionItems(model).filter(
                    (item) => !model.allTools.find(({ name }) => name === item.key)?.defaultOn,
                )}
                onChange=${(keys, on) =>
                    onUpdateLocal({
                        excludeTools: toggleItems(local.excludeTools, keys, on),
                    })}
            />`
        }
    `;
}

function hyphenPrefixes(name) {
    const prefixes = [];

    for (let i = name.length - 1; i > 0; i--) {
        if (name[i] === "-" && i < name.length - 1 && name[i - 1] !== "-") {
            prefixes.push(name.slice(0, i));
        }
    }

    return prefixes;
}

export function groupMcpTools(tools) {
    const sorted = [...tools].sort((a, b) => a.name.localeCompare(b.name));
    const exactCounts = new Map();

    for (const tool of sorted) {
        const prefix = hyphenPrefixes(tool.name)[0];

        if (prefix) {
            exactCounts.set(prefix, (exactCounts.get(prefix) ?? 0) + 1);
        }
    }

    const sharedExact = new Set(
        [...exactCounts.entries()].filter(([, count]) => count >= 2).map(([prefix]) => prefix),
    );
    const assigned = new Map();
    const ungrouped = [];

    for (const tool of sorted) {
        const match = hyphenPrefixes(tool.name).find((prefix) => sharedExact.has(prefix));

        if (match) {
            assigned.set(tool.name, match);
        } else {
            ungrouped.push(tool);
        }
    }

    if (ungrouped.length >= 2) {
        const fallbackCounts = new Map();

        for (const tool of ungrouped) {
            for (const prefix of hyphenPrefixes(tool.name)) {
                fallbackCounts.set(prefix, (fallbackCounts.get(prefix) ?? 0) + 1);
            }
        }

        const bucketCounts = new Map();
        const fallbackPick = new Map();

        for (const tool of ungrouped) {
            const match = hyphenPrefixes(tool.name).find(
                (prefix) => (fallbackCounts.get(prefix) ?? 0) >= 2,
            );

            if (match) {
                fallbackPick.set(tool.name, match);
                bucketCounts.set(match, (bucketCounts.get(match) ?? 0) + 1);
            }
        }

        for (const [toolName, prefix] of fallbackPick) {
            if ((bucketCounts.get(prefix) ?? 0) >= 2) {
                assigned.set(toolName, prefix);
            }
        }
    }

    const hasCategories = assigned.size > 0;
    const rank = (category) => (category === "Other" ? 1 : 0);

    return sorted
        .map((tool) => ({
            tool,
            section: hasCategories ? (assigned.get(tool.name) ?? "Other") : undefined,
        }))
        .sort((a, b) => {
            if (a.section !== b.section) {
                const rankDiff = rank(a.section) - rank(b.section);

                if (rankDiff !== 0) {
                    return rankDiff;
                }

                return (a.section ?? "").localeCompare(b.section ?? "");
            }

            return a.tool.name.localeCompare(b.tool.name);
        });
}

function McpGrantChoices({ server, grants, toggle, jumpTool }) {
    const { name, tools, description } = server;
    const items = groupMcpTools(tools).map(({ tool, section }) => {
        const entry = `${name}:${tool.name}`;

        return {
            key: entry,
            label: tool.name,
            section,
            on: covered(grants, entry),
            tone: tool.exposure === "hidden" ? "dim" : undefined,
            note: tool.exposure === "codemode" ? undefined : tool.exposure,
            title: `${tool.name} · ${tool.exposure}`,
        };
    });

    const section = items.find(({ key }) => key === jumpTool)?.section;

    return html`<div class="bot-mcp-group">
        <${SwitchLine}
            label=${`All tools from ${name}`}
            on=${grants.includes(name)}
            onChange=${(on) => toggle(name, on)}
        />
        <${ChipSet}
            title=${name}
            info=${description || undefined}
            empty="No tools discovered."
            collapsible=${true}
            openSections=${section ? [section] : undefined}
            items=${items}
            onChange=${(keys, on) => toggle(keys, on, true)}
        />
    </div>`;
}

function BotMcpTools({ mcp, text, change, fileKeys, jumpTool }) {
    const grants = mcpGrants(text, mcp.grants);
    const servers = mcp.servers.filter(({ enabled, tools }) => enabled && tools !== undefined);

    const toggle = (entries, on, exact = false) => {
        if (exact) {
            change(toggleMcpTools(grants, entries, on).join("\n"));

            return;
        }

        const list = Array.isArray(entries) ? entries : [entries];
        const set = new Set(list);
        const next = on
            ? [...new Set([...grants, ...list])]
            : grants.filter((grant) => !set.has(grant));

        change(next.join("\n"));
    };

    return html`<section class="bot-mcp-section" aria-label="MCP tools">
        <div class="label label-info tg-field-head">
            <span>MCP tools</span>
            <${InfoTip} label="MCP tools">
                Use a server, server:tool-glob, or !server:exact-tool (exclude). One entry per line
                or comma. All and None change only exact picks.${!mcp.enabled ? " MCP Servers extension is off." : ""}${
                    mcp.codemodeOff
                        ? " Codemode extension is off; tools exposed through Codemode are unavailable."
                        : ""
                }
            <//>
            <${FileKeyNote} keys=${["mcp"]} fileKeys=${fileKeys} />
            ${!mcp.enabled && html`<span class="chip warn">MCP off</span>`}
            ${mcp.codemodeOff && html`<span class="chip warn">Codemode off</span>`}
        </div>
        <label class="field">
            <span class="label">MCP grants</span>
            <textarea
                data-part="mcp-grant-editor"
                rows="3"
                value=${text}
                autocapitalize="off"
                spellcheck="false"
                placeholder="analytics:report-*, search"
                onInput=${(event) => change(event.currentTarget.value)}
            ></textarea>
        </label>
        ${servers.map(
            (server) => html`<${McpGrantChoices}
                key=${server.name}
                server=${server}
                grants=${grants}
                toggle=${toggle}
                jumpTool=${jumpTool}
            />`,
        )}
    </section>`;
}

function BotCodemodeTools({ summary, text, change }) {
    const counts = [
        `${summary.direct} direct`,
        `${summary.codemode} Codemode`,
        `${summary.deferred} deferred`,
        `${summary.hidden} hidden`,
        `~${summary.estimatedSavedTokens} schema tokens saved`,
    ];

    return html`<section aria-label="Codemode tools">
        <label class="field">
            <span class="label label-info">
                <span>Hide in Codemode</span>
                <${InfoTip} label="Hide in Codemode">
                    Local tool names, separated by commas. Only allowed tools that are not deferred
                    can be hidden. Current exposure: ${counts.join(" · ")}.
                <//>
            </span>
            <input
                value=${text}
                autocapitalize="off"
                spellcheck="false"
                placeholder="artifact, desktop"
                onInput=${(event) => change(event.currentTarget.value)}
            />
        </label>
    </section>`;
}

const DIFF_INLINE_LIMIT = 4;

function recipeLocalPicks(recipe, toolsView) {
    if (!recipe.allTools) {
        return {
            usesDefaults: recipe.tools === null,
            tools: recipe.tools,
            toolGroups: recipe.toolGroups,
        };
    }

    const tools = toolsView.tools
        .filter(({ templateEligible }) => templateEligible)
        .map(({ name }) => name);

    return { usesDefaults: false, tools, toolGroups: [] };
}

function defaultExclusionItems(model) {
    return model.allTools.map(({ name, available, templateEligible }) => {
        const excluded = model.excludedSet.has(name);
        let note;
        let tone;

        if (excluded) {
            note = "excluded";
            tone = "warn";
        } else if (!available) {
            note = "unavailable";
            tone = "dim";
        } else if (templateEligible && !model.effectiveOn(name, available)) {
            note = "off by default";
            tone = "dim";
        }

        return {
            key: name,
            on: excluded,
            tone,
            note,
            title: `${name} · ${note ?? "tap to exclude"}`,
        };
    });
}

function summarizeLocalNames(names, limit, shown, label) {
    if (names.length <= limit) {
        return names.join(", ");
    }

    return `${names.length} ${label} (${names.slice(0, shown).join(", ")}, +${names.length - shown})`;
}

function summarizeRecipeLocal(recipe, catalogue) {
    const groupMap = new Map(
        (catalogue?.groups ?? []).map((group) => [group.id, group.label ?? group.id]),
    );
    const groupLabels = (recipe.toolGroups ?? []).map(
        (groupId) => groupMap.get(groupId) ?? groupId,
    );
    const extraTools = recipe.tools ?? [];
    const excluded = recipe.excludeTools ?? [];
    let mode;

    if (recipe.allTools) {
        mode = "Everything installed (grows)";
    } else if (recipe.tools === null) {
        mode = "default working tools (grows)";
    }

    const inclusion =
        mode ??
        [
            summarizeLocalNames(groupLabels, 2, 2, "groups"),
            summarizeLocalNames(extraTools, 4, 3, "tools"),
        ]
            .filter(Boolean)
            .join(" + ");
    const exclusion = excluded.length > 0 ? `− ${excluded.join(", ")}` : "";

    return {
        local: [inclusion, exclusion].filter(Boolean).join(" ") || "none",
        mode,
        groupLabels,
        extraTools,
        excluded,
    };
}

function summarizeRecipeMcp(mcpEntries) {
    const { grantsAdded, deniesAdded } = mcpDiff({ added: mcpEntries, removed: [] });
    const liveMcp = new Set(
        grantsAdded.filter((grant) => !grant.includes(":") || grant.includes("*")),
    );
    const exactByServer = new Map();
    const denied = new Set(deniesAdded);

    for (const grant of grantsAdded) {
        if (liveMcp.has(grant) || denied.has(grant)) {
            continue;
        }

        const colon = grant.indexOf(":");
        const server = grant.slice(0, colon);
        const tool = grant.slice(colon + 1);
        const list = exactByServer.get(server) ?? [];

        list.push({ name: tool });
        exactByServer.set(server, list);
    }

    const familyCounts = [];

    for (const [server, tools] of exactByServer) {
        const grouped = groupMcpTools(tools);
        const counts = new Map();

        for (const { tool, section } of grouped) {
            const family = section && section !== "Other" ? section : `${server}:${tool.name}`;

            counts.set(family, (counts.get(family) ?? 0) + 1);
        }

        for (const [family, count] of counts) {
            familyCounts.push({ server, family, count });
        }
    }

    familyCounts.sort((a, b) => b.count - a.count || a.family.localeCompare(b.family));
    const exactTotal = [...exactByServer.values()].reduce((sum, list) => sum + list.length, 0);
    const mcpParts = [...liveMcp].map((grant) => `${grant} (grows)`);

    if (exactTotal > 0) {
        const top = familyCounts
            .slice(0, 3)
            .map(({ family, count }) => `${family} ${count}`)
            .join(", ");
        const rest = familyCounts.length > 3 ? `, +${familyCounts.length - 3}` : "";

        mcpParts.push(`${exactTotal} (${top}${rest})`);
    }

    if (denied.size > 0) {
        mcpParts.push(`${denied.size} excluded`);
    }

    return {
        text: mcpParts.length > 0 ? mcpParts.join(" · ") : "none",
        liveMcp: [...liveMcp],
        exactTotal,
        familyCounts,
        denies: deniesAdded.map((grant) => `!${grant}`),
    };
}

/** Summarize a template recipe into 3 scannable lines + expandable details from the live catalogue. */
export function summarizeRecipe(recipe, catalogue) {
    const { local, ...localDetail } = summarizeRecipeLocal(recipe, catalogue);
    const { text, ...mcpDetail } = summarizeRecipeMcp(recipe.mcp ?? []);
    const capEntries = Object.entries(BOT_CAPABILITIES);
    const activeCaps = capEntries
        .filter(([key]) => Boolean(recipe.system?.[key]))
        .map(([, { label }]) => label);
    const capsSummary =
        activeCaps.length === 0
            ? "none"
            : activeCaps.length === capEntries.length
              ? `all ${capEntries.length}`
              : activeCaps.join(", ");

    const skillsSummary =
        recipe.skills !== undefined
            ? recipe.skills.length === 0
                ? "none"
                : `${recipe.skills.length} (${recipe.skills.slice(0, 3).join(", ")}${recipe.skills.length > 3 ? "…" : ""})`
            : recipe.excludeSkills !== undefined && recipe.excludeSkills.length > 0
              ? `all except ${recipe.excludeSkills.length}`
              : null;

    return {
        local,
        mcp: text,
        caps: capsSummary,
        skills: skillsSummary,
        detail: { ...localDetail, ...mcpDetail, activeCaps },
    };
}

/** Expandable summary lines + full breakdown used by both Bot Tools and Settings → Tool templates. */
export function RecipeSpecLines({ summary }) {
    return html`<dl class="tg-spec-lines">
        <div class="tg-spec-line">
            <dt>Local</dt>
            <dd class="mono">${summary.local}</dd>
        </div>
        <div class="tg-spec-line">
            <dt>MCP</dt>
            <dd class="mono">${summary.mcp}</dd>
        </div>
        <div class="tg-spec-line">
            <dt>Caps</dt>
            <dd>${summary.caps}</dd>
        </div>
        ${
            summary.skills &&
            html`<div class="tg-spec-line">
                <dt>Skills</dt>
                <dd class="mono">${summary.skills}</dd>
            </div>`
        }
    </dl>`;
}

export function RecipeSpecDrawer({ summary, description }) {
    const { detail } = summary;
    const mcpText = [
        ...detail.liveMcp.map((grant) => `${grant} (all, grows)`),
        ...detail.familyCounts.map(({ family, count }) => `${family} (${count})`),
        ...detail.denies,
    ];

    return html`<div class="tg-spec-drawer">
        ${description && html`<p class="muted small tg-desc">${description}</p>`}
        <dl class="tg-kv tg-spec-kv">
            ${
                detail.mode
                    ? html`<span>Local</span>
                          <strong class="tg-kv-val mono">${detail.mode}</strong>`
                    : html`<span>Groups</span>
                          <strong class="tg-kv-val mono">
                              ${
                                  detail.groupLabels.length > 0
                                      ? detail.groupLabels.join(", ")
                                      : "none"
                              }
                          </strong>
                          ${
                              detail.extraTools.length > 0 &&
                              html`<span>Extra tools</span>
                              <strong class="tg-kv-val mono">
                                  ${detail.extraTools.join(", ")}
                              </strong>`
                          }`
            }
            ${
                detail.excluded.length > 0 &&
                html`<span>Excluded</span>
                <strong class="tg-kv-val mono">${detail.excluded.join(", ")}</strong>`
            }
            <span>MCP</span>
            <strong class="tg-kv-val mono">
                ${mcpText.length > 0 ? mcpText.join(", ") : "none"}
            </strong>
            <span>Capabilities</span>
            <strong class="tg-kv-val">
                ${detail.activeCaps.length > 0 ? detail.activeCaps.join(", ") : "none"}
            </strong>
        </dl>
    </div>`;
}

/** One line of a template diff: verb, count, and inline mono names (expandable when long). */
export function DiffLine({ label, names, widens = false }) {
    const [open, setOpen] = useState(false);

    if (names.length === 0) {
        return null;
    }

    const long = names.length > DIFF_INLINE_LIMIT;
    const shown = open || !long ? names : names.slice(0, DIFF_INLINE_LIMIT - 1);

    return html`<div class=${`tg-delta-row ${widens ? "widens" : ""}`}>
        <div class="tg-delta-head">
            <span class="tg-delta-label">${label}</span>
            <span class="chip-set-count">${names.length}</span>
            ${
                long &&
                html`<button
                    type="button"
                    class="tg-delta-toggle"
                    aria-expanded=${open ? "true" : "false"}
                    aria-label=${`${open ? "Hide" : "Show"} all ${label}`}
                    onClick=${() => setOpen((current) => !current)}
                >
                    <span>${open ? "Less" : `+${names.length - shown.length} more`}</span>
                    <${Icon} name="chevron" size=${13} />
                </button>`
            }
        </div>
        <p class="mono small tg-delta-names">${shown.join(", ")}</p>
    </div>`;
}

const capabilityLabel = (key) => BOT_CAPABILITIES[key]?.label ?? key;

/** What a Save of this preview changes: additions first, as they widen what the bot may use. */
function TemplateDiff({ preview }) {
    const { diff, skipped, originalSession, grows = [] } = preview;
    const turnsOn = diff.system.filter(({ to }) => to === true).map(({ key }) => key);
    const turnsOff = diff.system.filter(({ to }) => to !== true).map(({ key }) => key);
    const skippedNames = skipped
        ? [
              ...(skipped.tools ?? []),
              ...(skipped.groups ?? []).map((group) => `group ${group}`),
              ...(skipped.mcp ?? []),
          ]
        : [];
    const origDiff = originalSession?.diff;
    const origAdded = origDiff
        ? [
              ...origDiff.local.added,
              ...origDiff.mcp.added,
              ...origDiff.live.added,
              ...origDiff.system
                  .filter(({ to }) => to === true)
                  .map(({ key }) => capabilityLabel(key)),
          ]
        : [];
    const gains = originalSession?.added;
    const originalGains =
        origAdded.length > 0
            ? origAdded
            : gains
              ? [...gains.local, ...gains.mcp, ...gains.live, ...gains.system.map(capabilityLabel)]
              : [];
    const widensAny = [diff.local.added, diff.mcp.added, diff.live.added, turnsOn].some(
        (list) => list.length > 0,
    );
    const changes =
        widensAny ||
        [diff.local.removed, diff.mcp.removed, diff.live.removed, turnsOff].some(
            (list) => list.length > 0,
        );

    return html`<div class="tg-delta bot-template-diff" data-part="template-diff">
        ${!changes && html`<p class="muted small">Nothing to change.</p>`}
        ${widensAny && html`<div class="tg-delta-section warn">Widens access</div>`}
        <${DiffLine} widens label="Adds tools" names=${diff.local.added} />
        <${DiffLine} widens label="Adds MCP tools" names=${diff.mcp.added} />
        <${DiffLine} widens label="Grows on its own" names=${diff.live.added} />
        <${DiffLine} widens label="Turns on" names=${turnsOn.map(capabilityLabel)} />
        <${DiffLine} label="Removes tools" names=${diff.local.removed} />
        <${DiffLine} label="Removes MCP tools" names=${diff.mcp.removed} />
        <${DiffLine} label="Stops growing" names=${diff.live.removed} />
        <${DiffLine} label="Turns off" names=${turnsOff.map(capabilityLabel)} />
        ${
            grows.length > 0 &&
            html`<${DiffLine}
                label="Keeps growing on its own"
                names=${grows.filter((name) => !diff.live.added.includes(name))}
            />`
        }
        <${DiffLine} label="Skipped, not available here" names=${skippedNames} />
        ${
            skipped?.linked &&
            html`<${DiffLine} label="Skipped, linked in the file" names=${skipped.linked} />`
        }
        ${
            originalGains.length > 0 &&
            (originalSession?.differs || origDiff) &&
            html`<p class="error-box small" role="note">
                The current chat has narrower settings and gains these too:
                ${" "}<span class="mono">${originalGains.join(", ")}</span>
            </p>`
        }
    </div>`;
}

/** Edit bot → Tools: live template inheritance (follow, per-field overrides, reset, detach, compare). */
/**
 * A bot saved by an older Nadi as a live template follower. Its tools stay under the template until Detach, which
 * keeps the access it has now; tool edits wait until then.
 */
function LegacyFollowCard({ botId, core }) {
    const label = savedTemplateBinding(core.toolsView);
    const [preview, setPreview] = useState(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");

    if (label?.mode !== "follow") {
        return null;
    }

    const url = `bots/${botId}/tools`;

    const run = (work) => {
        setBusy(true);
        setError("");
        work()
            .catch((failure) => {
                setPreview(null);
                setError(failure?.message ?? String(failure));
            })
            .finally(() => setBusy(false));
    };

    const review = () =>
        run(async () => setPreview(await api(`${url}/template-preview`, { action: "detach" })));
    const confirm = () =>
        run(async () => {
            const view = await api(`${url}/template`, {
                action: "detach",
                revision: preview.revision,
            });

            setPreview(null);
            core.syncAfterCoreSave(view, null, null);
            notify("info", `Detached from ${label.label ?? label.id}.`);
        });

    return html`<div class="tg-card tg-template-summary" data-part="legacy-follow">
        <div class="tg-card-head">
            <div class="tg-heading">
                <span class="tg-title">
                    Follows ${label.label ?? label.id ?? "a template"} live
                </span>
                ${
                    label.unresolvedTemplate
                        ? html`<span class="chip err">Unresolved</span>`
                        : html`<span class="chip warn">Legacy</span>`
                }
            </div>
        </div>
        <p class="muted small">
            Templates now apply once, when you save them. Detach to edit this bot's tools here; it
            keeps the access it has now.
        </p>
        ${
            label.unresolvedTemplate &&
            html`<p class="error small" data-part="unresolved-template-banner" role="alert">
                The template can't be read, so its tools are off. Fix the templates file, then
                detach.
            </p>`
        }
        ${
            preview &&
            html`<div class="label">Detach preview</div>
                <${TemplateDiff} preview=${preview} />`
        }
        ${error && html`<p class="error small" role="alert">${error}</p>`}
        <div class="tg-inline-actions">
            ${
                preview
                    ? html`<button
                              type="button"
                              class="button small primary"
                              data-action="confirm-detach"
                              disabled=${busy}
                              onClick=${confirm}
                          >
                              Detach now
                          </button>
                          <button
                              type="button"
                              class="text-action"
                              disabled=${busy}
                              onClick=${() => setPreview(null)}
                          >
                              Cancel
                          </button>`
                    : html`<button
                          type="button"
                          class="button small"
                          data-action="detach"
                          disabled=${busy || label.unresolvedTemplate}
                          onClick=${review}
                      >
                          Detach (keep current access)
                      </button>`
            }
        </div>
    </div>`;
}

const DIAG_VERDICT = {
    extension_off: { label: "Extension is off", tone: "err", group: "blocked" },
    excluded: { label: "Explicitly excluded", tone: "err", group: "blocked" },
    not_granted: { label: "Not granted", tone: "err", group: "blocked" },
    placement: { label: "Placement restriction", tone: "err", group: "blocked" },
    older_chat: { label: "Older permissions", tone: "warn", group: "blocked" },
    not_exposed: { label: "Not exposed", tone: "warn", group: "blocked" },
    deferred: { label: "Deferred", tone: "warn", group: "deferred" },
    direct_turn_unchecked: {
        label: "Direct · turn eligibility not checked",
        tone: "warn",
        group: "available",
    },
    available: { label: "Available", tone: "ok", group: "available" },
    unknown: { label: "Not recognized", tone: "warn", group: "blocked" },
};

function diagnoseVerdict(item) {
    const code = item.blockers?.[0]?.code ?? item.code;

    if (code === "deferred") {
        const via = item.exposure === "codemode" ? "Codemode" : "tool_search";

        return { label: `Available via ${via}`, tone: "warn", group: "deferred" };
    }

    return DIAG_VERDICT[code] ?? { label: code, tone: "warn", group: "blocked" };
}

const DIAG_FILTERS = [
    { id: "all", label: "All" },
    { id: "blocked", label: "Blocked" },
    { id: "deferred", label: "Deferred" },
    { id: "available", label: "Available" },
];

const DIAG_ACTIONS = {
    extensions: "Open Extensions",
    template: "Open template",
    bot_tools: "Open bot tools",
    bot_mcp: "Open bot tools",
    new_chat: "Start a new chat",
};

function isBotEditorAction({ kind }) {
    return kind === "bot_tools" || kind === "bot_mcp";
}

function DiagnosisBlocker({ blocker, onAction, dirty }) {
    const { reason, action } = blocker;

    return html`<li>
        <div>${reason}</div>
        ${
            action &&
            html`<button
                type="button"
                class="button small"
                disabled=${dirty && !isBotEditorAction(action)}
                onClick=${() => onAction(action)}
            >
                ${DIAG_ACTIONS[action.kind]}
            </button>`
        }
    </li>`;
}

function DiagnosisRow({ item, onAction, dirty }) {
    const { label, tone } = diagnoseVerdict(item);
    const blockers = item.blockers ?? [];
    const needsCleanDraft =
        dirty && blockers.some(({ action }) => action && !isBotEditorAction(action));
    // The turn note already says what an unchecked direct turn would say.
    const verdictShown = item.code !== "direct_turn_unchecked" || !item.turnNote;

    return html`<div class="tg-diag-row" data-diag-tool=${item.tool}>
        <div class="tg-diag-head">
            <span class=${`chip tg-diag-verdict ${tone}`}>${label}</span>
            <code class="tg-diag-tool">${item.tool}</code>
        </div>
        ${
            blockers.length > 0
                ? html`<ol class="tg-diag-blockers">
                      ${blockers.map(
                          (blocker) => html`<${DiagnosisBlocker}
                              key=${blocker.code}
                              blocker=${blocker}
                              onAction=${(action) => onAction(action, item.pickerKey ?? item.tool)}
                              dirty=${dirty}
                          />`,
                      )}
                  </ol>`
                : verdictShown &&
                  html`<p class="small muted tg-diag-reason">
                      ${item.reason}
                      ${item.nextStep && html`<span> ${item.nextStep}</span>`}
                  </p>`
        }
        ${item.turnNote && html`<p class="muted small tg-diag-reason">${item.turnNote}</p>`}
        ${
            needsCleanDraft &&
            html`<p class="muted small tg-diag-reason">Save or cancel your bot edits first.</p>`
        }
    </div>`;
}

function DiagnosisToolbar({ query, filter, setFilter, searchRef, changeQuery }) {
    return html`<div class="tg-diag-toolbar">
        <label class="search">
            <${Icon} name="search" size=${15} />
            <input
                ref=${searchRef}
                type="search"
                aria-label="Search tools to diagnose"
                placeholder="Search tool (e.g. antigravity, write)…"
                value=${query}
                onInput=${(event) => changeQuery(event.currentTarget.value)}
            />
            ${
                query !== "" &&
                html`<button
                    type="button"
                    class="icon-button small"
                    aria-label="Clear search"
                    onClick=${() => changeQuery("")}
                >
                    <${Icon} name="close" size=${13} />
                </button>`
            }
        </label>
        <div class="chips tg-diag-filters" role="group" aria-label="Filter diagnosis by state">
            ${DIAG_FILTERS.map(
                ({ id, label }) => html`<button
                    key=${id}
                    type="button"
                    class=${`chip pick ${filter === id ? "on" : ""}`}
                    aria-pressed=${filter === id ? "true" : "false"}
                    onClick=${() => setFilter(id)}
                >
                    ${filter === id && html`<${Icon} name="check" size=${13} />`}
                    <span>${label}</span>
                </button>`,
            )}
        </div>
    </div>`;
}

function BotToolDiagnoseSubSheet({ botId, chatId, returnFocusTo, onClose, onAction, dirty }) {
    const [query, setQuery] = useState("");
    const [showCapabilities, setShowCapabilities] = useState(false);
    const [filter, setFilter] = useState("all");
    const [items, setItems] = useState([]);
    const [total, setTotal] = useState(0);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    const searchRef = useRef(null);
    const reqTokenRef = useRef(0);

    const changeQuery = (text) => {
        if (text !== query) {
            reqTokenRef.current++;
            setLoading(true);
            setError("");
            setQuery(text);
        }
    };

    useEffect(() => {
        const token = ++reqTokenRef.current;
        const trimmed = query.trim();
        const delay = trimmed === "" ? 0 : 140;
        const timer = setTimeout(() => {
            setLoading(true);
            setError("");
            const params = new URLSearchParams({ q: trimmed });

            if (chatId !== undefined) {
                params.set("conversationId", String(chatId));
            }

            api(`bots/${botId}/tools/diagnose?${params.toString()}`)
                .then(async (res) => {
                    if (token !== reqTokenRef.current) {
                        return;
                    }

                    if (
                        trimmed !== "" &&
                        !trimmed.includes(" ") &&
                        (res.tools?.length ?? 0) === 0
                    ) {
                        const exactParams = new URLSearchParams({ tool: trimmed });

                        if (chatId !== undefined) {
                            exactParams.set("conversationId", String(chatId));
                        }

                        const single = await api(
                            `bots/${botId}/tools/diagnose?${exactParams.toString()}`,
                        );

                        if (token !== reqTokenRef.current) {
                            return;
                        }

                        setItems([single]);
                        setTotal(1);
                    } else {
                        setItems(res.tools ?? []);
                        setTotal(res.total ?? res.tools?.length ?? 0);
                    }

                    setLoading(false);
                })
                .catch((failure) => {
                    if (token === reqTokenRef.current) {
                        setError(failure.message ?? "Could not diagnose tools.");
                        setLoading(false);
                    }
                });
        }, delay);

        return () => {
            clearTimeout(timer);
            reqTokenRef.current++;
        };
    }, [botId, chatId, query]);

    const visible = items.filter((item) => {
        if (filter === "all") {
            return true;
        }

        return diagnoseVerdict(item).group === filter;
    });

    return html`<${SubSheet}
        title="Why isn't this available?"
        subtitle=${chatId !== undefined ? `Chat #${chatId}` : undefined}
        sheetClass="tg-diagnose-subsheet"
        toolbar=${html`<${DiagnosisToolbar} ...${{ query, filter, setFilter, searchRef, changeQuery }} />`}
        focusRef=${searchRef}
        returnFocusTo=${returnFocusTo}
        onClose=${onClose}
    >
        <button type="button" class="chip-set-cat-toggle" aria-expanded=${showCapabilities}
            onClick=${() => setShowCapabilities((open) => !open)}>
            <${Icon} name="chevron" size=${14} />Capabilities in this room
        </button>
        ${
            showCapabilities &&
            html`<${RoomCapabilities}
            path=${`bots/${botId}/tools/diagnose?capabilities=1${chatId === undefined ? "" : `&conversationId=${chatId}`}`}
            onAction=${(action, tool) => onAction({ kind: action }, tool)}
            dirty=${dirty}
        />`
        }
        ${error && html`<p class="error small" role="alert">${error}</p>`}
        ${loading && html`<p class="muted small" role="status">Checking tool availability…</p>`}
        ${
            !loading &&
            !error &&
            visible.length === 0 &&
            html`<p class="muted small">
                ${
                    items.length === 0
                        ? `No tools match “${query.trim()}”.`
                        : `No ${filter} tools match this filter (${total} checked).`
                }
            </p>`
        }
        ${
            !loading &&
            !error &&
            visible.length > 0 &&
            html`<div class="sheet-list tg-diag-list" data-part="diagnose-list">
                ${visible.map(
                    (item) => html`<${DiagnosisRow}
                        key=${item.tool}
                        item=${item}
                        onAction=${onAction}
                        dirty=${dirty}
                    />`,
                )}
            </div>`
        }
    <//>`;
}

function followDiagnosisAction(action, botId, openEditor) {
    if (isBotEditorAction(action)) {
        openEditor();
    } else if (action.kind === "extensions") {
        openSettings("extensions");
    } else if (action.kind === "template") {
        openSettings("ext:nadi-tools-ui:tools", "templates", { templateId: action.id });
    } else if (action.kind === "new_chat") {
        openProfileDraft(botId);
    }
}

function savedSystem(view) {
    return view.profileDefaults?.system ?? view.system;
}

/** The Template row: unsaved tool changes against the saved bot, and the one-shot "Apply template…". */
function presetFor(core, botId, model) {
    const { toolsView, catalogue, local, mcpState } = core;
    const baseline = localDraftFrom(toolsView);
    const savedMcp = profileMcpGrants(toolsView);
    const localUnknown = catalogue === null && local.toolGroups.length > 0;
    const exceptions = toolExceptions({
        local,
        model,
        baseline,
        baselineModel: buildLocalModel(toolsView, baseline, catalogue),
        grants: mcpGrants(mcpState.text, mcpState.seedGrants ?? savedMcp),
        baselineGrants: savedMcp,
        localUnknown,
    });
    const following = savedTemplateBinding(toolsView)?.mode === "follow";
    const draftGrants = mcpGrants(mcpState.text, mcpState.seedGrants ?? savedMcp);
    const removedDenies = savedMcp.filter(
        (entry) => entry.startsWith("!") && !draftGrants.includes(entry),
    );

    return {
        entries: core.templates?.templates ?? [],
        applied: core.appliedTemplate,
        exceptions,
        localUnknown,
        following,
        disabled: following || Boolean(toolsView.profileDefaults?.fileUnavailable),
        onApply: core.applyTemplate,
        onUndo: core.revertToolDraft,
        canUndo:
            Boolean(local.localEdited) ||
            mcpState.edited ||
            Object.keys(core.systemTouched).length > 0,
        notice: html`<${LegacyFollowCard} botId=${botId} core=${core} />
            ${
                removedDenies.length > 0 &&
                html`<div class="tg-delta">
                <${DiffLine} widens label="Stops excluding MCP tools"
                    names=${removedDenies.map((entry) => entry.slice(1))} />
            </div>`
            }
            ${
                core.templateLinked.length > 0 &&
                html`<div class="tg-delta bot-template-diff">
                    <${DiffLine} label="Skipped, linked in the file" names=${core.templateLinked} />
                </div>`
            }`,
    };
}

function toolDraftActions(core) {
    const baseSystem = savedSystem(core.toolsView);

    return {
        onUpdateLocal: (patch) =>
            core.setLocal((current) => ({ ...current, ...patch, localEdited: true })),
        onUpdateMcp: (text) => core.setMcpState((current) => ({ ...current, edited: true, text })),
        onToggleSystem: (name, next) => {
            core.setSystemTouched((current) => {
                const copy = { ...current };

                if (next === Boolean(baseSystem[name])) {
                    delete copy[name];
                } else {
                    copy[name] = next;
                }

                return copy;
            });
        },
    };
}

function BotToolsPanel({ botId, bot, core, chatId, dirty, busy, fileKeys }) {
    const editorRef = useRef(null);
    const draft = core.toolsView;

    if (draft === null) {
        return core.toolsError
            ? html`<p class="error" role="alert">${core.toolsError}</p>`
            : html`<p class="muted small" role="status">Loading tools…</p>`;
    }

    const model = buildLocalModel(draft, core.local, core.catalogue);
    const props = { botId, bot, core, chatId, dirty, fileKeys, model };

    const actions = toolDraftActions(core);

    return html`<${BotGrantScreen}
        ...${props}
        preset=${presetFor(core, botId, model)}
        editorRef=${editorRef}
        busy=${busy}
        ...${actions}
        capabilities=${BOT_CAPABILITIES}
        renderAdvanced=${(openTool, jump, onJumpDone) => html`<${BotToolAdvanced}
            ...${props}
            openTool=${openTool}
            jump=${jump}
            onJumpDone=${onJumpDone}
            followDiagnosisAction=${followDiagnosisAction}
            views=${TOOL_ADVANCED_VIEWS}
        />`}
    />`;
}

const TOOL_ADVANCED_VIEWS = {
    Defaults: BotAdvancedDefaults,
    Diagnose: BotToolDiagnoseSubSheet,
};

function BotAdvancedDefaults({ core, fileKeys, model, jumpTool }) {
    const draft = core.toolsView;
    const { onUpdateLocal, onUpdateMcp } = toolDraftActions(core);

    return html`<${BotToolOptions}
            core=${core}
            model=${model}
            onUpdateLocal=${onUpdateLocal}
            fileKeys=${fileKeys}
        />
        <${BotMcpTools}
            mcp=${{ ...draft.mcp, grants: core.mcpState.seedGrants ?? profileMcpGrants(draft) }}
            text=${core.mcpState.text}
            change=${onUpdateMcp}
            fileKeys=${fileKeys}
            jumpTool=${jumpTool}
        />
        <${BotCodemodeTools}
            summary=${draft.summary}
            text=${core.codemodeState.text}
            change=${(text) => core.setCodemodeState({ edited: true, text })}
        />`;
}

/**
 * A face's picks: its color, and its skin, eyes, and shape, each `""` for the one from its id (`from` says whose). `onPick`
 * gets the one changed, as `{ skin: "clay" }`. Bots' sheet and yours (`me.js`) share it.
 */
export function FacePicks({ color, skin, eyes, shape, from, onPick }) {
    const choice = (label, value, list, key) => html`<label class="bot-pick">
        <span class="label">${label}</span>
        <select
            value=${value}
            aria-label=${label}
            onChange=${(event) => onPick({ [key]: event.currentTarget.value })}
        >
            <option value="">${from}</option>
            ${list.map((each) => html`<option value=${each}>${each}</option>`)}
        </select>
    </label>`;

    return html`<div class="bot-face-picks">
        <label class="bot-pick">
            <span class="label">Color</span>
            <input
                type="color"
                value=${color}
                aria-label="Color"
                onInput=${(event) => onPick({ color: event.currentTarget.value })}
            />
        </label>
        ${choice("Skin", skin, SKINS, "skin")} ${choice("Eyes", eyes, EYES, "eyes")}
        ${choice("Shape", shape, SHAPES, "shape")}
    </div>`;
}

/** An agent file's path from its dot folder on (`.agents/agents/x.md`): enough to find it, without the home folder. */
function shortPath(path) {
    const at = path.search(/\/\.(agents|pi|claude)\//);

    return at === -1 ? path : `~${path.slice(at)}`;
}

/** Normalize owner-store settings from old servers at the browser's read boundary. */
function toolDefaultsSource(view) {
    const source = view.profileDefaults?.source ?? view.source;
    const normalized = source === "noid" ? "nadi" : source;

    // A no-file bot following a template has no agent file revision to bind to; its settings live in Nadi.
    if (view.profileDefaults?.file === undefined && !view.profileDefaults?.fileUnavailable) {
        return "nadi";
    }

    return normalized;
}
