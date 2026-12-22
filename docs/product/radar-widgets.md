# Authoring Radar cards and HTML widgets

Bots publish cards to the owner's Radar through `radar_card` (`op: "upsert"`). Pick the six built-in declarative blocks by default, and use an HTML Artifact Widget only when custom interaction or layout is needed.

## Choose declarative blocks vs HTML widget

- **Declarative blocks (`renderMode` omitted or `"declarative"`):** alerts, quick triage, status summaries, KPI snapshots, checklists, invoices/receipts (`surface: "receipt"`), high-signal decisions/proposals (`surface: "accent"`), and copyable email/proposal drafts (`draft`). Theme-native in light and dark mode with no HTML to maintain.
- **HTML Artifact Widget (`renderMode: "widget"`):** custom interactive mini-apps — interactive dials, chart switchers, `⇄` simulators, or multi-page image viewers. Publish an HTML artifact (≤ 2 MB) in the same chat and reference its `artifactId`.

## Core declarative rules

Use a stable `sourceKey` (e.g. `invoice:042-2026`) to update a card in place. The only `radar_card` operations are `op: "upsert"` (create or update), `"list"` (your active or pinned cards), `"pin"` and `"dismiss"` (by `id` or `sourceKey`). Supplying `blocks` replaces them, including checklist ticks. Omit them to keep them unchanged.

For a new card, choose where it belongs:

- **Home → Pinned:** use `role: "reference"` and `pin: true` when the user asks, your instructions call for it, or an active dashboard, deliverable or upcoming meeting brief should stay visible. When the meeting or task is over, use `op: "dismiss"` to close the temporary card and clear its pin.
- **Inbox and Triage:** use `role: "inbox"`, `category: "decision"` or `"alert"`, and `pin: false`. Only active, unpinned decisions and alerts with this role enter the queue.
- **Chat and Session Shelf only:** use `role: "reference"` with `pin: false` for a quiet reference. Home opens on Pinned unless it is empty and Inbox has cards. All combines just Inbox and Pinned.

`pin` defaults to `false` on creation. There is no `"unpin"` tool operation: `pin: false` does **not** unpin an existing card. The owner can unpin it without dismissing it. Neither an upsert nor pinning restores a dismissed card.

Nadi adds top SVG icons for `pin`, `dismiss`, `open-artifact` (when you supply `artifactId`) and `open-session` (outside the originating chat). Don't duplicate these as text buttons. Use `action-bar` only for `custom` actions (acknowledgment only) or an extra `open-artifact` link with a distinct artifact ID as `payload` and a descriptive `label`. The link appears as an icon with that label. It opens in the chat that set the artifact reference, or the card's original chat if none was set.

- **Surfaces (`surface`):** `"default"` (elevated card; `alert`/`decision` add a top accent line), `"accent"` (tinted high-signal surface for key decisions/proposals), `"receipt"` (dashed tear divider and right-aligned monospace `key-value` numbers for invoices and tickets).
- **The 6 locked blocks:** `header` (`title`, `subtitle?`, `badge?`, `tone?`, `meta?`), `kpi-row` (1–4 `items`: `label`, `value`, `delta?`, `tone?`), `key-value` (1–20 `rows`: `label`, `value`, `mono?`), `checklist` (1–30 `items`: `id`, `label`, `done`), `draft` (`title`, `text` ≤ 8,000 plain chars, `meta?`, `expanded?` — collapsible with host Copy), `action-bar` (1–4 `actions`: `id`, `label`, `kind`, `tone?`, `payload?`).

## HTML widget runtime, CSP & bridge

A widget card renders the latest version of its chat's HTML artifact inside a frameless, transparent sandbox (`sandbox="allow-scripts allow-forms"`). Your page owns its background and corners. Inline widgets fit their content up to 6,000 px in chat, Feed, Session Shelf and Triage. Taller content scrolls inside the frame. Expand uses the viewport and keeps the same running frame.

- **Keep widgets compact (mini-cards, not dumps):** aim for **~220–420 px tall** in a 1-column tile unless the interaction genuinely needs more height. Use tabs, filters or collapsed sections (showing 3–5 rows at a time) instead of unrolling long lists, and leave full reports or multi-section guides in the linked Artifact (`open-artifact`). Never set `min-height: 100vh` or `height: 100%` on `html` or `body` inside a widget, since Nadi auto-fits the frame to the content's natural height.

- **Offline CSP (`connect-src 'none'`):** `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'`. Inline JS/CSS and embed assets as `data:` URIs. Never `fetch()` APIs from the frame — pass live data via `card.data` (plain JSON ≤ 32 KiB) and attach a silent program routine (`refreshScheduleId`) so **Refresh** refreshes `card.data` server-side.
- **Data delivery:** initial JSON loads into `window.NADI_WIDGET_DATA` before page scripts run; refreshes replace it and fire `window.addEventListener("nadi-widget-data", (e) => ...)` (`e.detail` holds the new object).
- **Bridge contract (`window.nadiWidget`):**
    - `window.nadiWidget.saveState(state)` — persists small UI state (≤ 16 KiB, debounced, stored outside `RadarCard`, synced across desktop and phone).
    - `window.nadiWidget.proposeAction(text)` — asks the owner before inserting plain text in the chat composer (never auto-sends or runs `/` / `!` commands).

