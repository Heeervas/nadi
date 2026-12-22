# Nadi's design

<a id="noids-design"></a>

The current visual reference for the app's built-in controls (`web/**`): what to use, and how, when you add or change UI. It describes the app as it is, from `web/style.css` and the components, not a redesign. Each page owns one thing:

- **This page:** controls and their roles, sizes, states and placement.
- **[Layout](docs/design/layout.md):** the window, its panes and their heads.
- **[Theming](docs/design/theming.md):** what a theme may change (its palette, and the named tokens and parts of the theme surface, `web/appearance/theme-surface.js`).

Sections and sentences marked **Planned** describe work that has not landed yet. Everything else is in the code.

**Before you add UI:** reuse a part named here. If none fits, add the part here first, then use it. Check the result at phone (390×844) and desktop (1280×800) widths, in a light and a dark theme (see [Checking](#checking)).

## Principles

- **Quiet panes, one loud action.** Surfaces are the background with the foreground mixed in at a few percent. Only the primary action and the current selection carry the accent.
- **Same role, same look.** A Cancel is the same size and style in every sheet. Never style a control for one screen.
- **Names are code.** Tool, skill, group, model and file names, paths, counts and keys are in mono (`--mono`). Everything else is in sans (`--sans`).
- **Phone first.** Every task works at 390 px wide with a thumb. Touch screens raise the size of every control (see [Sizes](#sizes)).
- **Show the summary, open the detail.** A long set (more than about 15 items) gets a one-line summary that opens a picker. It never sits inline as a wall of rows (see [Long lists](#long-lists)).

## Tokens

They are all in `:root` at the top of `web/style.css`. A theme sets the `--o-*` palette and may override the named tokens of the theme surface ([Theming](docs/design/theming.md)); everything else mixes from them. The size tokens below are internal: they are not part of the theme surface. Never hard-code a color, corner or size that a token names.

| Role                | Tokens                                                                                                                                                                                  |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ground and surfaces | `--bg`, `--card` (fields), `--card-2`, `--raised` (selected segment)                                                                                                                    |
| Interaction fills   | `--hover`, `--pressed`                                                                                                                                                                  |
| Lines               | `--hair` (dividers, cards), `--hair-2` (fields, outlines of buttons and chips), `--edge` (hover outline), `--line`, `--line-strong`                                                     |
| Text                | `--text` (names, values), `--body`, `--muted` (help, labels; AA on the ground), `--faint` (section heads only)                                                                          |
| Accent              | `--accent`, `--accent-fill` + `--accent-ink` (filled), `--accent-soft` + `--accent-line` (picked), `--focus-ring`                                                                       |
| States              | `--ok*`, `--warn*` (`-soft`, `-line`), `--err*` (`-soft`, `-line`)                                                                                                                      |
| Corners             | `--r-seg` 4 (checkbox, segment), `--r-row` 5 (small button, row), `--r-control` 6 (button, field), `--r-card` 8 (card, fieldset), `--r-sheet` 10, `--r-pill` (chips, switches, avatars) |
| Density             | `--space-y`, `--space-x` scale padding (Appearance → Density). Font sizes and corners do not scale.                                                                                     |

### Sizes

| Token                 | Desktop | Touch (`pointer: coarse`) | Used by                                                                                     |
| --------------------- | ------- | ------------------------- | ------------------------------------------------------------------------------------------- |
| `--control-h`         | 36 px   | 44 px                     | `.button`, text fields, selects                                                             |
| `--control-h-sm`      | 30 px   | 38 px                     | `.button.small`, `.chip.pick`, checkbox rows                                                |
| `--ib-row`            | 28 px   | 36 px                     | icon buttons inside a list row or a card                                                    |
| `--ib-bar`            | 34 px   | 40 px                     | icon buttons on a head or toolbar: top bar, sheet head, panel tabs, browser bar, file tools |
| `--fab-size`          | 40 px   | 44 px                     | floating `.scratch-fab` and `.jump` buttons above the composer                              |
| `.icon-button` (base) | 40 px   | 40 px                     | the rail, the composer, phone heads                                                         |

A control that shares a row with another uses the same height token. That is the whole fix for "Cancel and Save are different sizes". Text fields take `--control-h` inside a `.field`; a search box or an address bar sits in a frame of its own that sets its height.

A compact toolbar keeps a thin look on touch screens and grows only its hit area (`::before`, 44 px), not its box: the sidebar's filter, **+ Folder** and **+ Group** row is 30 px on touch and 26 px with a mouse. In that row the filter's frame takes the 30 px, and its buttons fit inside it.

Deliberate exceptions, kept on purpose: the Files toolbar and file viewer heads are 44 px on touch screens, the top bar's icons 44 px below 960 px, and approval answers keep a 36 px row on desktop.

## Typography

Geist (`--sans`) for words, JetBrains Mono (`--mono`) for code-like values.

| Role                 | Size and weight                                                                 | Example                                |
| -------------------- | ------------------------------------------------------------------------------- | -------------------------------------- |
| Sheet title          | `h2` in `.sheet-head`, 16 px, 600                                               | "Edit builder"                         |
| Section head         | `.label` / `legend`, 12 px, 500 (`--faint` on its own, `--muted` above a field) | "Tool groups"                          |
| Pane head            | small spaced capitals, `--faint`                                                | `BOTS 3`                               |
| Body and controls    | 13.5–14.5 px, `--text`                                                          | field values, button words             |
| Help under a control | `.muted.small`, 12–12.5 px                                                      | "Applied after expanding tool groups." |
| Code-like values     | `--mono`, 12–12.5 px                                                            | `codex/gpt-6.2-sol`, `bash`            |

The conversation's text size comes from Appearance (13–17 px). The rest of the app keeps these sizes.

Generated images are a transcript row, not hidden inside the tool trace. Use the existing `Thumb` component and full-screen image viewer, with the saved filename in mono under the image. Keep the preview within the conversation column and wrap long filenames on narrow screens.

## Buttons

Three roles. A form has **one** primary.

| Role      | Class             | Look                                                                           | Use for                                                                                   |
| --------- | ----------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| Primary   | `.button.primary` | accent fill, `--accent-ink` words, 600                                         | the action the sheet exists for: Save, Create, Make the bot, Send                         |
| Secondary | `.button`         | transparent, `--hair-2` outline; on hover, `--hover` fill and `--edge` outline | Cancel, Reload, Open…, Routines, New session, Restore                                     |
| Danger    | `.button.danger`  | red words, no frame; on hover, `--err-soft` fill                               | what cannot be undone here: Retire, Delete, Remove, Uninstall, Discard, Log out, Sign out |

- **Sizes:** default (`--control-h`), `.small` (`--control-h-sm`) for actions inside a card or list, and `.wide` for a full-width row.
- **`.ghost`** is an older name for the secondary and looks the same. Write `.button` in new code.
- **No grey filled buttons.** The filled `--card-2` button is gone.
- **Disabled:** 50% opacity, with no hover and no press.
- **Words:** a verb for the result ("Save", "Create group", not "OK"). A confirm names the consequence ("Confirm retirement").

### Where they go in a sheet

One Save per sheet: tabs never have their own Save. On a long tabbed sheet (Edit bot), `.sheet-actions` sits in a sticky footer so Cancel and Save stay reachable at 390 × 844 even with the keyboard open. Edit bot shows partial-save results and field errors above these actions. **Go to [field]** opens the right tab if needed, scrolls the field into view and moves focus there.

```
… form …
[New session] [Routines]          .sheet-shortcuts: small secondary, left
              [Cancel] [■ Save ■]  .sheet-actions: right, primary last, same height
──────────────────────────────────
Retire builder                     .sheet-danger: red, last, behind a hairline
```

On a phone, `.sheet-actions` buttons share the row's width and wrap rather than overflow. No button reaches the screen's edge: a footer outside `.sheet-body` gets the body's side room from `.sheet > .sheet-actions`.

### Settings pages

A Settings page is one form with one Save. Never put a Save beside a single field. Every field, select, switch and segment on the page waits for Save. When something changed, a bar at the bottom of the page shows Discard and Save. Leaving the page, closing Settings or going back with unsaved changes asks Save, Discard or Stay.

Two switches act at once, and only these: Notifications on this device (the browser asks then) and turning an extension on or off. Actions (Restart, Install, Test, Remove) stay buttons that act at once. Pages with their own parts (Providers, the Default model picker, Extensions, Skills, Tools, MCP, Secrets, People, Appearance, the Spend table and the rest) keep them: only the specific controls Settings names moved out of them. Chats & sidebar (You) holds the workflow preferences that were in Appearance; Save sends the changed owner-synced ones in one request and applies device-only ones on this device.

- **Save bar (`SaveBar` in `web/shell/sheets/settings-form.js`):** sticky at the foot of the page while it has changes, saves, just saved or failed. It says "Unsaved changes" with Discard (`.button`) and Save (`.button.primary`); "Saving…"; "Saved" for a moment; or "N changes not saved" with a **Go to** text action that scrolls to the first field with an error and focuses it. A field's error sits under it (`FieldError`, `.error`, `role="alert"`). Ctrl/Cmd+S saves; Esc never discards. On a phone the buttons share the row and the bar clears the safe area, and the scroller keeps a focused field above it. A page uses `useSettingsDraft` (same file): it keeps only the fields changed, so untouched ones follow the server and an edited one is never overwritten; "back to the default" is a choice (`null`), not "unchanged". One Save is one request.
- **Leave dialog (`SubSheet` in `web/shell/sheets/settings.js`):** "Save changes to <page>?" with Stay, Discard and Save, asked when a page with changes is left by the nav, another page opened (`openSettings`: Ctrl/Cmd+, , launcher, account menu), close, Esc, the scrim, a nav action, or phone and browser Back (`useBack`'s `canClose` veto). Save leaves only after it worked; Esc is Stay.
- **Bots page (`BotsSettingsPage` in `web/shell/sheets/settings-bots-page.js`):** a selection bar, then one row per active bot. The **selection bar** (`.bots-bar`) sticks to the top of the page and never changes height: Select all, "N selected" (mono, `tabular-nums`), one `ModelChip` for the ticked bots, the compact Proactivity, and **More** (`.button.small`, a `SubSheet` with Proactivity model, Include Samskara automatically and Can delegate to: Nobody | Selected | All, with Edit bot's recipient chips under Selected). The chip, the levels and More are disabled until a bot is ticked. A row is the tick, the 28 px face and the name (a `.bot-check` label), the bot's own `ModelChip` (it acts on that bot alone), its level as the meter icon and word (read only), then Open and Auto-equip as `--ib-row` icon buttons in the row's flow, never disabled by ticks. On a phone the bar and each row take two lines. Under the name sits one muted line: the staged change in mono, a lock reason, or the failure reason (`.error`). The picker offers _Use default model_, Thinking's _Use default_ and Edit bot's _Use default speed_ line ("Mixed" where the bots differ) whenever a target is not Om, and stages the default on those bots only; Proactivity model allows setting and clearing to the global fallback for every bot including Om. Selected lights when every ticked bot has a chosen list, or after a tap on it, which only shows the chips; a recipient chip tap sets that one bot on or off for each of them (never for itself), keeps their other recipients and moves a bot on All or Nobody to Selected. Everything waits for the page's one Save.
- **Mixed:** where the ticked bots differ, a control picks nothing and says so: the chip reads "mixed", the model picker ticks no row (`current` false on `BotModelPickerModal`), the Thinking pill reads "Mixed" (its value `mixed`, which no model has), a segmented has no `.on`, and a switch is off with a muted "Mixed" after its words. Setting it stages the value on every ticked bot.

## Icon buttons

`.icon-button` holds one `Icon` (SVG, 13–20 px) and is named by `aria-label`, with a `title` on desktop. Use the sizes above: `--ib-row` inside rows and `--ib-bar` on heads. Sidebar section actions (New, Refresh, Select sessions) are borderless 26 px icon buttons. Selection expands to a check and **Done** while active. Run on a routine card stays icon-only at `--ib-row`. Otherwise never set a new pixel size. Hover fills with `--hover`, and a press scales to 0.94.

## Fields

- **Text fields, selects and textareas** share one look: `--card` fill, a `--hair-2` outline, `--r-control` corners and `--control-h` height (a textarea grows). Focus draws `--accent-line`.
- **Selects** draw one chevron. Don't add another.
- **Labels:** a visible `.label` above every field, inside a `.field` (label, control, then help in `.muted.small`). A placeholder is an example, never the label.
- **iOS:** touch screens use 16 px in fields, so focus does not zoom.
- **Groups:** a `<fieldset>` with a `<legend>` is a quiet card (`--hair`, `--r-card`) whose legend is a section head. A fieldset without a legend draws nothing, because it only groups (for example, to disable a form while it saves).

## Choices

Pick the control by the question it answers:

| Question                                                                                                 | Control                                              | Part                                                                             |
| -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------- |
| Several of a set (tools, skills, groups, capabilities)                                                   | chips                                                | `ChipPick` in `web/shell/controls.js`, inside `.chips`                           |
| One thing on or off                                                                                      | switch                                               | `SwitchLine` (in a form) or `Switch` in a setting row (`SettingRow`, Appearance) |
| One of 2–4 options                                                                                       | segmented                                            | `.segmented`                                                                     |
| One of many                                                                                              | select, or a searchable sub-sheet from a trigger/row | `select`, `.list-item`, `.bot-model-trigger`                                     |
| One of a few presets whose contents matter before picking                                                | inspectable spec roster                              | `.tg-spec-list`, `.tg-spec-row` inside `.sheet-list`                             |
| Ordered levels (Thinking)                                                                                | effort pill opening a dotted step track SubSheet     | `.bot-thinking-pill`, `.bot-thinking-subsheet`, `.thinking-effort-track`         |
| Several of a long list where each row has more to show (grants with an exposure, sources with a harness) | checkbox rows                                        | `.bot-check`: the box first, then the name on one line, left aligned             |

**Chips (`.chip.pick`)** are round, at least `--control-h-sm` tall and in mono. A long name wraps inside its chip, which grows taller; it is never cut off. A picked chip is filled (`--accent-soft`, `--accent-line`) and shows its leading check icon inside a fixed-width `.chip-check` slot (`opacity: 0` → `1`) so toggling a chip never changes its width or reflows sibling chips. One that is not picked is an outline. `aria-pressed` carries the state. A tone marks what needs a look: `warn` (excluded, missing) has a yellow outline, and `dim` (cannot work here) has a dashed outline with muted words. A tone is only how it looks: a dim chip can still be picked. Pass `disabled` when it must not be. A short reason goes in `.chip-note` after the name. When a `ChipSet` has `collapsible` enabled and two or more named sections (such as skills grouped by directory), each category renders a `.chip-set-cat-head` accordion header with a chevron toggle, `picked/total` count, optional source badge (`.chip-set-cat-badge`, e.g. `bot dir` / `global dir`), and either category-scoped `All` / `None` actions or a `<Switch>` (`sectionSwitch`) for consistency with Tools and Extensions (`allowAll={false}` hides the top-level `All`, and `maxAdd` disables category `All` when adding would exceed the slot budget). Example: `BotSkillEditor` in `web/bots/settings/bot.js`.

**Bot chips (`BotChip` / `BotChips` in `web/bots/bot-chip.js`):** a bot as a `ChipPick` in sans with its 24 px face after the name; an unavailable one is a `warn` chip with its saved name. `BotChips` picks one (routine and webhook pages); Delegation's multi-select uses `BotChip` too. For several bots at once (the Bots page's More) a chip is **partial** while only some of them have it (`mixed` on `ChipPick`): the accent outline, its check at half strength, `aria-pressed="mixed"`; a tap turns it on for all.

**Delegation** in Edit bot uses a **Nobody | Selected | All** segmented control and shows `ChipPick` choices only for Selected. These chips use sans bot names, with the 24 px face after the name; an unmatched saved name stays visible as a warning chip. **Can delegate here** uses a wrapping row of 32 px faces with names underneath. The tab shares the sheet's draft and Save.

**Searchable Model sub-picker** (`BotModelPickerModal` / `ModelPickerTrigger` in `web/bots/settings/bot-model.js`, `ModelPickerRow` in `web/shell/sheets/settings-rows.js`): `.bot-model-trigger` matches `.field select` (one `<button>` with optional inline thinking level and effective Fast bolt) and opens a stacked sub-sheet (`useBack`, capture-phase `Escape`, focus restored to trigger) with search (`aria-label="Filter models"`), `[scoped | all]` toggle when scoped/recent models exist, a pinned customizable `defaultLabel` row (default _Use default model_, matched by search), an unavailable warning row if needed, keyboard `ArrowUp` / `ArrowDown` / `Enter` navigation, and optional `ModelSelectionControls` (Thinking on Summary model; Thinking and Fast/Normal with parameterized `DefaultSpeedLine` on Proactivity model in Task models, Edit bot, and Settings → Bots → More; picking a model closes the sub-sheet while Thinking/Speed keep it open). Used for bot model defaults, Task models (`titleModel`, `compactionModel`, `proactivityModel`), Images (`visionModel`, filtered to image-capable models), and per-bot Proactivity model.

**Thinking effort pill** (`ThinkingEffortPill` / `ThinkingEffortSubSheet` in `web/bots/settings/thinking-pill.js`, used by `BotBasicsModel` in `web/bots/settings/bot.js`): `.bot-thinking-pill` (`min-height: var(--control-h)`, `--r-pill`, theme-linked subtle galaxy motif gated on `Motion` / `specialAnimations`) opens a `SubSheet` (`.bot-thinking-subsheet`, `max-width: 380px` on desktop) containing a model header card with `Change model` link, a `role="radiogroup"` dotted step track (`.thinking-effort-track` with `>=44px` `.thinking-effort-stop` buttons and `←`/`→`/`Home`/`End` keyboard navigation), an empty/unsupported state, and a visually separate `Use default` reset action.

**Chat model picker** (`ModelPicker` in `web/models/model.js`): **Fast** is an owner-only bolt chip with `aria-pressed` beside the folded **Thinking** pill (or right-aligned alone for non-reasoning models). Both use `--control-h` when they share the row. The open Thinking track spans both columns below without moving Fast to another row. The accent marks an active Fast choice; on an unsupported model the chip is disabled (greyed out) with tooltip/label, and if Fast was already saved it stays enabled with `.dim` (dashed border) and a one-line note so one tap clears it. The composer shows the bolt and **Fast** only for effective Fast (compacting to the bolt icon on narrow or busy mobile composers). The default picker shares the same controls. **Make default** copies the requested speed too. It stays disabled while the chat’s selection is saving or still showing a preview. Setup uses the shared chip and searchable sub-sheet; its choices wait for Continue. Edit bot shows the speed source and **Use default speed** beneath Thinking and Fast, with one sheet Save. **Group → Models** shows one shared model chip per member. It opens a stacked searchable picker with the same Thinking and Fast controls, applied only to that member in that group. **Send again** and **Edit and send again** share a sub-sheet with the model chip, the searchable picker and the same controls. Missing history is labelled before sending. A refusal keeps the draft; an unconfirmed send offers **Retry** with the choices locked.

**Instructions viewer/editor** (`BotInstructionsModal` in `web/bots/settings/bot.js`): Edit bot shows a summary row (`.bot-instructions-row` inside `.sheet-list`) opening a stacked `.sheet.wide` overlay (`Preview` | `Instructions text` segmented toggle + Copy for read-only agent files; full-height mono editor with `Cancel` / `Done` for no-file bots and New bot's `Expand` action).

**Agent file editor** (`AgentFileSheet` in `web/bots/settings/bot-agent-file.js`): a file-backed bot's **Agent file** row opens a wide `SubSheet` with the file path, the same mono textarea as Instructions, and its own **Cancel** / **Save** for the file alone. Save or discard any Edit bot draft before opening it. A conflict keeps the text in the editor until the owner chooses **Discard edits and reload**. The parent sheet refreshes after a successful file save.

**Bot name** (`FileBotName` in `web/bots/settings/bot-rename.js`): Basics uses the regular text field. For file-backed bots other than Om, the sheet's **Save** confirms the old and new names and names Pi and Claude Code on one line. The sheet keeps a failed rename in the draft and reports it above the same Cancel / Save footer.

**Switch lines (`SwitchLine`)** are a `<label>` around the `Switch`, so a tap on the words reaches the switch and does nothing while it is disabled, including by a saving `<fieldset>`. Example: _Use default working tools_ in Tools → Advanced.

**Segmented** marks the picked option with `.on`, never with the primary fill. Use it for mutually exclusive modes such as Edit bot → Skills (_All skills_ / _Only these_ / _All except these_) or _Profile defaults_ / _This chat_. Known limit: segmented controls are reached with Tab, not with the arrow keys; `Tabs` has arrow keys.

**Icon titles (`.icon-title`)** lead a section head (`.group-title`) or a setting title with its 14–15 px `Icon`: Settings → Notifications (_Direct chats_, _Subagents & Delegations_, _Routines & Failures_, _Noise filter_) and Task models → _Proactivity model_. **Proactivity** in Edit bot (`BotProactivity` in `web/bots/settings/bot-proactivity.js`) is an _Off · Low · Medium · High_ `.segmented` whose buttons lead with an icon (a three-bar meter, dots for steps not reached), a one-line description of the picked level, the average USD cost per pulse when available, and a compact Proactivity model `.bot-model-trigger` under it (showing the global fallback when unset). Its `compact` form is the segmented alone, each button named by `aria-label`, words hidden where they do not fit (the Bots page's selection bar). A short field inside a row's words (the Noise filter's limit and times) keeps its own width (`.noise-filter input`), never a full-width bar.

**Checkboxes** are all drawn by the app (16 px, `--r-seg`, an outline at 3:1 on the ground, filled with the accent when checked). Changes → _Viewed_ paints its own check. A Select all box is `indeterminate` (a dash on the accent fill) while only some rows are ticked. Never centre a checkbox in a grid cell. A long name in a checkbox row wraps; it is never cut off.

**Inspectable spec roster (`.tg-spec-list` / `.tg-spec-row`):** A `.sheet-list` (`role="radiogroup"`) where each preset shows its title, status/`grows on its own` chips, and a 3-line summary (`RecipeSpecLines`: `--faint` keys, `--mono` values) before picking, with a separate trailing `--ib-row` chevron button (`.tg-spec-inspect`, never nested inside the pick button) opening an inline `.tg-spec-drawer` breakdown. Used in `BotTemplatePicker` (`web/bots/settings/bot.js`) and `ToolTemplatesPage` (`web/extensions/settings/tool-templates.js`).

**Delta ledger (`.tg-delta` / `DiffLine`):** Hairline-divided rows (`label`, count, and inline `--mono` names up to 4 items or a chevron `Icon` toggle for `+N more` — never raw `<details>` disclosure triangles). Access-widening rows carry `.widens` (a 2 px `--warn-line` left bar under `.tg-delta-section.warn`).

**Sectioned chip editor (`TemplateSection` / `PickedChipDrawer`):** Collapses large policy sections behind `.chip-set-cat-toggle` rows with live `--mono` counts (keeping standing-grant switches safely inside the expanded body, never in the collapsed header), summarizes long tool lists as picked-only chips with an `Adjust` toggle to expand `ChipSet`, and pins Preview/Save in a sticky `.tg-editor-footer`.

<a id="long-lists"></a>

## Long lists (Planned: PR3)

A set that can grow past about 15 items (tools, MCP tools, skills, sessions) gets:

1. **A summary row** in the sheet, "Tools · 12 local · 3 groups · MCP 24/158 ›", which opens
2. **a picker** with a search box (always first), a _Selected only_ filter, collapsible groups with `picked/total` counts and _All_ per group, and a _Recommended_ section first (tool groups and role templates, TG-2).

MCP tools are grouped by the prefix of their names (`brain-vault-*`, `legacy-alpaca-market-*`), client side. Codemode is one switch per group, with a small override on a picked chip. (UI-4 PR3 builds this. Until then, the long lists in the bot sheet stay inline.)

## Conversation column

A conversation is a centered column, not the width of its pane. `--transcript-width` (`clamp(720px, 72%, 1200px)`) sets it, and `--composer-width` (the same plus 48 px) sets the message box under it. Appearance → Width raises both (_Comfortable_, _Wide_, _Full_). Never set a conversation width of your own.

- **1:1 sessions:** `.transcript` inside a full-width scroller with `overflow-x: hidden` and `scrollbar-gutter: stable both-edges` (`auto` below 700 px), so the scrollbar stays at the pane's edge, the column does not move, and wide tables, code blocks, or tool outputs scroll inside their own boxes instead of scrolling the chat sideways. Above the composer, `.scratch-fab` (primary accent, `ajna`) and `.jump` (surface `--bg` + `--hair-2`) share `--fab-size` and `--r-sheet` (`10 px`) on the same right anchor; as the reader scrolls away from the bottom, `.scratch-fab` glides upward (`transform`) and `.jump` emerges underneath (`clip-path` + `opacity`) as one flush vertical capsule.
- **Group rooms:** the same, with `.group-transcript` inside the `.group-messages` scroller, and `.composer-wrap` around the message box so both line up as in a 1:1 session. Bot replies fill the column; the owner's bubble keeps its own cap.
- **Bot home:** the portada is `--transcript-width`, capped at 920 px.

**Group turns.** Bot replies are unboxed, with the avatar in a 28 px column and a 2 px stem under it that fades out in the bot's color (`.group-turn-stem`). Space separates turns (20 px gap). No rule runs between them. The owner's messages sit on the right.

**Work summary.** 1:1 sessions (`.activity-head`) and group rooms (`.group-work-toggle`) draw a turn's tool work as one line: the tools' icons, status dots, a short summary or count, failures in words, the duration in tabular figures and a chevron. A step that went well gets no status word. A `codemode` line shows its inner calls the same way, opens to those calls with their artifacts under them, and keeps the script behind a separate **Code** button. In group rooms the Codemode row (`GroupWorkStep`) opens its calls on an indented accent sub-rail (`.group-work-nested`: icon, status dot, name, summary, tabular duration) and its **Code** button (`.group-work-code-btn`) shows the server-kept script read-only (`.group-work-code`, a quiet `clipped` note), `Code omitted (sensitive)` when it was redacted, or a note when the turn's code budget was spent. Flat legacy tool rows render as before.

**Task receipt** (`TaskReceipt` in `web/bots/task-receipt.js`): one quiet unboxed chronological line for work a bot gave out, in 1:1 sessions and group rooms, where it was asked: status dot and word (Queued, Running, Returned, Held, Stopped), name, "Bot" or "Subagent", Host or Computer, the folder in mono, then a subtle **Open session** `.text-action`. Under it, the server's sanitized `preview` of what was asked, muted and clamped to two lines (`.task-receipt-preview`); no preview when the server sent none (never the brief itself). Live state, nesting and **Stop** live in the docked lineage bar, not here. The thread's own **Stop** ends the round, never a task.

**Docked lineage bar** (`LinkedSessions` / `GroupLineageBar` in `web/sessions/list/linked-sessions.js`): one bar for forks, links, hand-offs to other bots (multi-hop), subagents and a Group's work, docked under the top bar (`app.js`, after the peek strip) or a Group's `ThreadHead`, above the conversation's scroller, so it stays in sight and never moves the scroll. Its column (`.lineage-dock-gutter` → `.lineage-dock-col`) keeps the scroller's gutters and `.transcript`'s padding, so the strip lines up with the conversation at every width. Folded, a full-width quiet `.lineage-strip` (34 px, `--card`, `--hair`, `--r-control`): branch icon, `Lineage` (`Group work`), the non-zero kinds (`forks`, `delegations`, `subagents`, `linked`), a pulsing `N working`, `N needs you` / `N waiting` and `N failed` badges together, `Reports wait` while a spend limit holds reports, the newest working subagent's live peek, and a chevron; when only finished subagents keep it, a quiet close button puts it away in this browser (`nadi.subagentsAway`) until one does something newer. Unfolded (the strip, or the top bar's working-subagents count), a full-width floating `.lineage-popover` (`--bg`, `--hair-2`, lab shadow) with a `Lineage · <root>` head and close button, the `Held` notice with the owner's **Raise it**, then the tree: `24 px` (`18 px` on a phone) per level with `1 px` `--hair-2` `├`/`└` guides; each row a kind SVG tinted by live state, the title (bold when current or unread), naming cues, a state badge and a bordered mono edge pill (`Root`, `Group`, `Fork`, `→ Bot`, `Subagent`, `Host`, `Linked`, plus `reused`); the current row `--accent-soft` with `--accent-line`; working rows sweep the foil sheen. Subagent rows add their live peek, a ticking elapsed time (or done/stopped/failed and when), the model pill and `report on its way to Pi`; delegation rows the server's preview or place and folder. **Stop** (open delegations, working subagents) and **Hide** (finished subagents) sit in the row's flow as icon buttons; Host rows open their run viewer and have no Stop. Work past the tree's caps lists under `Active beyond tree` with its Stop. Escape or an outside tap closes it, focus back on the strip. While it holds subagents the bar keeps the `subagents-bar` theme part.

**Script output (`.script-reply`)**: script deliveries and program reports use the same Markdown and conversation scroll as a normal reply. One muted line above the reply names the routine and, when needed, says why it delivered here.

## Panes

On desktop, **Open to the side** is an in-flow session row icon button (`--ib-row`). Dragging a session previews the new slot with `--accent-soft` and an accent outline. A mosaic uses quiet hairlines, a title button and a `--ib-bar` close button per pane. Only the active pane has a 1 px `--accent-line` border on all four sides and an accent Send. Clicking a pane's title or surface opens it; controls still act in their own chat. Below 420 px per column, the shared `Tabs` control switches between panes and the active pane has the only close button. Phones keep their existing chat tabs.

## Sidebar and rail

**Avatar sizes** step down with rank: Om, then pinned, then the rest. A pinned item is never smaller than an unpinned one.

| Where          | Om    | Pinned bot | Pinned group | Bot   | Group |
| -------------- | ----- | ---------- | ------------ | ----- | ----- |
| Sidebar        | 52 px | 42 px      | 24 px faces  | 36 px | 22 px |
| Sidebar drawer | 48 px | 42 px      | 24 px faces  | 34 px | 22 px |
| Folded rail    | 48 px | 44 px      | 24 px faces  | 38 px | 22 px |

**Row actions are in the flow.** A bot, group, or session row is `grid-template-columns: minmax(0, 1fr) auto` (or `minmax(0, 1fr) auto auto` when a trailing fold pill sits at the far right). With a mouse, its secondary actions are `display: none` until the row is hovered, holds focus or has its menu open; the fold chevron stays at the far right. Touch screens show them (except the Sessions tab, which uses long-press `SessionSheet`). The hover and current fills go on the row, so they cover its actions too. Never lay actions over a title with `position: absolute` and a gradient that fakes the row's color.

**Session action bar (`SessionActionBar` in `web/sessions/list/session-actions.js`) and anchored popover menu (`PopoverMenu` in `web/shell/controls.js`):** Session lifecycle actions (Archive/Unarchive, Pin/Unpin, Mark unread/read, Rename, Copy link) share canonical guards, labels, icons, and `.moving` dimming. On Bot Home cards and recent rows, desktop shows inline `Preview`, `Pin`, `Archive`, and `⋯` (`Rename`, `Copy link`, `Move to folder`); below `700 px`, `Preview` and `Pin` fold into `⋯` so `Archive` + `⋯` stay uncluttered. `PopoverMenu` (`.sb-menu`) positions fixed against the viewport, flips upward near the bottom edge, closes on outside tap / ancestor scroll / capture-phase `Escape` (restoring focus to the trigger), supports `ArrowUp`/`ArrowDown`/`Home`/`End`, and raises item height to `--control-h-sm` on coarse pointers.

A bot's sidebar list shows its recent sessions, **Show more** up to 10, then **All N sessions…** in a sheet. A row menu (`.sb-menu`) flips upward near the bottom edge, and the drawer's swipe-to-close yields to anything that can still scroll sideways.

**Session kind rail, working sheen, and stationary fork pills (`web/sessions/list/session-kind.js`, `session-row-parts.js`, `web/sessions/settings/rename.js`):**

- Every 1-line session row (Bots sidebar, Global Sessions) starts with a monochrome SVG `<SessionKindMark>` (`infinity`, `chat`, `fork`, `bot`, `repeat` recurring routine, `calendar` one-shot routine, `bolt` script routine) driven by structured metadata, stripping redundant leading auto-title emoji markers on display. Left SVG tints by live state (`--accent` working, `--warn` waiting, `--err` failed, muted idle) with compact right badges (`Approve` / `Failed`) and zero vertical colored left borders (`border-left`). Manual status (`Done`, `Later`, `Waiting`, `Drop`) swaps the left SVG on plain chats (`checkCircle`, `pauseCircle`, `clock`, `dropCircle`) while forks, routines, and delegations keep their left kind icon and show a quiet right-side monochrome status SVG (`<SessionNamingCues>`); `Done` dims the title and `Drop` adds a soft strike-through.
- Working rows sweep a ~5 s diagonal collector-card foil sheen (`.is-working-sheen`, staggered `--sheen-delay`, frozen under reduced motion) tinted by Effort rarity (theme accent for `Small`/unset/`Infinite`, warm amber-gold `.is-foil-medium` for `Medium`, prismatic magenta-rose `.is-foil-large` for `Large`) without solid row boxes — only **Infinite session** (`.is-infinite-row`) carries a soft tinted fill and `--accent-line` border. `Medium` and `Large` rows also display a quiet rotated Collector Foil diamond gem (`.sk-effort-gem`) so size remains legible while idle (`Small` stays blank).
- Parent session rows in the Bots sidebar offer the same in-flow hover actions as their fork twigs: Pin, **Rename** and Archive (Rename skips the Infinite row).
- Bots sidebar sessions sit directly on the sidebar background (no bordered tray box) with a `1 px` `--hair` divider between pinned and recent rows (no text micro-headers) and unified per-bot pins. The `Bots` header `+` opens a `PopoverMenu` with **New bot** and **New group** (when 2+ bots exist), keeping only `+ Folder` beside the inline filter.
- **Collapsed visibility, active delegations, routines, and parity:** A collapsed bot hides idle history and selectively peeks all `waiting`/`working`/`failed-unseen` rows plus up to **5** `unread` rows (with a `+N more unread` inline toggle) and the currently open row (linger while open). A collapsed sidebar folder stays closed and shows signal pills (`Approve`, `Failed`, `Working`, `Unread` count); clicking `Approve` or `Failed` jumps straight to that session. Active (`working`/`waiting`) delegations nest directly under their caller's parent chat with a quiet `→ Bot` cue (falling back top-level only when the parent is hidden/non-bot) and linger while open. Eligible bot routines (`waiting > working > failed-unseen > unread`, max 1 per `(home, schedule)` newest first) blend into `Pinned → Recents` by `updatedAt` with 1-tap `Mark read`, and opening a routine or delegation from `Bots` stays on `Bots`. Folded rail bot tiles, bot rows, and rail folder pills aggregate unread across all non-archived bot sessions (not just anchors), and folded Global Sessions groups peek unread/urgent/active rows.
- Direct forks nest cleanly beneath their visible parent behind a stationary far-right `<ForkPill>` (`grid-column: 3`) that hover actions (`grid-column: 2`) never cover or shift, unfolding 1-line `<ForkTwigs>` with a `1 px` `--hair-2` guide line. Global Sessions (`Recent`, `Folders`, `Forks` lens) and a bot's sessions sheet nest forks at any depth (`groupDirectForks` `nested`, `ForkTwigs` `childrenOf`), list a fork's parent beside it (a bot's or routine's chat too), count the whole branch on the pill, and open a branch by themselves while one of its forks is open, works, waits, or failed.
- Global Sessions (`Recent`) stacks Search → `session-tabs` → Lens Chips (`All`, `Attention`, `Working`, `Forks`, owner-only `Delegations`, `Groups`, `Routines`) → collapsible `AttentionShelf` → time buckets, showing an `18 px` bot `<Face>` on bot-owned rows. `Delegations` rows add a quiet `sender → bot` beside the title; `Groups` reuses the time buckets' folding `group-head` as one section per Group (`SidebarGroupFaces` + name, open by first) with its bots' internal rooms (`users` kind mark). Group rooms show nowhere else but `Attention`/`Working` and Priority while they need you; inside one, a docked `.lineage-strip` under the top bar (`GroupRoomStrip`) says `Internal room for <Group> · private to <bot>` and opens the Group, the ⋯ menu keeps only Open the Group, Find, Artifacts and Copy link, and the model chip is disabled.
- `RenameSheet` edits a plain-text title alongside the automatic kind pill and 1-tap Status / Effort chips (`POST /api/sessions/:id` with optional `naming`).

## Motion, hover and saving

- **Nothing moves on hover or selection.** `:hover`, `.on` and `.active` change color, fill or outline: never padding, margin or width, and never the font weight of tabs or pills that sit side by side. Give the resting state the same box.
- **Layout stability (zero shift):**
    - Reserve scrollbars on sheet bodies (`.sheet-body`, `.bot-equip-body`) with `scrollbar-gutter: stable` so expanding accordions or switching tabs never shifts content horizontally.
    - Keep toggling icons inside fixed-width slots (`.chip.pick > .chip-check` toggles `opacity` inside a 13 px box instead of inserting/removing DOM nodes that reflow neighboring chips).
    - Use `font-variant-numeric: tabular-nums` on every live counter (`.bot-tool-family-count`, `.bot-ext-icon-btn`, `.bot-pillar-stat`, tab counts) so `9/10` → `10/10` never nudges adjacent switches.
    - Give multi-tab preview sub-sheets (`.bot-equip-body`) a fixed scrollable height (`height: min(340px, 48dvh)`) under a pinned pillar strip so switching views causes zero vertical sheet jump.
- **Hover needs a fine pointer.** Write `@media (hover: hover) and (pointer: fine)` in every new or edited block. Many older blocks test only `hover: hover`; tighten one when you touch it.
- **Motion is cheap and stops.** Animate `transform`, `opacity` and `clip-path`. A `requestAnimationFrame` loop stops at rest, and measures with a `ResizeObserver`, not on each frame. No endless shimmer under a `backdrop-filter`.
- **Controls that save as you change them** (outside Settings pages: sliders, immediate pickers, switches) show the new value at once. They never dim or disable their card or row, and never add or remove a "Saving…" line. A failure puts the old value back and says why in `.error` with `role="alert"`. A slider previews while dragged and saves once, on release (the Thinking track; its pill shows the saved value).

## Words

Say it once, or not at all. No filler subtitle for an empty value ("Ready", "New chat"), no paragraph that explains defaults or precedence, no note that repeats an `InfoTip`, and no internal names (database files, versions, counters) in what the owner reads.

## Sheets

A sheet is a sheet on a phone (drag to close) and a popup on a wide screen. Its order:

1. **Head:** the title, then close (`--ib-bar`). On a phone, it starts with back when it is a subpage.
2. **Body:** sections separated by space or a `--hair` rule. Each section has a `.label` head.
3. **Shortcuts** (optional), then **actions**, then **danger**, as above.

**Tabs (`Tabs` in `web/shell/controls.js`)** split a sheet with many concerns: the basics stay on top, the tabs sit under them, and the sheet's Cancel / Save stay last. A tab row is words with the picked one underlined in the accent; it scrolls sideways on a phone, and arrow keys, Home and End move between tabs. Use a segmented control, not tabs, for two or three views of one thing. In Edit bot (`BotSettingsTabs`), the row sticks at the top of the scroller once the basics scroll past it. It has **Tools · Skills · Delegation · Extensions · Manage**:

- **Tools (`BotGrantScreen` in `web/bots/settings/bot-tools.js`):** Search + Kit picker (no flat filter pill wall), **System capabilities** above **Local tools** in the same collapsible `.bot-tool-family-head` accordion grammar (with `.bot-sys-badge` shield mark), **Connected MCP servers** server-first card showing only connected servers' collapsible subgroups (`Read only` + `<Switch>`), and a trimmed **Advanced** fold (`Why isn't a tool available?`, `Default working tools`, raw MCP grants, `Hide in Codemode`).
- **Skills (`BotSkillEditor` in `web/bots/settings/bot.js`):** Always-visible folder accordions with `<Switch>` headers (`sectionSwitch`) and `bot dir` / `global dir` badges for external folders (`External · <dir>`); disabling any skill or folder while on `All skills` automatically flips to `All except these` with a `Reset to All` banner.
- **Extensions (`BotExtensionTab` in `web/bots/settings/bot-sheet-shell.js`):** Owns every per-bot extension (never dumped into native Tools). Each row has no left dropdown chevron; instead, right-side icon buttons open inline panels: **Tools SVG** (`Icon name="wrench"` + `on/total`, `.partial` warn when partially off) for 1-by-1 tool switches, **Settings SVG** (`Icon name="sliders"`) for registered `nadi.botSection` forms (kept mounted for Save), plus the master `<Switch>`.
- **Manage (`BotManageTab` in `web/bots/settings/bot-manage.js`):** Grouped setting rows (`Runtime & Sync`, `Automation`, `Reuse`, `Danger zone`); omits `New session`.
- **Auto-equip preview (`AutoEquipSheet` in `web/bots/settings/bot-recommend.js`):** Pinned 4-pillar summary strip (`MCP`, `Skills`, `Extensions`, `Tools`) above a fixed-height scrollable `.bot-equip-body` (zero layout shift) with collapsed category/subgroup accordions and `Select all` for optional removals. Another example of `Tabs` is Samskara memory's Injected · Manage / Cards · Snapshot · Budget.

**Stacked sub-sheet (`SubSheet` in `web/shell/controls.js`, also exposed on `nadi.SubSheet`)** opens a dialog above an open sheet or Settings when editing or inspecting a dense item needs room on both `390 × 844` (bottom sheet with drag-to-close) and desktop (centered popup). It captures `Escape` and browser back without closing the sheet underneath, restores focus on close, and keeps its primary action in a sticky footer (`.sheet-actions`).

**Stacked folder picker (`FolderPickSheet` in `web/files/actions/folder.js`):** `SubSheet` mode of the folder dialog (`CwdSheet`), sharing `FolderBrowser` so Settings and `BotSheet` can browse host folders without closing or losing draft state in the sheet underneath.

**Settings head `(i)` slot (`.settings-page-head` / `.settings-page-title` in `web/shell/sheets/settings.js`):** A Settings page may supply `info` instead of an `about` paragraph to place its explanation behind `InfoTip` beside `<h2>` on desktop and beside `.crumb-current` in `.settings-head` on phones (`max-width: 699px`), omitting the prose line and empty header band.

**Skill folders list (`SkillFoldersList` in `web/extensions/settings/skill-folders.js`):** Shared extra-folder editor (`.sf-add`, `.sf-confirm`, `.sf-row` inside `.sheet-list`) used in Settings → Skill folders (folded `Built-in` fold row above, immediate revision-bound Save) and Edit bot → Skills → Folders (draft inside `BotSheet`'s one revision-bound Save, `?folder=` live preview auto-opening new sections via `ChipSet`'s `openSections`, and an inline dirty-draft guard before jumping to Computer → Folders). Supports `Browse` (`FolderPickSheet`) and paste auto-check, typed `Check`, inline add-strip 400 errors, 1-tap `--ib-row` `trash` removal, muted `refused` warnings with `(i)`, `computerState` (`mounted` path only, `unreadable` warning with `(i)`, `null` Computer link), and shadowed-skill precedence behind `InfoTip`.

**Group head (`GroupHead` in `web/extensions/settings/skill-organize.js`):** a head over a group of rows: a Fold row, the group's name (mono when it is a folder) and its counts as text ("planning/ · 9 · 4 moving"), then at most one **text action** (`.text-action`: accent words, no frame, `--control-h-sm`) or `--ib-row` `+` action. No badge, chip or fill marks the group.

**Fold row:** a chevron `button` with `aria-expanded` that opens its group in place (`.chip-set-cat-head` / `.chip-set-cat-toggle`, the chevron turns 90°). It replaces `<details>` wherever a sheet folds groups: never use a native disclosure triangle. Example: Settings → Organize skills, whose large roots start folded except "Needs a look".

**Tree branch & Organize v3 (`.so-tree-branch`, `.so-triage-actions`, `.so-scroll` + `.so-footer` in `web/extensions/settings/skill-organize.js`):** recursive depth 1–3 unboxed directory rows under `GroupHead` with `1 px` `--hair` guide lines, quiet unchanged items (`--muted`), origin cues (`← root`, `← folder/`) only on moving items, and `[Move all…]` when expanded. Triage rows show `row.description` and real `.button.small` choices (`.so-choice-btn`; `.so-up-btn` with `--warn-line`/`--warn-soft` and `Icon name="up"` for flagged up-moves, never bare `.text-action` in data rows). Below `960 px`, Review switches between `[Needs a look | Tree]` via `.segmented`; at `>= 960 px`, `.settings-page[data-page="skill-organize"]` uses a `44/56` split (`.so-split`) or two-column tree grid (`.so-tree-grid`), while Preview stays single-column `.tg-delta` with prefix-free moves and collapsed-by-default `@@` diffs above a non-clipping `.so-footer`.

**Automation page (`AutomationPage` / `AutomationHead` in `web/triggers/automation-page.js`, `.routine-page-*`):** a routine's or a webhook's page in the conversation's place (`ToolPage`), not a sheet. Head: the bot's 32 px face, the title, then one quiet line, and the page's `.button.small` action at the right (under the head on a phone). Wide: a settings form (sections with `.label` heads, one primary in a sticky footer) beside a `--hair`-ruled activity column; with no activity (a new one) the form alone. Under 640 px: a `.segmented` of its views.

**Routine page (`RoutinePage` in `web/triggers/routine-page/`):** head line: `Switch` Active · bot · repeat · Next `mono` time with `.text-action` Skip and **Run early** (in place of that time), then a warn word when its cap is reached or it ran all its times, and **Moved from** a link; **Run now** (an extra run) is the action. Settings: **Bot** chips, Schedule (common times as `ChipPick`, the repeat, **Ends** `.segmented` Never | After with a `mono` count, **Remove when done** checkbox row), What it does, Where and limits. Activity: Next runs, Runs; phone: Overview / Settings / Runs. Next-run rows are `mono` times with `.text-action` row actions; a skipped time is struck through with a muted word and Undo. Never put Skip or Run early in a popover. With no routine yet (Routines **+**, a bot's **New routine**, **Duplicate**) it is the same form with **Runs** (With the bot | Script only) and **Create routine**.

**Routines sidebar (`RoutinesPane` in `web/triggers/routines-pane.js`):** three tabs (`Cron`, `Schedules`, `Hooks`) with live counts (`repeat(3, minmax(0, 1fr))`). `Cron` lists dedicated routines (`meta.routine`, click opens `RoutinePage`), `Schedules` lists upcoming in-session schedules on non-archived chats (click opens that session, `⋯` opens its Schedules sheet, `+` hidden), and `Hooks` lists webhooks. Smart groups slim cards by bot (Other for unassigned schedules), attention first. Reading keeps rank until Refresh or a tab change. The unread dot, prompt, next time, paused badge, inline 1-click latest run link (`chats[0]`), and folding `Older · N` link (when `chats.length > 1`) stay on the card; Run sits by the title, Open chat in the footer for single-chat routines. At eight items the tab adds search and floating Filters. Recientes and Próxima compare times across bots in a flat list.

**Vitals sidebar tab & Bot Home Vitals card (`VitalsPane`, `BotVitalsCard`, `SidebarPulseRow` in `web/triggers/vitals-pane.js`):** fourth unscoped-owner-only tab in `PaneTabs` (`Bots · Sessions · Routines · Vitals`, ECG SVG) listing proactive bots full-height with Refresh, sidebar pin (`pinnedPulses`), `Open session` (opens archived `pulseChatId`), and `Pulse now` via one shared owner-scoped Vitals resource. Bot Home places `.bw-vitals-bar` directly under `InfiniteSessionCard` reusing `.bw-infinite-bar` accent tokens, shown only when the server returns that bot in `/api/proactivity/vitals`. The single row (about 42 px high) keeps the level, sidebar pin and `Pulse now` fixed around an ellipsized outcome, today's pulse count and cost (or last cost), and cooldown or last summary. Only a navigable row takes the Infinite Session accent hover on fine pointers. The tab shows today's and seven-day costs or the last known cost. Missing costs stay hidden. Opted-in routines (`pinnedRoutines` in `SidebarLayoutDoc`, toggled from routine cards and `RoutineHead`) keep their latest run by creation order visible in the bot's sidebar; opted-in Pulses render a `SidebarPulseRow` shortcut under the bot without unarchiving `pulseChatId`.

**Routines calendar:** the calendar beside Refresh opens a conversation-width tool with Month and selected day, Week or Agenda. Hourly and faster items stay above the dates. Filter by bot or include paused items. A row opens the recorded run chat when available, otherwise the routine or schedule chat. Past dates show retained history only.

**Webhook page (`HookPage` in `web/triggers/hook-page.js`):** **Sends to** bot chips (a chat that is no bot's main one shows as its own chip), name, instructions; new: **Posted by** GitHub | Another service, **From anyone**; the owner's gate select; **Make webhook** or **Save**. Activity: Address (copy address, copy secret, New secret) and Posts. Settings → Webhooks and watches lists hooks as rows that open it.

**Health meters (`.meter`)** pair a 4 px bar (`.ok` `--ok`, `.warn` `--warn`, `.err` `--err`) with visible mono counts and a status word so color is never the sole indicator. Help that a person needs once lives behind `(i)` (`InfoTip` in `web/shell/controls.js`), never as prose paragraphs between controls.

## Icons and marks

- Use `Icon` (`web/shell/ui.js`, 24-grid paths with `currentColor` strokes) for every check, close, chevron and action. Never type Unicode glyphs into buttons as icons. Stop uses a solid, frameless rounded square (`currentColor` fill, no stroke); abort actions use `--err`, but read-aloud stays neutral. Recording uses `voice-transcribe` (waves and check) to insert the transcript, not the abort square.
- **Exception:** status columns that are a series of glyphs in mono (`✓ … – !` for nested calls, `✓ ■ !` for subagents) stay text, because they align as type.

## Avatars and robot faces

- **Wrapper (`.nadi-face` in `web/faces/face.js`):** every face owns a `position: relative` inline-flex wrapper sized to its displayed box (`displaySize`, falling back to `size`). Robot styles (`.nadi-face-robot`) draw status cues on this wrapper; SDF faces (`.nadi-face-sdf`) keep their existing look.
- **Status ring and `< 24 px` dot (`.nadi-face-robot::after`):** a `1.5 px` circular ring (`inset: -2px`) follows the pose glow colour (`--ring`, `--ring-alpha`: bot colour when working/done, amber when waiting, red on error) and hides in `idle` and `asleep`. Shown consistently on `classic`, `buddy`, and `terminal`. Below `24 px` displayed size (`[data-size-tier="tiny"]`), the ring becomes a `6 px` bottom-right dot with a `1.5 px` `var(--bg)` cutout. Transitions turn off under reduced motion.
- **Om's aura (`.om-aura`):** mounted inside `.nadi-face` behind the canvas (`z-index: 0` vs `1`), hidden below `24 px` displayed size, tightened inside clipped containers (`.ws-bot` on the folded rail `1.34×`, `.bot-items` in the sidebar `1.44×`, `.topbar-face` `1.32×`), and calibrated under `:root[data-mode="light"]` with saturated amber-gold and azure-cyan gradients so light themes never smear.
- **Special animations switch (`AppearanceSheet`):** a `Switch` row in Settings → Appearance → Layout and motion directly under `Motion` (`specialAnimations`, on by default, mirrored to `html[data-special-motion]`). Controls dizzy spins, rare idle moments, and Om's meditation and burst while keeping breathing, blinks, pointer follow, and boops active. Disabled (preserving the saved preference) whenever effective `Motion` is reduced.
- **Appearance panel (`LookPanel` / `LookOverlay` in `web/appearance/look-panel.js`):** docks beside the conversation (`340 px`, `min-width: 1100 px`, `data-part="look-panel"`, mutually exclusive with Files, Changes, Browser, People, and Peeks) and covers the screen on phones (`< 1100 px`, Back button + `useBack`). Topbar offers a direct `palette` `--ib-bar` button (`LookButton`) beside panel actions; `BotSheet` and `MeSheet` replace inline `FacePicks` with a tappable `88 px` `.bot-face-trigger` + `.bot-appearance-summary` + `Appearance` `.button.small` (opening the docked panel when clean, or `LookOverlay` in draft mode when creating a new bot or holding unsaved edits). Contains a turntable `.look-stage` (isometric grid floor, radial contact shadow, drag-to-orbit, `--ib-row` rotate arrows flanking a secondary **Reset angle** that only centers the turntable), a `.segmented` **Style | Customize** switcher, 4-column `.look-style-grid` (`Nadi face`, `Classic`, `Terminal`, `Buddy`) and `.look-acc-grid` live previews (`--accent-soft` / `--accent-line` active state), `SwitchLine` for per-avatar `Animated` (applies to both robots and Nadi face), palette-token `.look-swatches` + custom `<input type="color">`, robot `Shell` `.segmented` (`Color | White`) or `Skin` / `Eyes` / `Shape` selects for the **Nadi face** style in Customize, and a sticky `.look-panel-footer` (`Reset` sending `avatar: null`, plus `Cancel` and `Save`/`Apply`).
- **Classic eyes and Randomize:** in bot and personal Appearance, Classic adds an **Eyes** picker (Bars | Wide | Dots) under Shell in Customize; both use full-width `.segmented.look-part-seg`. Style puts **Randomize** in the Avatar style `.look-section-head` as a secondary `.button.small` for robots only. Each press rolls a new robot look, including a different palette color, and keeps Animated and an equipped Om accessory. Both controls edit the draft until Save/Apply; Reset still clears avatar overrides and leaves bot color alone.
- **Robot preview (`LookStage` in `web/appearance/look-stage.js`):** a closed-by-default **Preview poses and gestures** fold row (`.chip-set-cat-head` / `.chip-set-cat-toggle`) under the stage opens a **Pose** select and wrapping secondary `.button.small` gesture rows. Charge and Burst appear only with the Om accessory; the charge override expires after two seconds or when another pose is picked. Poses keep the renderer’s normal transitions (Done returns to Idle). Reduced motion or **Animated** off leaves still poses and angle controls available, with gesture buttons disabled. **Special animations** off leaves only Boop enabled. The preview never changes the saved look or live state; closing the panel or changing style resets it.

## States

| State                     | Look                                                                                     |
| ------------------------- | ---------------------------------------------------------------------------------------- |
| Hover (fine pointer only) | `--hover` fill and `--edge` outline; never on touch screens                              |
| Press                     | scale 0.94–0.97                                                                          |
| Focus (keyboard)          | a 1 px `--focus-ring` outline; on fields, it lies on the field's own border              |
| Picked or current         | `--accent-soft` fill and `--accent-line` outline (chips, list rows), or `.on` (segments) |
| Disabled                  | 50% opacity, `cursor: default`                                                           |
| Busy (a submitted action) | the button's words say it ("Opening…", "Naming it…"), and the button is disabled         |
| Error                     | `.error` near the control, with `role="alert"`; `--err` words                            |

A control that saves as you change it has no busy look: see [Motion, hover and saving](#motion-hover-and-saving).

## Composer voice strip (`.voice-strip`)

While recording or transcribing, `.voice-strip` sits inside `.composer` directly above `<textarea>` behind a `--hair` bottom border. Recording shows a 7 px `--accent` dot, `--mono` `tabular-nums` timer and optional `Part N`; transcribing shows a spinner and Cancel. In the button row, recording replaces Mic with Discard, Stop and Send: Discard drops the recording, Stop inserts the transcript, and Send transcribes and sends. Stop keeps the listening accent and ring; the row keeps its height. On failure the strip becomes a two-row `.error-box[role="alert"]` with wrapping `.button.small` actions (`Retry` primary, conditional `Retry with Whisper`, `Discard` danger). On phones (`max-width: 699px`), `.composer.voice-recording` hides `.places-button`, `.attach-button`, and `.model-chip` so the row fits, including `Steer`/`Queue` and the separate run Stop when present.

## Phone and desktop

- **Below 700 px:** sheets slide up from the bottom, and heads use 40 px icon buttons. Action rows share the width and wrap.
- **Touch (`pointer: coarse`):** the size tokens rise (see [Sizes](#sizes)), fields use 16 px, and hit areas may extend past small visuals (`::before`).
- **Desktop:** panes meet at 1 px hairlines and share one head height (`--head-h`). See [Layout](docs/design/layout.md).

- **Theming (`web/appearance/theme-surface.js`):** themes rely on documented `data-part` names and states ([Theming](docs/design/theming.md)). Added `bot-list`, `bot-list-title`, and `bot-row` (with `aria-current="page"` on the selected bot, and `data-state` matching the face state) in the sidebar's Bots tab; and `data-line-start` on visible children of `status-line` that begin a visual row (first item or wrapped row at 390 px) so theme separators (`│`) hide on wraps.

## Light and dark

The bundled color themes are Omarchy palettes (`web/appearance/themes.js`); theme folders can also change named tokens and parts ([Theming](docs/design/theming.md)). **Nadi** and **Nadi Light** are the defaults, and Flexoki Light is the owner's light theme. Check new UI in one light and one dark theme. Mix colors from tokens (`color-mix`), so every palette works. The one fixed color is the select chevron's grey (`#8a8a85`), chosen to read on both grounds.

## Checking

```sh
# A throwaway copy: own data, a scripted model (docs/maintaining/self-editing.md)
node test/serve.ts
```

Open it at a phone and a desktop width, in a light and a dark theme, and look at the screen you changed beyond its first view (scroll, open the detail, an error, an empty state, a long name, a busy save). Captures of the reference screens, taken 2026-11-30 at UI-4 PR1, are in [docs/design/captures/](docs/design/captures/): they show the look, while this page and the code are the reference.

**To stop drift:** in review, flag new `.ghost` markup, a new raw pixel height on a control that has a token, a second filled primary in one form, and a checkbox grid for a set of names. The tests check behaviour, not looks: assert a role or a state (for example `aria-pressed`, the tab that is selected), not a pixel size.

## Known inconsistencies

Found while writing this page (UI-4, 2026-11-30); the full source inventory was kept with the project notes. Struck through means fixed.

- ~~Grey filled secondary buttons next to outlined ones and a navy primary (bot sheet)~~: three roles (PR1).
- ~~Cancel and Save at different heights; buttons 30, 38 and 40 px~~: `--control-h` (PR1).
- ~~Destructive actions as ordinary `.ghost` outlines that turn red only on hover~~: `.button.danger` (PR1).
- ~~Bot sheet action row overflowing the phone's width~~: `.sheet-actions` wraps; shortcuts move to their own row (PR1).
- ~~Icon buttons at 24, 28, 30, 32, 34, 36, 40 and 44 px~~: `--ib-row`, `--ib-bar` and the 40 px base (PR1). Phone-only 44 px heads remain on purpose.
- ~~Centred checkbox grids with labels breaking mid-word (tools, skills, MCP grants)~~: chips and left-aligned rows (PR1).
- ~~The browser's etched fieldset frame ("Agent file defaults")~~ (PR1).
- ~~Text `✓` in buttons and labels~~: `Icon name="check"` (PR1).
- ~~Opening a bot's session from its sidebar list switched to the Sessions list~~ (PR1).
- ~~Grey filled Deny on approval cards and grey filled home splash buttons~~: secondary (PR1).
- The bot sheet mixes identity, model, tools, skills, file reloads and sessions on one long page: subpages (PR2).
- 158 MCP tools and about 30 local tools as one inline list: summary and picker (PR3).
- ~~A Save beside each field in Settings → Title model, Models per function, Transcription, Limits and Experimental, the Server update channel, and a Set on each Spend row~~: one Save per page (Settings pages, above).

Follow-up batches, a few at a time, each with before/after captures:

- **Filters and segments:** filter pills come in five sizes (Board 30/36, Gallery 32, Launcher 28, Diff 30), and segments and tabs in seven (22–28 px). Settle on `.segmented` for one-of-few and `.chip.pick` for filters, at `--control-h-sm`.
- **Search fields:** 30, 34, 36 and 42 px variants (Files and Changes filters, the sidebar and board, `.search`, Find). Use one `.search` at `--control-h`.
- **Glyphs:** `✕`/`×` failures, `›` jumps, `▲`/`▼`, `→ Open`, against SVG on the composer. Move them to `Icon`, except mono status series.
- **Contextual button geometry:** People Turns, Peek, Board and Gallery actions, approval buttons and `.need-button` set their own heights. Move them to the tokens.
- **Long lists outside the bot sheet:** Tool Groups cards, Schedules, Hooks, External History sources, the Colors grid (24 palettes, no light/dark heads), Groups, People, Artifacts versions.

## Bot home portada and motion settings

- **Bot home (`/s/draft/:anchor`):** `DraftHeader` omits `.topbar-face` so the bot appears once on the screen, perched above the bottom composer (`.profile-draft-perch`). Under the message box sits a session's `.status-line` at zero (`context 0% · $0.00`): on a phone it fills the band beside the home indicator, so the box keeps clear of the screen's rounded corners. Above the composer sits the portada (`BotWorkspacePortada`): Drive-style folder cards (`.bw-folder-card`, never filter pills), a 44 px `Infinite session` slim bar (`.bw-infinite-bar`, soft `--accent-line` box), a compact horizontal peekable pill-card rail (`.bw-pinned-rail`, 74% card width on phones so the next card peeks, `white-space: nowrap` folder tags) with a full-width `Show all N pinned` button (N counts the Infinite session outside a folder) opening `AllPinnedSheet` (`SubSheet`: the Infinite session first, openable, previewable and searchable, never unpinnable), and 1-line Recents rows sharing `<SessionKindMark>`, 5 s collector sheen (no solid box), and stationary far-right `<ForkPill>` → `<ForkTwigs>`.
- **Conversation lineage:** the docked lineage bar (see Conversation column) replaces stacked `.breadcrumb` buttons and the old subagents bar above the message box, consuming `GET /api/sessions/:id/lineage` and `GET /api/groups/:id/lineage`.
- **Om landing:** Settings → Appearance → **Om opens pre-session screen** switches Om's sidebar and folded rail between the portada and its Infinite session. Om’s portada starts fresh chats on Send or attachment, just like other bots. Model, Thinking and Fast choices stay in the draft until then. The Infinite card still opens its original chat.
- **Bot hop:** leaving the portada for a session (send or open), a live `<Face>` in `.bot-flight-overlay` crouches on the perch, jumps toward you (up to 1.9×) with one 3D turn (robot faces; others stay upright) and squashes into `.topbar-face`, then shows the session's real state. The page cross-fades under it (view transition, else the new page fades in). Navigation never waits for the animation: the route changes within a frame or two (150 ms at most), and the draft composer is inert in that gap. `Expressive` takes 1.58 s (200 / 1080 / 300), `Quick` is the same hop in 0.7 s; Reduced Motion and `Off` change the page at once.
- **Motion and animations:** Settings → Appearance groups `Motion`, `Special animations`, and `Bot launch animation` (`Off | Quick | Expressive`) inside `.settings-motion-group` (borderless fieldset).
