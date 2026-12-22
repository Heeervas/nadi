// Edit bot's close decision and footer; the draft and writes stay with BotSheet.
import { useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { SwitchLine } from "../../shell/controls.js";
import { html, Icon, SheetInfo, Switch } from "../../shell/ui.js";
import { closeSheet } from "../../sessions/stream/store.js";
import { botSectionEntries, ExtensionBotSectionItem } from "../../extensions/extension-ui.js";
import { toggleLocal, toggleLocalBatch } from "./bot-tools.js";

export function useBotSheetClose({
    editing,
    dirty,
    saving,
    question = "Discard unsaved bot edits?",
}) {
    const guardBack = useContext(SheetInfo)?.guardBack;
    const draft = useRef(null);

    draft.current = { editing, dirty, saving, question };
    // Sheet's Escape listener stays installed while the draft changes; every close reads the latest draft.
    const canClose = useCallback(() => {
        const state = draft.current;

        return (
            !state.editing || (!state.saving && (!state.dirty || window.confirm(state.question)))
        );
    }, []);

    useLayoutEffect(() => {
        if (editing && guardBack) {
            guardBack(canClose);

            return () => guardBack(null);
        }
    }, [editing, guardBack, canClose]);

    return useCallback(() => {
        if (!canClose()) {
            return false;
        }

        closeSheet();
    }, [canClose]);
}

// Keep registered `nadi.botSection` views mounted across tabs/folds so their drafts still take part in Save.
export function BotExtensionTab({ bot, active, core, model, busy = false, onSave, onUpdateLocal }) {
    const [openTools, setOpenTools] = useState({});
    const [openSettings, setOpenSettings] = useState({});
    const botProp = useMemo(
        () => ({
            id: bot.id,
            name: bot.name,
            file: bot.file,
            kind: bot.kind,
            main: bot.main === true,
        }),
        [bot.id, bot.name, bot.file, bot.kind, bot.main],
    );
    const moduleKey = (name) => String(name ?? "").replace(/\.[jt]s$/, "");
    const sections = botSectionEntries();
    const sectionsByModule = new Map();

    for (const entry of sections) {
        const key = moduleKey(entry.module);
        const list = sectionsByModule.get(key);

        if (list) {
            list.push(entry);
        } else {
            sectionsByModule.set(key, [entry]);
        }
    }

    const toolByName = new Map((model?.allTools ?? []).map((row) => [row.name, row]));
    const catalogueExts = core?.catalogue?.botExtensions ?? [];
    const seenModules = new Set();
    const rows = catalogueExts.map((ext) => {
        const key = moduleKey(ext.module);

        seenModules.add(key);
        const tools = (ext.tools ?? []).map((tool) => {
            const live = toolByName.get(tool.name);
            const on =
                live && model
                    ? !model.excludedSet.has(tool.name) &&
                      model.effectiveOn(tool.name, live.available)
                    : false;

            return {
                name: tool.name,
                available: live ? live.available : Boolean(tool.available),
                defaultOn: Boolean(live?.defaultOn),
                explicitOnly: Boolean(tool.explicitOnly),
                on,
            };
        });

        return {
            rowKey: key || ext.id,
            id: ext.id,
            module: ext.module,
            label: ext.label,
            description: ext.description,
            tools,
            sections: sectionsByModule.get(key) ?? [],
        };
    });

    for (const [mod, entries] of sectionsByModule) {
        if (!seenModules.has(mod)) {
            rows.push({
                rowKey: mod,
                id: `section:${mod}`,
                module: mod,
                label: entries[0]?.spec.title ?? mod,
                description: "",
                tools: [],
                sections: entries,
            });
        }
    }

    const canEditTools = Boolean(core?.local && model && onUpdateLocal && !busy);

    return html`<div class="bot-ext-sections" data-part="bot-extensions" hidden=${!active}>
        ${
            rows.length === 0
                ? html`<p class="muted small">No per-bot extensions available.</p>`
                : html`<div class="sheet-list" aria-label="Extensions">
                      ${rows.map((ext) => {
                          const onCount = ext.tools.filter((tool) => tool.on).length;
                          const enabled = onCount > 0;
                          const partial = enabled && onCount < ext.tools.length;
                          const hasTools = ext.tools.length > 0;
                          const hasSettings = ext.sections.length > 0;
                          const toolsShown = active && Boolean(openTools[ext.rowKey]);
                          const settingsShown = active && Boolean(openSettings[ext.rowKey]);

                          return html`<div
                              key=${ext.rowKey}
                              class="bot-ext-item"
                              data-extension-id=${ext.id}
                          >
                              <div class="bot-ext-row">
                                  <div class="bot-ext-main">
                                      <span class="bot-ext-title">${ext.label}</span>
                                      ${
                                          ext.description &&
                                          html`<span class="muted small">${ext.description}</span>`
                                      }
                                  </div>
                                  <div class="bot-ext-actions">
                                      ${
                                          hasTools &&
                                          html`<button
                                              type="button"
                                              class=${`bot-ext-icon-btn${toolsShown ? " on" : ""}${partial ? " partial" : ""}`}
                                              data-part="ext-tools-btn"
                                              aria-expanded=${String(toolsShown)}
                                              aria-label=${`${ext.label} tools (${onCount}/${ext.tools.length})`}
                                              title=${`Tools (${onCount}/${ext.tools.length})`}
                                              onClick=${() =>
                                                  setOpenTools((prev) => ({
                                                      ...prev,
                                                      [ext.rowKey]: !prev[ext.rowKey],
                                                  }))}
                                          >
                                              <${Icon} name="wrench" size=${13} />
                                              <span class="mono"
                                                  >${onCount}/${ext.tools.length}</span
                                              >
                                          </button>`
                                      }
                                      ${
                                          hasSettings &&
                                          html`<button
                                              type="button"
                                              class=${`bot-ext-icon-btn${settingsShown ? " on" : ""}`}
                                              data-part="ext-settings-btn"
                                              aria-expanded=${String(settingsShown)}
                                              aria-label=${`${ext.label} settings`}
                                              title=${`${ext.label} settings`}
                                              onClick=${() =>
                                                  setOpenSettings((prev) => ({
                                                      ...prev,
                                                      [ext.rowKey]: !prev[ext.rowKey],
                                                  }))}
                                          >
                                              <${Icon} name="sliders" size=${13} />
                                          </button>`
                                      }
                                      ${
                                          hasTools &&
                                          html`<${Switch}
                                              on=${enabled}
                                              disabled=${
                                                  !canEditTools ||
                                                  ext.tools.every((tool) => !tool.available)
                                              }
                                              label=${`Enable ${ext.label}`}
                                              onChange=${() =>
                                                  onUpdateLocal(
                                                      toggleLocalBatch(
                                                          core.local,
                                                          model,
                                                          ext.tools,
                                                          !enabled,
                                                      ),
                                                  )}
                                          />`
                                      }
                                  </div>
                              </div>
                              ${
                                  hasSettings &&
                                  html`<div
                                      class="bot-ext-subpanel"
                                      data-part="ext-settings-panel"
                                      hidden=${!settingsShown}
                                  >
                                      ${ext.sections.map(
                                          (entry) => html`<${ExtensionBotSectionItem}
                                              key=${entry.key}
                                              entry=${entry}
                                              bot=${botProp}
                                              onSave=${onSave}
                                              hidden=${false}
                                          />`,
                                      )}
                                  </div>`
                              }
                              ${
                                  toolsShown &&
                                  html`<div class="bot-ext-subpanel" data-part="ext-tools-panel">
                                      ${ext.tools.map(
                                          (tool) => html`<div
                                              key=${tool.name}
                                              class="bot-tool-grant"
                                              data-tool-grant=${tool.name}
                                          >
                                              <${SwitchLine}
                                                  label=${tool.name}
                                                  on=${tool.on}
                                                  disabled=${!canEditTools || !tool.available}
                                                  onChange=${(on) =>
                                                      onUpdateLocal(
                                                          toggleLocal(core.local, model, tool, on),
                                                      )}
                                              />
                                          </div>`,
                                      )}
                                  </div>`
                              }
                          </div>`;
                      })}
                  </div>`
        }
    </div>`;
}

export const BOT_SAVE_FIELDS = {
    name: { label: "Name", selector: 'input[aria-label="Name"]', hint: "Enter a name." },
    workspace: {
        label: "Workspace path",
        selector: 'input[aria-label="Workspace path"]',
        hint: "Enter a folder.",
    },
    instructions: { label: "Instructions", selector: ".bot-instructions-row" },
    model: {
        label: "Model",
        selector: '[data-part="bot-model"] .bot-model-trigger',
        hint: "Choose an available model.",
    },
    thinking: {
        label: "Thinking",
        selector: ".bot-thinking-field button",
        hint: "Choose a supported level.",
    },
    blockedPreload: {
        label: "Preload skills",
        tab: "skills",
        selector: ".bot-skill-blocked button",
        hint: "Allow or remove blocked skills.",
    },
    preload: {
        label: "Preload skills",
        tab: "skills",
        selector: '.chip-set button[aria-label="About Preload skills"]',
        hint: "Remove a preloaded skill.",
    },
    folders: {
        label: "Folders",
        tab: "skills",
        selector: '.sf-section :is(input[aria-label="Skill folder path"], .sf-remove):enabled',
    },
    delegation: {
        label: "Delegation",
        tab: "delegation",
        selector: ".bot-delegation .segmented button.on",
    },
    mcp: {
        label: "MCP grants",
        tab: "tools",
        advanced: true,
        selector: '[data-part="mcp-grant-editor"]',
    },
    codemode: {
        label: "Hide in Codemode",
        tab: "tools",
        advanced: true,
        selector: '[aria-label="Codemode tools"] input',
    },
};

export function basicsSaveField(error, body) {
    const message = error?.message ?? "";

    if (/^There is a bot called |^name /i.test(message)) {
        return BOT_SAVE_FIELDS.name;
    }

    if (body.instructions !== undefined && /instructions/i.test(message)) {
        return BOT_SAVE_FIELDS.instructions;
    }

    if (
        body.workspacePath !== undefined &&
        /workspace|folder|isn't there|link to nothing|^Could not open /i.test(message)
    ) {
        return BOT_SAVE_FIELDS.workspace;
    }

    return null;
}

// Save responses currently carry messages, not field identifiers. Leave unrecognized errors at the write level.
const POLICY_FIELD_ERRORS = [
    ["skills", /preload/i, BOT_SAVE_FIELDS.preload],
    ["codemodeTools", /codemode/i, BOT_SAVE_FIELDS.codemode],
    ["mcp", /\bMCP\b|\bgrant\b/i, BOT_SAVE_FIELDS.mcp],
    ["thinking", /thinking level|^thinking must/i, BOT_SAVE_FIELDS.thinking],
    ["model", /chosen model|^model must|provider\/modelId/i, BOT_SAVE_FIELDS.model],
];

export function coreSaveField(error, body) {
    const message = error?.message ?? "";

    if (body.skillFolders && error?.status === 400 && /folder|path|directory/i.test(message)) {
        return BOT_SAVE_FIELDS.folders;
    }

    // A changed model can invalidate inherited thinking (and a changed thinking level can need a model).
    const changed = (key) => {
        if (key === "model" || key === "thinking") {
            return Object.hasOwn(body, "model") || Object.hasOwn(body, "thinking");
        }

        return Object.hasOwn(body, key);
    };

    return POLICY_FIELD_ERRORS.find(([key, pattern]) => changed(key) && pattern.test(message))?.[2];
}

function jumpToField(scroll, field, pickTab) {
    if (field.tab) {
        pickTab(field.tab);
    }

    const focus = () => {
        const target = scroll?.querySelector(field.selector);

        if (!target) {
            return;
        }

        const hiddenPanel = target.closest('[data-part="ext-settings-panel"][hidden]');

        if (hiddenPanel) {
            hiddenPanel
                .closest(".bot-ext-item")
                ?.querySelector('[data-part="ext-settings-btn"][aria-expanded="false"]')
                ?.click();
            requestAnimationFrame(() => {
                target.focus({ preventScroll: true });
                target.scrollIntoView({ block: "start", inline: "nearest" });
            });

            return;
        }

        target.focus({ preventScroll: true });
        target.scrollIntoView({ block: "start", inline: "nearest" });
    };

    requestAnimationFrame(() => {
        if (field.advanced) {
            openToolDefaults(scroll, focus);
        } else {
            focus();
        }
    });
}

// MCP and Codemode are inside Tools → Advanced, in its editable view, not This chat.
function openToolDefaults(scroll, focus) {
    scroll?.querySelector('[data-part="bot-tools-advanced"][aria-expanded="false"]')?.click();
    requestAnimationFrame(() => {
        const defaults = scroll?.querySelector(
            '[aria-label="Bot tool views"] [aria-selected="false"]:first-child',
        );

        if (defaults) {
            defaults.click();
            requestAnimationFrame(focus);
        } else {
            focus();
        }
    });
}

function SaveFeedback({ report, blockedField, scrollRef, pickTab }) {
    const jump = (field) => html`<button
        type="button"
        class="button small"
        onClick=${() => jumpToField(scrollRef.current, field, pickTab)}
    >
        Go to ${field.label}
    </button>`;
    const errors = report?.errors ?? [];

    return html`
        ${
            report?.saved.length > 0 &&
            html`<div class="small" role="status" data-part="bot-save-progress">
                <div>Saved: ${report.saved.join(", ")}</div>
                <div>Still pending: ${report.pending.join(", ")}</div>
            </div>`
        }
        ${errors.map(
            ({
                label,
                reason,
                field,
            }) => html`<div class="error-box small bot-save-banner" role="alert">
            <span>${label ? `${label}: ` : ""}${reason}</span>
            ${field && jump(field)}
        </div>`,
        )}
        ${
            blockedField &&
            !errors.some(({ field }) => field?.label === blockedField.label) &&
            html`<div class="error-box small bot-save-banner" role="alert">
                <span>${blockedField.label}: ${blockedField.hint}</span>
                ${jump(blockedField)}
            </div>`
        }
    `;
}

export function BotSheetFooter({
    conflict,
    onReload,
    report,
    blockedMessage,
    blockedField,
    scrollRef,
    pickTab,
    busy,
    onClose,
    saveDisabled,
    onSave,
    saveLabel,
}) {
    return html`<div class="bot-sheet-footer">
        <${SaveFeedback}
            report=${report}
            blockedField=${blockedField}
            scrollRef=${scrollRef}
            pickTab=${pickTab}
        />
        ${blockedMessage && html`<div class="error-box small" role="alert">${blockedMessage}</div>`}
        ${
            conflict &&
            html`<div class="error-box small bot-save-banner" role="alert">
            <span>${conflict.message}</span>
            <button type="button" class="button danger small" disabled=${busy} onClick=${onReload}>
                Discard edits and reload
            </button>
        </div>`
        }
        <div class="sheet-actions">
            <button class="button" type="button" onClick=${onClose}>Cancel</button>
            <button class="button primary" type="button" disabled=${saveDisabled} onClick=${onSave}>
                ${saveLabel}
            </button>
        </div>
    </div>`;
}
