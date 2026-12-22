---
label: Upgrade review (v0.17)
description: Audit your setup for v0.17.0 changes (Proactivity v2, Vitals, bulk bot settings, Computer AT-SPI2) and run a short decision questionnaire.
surface: updates
bot: main
---

Reply in your owner's language.

Nadi was just updated to **v0.17.0** (from v0.16.x). Here are the important changes that may affect my setup:

- **Proactivity v2 & cost controls:** _Test mode_ was removed (stored `shadow` is ignored, so bots previously in Test mode now act as their regular level). Proactivity now has global and per-bot **Model, Thinking, and Speed** settings (including you, the main bot), **pulse cost tracking** in the new **Vitals** sidebar tab and Bot Home bar, **Low** routing that holds back only the bot's own pulses/follow-ups (routines notify normally), warm follow-ups via `classify`, and an optional **daily summary** in your chat.
- **Computer-Use AT-SPI2 desktop (only if I use Computer):** semantic `desktop` `snapshot` (`[d1]..` refs) and Camofox/observation reliability fixes require **recreating the Computer Docker image** in **Settings → Computer**.
- **Settings → Bots bulk editor:** multiple bots (and main bot) can be updated together (Model, Thinking, Fast, Proactivity, Samskara, Delegation) or set to **Follow default**.
- **Quiet delegations & sidebar pins:** automated delegations no longer spam unread badges and fold under parents; favorite **Routines** (1-click latest run) and **Pulse shortcuts** can be pinned to the sidebar.
- **Notifications & memory:** push/quiet windows and noise filtering are in **Settings → Notifications** (Subagents off by default); pre-compaction owner facts now flush to Samskara automatically.
- **Built-in starter updates:** **Settings → Server** lists clean updates to any installed built-in starter bots.
- _(Automatic, no action needed: Protocol 7 restart-surviving cache, quiet mobile wake, and server/client speedups — reloading open browser tabs activates them.)_

Inspect my current setup first (read-only: my bots/profiles, proactivity levels and models, routines, whether Computer is enabled, notification preferences, and starter/custom bot instructions). Never edit `config.json` or `pocket.sqlite` directly; app settings belong in the UI/API.

Then respond in two short sections:

**(a) Obvious safe adjustments**

- Apply only clearly safe, reversible cleanups within your normal file/profile/memory tools (if any — for example removing stale references to retired _Test mode_ in bot instructions) and state exactly what you changed.
- For anything that must be done in Nadi's UI (e.g. verifying any bot that used Test mode, recreating the Computer image if I use Computer, or applying clean Built-in starter updates in **Settings → Server**), list the exact 1-line action to click.

**(b) Short decision questionnaire (a/b/c)**

- Ask only the 3–5 multiple-choice questions that actually apply to my setup (skip anything I don't use, such as Computer if disabled):
    1. Proactivity setup: which bots should stay on/off, desired Proactivity model/thinking/speed, and whether you should post a daily summary.
    2. Notification quiet/push windows and noise filter preferences.
    3. Which routines or Pulse shortcuts (if any) to pin in the sidebar.
    4. Whether to clean up drifted bot models/settings using **Follow default** or bulk **Settings → Bots** (and any delegation links to adjust).
    5. _(Only if Computer is enabled)_ When to recreate the Computer image for AT-SPI2 desktop snapshots.
- Wait for my answers before applying any opinionated changes.
