// A bot as a chip: its face after its name, as Edit bot → Delegation shows them; and one bot picked from a set of them.
import { Face, faceOf } from "../faces/face.js";
import { ChipPick } from "../shell/controls.js";
import { html } from "../shell/ui.js";

/** One bot's chip; `bot` absent shows `label` as unavailable; `partial`: only some of several bots have it. */
export function BotChip({ bot, label, on, partial, onToggle, disabled, size = 24 }) {
    return html`<${ChipPick}
        dataKey=${bot?.id ?? label}
        label=${bot?.name ?? label}
        title=${bot ? undefined : "Bot unavailable"}
        tone=${bot ? undefined : "warn"}
        on=${on}
        mixed=${partial}
        onToggle=${onToggle}
        disabled=${disabled}
    >
        ${bot && html`<${Face} ...${faceOf(bot)} size=${size} />`}
    <//>`;
}

/** Pick one bot: a tap picks it, a tap on the picked one keeps it (there is always one). */
export function BotChips({ bots, value, onPick, disabled, label = "Bot", extra }) {
    return html`<div class="chips bot-chips" role="group" aria-label=${label}>
        ${bots.map(
            (bot) => html`<${BotChip}
                key=${bot.id}
                bot=${bot}
                on=${bot.id === value}
                onToggle=${() => bot.id !== value && onPick(bot.id)}
                disabled=${disabled}
            />`,
        )}
        ${extra}
    </div>`;
}

/** The bot a session belongs to: its own (a bot's main chat), or the bot it was made for; undefined for neither. */
export function botOfSession(sessions, id) {
    const session = sessions.find((each) => each.id === id);

    if (session?.bot) {
        return session.bot;
    }

    const botId = session?.profileId;

    return botId === undefined
        ? undefined
        : sessions.find((each) => each.bot?.id === botId && !each.botRetired)?.bot;
}
