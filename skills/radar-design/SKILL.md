---
name: radar-design
description: 'Design and publish compact, theme-aware Radar HTML widgets using bundled Quiet and Tactile templates, --nadi-* tokens, and the offline widget runtime. Use before authoring a renderMode:"widget" Radar card; skip for ordinary declarative cards.'
---

# Radar Widget Design

These templates are **guides, not hard restrictions**: copy, adapt, or override them whenever card, bot, or owner branding calls for something different.

## 1. Declarative blocks first, widget when interaction earns it

- **Default to declarative blocks** (`renderMode` omitted or `"declarative"`): alerts, status summaries, KPI snapshots, checklists, copyable drafts, decisions (`surface: "accent"`), and simple invoices or tickets (`surface: "receipt"`).
- **Use an HTML widget (`renderMode: "widget"`)** when custom interaction or layout genuinely helps: range switchers with sparklines, tabbed digests, interactive checklists with live status tabs, boarding passes, receipt breakdowns, or bespoke visual simulators.

## 2. Fast path: keep your output small

Each bundled template in `templates/` is **18–23 KB**. Do not copy a whole template into `artifact.content` when it already fits your card.

All six templates render from `window.NADI_WIDGET_DATA` (passed via `radar_card`'s `data`):

1. **Publish from disk with `path`:** call `artifact({ id, title, type: "html", path: "<this-skill-dir>/templates/<file>.html" })`, where `<this-skill-dir>` is the folder holding this `SKILL.md` (for example `/opt/nadi-skills/radar-design` on Computer, or the path shown for `radar-design` in your skills list on Host).
2. **Send only JSON data:** call `radar_card({ op: "upsert", ..., renderMode: "widget", artifactId: id, data: { ... } })` using the matching schema below.
3. **Make small tweaks with `edits`:** if you need to localize control labels or adjust brand colours, follow up with `artifact({ id, title, edits: [{ oldText, newText }] })` instead of sending the whole file. Note that the bundled templates default `const LABELS = { copy, copied, copyFailed, undo }` to Spanish (`"Copiar"`, `"Copiado"`, `"No se pudo copiar"`, `"Deshacer"`) — patch those four strings with `edits` for English or other languages.
4. **Custom layouts:** only write `artifact.content` directly when none of the six templates fits (or `path` is unavailable). Keep bespoke widgets compact (~2–6 KB) rather than pasting and rewriting a 20 KB template.

## 3. Pick a template (`templates/`)

**Quiet** is the base style (clean bordered surface on `--nadi-panel`). **Tactile** adds subtle elevation and ticket/receipt cues for trips and invoices.

| Style   | File                             | Best for                         | Built-in interactions                                        |
| ------- | -------------------------------- | -------------------------------- | ------------------------------------------------------------ |
| Quiet   | `templates/quiet-kpi.html`       | KPI pulse, metrics, traffic      | Range tabs, inline SVG sparkline, facts, folded breakdown    |
| Quiet   | `templates/quiet-decision.html`  | Decision with copyable draft     | Facts, folded copyable draft, primary (proposes) + secondary |
| Quiet   | `templates/quiet-plan.html`      | PR / delivery plan + CI status   | Plan checklist + CI tabs (`ok`/`warn`/`err`), folded log     |
| Quiet   | `templates/quiet-digest.html`    | Reading / news / research digest | Topic tabs, expandable items (3–5 per topic), optional CTA   |
| Tactile | `templates/tactile-trip.html`    | Flights, trains, multi-leg trips | Leg tabs, boarding-pass stub, copyable locator, checklist    |
| Tactile | `templates/tactile-invoice.html` | Invoices, receipts, billing      | Line-item & tax tabs, total, folded IBAN/payment, mark paid  |

### Template `data` shapes (`radar_card.data`)

Pass these fields in `data` so you do not need to open the template file:

- **`quiet-kpi.html`**: `{ source, title, ranges: [{ id, label, kpis: [{ label, value, delta?, trend?: "up"|"down" }], series: number[], facts: [{ label, value }] }], breakdown?: { label, items: [{ label, share }] } }` (`kpis` fits 2; `series` oldest first; `share` 0–100).
- **`quiet-decision.html`**: `{ source, title, tag, facts: [{ label, value }], draft?: { label, text }, primary: { label, propose, done, tag }, secondary?: { label, done, tag } }` (`primary.propose` offers chat text; `secondary` proposes nothing).
- **`quiet-plan.html`**: `{ source, title, planLabel, checksLabel, progressLabel, steps: [{ id, label, done }], checks: [{ name, time?, status: "ok"|"warn"|"err", label }], log?: { label, text }, action?: { label, propose, done } }`.
- **`quiet-digest.html`**: `{ source, title, topics: [{ id, label, items: [{ title, source, summary }] }], action?: { label, propose, done } }` (keep 3–5 items per topic).
- **`tactile-trip.html`**: `{ carrier, title, legs: [{ id, label, date, duration, from: { time, code, place }, to: { time, code, place }, facts: [{ label, value }] }], locator?: { label, value }, checklist?: { label, items: [{ id, label, done }] } }` (`facts` up to 4).
- **`tactile-invoice.html`**: `{ number, client, pendingTag, paidTag, sections: [{ id, label, rows: [{ label, detail?, amount }] }], total: { label, amount }, payment?: { label, codeLabel, code, note? }, action?: { label, propose, done } }`.

## 4. Runtime contract

- **Offline, inline only:** Widget frames run under `sandbox="allow-scripts allow-forms"` and CSP `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'`. Never load CDN scripts/fonts or call `fetch()`. Inline all CSS/JS; embed icons or media as inline SVG or `data:`/`blob:` URIs.
- **Data & live refresh:** Initial `card.data` (plain JSON ≤ 32 KiB) is set on `window.NADI_WIDGET_DATA` before page scripts run. Refreshes (via `refreshScheduleId`) replace it and fire `window.addEventListener("nadi-widget-data", (e) => ...)` with `e.detail`.
- **Bridge (`window.nadiWidget`):**
    - `getData()` — returns current `window.NADI_WIDGET_DATA`.
    - `getState()` / `saveState(value)` — reads/persists small UI state (≤ 16 KiB, replaces whole value, synced across devices, survives data refreshes; initial value is also in `window.NADI_WIDGET_STATE`).
    - `proposeAction(text)` — proposes plain text for the chat composer; the owner confirms before sending.
- **Compact sizing:** Aim for **~220–420 px** tall in a 1-column tile. Use tabs, filters, or folded sections (3–5 items visible at once) and keep long documents in a linked artifact. Nadi injects transparent `html, body { background: transparent; margin: 0 }` and auto-fits the frame height — draw your own card surface and corners, and **never set `min-height: 100vh` or `height: 100%` on `html` or `body`**.

## 5. Theme tokens (`--nadi-*`)

Nadi injects nine resolved opt-in colour tokens from the active light or dark theme. Always include a fallback in `var(--nadi-..., <fallback>)` so standalone previews stay readable:

| Token           | Fallback                    | Use for                                   |
| --------------- | --------------------------- | ----------------------------------------- |
| `--nadi-bg`     | `#141414`                   | App canvas, contrast ink on accent fills  |
| `--nadi-panel`  | `#1b1b1a`                   | Card surface                              |
| `--nadi-fg`     | `#ecebe6`                   | Primary text and icons                    |
| `--nadi-muted`  | `#9b9a95`                   | Labels, metadata, quieter copy            |
| `--nadi-accent` | `#ecebe6`                   | Focus ring, active controls, primary fill |
| `--nadi-hair`   | `rgba(140, 140, 135, 0.22)` | 1 px dividers and card borders            |
| `--nadi-ok`     | `#4a9a55`                   | Passing / healthy / positive state        |
| `--nadi-warn`   | `#b07d16`                   | Pending / caution / running state         |
| `--nadi-err`    | `#cf4f45`                   | Failure / error / alert state             |

Derive subtle fills and stronger borders with `color-mix(in srgb, var(--nadi-fg, #ecebe6) 6%, transparent)` (or `12%` / `22%`) so custom widgets adapt cleanly to both light and dark themes.

## 6. Branding and overrides

Precedence from highest to lowest:

1. **Card-specific styling** — an explicit brand or visual style for the card always wins.
2. **Bot or owner branding** — bot instructions, a bot's own design skill, or a `DESIGN.md` overrides these defaults.
3. **Owner `radar-design` skill** — built-in skills have the lowest precedence; creating a `radar-design` skill in a project, user (`~/.agents/skills/`, `~/.pi/agent/skills/`), bot, or global skill folder replaces this entire built-in skill.
4. **These bundled templates** — default starting point when no higher rule applies.