```html
<script>
    const render = (d) => (document.getElementById("total").textContent = d?.total ?? "—");
    render(window.NADI_WIDGET_DATA);
    window.addEventListener("nadi-widget-data", (e) => render(e.detail));
    // window.nadiWidget.saveState({ minutes: 40 });
    // window.nadiWidget.proposeAction("Send the 40 min proposal to Artefact.");
</script>
```

## Built-in templates, theme tokens and owner overrides

Nadi ships the built-in **`radar-design`** skill (`skills/radar-design/`, bundled at `/opt/nadi-skills/radar-design/` on Computer) with six offline, data-driven HTML widget templates in `templates/`:

- **Quiet (base style):** `quiet-kpi.html` (KPI pulse with range tabs and sparkline), `quiet-decision.html` (decision with facts, copyable draft and answers), `quiet-plan.html` (plan checklist and CI checks with coloured status states), and `quiet-digest.html` (reading digest with topic tabs).
- **Tactile:** `tactile-trip.html` (boarding pass with leg tabs, copyable locator and checklist) and `tactile-invoice.html` (receipt with line-item/tax tabs, total and payment details).

Each template reads its values from `window.NADI_WIDGET_DATA`, so a bot can publish the file directly via `artifact({ path })` and pass live JSON in `radar_card`'s `data`, using small `artifact({ edits })` calls for tweaks (such as localizing button labels) instead of emitting ~20 KB of HTML.

- **Theme colour tokens (`--nadi-*`):** Nadi injects nine resolved opt-in CSS custom properties from the active light or dark theme into every widget frame: `--nadi-bg`, `--nadi-panel`, `--nadi-fg`, `--nadi-muted`, `--nadi-accent`, `--nadi-hair`, `--nadi-ok`, `--nadi-warn`, and `--nadi-err`. Always provide fallbacks (`var(--nadi-..., <fallback>)`) so standalone views stay readable; plain HTML that ignores these variables keeps its own appearance.
- **Guides, not hard restrictions:** templates are starting points. Card-specific styling always wins, followed by bot or owner branding (bot instructions, a custom skill, or a `DESIGN.md`). To replace the whole default set, create your own `radar-design` skill in a project, user (`~/.agents/skills/` or `~/.pi/agent/skills/`), bot, or global skill folder — built-in skills have the lowest precedence, so your skill overrides Nadi's cleanly.

## Examples

### 1. Decision with `surface: "accent"` and `draft`

```json
{
    "op": "upsert",
    "sourceKey": "work:solange-qa",
    "role": "inbox",
    "category": "decision",
    "surface": "accent",
    "title": "Send QA note to Solange?",
    "blocks": [
        {
            "type": "header",
            "title": "Price filter drops GA4 event",
            "badge": "Reply",
            "tone": "warn"
        },
        {
            "type": "draft",
            "title": "Email to Solange",
            "meta": "email · es",
            "text": "Hola Solange,\n\nAl mover el precio el recuento cae a cero sin disparar filter_used. ¿Podéis revisarlo?\n\nGracias,\nAlberto"
        }
    ]
}
```

### 2. Invoice with `surface: "receipt"` and `checklist`

```json
{
    "op": "upsert",
    "sourceKey": "invoice:042-2026",
    "role": "reference",
    "category": "checklist",
    "surface": "receipt",
    "title": "Invoice 042-2026 · Cloud District",
    "blocks": [
        { "type": "header", "title": "Cloud District · MLP", "badge": "Draft", "tone": "info" },
        {
            "type": "kpi-row",
            "items": [{ "label": "Total due", "value": "661,44 €", "tone": "ok" }]
        },
        {
            "type": "key-value",
            "rows": [
                { "label": "Model & guide", "value": "416,00 €" },
                { "label": "iOS & Android QA", "value": "208,00 €" },
                { "label": "VAT 21% / IRPF 15%", "value": "+37,44 €" }
            ]
        },
        {
            "type": "checklist",
            "items": [
                { "id": "e10", "label": "E10 · Tax address", "done": true },
                { "id": "c32", "label": "C32 · Bank account", "done": false }
            ]
        }
    ]
}
```

### 3. Interactive HTML Artifact Widget

```json
{
    "op": "upsert",
    "sourceKey": "work:bolsa-039",
    "role": "reference",
    "category": "dashboard",
    "pin": true,
    "renderMode": "widget",
    "artifactId": "bolsa-039-dial",
    "refreshScheduleId": "sched-bolsa-039",
    "title": "Artefact · Bolsa 039",
    "data": { "total": 40, "slots": [{ "name": "Valladolid", "min": 30 }] }
}
```
