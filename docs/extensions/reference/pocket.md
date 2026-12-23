# Nadi browser API

`nadi` is the app's API for a browser module: the argument of the browser module's default export. With it, a browser module adds rail buttons, menu rows, launcher actions, pages, and sheets, and sets how the calls of its tools show. It also calls its module's routes and gets its module's events. [Browser modules](../web/browser-modules.md) tells you how to write one, and what happens when it fails.

The canonical `Nadi` type and its related types live in [types/nadi.d.ts](../../../types/nadi.d.ts). [Types for your editor](types.md) shows how to use them in JSDoc and documents the temporary `Pocket` type alias in the generated `_pocket.d.ts` wrapper.

## The browser module

### `default`

```ts
default(nadi: Nadi): void | (() => void) | Promise<void | (() => void)>;
```

Since 0.14.0 · Stable

The browser module's default export. The app imports the module and calls this function with `nadi`. When the function returns a function, that function runs when this version goes, as with `nadi.onDispose`.

### `nadiApi`

```js
export const nadiApi = 1;
```

Since 0.16.0 · Stable

The extension API version the module needs.

### `pocketApi`

```ts
pocketApi?: number;
```

Since 0.14.0 · Stable

A legacy declaration read by the loader. New modules declare `nadiApi` instead. When both are present the loader checks both; a supported declaration cannot hide an unsupported one. [API versions](api-versions.md) tells you more.

## About the module

### `version`

```ts
readonly version: number;
```

Since 0.14.0 · Stable

The version of the extension API. It is the same number as `web.api` on the server.

### `nadiVersion`

```ts
readonly nadiVersion: string | undefined;
```

Since 0.16.0 · Stable

The running Nadi package version, when the server has reported it. It is not `nadi.version`, which is the extension API level. This value does not check for updates.

### `module`

```ts
readonly module: string;
```

Since 0.14.0 · Stable

The module's name: the name of its file without `.ts`.

### `title`

```ts
readonly title: string;
```

Since 0.14.0 · Stable

The module's title, as the Extensions sheet shows it.

## Drawing

These are the app's own Preact and htm. Use them, and not a copy of your own, so that your components draw as the app's components do.

### `h`

```ts
readonly h: typeof h;
```

Since 0.14.0 · Stable

Preact's `h`.

### `html`

```ts
html(strings: TemplateStringsArray, ...values: unknown[]): VNode | VNode[];
```

Since 0.14.0 · Stable

htm, bound to the app's Preact: write components as tagged templates, such as `` html`<p>${text}</p>` ``.

### `Fragment`

```ts
readonly Fragment: typeof Fragment;
```

Since 0.14.0 · Stable

Preact's `Fragment`.

### `useState`

```ts
readonly useState: typeof useState;
```

Since 0.14.0 · Stable

Preact's `useState` hook.

### `useEffect`

```ts
readonly useEffect: typeof useEffect;
```

Since 0.14.0 · Stable

Preact's `useEffect` hook.

### `useLayoutEffect`

```ts
readonly useLayoutEffect: typeof useLayoutEffect;
```

Since 0.14.0 · Stable

Preact's `useLayoutEffect` hook.

### `useRef`

```ts
readonly useRef: typeof useRef;
```

Since 0.14.0 · Stable

Preact's `useRef` hook.

### `useMemo`

```ts
readonly useMemo: typeof useMemo;
```

Since 0.14.0 · Stable

Preact's `useMemo` hook.

### `useCallback`

```ts
readonly useCallback: typeof useCallback;
```

Since 0.14.0 · Stable

Preact's `useCallback` hook.

### `useReducer`

```ts
readonly useReducer: typeof useReducer;
```

Since 0.14.0 · Stable

Preact's `useReducer` hook.

## Pieces

The app's own components, so that a module looks like the rest of the app.

### `Icon`

```ts
readonly Icon: FunctionComponent<IconProps>;
```

Since 0.14.0 · Stable

One of the app's icons by `name`, or an icon of your own by `path`. See [`IconProps`](#iconprops).

### `Spinner`

```ts
readonly Spinner: FunctionComponent<LoaderProps>;
```

Since 0.14.0 · Stable

The app's spinner. Screen readers read its `label`. See [`LoaderProps`](#loaderprops).

### `Loader`

```ts
readonly Loader: FunctionComponent<LoaderProps>;
```

Since 0.14.0 · Stable

The app's spinner with its `label` beside it, for a page or sheet that loads. See [`LoaderProps`](#loaderprops).

### `Markdown`

```ts
readonly Markdown: FunctionComponent<MarkdownProps>;
```

Since 0.14.0 · Stable

Shows Markdown. It cleans the HTML that it makes, as the app does for Pi's replies. See [`MarkdownProps`](#markdownprops).

### `Switch`

```ts
readonly Switch: FunctionComponent<SwitchProps>;
```

Since 0.14.0 · Stable

The app's on and off switch. See [`SwitchProps`](#switchprops).

### `SwitchLine`

```ts
readonly SwitchLine: FunctionComponent<SwitchLineProps>;
```

Since 0.16.0 · Stable

One on/off row with a visible label on the left, optional `(i)` `InfoTip`, and switch on the right. See [`SwitchLineProps`](#switchlineprops).

### `ChipPick`

```ts
readonly ChipPick: FunctionComponent<ChipPickProps>;
```

Since 0.16.0 · Stable

One selectable pill chip with `aria-pressed` and a leading check icon when picked. See [`ChipPickProps`](#chippickprops).

### `ChipSet`

```ts
readonly ChipSet: FunctionComponent<ChipSetProps>;
```

Since 0.16.0 · Stable

A set of choices as chips, with a count, All and None, and a filter when it is long. See [`ChipSetProps`](#chipsetprops).

### `InfoTip`

```ts
readonly InfoTip: FunctionComponent<InfoTipProps>;
```

Since 0.16.0 · Stable

An (i) button that shows a short explanation on hover or tap. See [`InfoTipProps`](#infotipprops).

### `Tabs`

```ts
readonly Tabs: FunctionComponent<TabsProps>;
```

Since 0.16.0 · Stable

Accessible sheet tabs with arrow-key, Home, and End navigation. See [`TabsProps`](#tabsprops).

### `tabPanelId`

```ts
tabPanelId(prefix: string): string;
```

Since 0.16.0 · Stable

Returns the panel id paired with [`Tabs`](#tabs) for a given `prefix`.

### `SubSheet`

```ts
readonly SubSheet: FunctionComponent<SubSheetProps>;
```

Since 0.16.0 · Stable

A stacked dialog above an open sheet or Settings (bottom sheet on phones, centered popup on desktop, capture-phase Escape and back safe). See [`SubSheetProps`](#subsheetprops).

### `PromptActions`

```ts
readonly PromptActions: FunctionComponent<PromptActionsProps>;
```

Since 0.16.0 · Stable

An owner-only stacked dialog listing predefined prompts from `~/.agents/prompts/*.md` and built-in `prompts/nadi/*.md`, starting a fresh session with a prefilled composer draft without sending. See [`PromptActionsProps`](#promptactionsprops).

## Who and where

### `me`

```ts
me(): Person | null;
```

Since 0.14.0 · Stable

The person who uses this tab, as `{ id, name, role }`, or `null` before sign-in.

### `conversationId`

```ts
conversationId(): number | null;
```

Since 0.14.0 · Stable

The id of the session that this tab shows, a number as in its address (`/s/12`), or `null` when it shows none.

### `openConversation`

```ts
openConversation(id: number | string): void;
```

Since 0.16.0 · Stable

Open a positive integer conversation id through normal app navigation. This closes the extension page and keeps normal Back behavior. Sheets close when changing conversations; call `nadi.closeSheet()` first to close your own sheet even when that conversation is already open. The server still checks access; an id grants no access. Invalid ids throw. Use a bound start's `session` or a human list item's `conversationId`, not a private app URL.

### `prefillComposer`

```ts
prefillComposer(id: number | string, text: string): void;
```

Since 0.32.0 · Experimental

Open a conversation, as `openConversation` does, with `text` added to that conversation's own message box: after the draft already there, on a new line, and in no other conversation's box. The person reads it and sends it or not; nothing is sent. Into an empty box, text that starts with `/` or `!` (a command there) goes in quoted (`> /…`), as an ordinary message. Invalid ids, and text that is empty or longer than 4,000 characters, throw.

### `openArtifact`

```ts
openArtifact(target: { conversationId: number; id: string; version?: number }): boolean;
```

Since 0.30.0 · Stable

Open an artifact's viewer, as a link to it in a chat does: the conversation that holds it, its id and, optionally, a version (the latest without one). The server still checks access; a reference grants none. It returns `false` and opens nothing when the conversation is not a positive integer, the id is not an artifact id, or the version is not a positive integer.

## Routes and events

### `api`

```ts
api<T = unknown>(
    path: string,
    body?: object,
    options?: { method?: WebMethod; signal?: AbortSignal },
): Promise<T>;
```

Since 0.14.0 · Stable

Calls one of the module's own routes, and gives the JSON that it returns.

- Without `body`, it sends a GET. With `body`, it sends a POST with `body` as JSON. `method` sets another method: `api("items/3", undefined, { method: "DELETE" })`.
- A query string in `path` goes to the handler's `query`: `api("usage?days=7")`.
- `signal` stops the call.
- When the server answers with an error, the promise rejects with an error that has the server's words and its `status`.
- It rejects at once for a path out of the module's routes: a path with a `.` or `..` part, a leading `//`, or a scheme such as `https:`.

### `on`

```ts
on<T = unknown>(event: string, run: (data: T) => void): () => void;
```

Since 0.14.0 · Stable

Calls `run` with the data of each `event` that the module sends with `web.send`. It returns a function: call it to stop. The app keeps no events for a page that is closed. Thus a page that opens must first get the data that is current, and then listen. [Events](../web/events.md) tells you more.

## Adding to the app

Each thing that a module adds has an `id` of its own. To add one with the same `id` again replaces it. [Names](names.md#what-a-browser-module-adds) gives the rules for ids.

What a module adds draws at the next frame, one time for all its changes since the last frame. Change what you added from an event, a timer, or an effect, and not while a component draws. A module that changes what it added each time that it draws is stopped in that browser. [Browser modules](../web/browser-modules.md) tells you about these rules.

### `rail`

```ts
rail(spec: RailSpec): Added<RailSpec>;
```

Since 0.14.0 · Stable

Adds a button on the rail, after the app's own tools. It shows in the sidebar, in the drawer, and on a phone's home screen. See [`RailSpec`](#railspec).

### `menu`

```ts
menu(spec: MenuSpec): Added<MenuSpec>;
```

Since 0.14.0 · Stable

Adds a row in the App group of the menu. See [`MenuSpec`](#menuspec).

### `launcher`

```ts
launcher(spec: LauncherSpec): Added<LauncherSpec>;
```

Since 0.14.0 · Stable

Adds an action in the launcher (Ctrl+K, or ⌘+K). See [`LauncherSpec`](#launcherspec).

### `page`

```ts
page(spec: PageSpec): Added<PageSpec>;
```

Since 0.14.0 · Stable

Adds a page. A page shows in the place of the session, as the subagents board does. See [`PageSpec`](#pagespec).

### `sheet`

```ts
sheet<P extends object = object>(spec: SheetSpec<P>): Added<SheetSpec<P>>;
```

Since 0.14.0 · Stable

Adds a sheet, as the app's own sheets. See [`SheetSpec`](#sheetspec).

### `botSection`

```ts
botSection(spec: BotSectionSpec): Added<BotSectionSpec>;
```

Since 0.16.0 · Stable

Adds a section to Edit bot → Extensions, for the owner. Its component gets `bot` and `onSave(save)`; the sheet's Save runs `save` with its own. See [`BotSectionSpec`](#botsectionspec) and [Bot sections](../web/browser-modules.md#bot-sections).

### `settingsPage`

```ts
settingsPage(spec: SettingsPageSpec): Added<SettingsPageSpec>;
```

Since 0.30.0 · Stable

Adds a page to Settings, drawn in place beside the app's own pages, with one component or a row of tabs. It goes when the module does. See [`SettingsPageSpec`](#settingspagespec) and [Settings pages](../web/browser-modules.md#settings-pages).

### `memoryPanel`

```ts
memoryPanel(spec: MemoryPanelSpec): Added<MemoryPanelSpec>;
```

Since 0.29.0 · Stable

Registers a memory engine panel shown in Settings → Memory and the conversation ⋯ → Memory sheet. Provide `renderSettings`, `renderConversation`, or both; each gets `{ mode, conversationId, close }`. When one memory engine is active it renders directly; when two or more are active the app shows tabs. See [`MemoryPanelSpec`](#memorypanelspec) and [`MemoryPanelProps`](#memorypanelprops).

### `sessionCards`

```ts
sessionCards(spec: SessionCardsSpec): Added<SessionCardsSpec>;
```

Since 0.31.0 · Experimental

Draws a chat's cards in its Session shelf's Cards tab, for the owner. The component gets [`SessionCardsProps`](#sessioncardsprops); the first module's to add one shows, and without one the tab says the cards are unavailable. See [`SessionCardsSpec`](#sessioncardsspec).

### `fence`

```ts
fence(spec: FenceSpec): Added<FenceSpec>;
```

Since 0.28.0 · Experimental

Registers a component for one or more fenced-code languages. The app renders it with exactly `{ source, lang, streaming }`: the code text, the language label from the fence, and whether the Markdown is still streaming. The component uses the app's Preact and can use the Preact functions in `nadi`. Language matching ignores case. When registrations match the same language, the first one in server module order, then registration order, wins. See [`FenceSpec`](#fencespec), [`FenceProps`](#fenceprops), and [`Added`](#added).

### `mathInline`

```ts
mathInline(spec: MathInlineSpec): Added<MathInlineSpec>;
```

Since 0.28.0 · Experimental

Registers the renderer for inline `$…$` and display `$$…$$` math. The app calls `mount(element, source, display)` for each math element: `element` is the code element, `source` is the formula without delimiters, and `display` is true for display math. Math parsing is on only while a registration is active. When multiple registrations exist, the first one in server module order, then registration order, wins. See [`MathInlineSpec`](#mathinlinespec) and [`Added`](#added).

### `toolCall`

```ts
toolCall<A = Record<string, unknown>>(spec: ToolCallSpec<A>): { remove(): void };
```

Since 0.14.0 · Stable

Sets how the calls of one of the module's own tools show in transcripts and peek tiles. Without it, a call shows as the tool's name, with its arguments as JSON. It goes with the version that added it. See [`ToolCallSpec`](#toolcallspec). [How tool calls show](../session/tool-calls.md) tells you more.

### `toolCard`

```ts
toolCard<A = Record<string, unknown>>(spec: ToolCardSpec<A>): { remove(): void };
```

Since 0.30.0 · Experimental

Draws a card under each call of one of the module's own tools that ended well, outside the folded group of calls. It goes with the version that added it. See [`ToolCardSpec`](#toolcardspec) and [Cards under calls](../session/tool-calls.md#cards-under-calls).

## Opening and closing

A module opens and closes only its own pages and sheets. A version that is gone, or that failed, opens and closes nothing.

### `openPage`

```ts
openPage(id: string): void;
```

Since 0.14.0 · Stable

Opens the module's page with this `id`. A sheet or the launcher over the page closes.

### `closePage`

```ts
closePage(): void;
```

Since 0.14.0 · Stable

Closes the module's page that shows, whichever page it is.

### `openSheet`

```ts
openSheet(id: string, props?: object): void;
```

Since 0.14.0 · Stable

Opens the module's sheet with this `id`. Its component gets the fields of `props`.

### `closeSheet`

```ts
closeSheet(): void;
```

Since 0.14.0 · Stable

Closes the module's sheet that shows.

## Notices, styles, and cleanups

### `notify`

```ts
notify(level: NoticeLevel, message: string): void;
```

Since 0.14.0 · Stable

Shows a notice, as the app's own notices: `"info"`, `"warning"`, or `"error"`. A module can show only a few notices in a short time, for all its versions together. Its actions that fail and its stylesheets that do not load count too. The app drops the rest. [Limits](limits.md#browser-modules) gives the numbers. A version that is gone, or that failed, shows none.

### `style`

```ts
style(path: string): void;
```

Since 0.14.0 · Stable

Loads a stylesheet from the browser module's folder, such as `nadi.style("look.css")`, into the app's `nadi` cascade layer (a theme's rules win over it). The stylesheet goes with this version. A path out of the folder throws. When the stylesheet does not load, a notice says so. A browser module that is one file has no folder, so it cannot load a stylesheet.

### `onDispose`

```ts
onDispose(dispose: () => void): void;
```

Since 0.14.0 · Stable

Runs `dispose` when this version goes: an edit replaces it, or the owner turns the module off. When the version is already gone, or failed, it runs `dispose` at once. The app does not wait for a browser cleanup: do at once what must be done.

## The objects you give

### `Action`

```ts
type Action =
    | { page: string; sheet?: never; run?: never }
    | { sheet: string; page?: never; run?: never }
    | { run: () => unknown; page?: never; sheet?: never };
```

Since 0.14.0 · Stable

What a rail button, a menu row, or a launcher action does when a person uses it. Give exactly one of these fields:

- `page`: the id of a page that the module adds. The button, row, or action opens it.
- `sheet`: the id of a sheet that the module adds. It opens it.
- `run`: a function that it calls. When the function throws, or its promise rejects, a notice says so.

A rail button that opens a page shows when the page is open. A second tap closes the page.

Buttons, rows, and actions of modules show in the order in which the server lists the modules. An edit keeps the module's place.

### `RailSpec`

```ts
type RailSpec = Action & {
    id: string;
    title: string;
    icon?: string;
    iconPath?: string;
    badge?: number | string | null | false;
};
```

Since 0.14.0 · Stable

A button on the rail.

- `id`: the button's id in the module.
- `title`: the button's label.
- `icon`: the name of one of the app's icons, such as `pulse`, `grid`, `globe`, `key`, `chat`, `folder`, or `search`. An unknown name shows `grid`.
- `iconPath`: an icon of your own, as the `d` of a stroked SVG path in a 24 × 24 box.
- `badge`: a short count or word on the button. `0`, `NaN`, `-Infinity`, `""`, `"0"`, `null`, and `false` show no badge, as the app's own counts do at 0. A count that is too large shows a maximum with `+`. Long text is cut, also in the button's label, without cutting a character in two. [Limits](limits.md#browser-modules) gives the numbers.

Modules' rail buttons have a fixed height together. When they need more, they scroll.

### `MenuSpec`

```ts
type MenuSpec = Action & {
    id: string;
    label: string;
    hint?: string;
};
```

Since 0.14.0 · Stable

A row in the App group of the menu.

- `id`: the row's id in the module.
- `label`: the row's words.
- `hint`: short words on the right of the row.

### `LauncherSpec`

```ts
type LauncherSpec = Action & {
    id: string;
    label: string;
    detail?: string;
    icon?: string;
    iconPath?: string;
    keywords?: string[];
};
```

Since 0.14.0 · Stable

An action in the launcher.

- `id`: the action's id in the module.
- `label`: the action's words.
- `detail`: a line under the label. The default is the module's title.
- `icon`, `iconPath`: the action's icon, as for a rail button.
- `keywords`: more words that find the action when a person types them.

### `PageSpec`

```ts
interface PageSpec {
    id: string;
    title: string;
    component: ComponentType<PageProps>;
    escape?: boolean;
    swipe?: boolean;
}
```

Since 0.14.0 · Stable

A page in the place of the session. It has its title and a close button. On a phone, it fills the screen.

- `id`: the page's id in the module.
- `title`: the page's title.
- `component`: what the page shows. It gets [`PageProps`](#pageprops).
- `escape`: with `false`, the page keeps Esc for itself. Esc still closes a sheet or the launcher over the page. The close button and back still close the page.
- `swipe`: with `false`, no swipe on the page goes back, also at the screen's edge.

Esc and back close a page. Esc does not close it while an input method composes a character. On a narrow touch screen, a swipe to the right on the page goes back. This is not so in a field, or in an area that scrolls sideways. In an app added to the home screen of an iPhone or iPad, a swipe in from the left edge also goes back. A `data-no-swipe` attribute on an element stops the swipe on it and in it, for example on a slider. [Limits](limits.md#browser-modules) gives the width.

### `SheetSpec`

```ts
interface SheetSpec<P extends object = object> {
    id: string;
    title: string;
    component: ComponentType<SheetProps<P>>;
    wide?: boolean;
}
```

Since 0.14.0 · Stable

A sheet, as the app's own sheets.

### `BotSectionBot`

```ts
interface BotSectionBot {
    id: string;
    name: string;
    file?: string;
    kind?: string;
    main: boolean;
}
```

Since 0.16.0 · Stable

- `id`, `name`: the bot's identifier and display name.
- `file`: the bot's agent file, if it has one.
- `kind`: the bot's placement, if present.
- `main`: whether this is Nadi's main bot (Om by default).

### `BotSectionProps`

```ts
interface BotSectionProps extends PageProps {
    bot: BotSectionBot;
    onSave(save: (() => Promise<unknown>) | null): void;
}
```

Since 0.16.0 · Stable

- `bot`: the bot being edited.
- `onSave`: register an async save using the module's own routes, or pass `null` when nothing is left to save.

### `SettingsTab`

```ts
interface SettingsTab {
    id: string;
    label: string;
    info?: string;
    component: ComponentType<PageProps>;
}
```

Since 0.30.0 · Stable

- `id`: the tab's ID within the page. It is kept in Settings' route.
- `label`: the tab's name.
- `info`: a short explanation, behind the page head's (i).
- `component`: what the tab shows.

### `SettingsPageSpec`

```ts
interface SettingsPageSpec {
    id: string;
    label: string;
    icon?: string;
    group?: string;
    about?: string;
    info?: string;
    component?: ComponentType<PageProps>;
    tabs?: SettingsTab[];
}
```

Since 0.30.0 · Stable

- `id`: the page's ID within the module.
- `label`: the page's name, in Settings' list and head.
- `icon`: the name of one of the app's icons.
- `group`: the title of a group of Settings. Without one, or with a title Settings does not have, the page is under From extensions.
- `about`: a line under the page's name.
- `info`: a short explanation, behind the page head's (i).
- `component`, `tabs`: give one of them, not both. With `tabs`, the page shows one segmented row on top.

### `BotSectionSpec`

```ts
interface BotSectionSpec {
    id: string;
    title: string;
    component: ComponentType<BotSectionProps>;
}
```

Since 0.16.0 · Stable

- `id`: the section's ID within the module.
- `title`: the section's heading.
- `component`: what the section shows in Edit bot → Extensions. If a section save fails, the sheet stays open.

### `SessionCardsSpec`

```ts
interface SessionCardsSpec {
    id: string;
    label: string;
    component: ComponentType<SessionCardsProps>;
}
```

Since 0.31.0 · Experimental

A chat's cards in its Session shelf's Cards tab: its `id` in the module, a `label`, and the `component` the tab shows.

### `SessionCardsProps`

```ts
type SessionCardsProps = PageProps &
    ({ conversationId: number; botId?: undefined } | { conversationId: null; botId: string });
```

Since 0.31.0 · Experimental

Props passed to the Cards tab's component: either a chat's `conversationId` (Session shelf) or `conversationId: null` with `botId` (Bot shelf), plus `nadi` and `close`.

### `MemoryPanelSpec`

```ts
interface MemoryPanelSpec {
    id: string;
    label: string;
    summary?: string;
    renderConversation?: ComponentType<MemoryPanelProps>;
    renderSettings?: ComponentType<MemoryPanelProps>;
}
```

Since 0.29.0 · Stable

A memory engine panel shown in Settings → Memory and the conversation `⋯ → Memory` sheet. Provide at least one of `renderConversation` or `renderSettings`.

- `id`: the panel's id in the module.
- `label`: the panel's sheet or tab label.
- `summary`: optional short text shown when one of the two modes has no renderer.
- `renderConversation`: optional component for `⋯ → Memory`. Gets [`MemoryPanelProps`](#memorypanelprops).
- `renderSettings`: optional component for `Settings → Memory`. Gets [`MemoryPanelProps`](#memorypanelprops).

### `MemoryPanelProps`

```ts
interface MemoryPanelProps extends PageProps {
    mode: "settings" | "conversation";
    conversationId: number | null;
}
```

Since 0.29.0 · Stable

Props passed to a memory engine panel component (`mode`, `conversationId`, and `close`).

- `id`: the sheet's id in the module.
- `title`: the sheet's title.
- `component`: what the sheet shows. It gets [`SheetProps`](#sheetprops).
- `wide`: with `true`, the sheet is wider.

A page or sheet can open with an id that the module never added. Then it says that the module no longer has it.

### `PageProps`

```ts
interface PageProps {
    nadi: Nadi;
    /** @deprecated Use nadi. */
    pocket: Nadi;
    close(): void;
}
```

Since 0.14.0 · Stable

What the component of a page or sheet gets.

- `nadi`: the API of the module version that added the page or sheet.
- `pocket`: a deprecated alias to the same API object, supported for one transition. New components take `{ nadi }`.
- `close`: closes this page or sheet, of this version, while it shows. When you call it later, it closes nothing else. To close whichever page of the module shows, use `nadi.closePage()`.

### `SheetProps`

```ts
type SheetProps<P extends object = object> = P & PageProps;
```

Since 0.14.0 · Stable

What a sheet's component gets: the fields of the `props` that `openSheet` gave, plus `nadi`, `close`, and the deprecated `pocket` alias.

### `FenceSpec`

```ts
interface FenceSpec {
    id: string;
    langs: string[];
    component: ComponentType<FenceProps>;
}
```

Since 0.28.0 · Experimental

The registration's id, the code fence languages it handles, and the Preact component the app renders. Language matching ignores case. See [`FenceProps`](#fenceprops).

### `MathInlineSpec`

```ts
interface MathInlineSpec {
    id: string;
    mount(element: HTMLElement, source: string, display: boolean): void;
}
```

Since 0.28.0 · Experimental

The registration's id and its math mounter. The app calls the mounter with the rendered code element, formula text without delimiters, and whether the formula uses display math.

### `ToolCallSpec`

```ts
interface ToolCallSpec<A = Record<string, unknown>> {
    tool: string;
    icon?: string;
    iconPath?: string;
    label: (args: A) => string;
    subject?: (args: A) => string;
    summary?: (args: A) => CallSummary;
}
```

Since 0.14.0 · Stable

How the calls of one tool show, from their arguments.

- `tool`: the tool's name, exactly as Pi calls it. The tool must be one that the module's own extensions install. The app refuses any other tool, so no module changes how the calls of another module show. With a server that is too old to list the module's tools, `toolCall` does nothing.
- `label`: the words of the call's line, such as `"start session"`.
- `subject`: what the call acts on.
- `summary`: how a group of calls counts this call. See [`CallSummary`](#callsummary).
- `icon`, `iconPath`: the call's icon in peek tiles, as for a rail button.

Each function gets a copy of the call's arguments. What it returns shows as one line of text, never as HTML. When a function throws, or returns something that is not text, the call shows the default way. The browser's console has the error.

### `ToolCardSpec`

```ts
interface ToolCardSpec<A = Record<string, unknown>> {
    tool: string;
    render: (props: ToolCardProps<A>) => ComponentChildren;
}
```

Since 0.30.0 · Experimental

- `tool`: the tool's name, exactly as Pi calls it, one the module's own extensions install. With a server that is too old to list the module's tools, `toolCard` does nothing.
- `render`: draws the card from [`ToolCardProps`](#toolcardprops), as a Preact component; `null` draws none.

### `ToolCardProps`

```ts
interface ToolCardProps<A = Record<string, unknown>> {
    tool: string;
    call: { id: string; args: A };
    result: { text: string; details?: unknown };
    conversationId: number;
}
```

Since 0.30.0 · Experimental

Copies of the call and of its result, with the tool's `details`, and the conversation the transcript shows.

### `CallSummary`

```ts
interface CallSummary {
    verb: string;
    noun?: string;
    by?: string;
}
```

Since 0.14.0 · Stable

How a group of calls counts a call. The calls count by the values of their argument `by`. For example, `{ verb: "messaged", noun: "session", by: "to" }` gives "messaged 2 sessions" for calls to two addresses, however many calls there are. Without `noun`, the group shows only the verb, such as "checked linked sessions".

### `Added`

```ts
interface Added<S> {
    update(patch: Partial<S>): void;
    remove(): void;
}
```

Since 0.14.0 · Stable

What `rail`, `menu`, `launcher`, `page`, `sheet`, `fence`, and `mathInline` return.

- `update`: changes the fields in `patch`. An update that changes nothing draws nothing again. Values count as the same only when they are the very same value: a new array or function is a change.
- `remove`: removes what was added.

## The props of the pieces

### `IconProps`

```ts
interface IconProps {
    name?: string;
    path?: string;
    size?: number;
}
```

Since 0.14.0 · Stable

- `name`: the name of one of the app's icons.
- `path`: an icon of your own, as for `iconPath`.
- `size`: its width and height, in pixels.

### `LoaderProps`

```ts
interface LoaderProps {
    label?: string;
}
```

Since 0.14.0 · Stable

The props of `Loader` and `Spinner`. `label` says what loads, in words.

### `MarkdownProps`

```ts
interface MarkdownProps {
    text: string;
}
```

Since 0.14.0 · Stable

`text` is the Markdown to show.

### `FenceProps`

```ts
interface FenceProps {
    source: string;
    lang: string;
    streaming: boolean;
}
```

Since 0.28.0 · Experimental

The exact props the app passes to a `nadi.fence` component. `source` is the code text, `lang` is the language label from the fence, and `streaming` says whether the Markdown is still streaming.

### `ChipSetItem`

```ts
interface ChipSetItem {
    key: string;
    label?: string;
    on: boolean;
    tone?: "warn" | "dim";
    note?: string;
    title?: string;
    disabled?: boolean;
}
```

Since 0.16.0 · Stable

- `key`: what `onChange` names the choice by. `label`: its words, the key when missing.
- `tone`: `"warn"` draws attention; `"dim"` marks one that cannot work here, which All leaves out.
- `note`: a short word after the label. `title`: more on hover.
- `disabled`: nobody can change it, All and None included.

### `ChipSetProps`

```ts
interface ChipSetProps {
    title: string;
    info?: ComponentChildren;
    items: ChipSetItem[];
    onChange: (keys: string[], on: boolean) => void;
    disabled?: boolean;
    filterAt?: number;
    empty?: ComponentChildren;
}
```

Since 0.16.0 · Stable

- `info`: a short explanation behind an (i) button. Keep the set itself to labels.
- `onChange`: runs with the keys turned on or off together (one chip, or All and None).
- `filterAt`: shows a filter from this many choices (12). `empty`: shown when there are none.

### `InfoTipProps`

```ts
interface InfoTipProps {
    label: string;
    children: ComponentChildren;
}
```

Since 0.16.0 · Stable

- `label`: what it explains; the button's name is "About" and the label.
- `children`: the explanation, shown on hover or tap.

### `SwitchLineProps`

```ts
interface SwitchLineProps {
    label: string;
    info?: ComponentChildren;
    on: boolean;
    onChange: (on: boolean) => void;
    disabled?: boolean;
}
```

Since 0.16.0 · Stable

- `label`: visible row label; `info`: optional explanation behind an `(i)` button.
- `on` / `onChange`: current state and toggle callback receiving the next boolean.

### `ChipPickProps`

```ts
interface ChipPickProps {
    label: string;
    dataKey?: string;
    on: boolean;
    onToggle: (on: boolean) => void;
    disabled?: boolean;
    title?: string;
    tone?: "warn" | "dim";
    children?: ComponentChildren;
}
```

Since 0.16.0 · Stable

- `on` / `onToggle`: selected state and toggle callback receiving the next boolean.
- `tone`: optional `"warn"` or `"dim"` semantic outline.

### `TabItem`

```ts
interface TabItem {
    id: string;
    label: string;
    count?: number;
}
```

Since 0.16.0 · Stable

- `id`: stable tab identifier; `label`: visible tab text; `count`: optional numeric badge.

### `TabsProps`

```ts
interface TabsProps {
    label: string;
    prefix: string;
    tabs: readonly TabItem[];
    current: string;
    onPick: (id: string) => void;
}
```

Since 0.16.0 · Stable

- `prefix`: paired with `tabPanelId(prefix)` for the controlled `role="tabpanel"`.
- `tabs`, `current`, `onPick`: ordered tabs, active id, and selection handler.

### `SubSheetProps`

```ts
interface SubSheetProps {
    title: string;
    subtitle?: string;
    wide?: boolean;
    sheetClass?: string;
    toolbar?: ComponentChildren;
    headActions?: ComponentChildren;
    footer?: ComponentChildren;
    focusRef?: { current: HTMLElement | null };
    returnFocusTo?: { current: HTMLElement | null };
    onClose: () => void;
    children?: ComponentChildren;
}
```

Since 0.16.0 · Stable

- `title` / `subtitle`: dialog heading and optional mono subtitle.
- `toolbar` / `headActions` / `footer`: optional slots around the scrollable body.
- `onClose`: called on Close, Back, scrim press, Escape, or phone swipe-down.

### `PromptActionsProps`

```ts
interface PromptActionsProps {
    surface?: string;
    vars?: Record<string, string | number | undefined>;
    defaultBot?: string;
    title?: string;
    onClose: () => void;
}
```

Since 0.16.0 · Stable

- `surface`: optional surface tag (`"memory"`, etc.) filtering prompts by frontmatter `surface`/`surfaces`.
- `vars`: template values interpolated into `${key:-default}` placeholders.
- `defaultBot`: optional fallback bot slug or name when a prompt omits `bot`.
- `onClose`: called when the picker closes or launches a session draft.

### `SwitchProps`

```ts
interface SwitchProps {
    on: boolean;
    label: string;
    onChange: () => void;
    disabled?: boolean;
}
```

Since 0.14.0 · Stable

- `on`: whether the switch is on.
- `label`: the switch's name, for screen readers.
- `onChange`: runs when a person turns the switch. Set `on` again from it.
- `disabled`: with `true`, nobody can turn the switch.

<a id="css-names-pi-pocket-keeps"></a>

## CSS names Nadi keeps

To look like the app, use its colors and classes. The colors follow the theme. Nadi keeps these names. The rest of its CSS can change. These names are a subset of [the theme surface](theme-surface.md#extensions-css-names), the one full list of the tokens, parts, and states Nadi keeps.

- Colors: `var(--text)`, `var(--muted)`, `var(--accent)`, `var(--bg)`, `var(--card)`, `var(--line)`, `var(--err)`, `var(--warn)`, and `var(--ok)`.
- Classes: `button` (with `primary`), `error-box`, `muted`, `small`, `mono`, and `setting` (a row with a label and a control).
