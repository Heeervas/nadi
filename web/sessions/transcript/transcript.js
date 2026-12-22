// The conversation, as a column of turns: a person's message, then what Pi did (its thinking and tool calls folded
// into one line that opens into a timeline), then Pi's reply, any approval, and the live line while Pi works.
import { artifactPath, openArtifact } from "../settings/artifact-target.js";
import { Component } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { Avatar, initials, personColor } from "../../bots/avatar.js";
import { startedTasks, toolIconName } from "../../bots/settings/group-cards.js";
import { TaskReceipt } from "../../bots/task-receipt.js";
import { browserAvailable, setBrowserOpen } from "../../browser/browser.js";
import { Summary } from "./citations.js";
import { describersRevision } from "./calls.js";
import { ChipPick } from "../../shell/controls.js";
import { DiffBlock } from "../../files/diff.js";
import { Face, faceKey, faceOf } from "../../faces/face.js";
import { markdownRevision } from "./format/markdown-ext.js";
import { fromServer } from "../list/seen.js";
import { Highlighted } from "./format/rich.js";
import {
    actions,
    attempt,
    canSteer,
    collab,
    discuss,
    isRow,
    loadedFrom,
    mayAllow,
    navigate,
    notify,
    openSheet,
    readBrowserPreference,
    store,
    storeJSON,
    storedJSON,
    takeTranscriptScroll,
    TRANSCRIPT_ROWS,
    watchTranscriptScroll,
    sessionBot,
    viewSynced,
} from "../stream/store.js";
import { useConversation } from "../stream/conversation-view.js";
import { SpeechButton } from "./speech-button.js";
import { runLabel, runsOf, stepView } from "./steps.js";
import { openSubagent, stateOf } from "../../subagents/subagents.js";
import { prefs } from "../../appearance/theme.js";
import {
    diffCounts,
    itemsOf,
    lineCount,
    matchCount,
    plural,
    rowsBefore,
    says,
    shortError,
    STOPPED,
    summarize,
    testOutcome,
    withoutNotes,
} from "./turns.js";
import {
    Boot,
    Clip,
    copyText,
    duration,
    entryImageUrl,
    fileUrl,
    html,
    Icon,
    Markdown,
    NadiMark,
    openFile,
    plainText,
    readable,
    replyText,
    Spinner,
    splitAttachments,
    Thumb,
    VIDEO_FILE,
} from "../../shell/ui.js";
import { LessonCall, memoryAvailable } from "../context/memory.js";
import { cutWhole } from "./cut.js";
import {
    agyRunOfCall,
    agyRunOfEndMessage,
    agyViewer,
    openAgyRun,
} from "../../extensions/agy-links.js";
import { BotChangeCall } from "../../extensions/nadi.js";
import { ApprovalSubject, evalApproval, evalReceipts } from "./eval-card.js";
import { toolCards } from "../../extensions/extension-ui.js";

const REPORT = /^\[subagent (\S+) (answered|failed)([^\]]*)\]\s?([\s\S]*)$/;
/** Where the next report starts, in a message of several that arrived together (`extensions/subagents.ts`). */
const NEXT_REPORT = /\n\n(?=\[subagent \S+ (?:answered|failed))/;

/** How a scheduled message starts (see src/server/triggers/schedules.ts). */
const SCHEDULED = "[scheduled] ";

/** A message the app sent for a person, and what sent it: a bot, a PR watch, a webhook (`submit` in commands.ts). */
const VIA = /^\[via ([^\]\n]{1,300})\] /;
/** What came from outside in such a message, fenced as data for Pi: a check's log, a webhook's post, GitHub's events. */
const FENCED =
    /<(ci-log|webhook-payload|github-event|background-output)((?: [a-z]+="[^"\n]*")*)>\n([\s\S]*?)\n<\/\1>/g;
const FENCE_LABELS = {
    "webhook-payload": "What was posted",
    "github-event": "On GitHub",
    "background-output": "Background output",
};

/** Starter prompts for the main bot. One ending in "…" is finished by hand. */
const MAIN_BOT_STARTERS = [
    "What needs me?",
    "What happened today?",
    "Start a session to …",
    "Every weekday at 9:00, tell me what changed overnight",
    "When CI fails on main in …",
];

function MainBotStarters() {
    const conv = useConversation();
    const start = (text) =>
        text.endsWith("…")
            ? document.dispatchEvent(
                  new CustomEvent("nadi:compose", {
                      detail: { id: conv.id, text: text.slice(0, -1) },
                  }),
              )
            : attempt(() => conv.actions.submit(text, []));

    return html`<div class="nadi-starters" data-part="nadi-starters">
        ${MAIN_BOT_STARTERS.map(
            (text) => html`<button class="nadi-starter" key=${text} onClick=${() => start(text)}>
                ${text}
            </button>`,
        )}
    </div>`;
}

/** A message from the app with what it fenced for Pi shown as blocks of its own, named after what each is. */
function FencedText({ text }) {
    const parts = [];
    let last = 0;

    for (const match of text.matchAll(FENCED)) {
        const name = /"([^"]*)"/.exec(match[2])?.[1];
        const label =
            match[1] === "ci-log"
                ? `Log of ${name ?? "a check"}`
                : match[1] === "github-event"
                  ? `On GitHub${name ? `: ${name}` : ""}`
                  : (name ?? FENCE_LABELS[match[1]]);

        parts.push(
            html`<${MentionedText} text=${text.slice(last, match.index).replace(/\n$/, "")} />`,
        );
        parts.push(html`<div class="fenced-data">
            <div class="fenced-label">${label}</div>
            <pre>${readable(match[3])}</pre>
        </div>`);
        last = match.index + match[0].length;
    }

    parts.push(html`<${MentionedText} text=${text.slice(last).replace(/^\n\n?/, "")} />`);

    return parts;
}

/** A goal's check that did not pass, as Pi is told about it (see src/server/extensions/goals.ts): what, then its output. */
const GOAL_CHECK =
    /^\[goal\] `([\s\S]*?)` (still fails|was cut off by a server restart) \(([^)]*)\)\. ([\s\S]*)$/;

/** A skill run with `/skill:name`, as Pi gets it (see `expandSkillCommand` in src/server/models/functions/prompts.ts): its name, file, and the request. */
const SKILL = /^<skill name="([^"]+)" location="([^"]+)">\n[\s\S]*?\n<\/skill>(?:\n\n([\s\S]+))?$/;

/** An @mention of a file or folder in a message, as the message box writes it. */
const MENTION = /(^|[\s([{])@(?:"([^"\n]+)"|([^\s"]+))/g;

/** One line of the attachment list the server adds to a message: `- path (name, mime, size bytes)`. */
const ATTACHED = /^- (.*) \(([^,]*), ([^,]*), (\d+) bytes\)$/;

function parseAttachments(block) {
    return block
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => {
            const match = ATTACHED.exec(line);

            return match
                ? { path: match[1], name: match[2], mime: match[3] }
                : { name: line.replace(/^- /, ""), mime: "" };
        });
}

function EntryImages({ entryId, count, label }) {
    const { id } = useConversation();

    return html`<div class="thumbs">
        ${Array.from(
            { length: count },
            (_, index) => html`<${Thumb}
                src=${entryImageUrl(entryId, index, id ?? undefined)}
                alt=${`${label} ${index + 1}`}
            />`,
        )}
    </div>`;
}

function authorName(entryId, view, users) {
    const userId = view.authors?.[entryId];

    if (userId) {
        const user = users.find((each) => each.id === userId);

        return user ? user.name : "Someone";
    }

    return undefined;
}

/** Tapping a message opens what can be done with it, unless the tap was on a link, an image, a video, or a button in it, or ended a text selection. */
function openMessage(event, entryId) {
    if (event.target.closest("a, button, video") || getSelection()?.toString()) {
        return;
    }

    openSheet({ type: "message", entryId });
}

/**
 * The conversation whose first rows have rendered: rows that mount after that are new (a message sent, a report
 * arriving) and slide into place. Rows already there when a session opens just appear.
 */
/** Chats whose rows on opening are on screen: rows that mount later in them are new, and animate in. */
const settled = new Set();

/** A message's text with its @mentions of files as buttons that open them. Mentions of people stay text. */
function MentionedText({ text }) {
    const parts = [];
    let last = 0;

    for (const match of text.matchAll(MENTION)) {
        const quoted = match[2] !== undefined;
        const path = quoted ? match[2] : match[3].replace(/[.,;:!?)\]}'`]+$/, "");

        if (!quoted && !/[./]/.test(path)) {
            continue;
        }

        const at = match.index + match[1].length;
        const written = quoted ? `@"${path}"` : `@${path}`;

        parts.push(text.slice(last, at));
        parts.push(
            html`<button
                class="file-mention"
                title=${`Open ${path}`}
                onClick=${() => openFile(path)}
            >
                ${written}
            </button>`,
        );
        last = at + written.length;
    }

    parts.push(text.slice(last));

    return parts;
}

/**
 * Code in a person's message, as Markdown writes it: a ``` fence on lines of its own (with an optional language), or a
 * span on one line, closed by as many backticks as opened it (`a`, ``a ` b``). Only code: the rest of the message
 * stays as typed, so a `*` or a `#` never changes what it says. A fence or a span left open stays text.
 */
const CODE =
    /(^|\n)```([\w+#.-]*)[ \t]*\n([\s\S]*?)\n```[ \t]*(?=\n|$)|(?<!`)(`+)(?!`)(.+?)(?<!`)\4(?!`)/g;

/** A person's message with its code shown as code, colored when a fence names its language; the rest as `MentionedText`. */
function CodedText({ text }) {
    const parts = [];
    let last = 0;

    for (const match of text.matchAll(CODE)) {
        const block = match[4] === undefined;
        // As Markdown does, a span drops one space at each end when it has both: `` `a` `` shows `a`.
        const span = block ? "" : match[5].replace(/^ (.*[^ ].*) $/, "$1");

        if (!block && span.trim() === "") {
            continue;
        }

        // A block is a line of its own: the line breaks around its fence would only add a blank line.
        parts.push(html`<${MentionedText} text=${text.slice(last, match.index)} />`);
        parts.push(
            block
                ? html`<${Highlighted} class="user-code" text=${match[3]} lang=${match[2]} />`
                : html`<code>${span}</code>`,
        );
        last = match.index + match[0].length;

        if (block && text[last] === "\n") {
            last += 1;
        }
    }

    parts.push(html`<${MentionedText} text=${text.slice(last)} />`);

    return parts;
}

/** A subagent's report: who, whether it answered or failed, and what it said. */
function Report({ report, view, fresh }) {
    const [, name, verb, after, text] = report;
    const child = view.subagents.find((agent) => agent.name === name);
    // A failed one says why: "failed: stopped before it answered", "failed: Bad request".
    const why = verb === "failed" ? after.replace(/^:\s*/, "") : "";

    return html`<div
        class=${`report ${verb === "failed" ? "failed" : ""} ${fresh ? "enter" : ""}`}
    >
        <div class="report-head">
            <span class="report-name">${name}</span> ${verb}
            ${
                child &&
                html`<button class="link" onClick=${() => openSubagent(child.conversationId)}>
                    Open →
                </button>`
            }
        </div>
        ${why && html`<div class="report-why">${why}</div>`}
        ${text && html`<${Collapsible} text=${text} />`}
    </div>`;
}

/** When a message was sent, from the server's time: "10:42" today, "Oct 3 10:42" before. */
function clock(at) {
    const date = new Date(fromServer(at));
    const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

    return date.toDateString() === new Date().toDateString()
        ? time
        : `${date.toLocaleDateString([], { month: "short", day: "numeric" })} ${time}`;
}

/**
 * A person's message: a filled row with a prompt mark, the accent's for your own and the author's color for someone
 * else's, then who sent it and when, and what they wrote.
 */
function UserEntry({ entry, view, users }) {
    // The message sheet acts on the open chat: a message in a room beside it (a Scratch) does not open it.
    const tappable = useConversation().main;
    const [fresh] = useState(() => settled.has(view.conversation?.id));

    // A report has nobody's name on it: a person's message that looks like one is theirs.
    if (REPORT.test(entry.text) && entry.from === undefined && !view.authors?.[entry.id]) {
        // Several that arrived together came as one message: a card each. A part that is not a report's start is
        // more of the report before it.
        const parts = [];

        for (const part of entry.text.split(NEXT_REPORT)) {
            if (parts.length > 0 && !REPORT.test(part)) {
                parts[parts.length - 1] += `\n\n${part}`;
            } else {
                parts.push(part);
            }
        }

        const reports = parts.map((part) => REPORT.exec(part)).filter(Boolean);

        return reports.length === 1
            ? html`<${Report} report=${reports[0]} view=${view} fresh=${fresh} />`
            : html`<div class="report-group">
                  ${reports.map((report) => html`<${Report} report=${report} view=${view} fresh=${fresh} />`)}
              </div>`;
    }

    const check = GOAL_CHECK.exec(entry.text);

    if (check) {
        const [, command, what, how, output] = check;

        return html`<div class="report failed">
            <div class="report-head">
                <span class="report-name mono">${command}</span> ${what} · ${how}
            </div>
            <${Collapsible} text=${output} limit=${300} />
        </div>`;
    }

    const authorId = view.authors?.[entry.id];
    const author =
        authorName(entry.id, view, users) ??
        entry.from ??
        (view.conversation?.kind === "subagent" ? "Main agent" : undefined);
    const [written, attachments] = splitAttachments(entry.text);
    // Set up earlier to go out now: by a person (who shows as its author) or by Pi.
    // Only a message nobody typed: someone writing "[via …]" themselves gets no label.
    const via = authorId === undefined ? VIA.exec(written) : null;
    const sent = via ? written.slice(via[0].length) : written;
    const scheduled = sent.startsWith(SCHEDULED);
    // A linked session's message: shown by its label and its fence alone, so the words before the fence (which tell Pi
    // how to read it) can change without changing how older messages show.
    const peerText =
        via && /^linked session \S+$/.test(via[1])
            ? /\n<linked-session-message>\n([\s\S]*)\n<\/linked-session-message>$/.exec(sent)?.[1]
            : undefined;
    // another bot's message (`intercom.ts`): shown by the bot and its fence alone, as a linked session's is.
    const botName = via ? /^bot (.+)$/.exec(via[1])?.[1] : undefined;
    const botText =
        botName === undefined
            ? undefined
            : /\n<bot-message>\n([\s\S]*)\n<\/bot-message>$/.exec(sent)?.[1];
    const sender =
        botText === undefined
            ? undefined
            : store.state.sessions.find((session) => session.bot?.name === botName)?.bot;
    const body = peerText ?? botText ?? (scheduled ? sent.slice(SCHEDULED.length) : sent);
    // An automatic [background] completion message for an Antigravity run: its card links to the run viewer's report.
    const agyEndRun =
        authorId === undefined && entry.from === undefined
            ? agyRunOfEndMessage(entry.text)
            : undefined;
    const hasBackgroundOutput =
        authorId === undefined &&
        entry.from === undefined &&
        entry.text.startsWith("[background] ") &&
        body.includes("<background-output>\n");
    // `/skill:name request`: the skill by name, and the request.
    const skill = SKILL.exec(body);
    const name = botText === undefined ? (author ?? (scheduled ? "Pi" : undefined)) : botName;
    // Your own messages take the accent; someone else's, their color; one from someone the app does not know (a name
    // the message carries, the main agent, Pi's own schedule), a quiet one.
    const mark =
        authorId === store.state.me?.id || (authorId === undefined && name === undefined)
            ? "var(--accent)"
            : authorId === undefined
              ? "var(--muted)"
              : personColor(authorId);

    // Who it is from, for themes: you, someone else, a linked session, or no one the app knows (Pi's schedule, the main
    // agent, a watch or a webhook).
    const from =
        peerText !== undefined
            ? "linked"
            : botText !== undefined
              ? "bot"
              : authorId === undefined
                ? "other"
                : authorId === store.state.me?.id
                  ? "me"
                  : "person";

    return html`<div
        class=${`user-row ${fresh ? "enter" : ""}`}
        data-part="prompt-row"
        id=${`entry-${entry.id}`}
    >
        <div
            class="prompt tappable"
            data-part="prompt"
            data-from=${from}
            title="Edit, send again, or copy"
            tabindex="0"
            onClick=${(event) => tappable && openMessage(event, entry.id)}
            onKeyDown=${(event) => {
                if (
                    tappable &&
                    (event.key === "Enter" || event.key === " ") &&
                    event.target === event.currentTarget
                ) {
                    event.preventDefault();
                    openMessage(event, entry.id);
                }
            }}
        >
            <span class="prompt-head" data-part="prompt-head">
                ${
                    sender
                        ? html`<span class="prompt-face" aria-hidden="true"><${Face}
                              ...${faceOf(sender)}
                              state="idle"
                              size=${20}
                              label=${sender.name}
                          /></span>`
                        : authorId !== undefined && name
                          ? html`<span class="prompt-face" aria-hidden="true"
                                ><${Avatar} person=${{ id: authorId, name }} size=${22}
                            /></span>`
                          : html`<span
                              class="prompt-avatar"
                              data-part="author-mark"
                              style=${`--who:${mark}`}
                              aria-hidden="true"
                          >
                              ${name ? initials(name) : "›"}
                          </span>`
                }
                ${name && html`<b class="prompt-author" data-part="prompt-author">${name}</b>`}
                ${entry.at && html`<span class="prompt-time">${clock(entry.at)}</span>`}
                ${scheduled && html`<span class="prompt-time">· scheduled</span>`}
                ${via && html`<span class="prompt-time">· ${peerText !== undefined ? "via a linked session" : botText !== undefined ? "bot mail" : `via ${via[1]}`}</span>`}
            </span>
            <div class="prompt-body" data-part="prompt-text">
                ${
                    skill &&
                    html`<button
                        class="chip skill-chip"
                        title=${skill[2]}
                        onClick=${() => openFile(skill[2])}
                    >
                        ⚡ ${skill[1]}
                    </button>`
                }
                ${
                    (skill ? skill[3] : body) &&
                    html`<div class="user-text">
                        ${
                            via || hasBackgroundOutput
                                ? html`<${FencedText} text=${body} />`
                                : html`<${CodedText} text=${skill ? skill[3] : body} />`
                        }
                    </div>`
                }
                ${
                    agyEndRun &&
                    agyViewer() &&
                    html`<button
                        class="artifact-link"
                        type="button"
                        data-part="open-agy-report"
                        onClick=${(event) => {
                            event.stopPropagation();
                            openAgyRun(view.conversation?.id, agyEndRun, "report");
                        }}
                    >
                        Open report →
                    </button>`
                }
                <${PromptAttachments} entry=${entry} attachments=${attachments} />
            </div>
        </div>
    </div>`;
}

function PromptAttachments({ entry, attachments }) {
    const files = attachments ? parseAttachments(attachments) : [];
    const pictures = files.filter((file) => file.path && file.mime.startsWith("image/"));
    const clips = files.filter((file) => file.path && VIDEO_FILE.test(file.path));
    const others = files.filter((file) => !pictures.includes(file) && !clips.includes(file));

    return html`${
        entry.files?.length > 0 &&
        html`<div class="attachments">
            ${entry.files.map(
                (path) =>
                    html`<button
                        class="chip"
                        title=${`Sent with the message: ${path}`}
                        onClick=${() => openFile(path)}
                    >
                        📄 ${path.split("/").pop()}
                    </button>`,
            )}
        </div>`
    }
    ${
        pictures.length > 0 &&
        html`<div class="thumbs">
            ${pictures.map((file) => html`<${Thumb} src=${fileUrl(file.path)} alt=${file.name} />`)}
        </div>`
    }
    ${
        clips.length > 0 &&
        html`<div class="clips">
            ${clips.map((file) => html`<${Clip} src=${fileUrl(file.path)} name=${file.name} />`)}
        </div>`
    }
    ${
        others.length > 0 &&
        html`<div class="attachments">
            ${others.map((file) => html`<span class="chip">📎 ${file.name}</span>`)}
        </div>`
    }
    ${
        entry.images > 0 &&
        !attachments &&
        html`<${EntryImages} entryId=${entry.id} count=${entry.images} label="Image" />`
    }`;
}

function Collapsible({ text, limit = 600 }) {
    const [open, setOpen] = useState(false);

    if (text.length <= limit) {
        return html`<${Markdown} text=${text} />`;
    }

    return html`<div class=${`collapsible ${open ? "open" : ""}`}>
        <${Markdown} text=${open ? text : `${cutWhole(text, limit)}…`} />
        <button class="link" onClick=${() => setOpen(!open)}>
            ${open ? "Show less" : "Show more"}
        </button>
    </div>`;
}

// ─── What Pi did: its thinking and tool calls, a line each on a timeline ───────────────
// after pi-web-desktop's process view: quiet lines, each with an icon for its kind, a verb, and what it acts on.

/**
 * A step's mark on the rule: the icon of its kind, in the color of how it went. A call still running shows a spinner
 * instead; a subagent at work keeps its icon, as its line says how it is doing.
 */
function StepMark({ status, kind, icon }) {
    const agent = kind === "agent" && (status === "done" || status === "running");
    const spinning = kind !== "thought" && !agent && status === "running";
    const look = kind === "thought" ? "thought" : agent ? "agent" : status;

    return html`<span
        class=${`step-mark ${look}`}
        data-part="step-mark"
        aria-hidden=${spinning ? undefined : "true"}
    >
        ${spinning ? html`<${Spinner} />` : html`<${Icon} name=${icon} size=${14} />`}
    </span>`;
}

/** What a step acts on: a file as its name (its path on hover), anything else as words. */
function StepTarget({ view }) {
    if (view.target === "") {
        return null;
    }

    return view.path
        ? html`<span class="step-file" title=${view.path}>${view.target}</span>`
        : html`<span class=${`step-subject ${view.mono ? "mono" : ""}`} title=${view.target}>
              ${view.target}
          </span>`;
}

/**
 * How long a call took, from when the model finished the answer that asked for it (`at`) to its result: on its line from
 * a second on. An answer whose end was not measured says nothing.
 */
function callTime(at, result) {
    const took = at !== undefined && result?.at !== undefined ? result.at - at : undefined;

    return took !== undefined && took >= 1000 ? took : undefined;
}

/**
 * What a call came to, on the right of its line: `{ text, tone }`, or null while it runs or when there is nothing to
 * say.
 */
function outcome({ call, result, details, status, view }) {
    if (status === "approval") {
        return { text: "needs approval", tone: "warn" };
    }

    if (status === "denied" || status === "stopped") {
        return {
            text: /was interrupted/.test(result?.text ?? "") ? "cut off by a restart" : status,
            tone: "",
        };
    }

    if (status === "error") {
        return { text: shortError(result?.text ?? ""), tone: "err" };
    }

    // A call whose result is not stored yet has nothing to count, nor one whose input or output came light, as a session
    // opens (`partial`): it is counted when it comes whole, an instant later.
    if (status !== "done" || !result || result.partial || call.partial) {
        return null;
    }

    const text = result.text ?? "";
    const args = call.args ?? {};

    switch (call.name) {
        case "edit": {
            const counts = diffCounts(details?.diff);

            return counts && { text: `+${counts.added} −${counts.removed}`, tone: "ok", counts };
        }

        case "write":
            return typeof args.content === "string" && !call.clipped?.content
                ? { text: `+${lineCount(args.content)}`, tone: "ok" }
                : null;

        case "read": {
            // Without the notes a long file's read ends with: "[120 more lines in file. Use offset=…]".
            const read = withoutNotes(text).replace(
                /\n*\[[^\]\n]*(?:more lines|offset=)[^\]\n]*\]\s*$/,
                "",
            );

            return result.images > 0
                ? { text: "image", tone: "" }
                : !result.clipped && { text: plural(lineCount(read), "line"), tone: "" };
        }

        // A long result reaches the browser cut short (its start and end): its lines cannot be counted.
        case "grep":
            return /^No matches/.test(text)
                ? { text: "no matches", tone: "" }
                : {
                      text: result.clipped
                          ? "many matches"
                          : plural(matchCount(withoutNotes(text)), "match").replace(
                                "matchs",
                                "matches",
                            ),
                      tone: "",
                  };
        case "find":
        case "ls":
            return /^(?:No files|\(empty directory\))/.test(text)
                ? { text: "none", tone: "" }
                : {
                      text: result.clipped
                          ? "many"
                          : plural(
                                lineCount(withoutNotes(text)),
                                call.name === "ls" ? "entry" : "file",
                            ).replace("entrys", "entries"),
                      tone: "",
                  };

        case "bash": {
            const tests = testOutcome(text, args.command);

            if (tests) {
                return { text: tests, tone: "ok" };
            }

            const lines = lineCount(withoutNotes(text).trim());

            return {
                text: result.clipped
                    ? "long output"
                    : lines === 0
                      ? "no output"
                      : plural(lines, "line"),
                tone: "",
            };
        }

        case "artifact":
            return details?.version !== undefined
                ? { text: `v${details.version}`, tone: "" }
                : null;
        case "codemode":
            return Array.isArray(details?.calls)
                ? { text: plural(details.calls.length, "call"), tone: "" }
                : null;

        case "subagent": {
            const agent = view.subagents?.find((each) => each.name === args.name);

            if (
                !agent ||
                (args.action !== undefined && args.action !== "spawn" && args.action !== "send")
            ) {
                return null;
            }

            const state = stateOf(agent);
            const took =
                state !== "working" && agent.askedAt && agent.answeredAt
                    ? ` ${duration(agent.answeredAt - agent.askedAt)}`
                    : "";

            return { text: `${state}${took}`, tone: state === "failed" ? "err" : "" };
        }

        default:
            return null;
    }
}

/** A call's state for themes (`data-state`), by its status: documented names that stay when the statuses change. */
const CALL_STATES = {
    approval: "waiting",
    denied: "denied",
    running: "running",
    done: "ok",
    error: "failed",
    stopped: "stopped",
};

/**
 * Who allowed or denied a call. A script's own calls are asked about one by one (`<call>/<n>`): for the script, the one
 * denied when it failed, or else the last one allowed.
 */
function decisionOf(decisions, call, result) {
    const own = decisions?.[call.id];

    if (own !== undefined || call.name !== "codemode") {
        return own;
    }

    const inner = Object.entries(decisions ?? {}).flatMap(([id, each]) =>
        id.startsWith(`${call.id}/`) ? [each] : [],
    );

    return (
        (result?.isError ? inner.find((each) => each.allow === false) : undefined) ??
        inner.findLast((each) => each.allow !== false)
    );
}

/**
 * Where a call is: waiting for approval, denied, running, done, failed, or stopped before it finished. A call with
 * nothing to say for it yet runs while it is being written, or while Pi works on the answer that asked for it
 * (`canRun`); any other never will.
 */
function callStatus({ result, slot, approval, decision, streaming, canRun, busy }) {
    if (approval) {
        return "approval";
    }

    if (decision?.allow === false) {
        return "denied";
    }

    if (result) {
        // Stopped with the run, or cut off by a restart: the harness says so in its own words.
        if (result.isError && STOPPED.test(result.text ?? "")) {
            return "stopped";
        }

        return result.isError ? "error" : "done";
    }

    if (slot) {
        return slot.status === "done" ? "done" : "running";
    }

    return streaming || (busy && canRun) ? "running" : "stopped";
}

/** A thought's first words, after its line's name. */
const firstLine = (text) =>
    String(text ?? "")
        .split("\n")
        .map((each) => each.replace(/^[#*_\s]+|[*_]+$/g, "").trim())
        .find((each) => each !== "") ?? "";

/** A thought, on the timeline: open it to read it. */
function ThoughtStep({ block, streaming, reading }) {
    // With Show thinking on, a thought once written shows its words (the live line shows the one being written).
    const [chosen, setChosen] = useState(null);
    // One whose words have not come yet (`partial`, as a session opens) opens once they have, if it was asked to.
    const open =
        !block.partial && (chosen ?? (reading && !streaming && Boolean(block.text?.trim())));

    return html`<div
        class=${`step ${open ? "open" : ""}`}
        data-part="thinking"
        data-status=${streaming ? "running" : "done"}
    >
        <div class="step-line">
            <button
                class="step-head"
                data-part="step-head"
                aria-expanded=${open}
                onClick=${() => setChosen(!open)}
            >
                <${StepMark} status=${streaming ? "running" : "done"} kind="thought" icon="sparkle" />
                <span class="step-label" data-part="step-label">
                    ${streaming ? "Thinking" : block.redacted ? "Thought (redacted)" : "Thought"}
                </span>
                ${
                    !streaming &&
                    html`<span class="step-more">${firstLine(block.text)}</span>
                        <${Icon} name="chevron" size=${12} class="step-chev" />`
                }
            </button>
        </div>
        ${
            open &&
            html`<div class="step-body" data-part="step-detail">
                <div class="thought-body">${block.text}</div>
            </div>`
        }
    </div>`;
}

/** Matches `slugify` in `src/server/extensions/artifacts.ts`, for older Codemode rows without attached details. */
function slugifyArtifactId(value) {
    return String(value ?? "")
        .toLowerCase()
        .normalize("NFKD")
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 64);
}

/** Extracts an artifact id from a Codemode row's compact JSON preview, even when truncated. */
function nestedArtifactId(args) {
    if (typeof args !== "string" || args === "") {
        return "";
    }

    try {
        const parsed = JSON.parse(args);

        return typeof parsed?.id === "string" ? parsed.id : "";
    } catch {
        const match = /"id"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(args);

        if (!match) {
            return "";
        }

        try {
            return JSON.parse(`"${match[1]}"`);
        } catch {
            return "";
        }
    }
}

/** Resolves `{ id, title, version }` for a successful nested `artifact` call inside Codemode. */
function nestedArtifactOf(row, viewArtifacts) {
    if (row?.name !== "artifact" || row.status !== "ok") {
        return null;
    }

    const list = Array.isArray(viewArtifacts) ? viewArtifacts : [];
    const attached = row.artifact;

    if (
        attached &&
        typeof attached.id === "string" &&
        attached.id !== "" &&
        typeof attached.version === "number" &&
        Number.isInteger(attached.version) &&
        attached.version > 0
    ) {
        const stored = list.find((each) => each.id === attached.id);

        return {
            id: attached.id,
            title:
                typeof attached.title === "string" && attached.title !== ""
                    ? attached.title
                    : stored?.title || attached.id,
            version: attached.version,
        };
    }

    const id = slugifyArtifactId(nestedArtifactId(row.args));

    if (id === "") {
        return null;
    }

    const stored = list.find((each) => each.id === id);
    const version = stored?.versions?.at(-1)?.version;

    if (!stored || typeof version !== "number") {
        return null;
    }

    return { id: stored.id, title: stored.title || stored.id, version };
}

function codemodeArtifacts(details, viewArtifacts) {
    if (!Array.isArray(details?.calls)) {
        return [];
    }

    return details.calls.map((each) => nestedArtifactOf(each, viewArtifacts)).filter(Boolean);
}

function hasPublishedNestedArtifact(details) {
    return (
        Array.isArray(details?.calls) &&
        details.calls.some((each) => each?.name === "artifact" && each?.status === "ok")
    );
}

function hasStrippedNestedArtifact(details) {
    return (
        Array.isArray(details?.calls) &&
        details.calls.some(
            (each) =>
                each?.name === "artifact" &&
                each?.status === "ok" &&
                each.artifact === undefined &&
                each.args === undefined,
        )
    );
}

function formatNestedDuration(ms) {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
        return "";
    }

    return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function summarizeNestedArgs(args) {
    if (typeof args !== "string" || args.trim() === "") {
        return "";
    }

    const trimmed = args.trim();

    try {
        const parsed = JSON.parse(trimmed);

        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            for (const value of Object.values(parsed)) {
                if (typeof value === "string" && value.trim() !== "") {
                    const flat = value.replace(/\s+/g, " ").trim();

                    return flat.length > 64 ? `${flat.slice(0, 63)}…` : flat;
                }
            }
        }
    } catch {
        // Partial or non-JSON preview string.
    }

    const flat = trimmed.replace(/\s+/g, " ");

    return flat.length > 64 ? `${flat.slice(0, 63)}…` : flat;
}

/** One tool call on the timeline: what it did and how it went, and tapped, its input and output. */
function ToolStep({
    call,
    result,
    slot,
    approval,
    entryId,
    at,
    streaming,
    canRun,
    busy,
    conversationId,
}) {
    const conv = useConversation();
    // Kept outside: a call that joins a run of its kind is drawn anew inside it, and stays open as it was.
    const stepKey = `${conversationId}:${call.id}`;
    const [open, setOpen] = useStepOpen(stepKey, result);
    const [codeOpen, setCodeOpen] = useState(false);
    const [openSubcalls, setOpenSubcalls] = useState({});

    const [full, setFull] = useState(null);
    const view = conv.view;
    const decision = decisionOf(view.decisions, call, result);
    const status = callStatus({ result, slot, approval, decision, streaming, canRun, busy });
    // A call that finishes while on screen flashes once.
    const [settled, setSettled] = useState(false);
    const was = useRef(status);

    useEffect(() => {
        const before = was.current;

        was.current = status;

        if (status !== "done" || before !== "running") {
            return;
        }

        setSettled(true);
        const timer = setTimeout(() => setSettled(false), 900);

        return () => clearTimeout(timer);
    }, [status]);
    const details = full?.result?.details ?? result?.details ?? slot?.details;
    const args = (full?.call ?? call).args ?? {};
    const resultText = full?.result?.text ?? result?.text;
    const isCodemode = call.name === "codemode";
    const nestedCalls = isCodemode && Array.isArray(details?.calls) ? details.calls : [];
    const hasNested = isCodemode && nestedCalls.length > 0;
    // A long edit's diff reaches the browser cut short, as its start and end (`projection.ts`), with no other sign.
    const diffClipped =
        typeof details?.diff === "string" &&
        /\n\n… \d+ characters not shown …\n\n/.test(details.diff);
    // A long codemode script's details can be stripped by `projection.ts` (>4000B), dropping nested artifact metadata.
    const detailsClipped =
        isCodemode &&
        !full &&
        result !== undefined &&
        entryId !== undefined &&
        hasStrippedNestedArtifact(details);
    const clipped = (call.clipped || result?.clipped || diffClipped || detailsClipped) && !full;
    const loadFull = () =>
        attempt(async () => {
            const assistant = await conv.actions.fullEntry(entryId);
            const fullCall = assistant.blocks?.find(
                (block) => block.type === "toolCall" && block.id === call.id,
            );
            const fullResult =
                (result?.clipped || diffClipped || detailsClipped) && result
                    ? await conv.actions.fullEntry(result.id)
                    : null;

            setFull({ call: fullCall ?? call, result: fullResult });
        });

    let body = null;

    if (open) {
        const parts = [];

        if (
            (call.name === "read" || call.name === "write" || call.name === "edit") &&
            typeof args.path === "string" &&
            args.path !== ""
        ) {
            const at = call.name === "read" && args.offset ? `:${args.offset}` : "";

            parts.push(
                html`<button
                    class="link small tool-open"
                    onClick=${() => openFile(`${args.path}${at}`)}
                >
                    Open ${args.path.split("/").pop()} →
                </button>`,
            );
        }

        if (call.name === "bash") {
            parts.push(html`<pre class="cmd">$ ${args.command}</pre>`);
        }

        if (call.name === "write" && args.content) {
            parts.push(
                html`<${Highlighted} class="output" text=${args.content} lang=${args.path} />`,
            );
        }

        if (call.name === "edit") {
            if (details?.diff) {
                parts.push(
                    html`<${DiffBlock} text=${details.diff} path=${args.path ?? ""} bare=${true} />`,
                );
            } else if (Array.isArray(args.edits)) {
                parts.push(
                    html`<pre class="output">
                        ${args.edits.map((edit) => `- ${edit.oldText}\n+ ${edit.newText}`).join("\n\n")}
                    </pre>`,
                );
            }
        }

        if (call.name === "subagent" && args.message) {
            parts.push(html`<div class="tool-note">${args.message}</div>`);
        }

        if (isCodemode) {
            if (hasNested) {
                parts.push(
                    html`<div class="nested-calls cm-subrail">
                        ${nestedCalls.map((each, index) => {
                            const rowKey = `${each.name}:${index}`;
                            const nestedArtifact = nestedArtifactOf(each, view.artifacts);
                            const icon = toolIconName(each.name);
                            const argPreview = nestedArtifact
                                ? `${nestedArtifact.title} · v${nestedArtifact.version}`
                                : summarizeNestedArgs(each.args);
                            const dur = formatNestedDuration(each.durationMs);
                            const hasDetail = Boolean(each.error || each.args);
                            const detailOpen = hasDetail
                                ? (openSubcalls[rowKey] ?? Boolean(each.error))
                                : false;
                            const mark =
                                each.status === "ok"
                                    ? html`<${Icon} name="check" size=${12} stroke=${2.2} />`
                                    : each.status === "running"
                                      ? html`<${Spinner} />`
                                      : each.status === "cancelled"
                                        ? "–"
                                        : html`<${Icon} name="info" size=${12} stroke=${2} />`;
                            const rowContent = html`<span
                                    class="nested-status cm-subcall-mark"
                                    aria-hidden="true"
                                >
                                    ${mark}
                                </span>
                                <span class="cm-subcall-icon" aria-hidden="true">
                                    <${Icon} name=${icon} size=${11} stroke=${1.9} />
                                </span>
                                <span class="cm-subcall-name mono">${each.name}</span>
                                ${
                                    argPreview &&
                                    html`<span class="cm-subcall-arg">${argPreview}</span>`
                                }
                                ${dur && html`<span class="cm-subcall-dur mono">${dur}</span>`}
                                ${
                                    hasDetail &&
                                    html`<${Icon} name="chevron" size=${11} class="cm-subcall-chev" />`
                                }`;

                            return html`<div
                                key=${rowKey}
                                class=${`nested-call cm-subcall ${each.status}`}
                            >
                                ${
                                    hasDetail
                                        ? html`<button
                                              type="button"
                                              class="cm-subcall-row cm-subcall-btn"
                                              aria-expanded=${detailOpen ? "true" : "false"}
                                              onClick=${() =>
                                                  setOpenSubcalls((prev) => ({
                                                      ...prev,
                                                      [rowKey]: !detailOpen,
                                                  }))}
                                          >
                                              ${rowContent}
                                          </button>`
                                        : html`<div class="cm-subcall-row">${rowContent}</div>`
                                }
                                ${
                                    detailOpen &&
                                    html`<div
                                        class=${`cm-subcall-detail ${each.status === "error" ? "error" : ""}`}
                                    >
                                        ${
                                            each.error &&
                                            html`<div class="nested-error">${each.error}</div>`
                                        }
                                        ${
                                            each.args &&
                                            html`<pre class="cm-subcall-args">${each.args}</pre>`
                                        }
                                    </div>`
                                }
                            </div>`;
                        })}
                    </div>`,
                );
            } else if (args.code) {
                parts.push(html`<pre class="cmd">${args.code}</pre>`);
            }
        }

        if (call.name === "artifact" && (args.content || args.edits)) {
            parts.push(
                html`<pre class="output">
                    ${args.content ?? JSON.stringify(args.edits, null, 2)}
                </pre>`,
            );
        }

        if (call.name === "browser") {
            parts.push(
                args.script
                    ? html`<pre class="cmd">${args.script}</pre>`
                    : html`<pre class="output">${JSON.stringify(args, null, 2)}</pre>`,
            );
        }

        if (
            ![
                "read",
                "write",
                "edit",
                "bash",
                "subagent",
                "artifact",
                "codemode",
                "browser",
            ].includes(call.name)
        ) {
            parts.push(html`<pre class="output">${JSON.stringify(args, null, 2)}</pre>`);
        }

        // The harness's own errors come wrapped in its tags, after the output if any: what it says is inside them.
        const output = (resultText ?? slot?.output)
            ?.replace(
                /(^|\n)<harness>([\s\S]*?)<\/harness>\s*$/,
                (_, before, note) => before + note.trim(),
            )
            .replace(/^<harness>\s*/, "");

        if (output && !(call.name === "edit" && details?.diff && !result?.isError)) {
            parts.push(
                html`<pre class=${`output ${result?.isError ? "error" : ""}`}>${output}</pre>`,
            );
        }

        // A call still streaming has no stored entry to load yet.
        if (clipped && entryId !== undefined) {
            parts.push(html`<button class="link" onClick=${loadFull}>Load everything</button>`);
        }

        body = html`<div class="step-body" data-part="step-detail">${parts}</div>`;
    }

    const artifacts =
        call.name === "artifact" && details?.id
            ? [details]
            : isCodemode
              ? codemodeArtifacts(details, view.artifacts)
              : [];
    const child =
        call.name === "subagent"
            ? (details?.conversationId ??
              view.subagents.find((agent) => agent.name === args.name)?.conversationId)
            : undefined;
    const look = stepView(call);
    const took = callTime(at, result);
    // Counted from everything once it is loaded: a long write's lines, a long edit's whole diff.
    const said = outcome({
        call: full?.call ?? call,
        result: full?.result ?? result,
        details,
        status,
        view,
    });
    const watch = call.name === "browser" && browserAvailable() && !store.state.browserOpen;
    // What a call made shows under its line, as on today's cards: what it returned as images, an artifact, the browser.
    // A lesson Pi saved, changed, or forgot: its state, and approving it where it happened.
    const lesson =
        call.name === "memory" &&
        typeof details?.lesson === "string" &&
        memoryAvailable(conversationId)
            ? details.lesson
            : null;
    // What the person answered to Pi's questions (`ask.ts`).
    const answers =
        call.name === "ask" && !result?.isError && Array.isArray(details?.answers)
            ? details.answers
            : null;
    // A bot's change to its own settings: what changed, and the owner's Undo.
    const botChange =
        call.name === "bot_settings" && typeof details?.change === "string" ? details : null;
    // An Antigravity run this call started or named: its run viewer, for the owner while the module is on.
    const agyRun =
        status === "done" && !result?.isError && agyViewer()
            ? agyRunOfCall(call, resultText)
            : undefined;
    const extras =
        result?.images > 0 ||
        artifacts.length > 0 ||
        detailsClipped ||
        watch ||
        lesson ||
        answers ||
        botChange ||
        agyRun;

    const nestedIcons = [];

    if (hasNested) {
        for (const each of nestedCalls) {
            const icon = toolIconName(each.name);

            if (!nestedIcons.includes(icon)) {
                nestedIcons.push(icon);
            }

            if (nestedIcons.length >= 3) {
                break;
            }
        }
    }

    const nestedDots = hasNested ? nestedCalls.slice(0, 6) : [];
    const nestedFailed = hasNested
        ? nestedCalls.filter((each) => each.status === "error").length
        : 0;

    const extrasBlock =
        extras &&
        html`<div class="step-extras" data-part="step-detail">
            ${answers && html`<${AskAnswers} answers=${answers} />`}
            ${lesson && html`<${LessonCall} lessonId=${lesson} conversationId=${conversationId} />`}
            ${
                botChange &&
                html`<${BotChangeCall}
                    change=${botChange.change}
                    summary=${botChange.summary}
                    conversationId=${conversationId}
                />`
            }
            ${
                result?.images > 0 &&
                html`<${EntryImages}
                    entryId=${result.id}
                    count=${result.images}
                    label=${`${call.name} image`}
                />`
            }
            ${artifacts.flatMap((item, index) => {
                const itemType = (view.artifacts ?? []).find((each) => each.id === item.id)?.type;
                const { id, version } = item;
                const target = { conversationId: view.conversation.id, id, version };
                const open = () => openArtifact(target);
                const title = item.title || id;

                return [
                    itemType === "svg" &&
                        html`<button
                            key=${`preview:${id}:${version}:${index}`}
                            class="artifact-preview"
                            type="button"
                            onClick=${open}
                        >
                            <img
                                src=${artifactPath(target.conversationId, id, version)}
                                alt=${title}
                                loading="lazy"
                                decoding="async"
                            />
                        </button>`,
                    html`<button
                        key=${`open:${id}:${version}:${index}`}
                        class="artifact-link"
                        type="button"
                        onClick=${open}
                    >
                        Open ${title} · version ${version} →
                    </button>`,
                ];
            })}
            ${
                detailsClipped &&
                html`<button class="artifact-link" type="button" onClick=${loadFull}>
                    Load artifact links →
                </button>`
            }
            ${
                agyRun &&
                html`<button
                    class="artifact-link"
                    type="button"
                    data-part="watch-agy-run"
                    onClick=${() => openAgyRun(conversationId ?? view.conversation?.id, agyRun)}
                >
                    ${call.args?.action === "start" ? "Watch run" : "Open run"} ${agyRun} →
                </button>`
            }
            ${
                watch &&
                html`<button class="artifact-link" onClick=${() => setBrowserOpen(true)}>
                    Open the browser${details?.address ? ` · ${details.address}` : ""} →
                </button>`
            }
        </div>`;

    return html`<div
        class=${`step ${open ? "open" : ""} ${settled ? "settled" : ""} ${hasNested ? "is-codemode" : ""}`}
        data-part="tool-call"
        id=${stepId(result)}
        data-state=${CALL_STATES[status]}
        data-status=${status}
    >
        <div class="step-line">
            <button
                type="button"
                class="step-head"
                data-part="step-head"
                aria-expanded=${open}
                onClick=${() => setOpen(!open)}
            >
                <${StepMark}
                    status=${status}
                    kind=${call.name === "subagent" ? "agent" : ""}
                    icon=${look.icon}
                />
                ${
                    hasNested
                        ? html`<span class="cm-icons" aria-hidden="true">
                                  ${nestedIcons.map(
                                      (icon) => html`<span class="cm-icon-badge" key=${icon}>
                                          <${Icon} name=${icon} size=${11} stroke=${1.9} />
                                      </span>`,
                                  )}
                              </span>
                              <span class="cm-dots" aria-hidden="true">
                                  ${nestedDots.map((each, index) => {
                                      const dotState =
                                          each.status === "running"
                                              ? "running"
                                              : each.status === "error"
                                                ? "error"
                                                : each.status === "cancelled"
                                                  ? "cancelled"
                                                  : "ok";

                                      return html`<span
                                          key=${`${each.name}:${index}`}
                                          class=${`cm-sdot ${dotState}`}
                                      ></span>`;
                                  })}
                              </span>
                              <span class="cm-count mono" data-part="step-label">
                                  ${plural(nestedCalls.length, "call")}
                              </span>
                              ${
                                  nestedFailed > 0 &&
                                  html`<span class="cm-fail-tag mono">
                                      ${nestedFailed} failed
                                  </span>`
                              }
                              ${took !== undefined && html`<span class="step-time">${duration(took)}</span>`}`
                        : html`<span class="step-label" data-part="step-label">${look.verb}</span>
                              <${StepTarget} view=${look} />
                              ${look.detail && html`<span class="step-more">${look.detail}</span>`}
                              ${took !== undefined && html`<span class="step-time">${duration(took)}</span>`}
                              ${
                                  said &&
                                  html`<span class=${`step-meta ${said.tone}`}>
                                      ${
                                          said.counts
                                              ? html`<span class="ok">+${said.counts.added}</span>${" "}<span class="err">−${said.counts.removed}</span>`
                                              : said.text
                                      }
                                  </span>`
                              }`
                }
                <${Icon} name="chevron" size=${12} class="step-chev" />
            </button>
            ${
                hasNested &&
                (args.code || call.clipped) &&
                html`<button
                    type="button"
                    class=${`cm-code-btn ${codeOpen ? "on" : ""}`}
                    data-part="codemode-code-toggle"
                    aria-expanded=${codeOpen ? "true" : "false"}
                    onClick=${() => setCodeOpen((was) => !was)}
                >
                    Code
                </button>`
            }
            ${
                child !== undefined &&
                html`<button
                    class="step-open"
                    title=${`Open ${args.name ?? "the subagent"}`}
                    onClick=${() => openSubagent(child)}
                >
                    Open →
                </button>`
            }
        </div>
        ${
            decision &&
            html`<div
                class=${`step-decision ${decision.allow ? "allowed" : "denied"}`}
                title=${new Date(decision.at).toLocaleString()}
            >
                <${Icon} name="shield" size=${13} /> ${decided(decision)} by ${decision.by}
            </div>`
        }
        ${
            hasNested &&
            codeOpen &&
            html`<div class="step-body cm-code-body" data-part="codemode-code">
                ${args.code && html`<pre class="cmd">${args.code}</pre>`}
                ${
                    !open &&
                    clipped &&
                    entryId !== undefined &&
                    html`<button type="button" class="link" onClick=${loadFull}>
                        Load everything
                    </button>`
                }
            </div>`
        }
        ${!hasNested && extrasBlock}
        ${body}
        ${hasNested && extrasBlock}
    </div>`;
}

/** Calls that keep a line of their own: what they made or started shows under it. */
const ALONE = new Set(["artifact", "subagent", "memory", "browser"]);

/**
 * Calls of a kind one after another, done and gone well, as one line ("Read a.js +3", and how long they took); opened,
 * each call's own line under it.
 */
function StepRun({ views, took, opened, children, targets }) {
    // Open when one of its calls was: one opened alone, then joined by the next of its kind, stays in sight.
    const [open, setOpen] = useState(opened);

    useReveal(targets, () => setOpen(true));
    const { verb, target, more } = runLabel(views);
    const files = views.some((view) => view.path !== undefined);

    return html`<div class=${`step run ${open ? "open" : ""}`} data-part="tool-call" data-state="ok" data-status="done">
        <div class="step-line">
            <button
                class="step-head"
                data-part="step-head"
                aria-expanded=${open}
                title=${views.map((view) => `${view.verb} ${view.path ?? view.target}`).join("\n")}
                onClick=${() => setOpen(!open)}
            >
                <${StepMark} status="done" icon=${views[0].icon} />
                <span class="step-label" data-part="step-label">${verb}</span>
                ${target && html`<span class=${files ? "step-file" : `step-subject ${views[0].mono ? "mono" : ""}`}>${target}</span>`}
                ${more && html`<span class="step-count">${more}</span>`}
                ${took >= 1000 && html`<span class="step-time">${duration(took)}</span>`}
                <${Icon} name="chevron" size=${12} class="step-chev" />
            </button>
        </div>
        ${open && html`<div class="step-run">${children}</div>`}
    </div>`;
}

/** Groups opened or closed by hand, per conversation and group, for as long as the page is open. */
const openedGroups = new Map();
/** Calls opened or closed by hand, per conversation and call, for as long as the page is open. */
const openedSteps = new Map();
/**
 * The answer a jump asked to see last (`jumpToEntry` in chat.js says so with a `nadi:reveal` event), and when: a group
 * that shows only after the jump moved the rows shown opens when it first draws. Groups already shown hear the event.
 */
let revealing = { entryId: null, at: 0 };

document.addEventListener("nadi:reveal", (event) => {
    revealing = { ...event.detail, at: Date.now() };
});

function useReveal(ids, open) {
    const conv = useConversation();

    useLayoutEffect(() => {
        if (ids?.length === 0) {
            return;
        }

        const matches = ({ chat, entryId }) => chat === conv.id && (!ids || ids.includes(entryId));

        const reveal = (event) => {
            if (matches(event.detail)) {
                open();
            }
        };

        if (ids && Date.now() - revealing.at < 2000 && matches(revealing)) {
            open();
        }

        document.addEventListener("nadi:reveal", reveal);

        return () => document.removeEventListener("nadi:reveal", reveal);
    }, [ids?.join(), conv.id]);
}

function stepId(result) {
    return result && `entry-${result.id}`;
}

function useStepOpen(key, result) {
    const ids = result ? [result.id] : [];
    const [open, setOpen] = useState(() => openedSteps.get(key) === true);

    const change = (value) => {
        keep(openedSteps, key, value);
        setOpen(value);
    };

    useReveal(ids, () => change(true));

    return [open, change];
}

// Providers may reuse call ids across turns. A historical step belongs to its own result.
function historyResults(history) {
    const results = new Map();
    let calls;

    for (const row of history ?? []) {
        if (row.kind === "assistant") {
            calls = new Map(row.blocks.map((block) => [block.id, block]));
        } else if (row.kind === "toolResult" && calls?.has(row.callId)) {
            results.set(calls.get(row.callId), row);
        }
    }

    return results;
}

const stepResult = (results, block) => results.get(block) ?? results.get(block.id);

function stepTargets(steps, results) {
    return steps.flatMap(({ block }) => stepResult(results, block)?.id ?? []);
}

/** When this page first saw a group that began before any of its entries was stored: the start of its clock. */
const groupSeen = new Map();
/** Where a group's clock stood when it last ticked: the end of a group whose stored times do not say. */
const groupTicked = new Map();

/** Keep `value` in one of the maps above, the oldest going once there are many. */
function keep(map, key, value) {
    map.delete(key);
    map.set(key, value);

    if (map.size > 500) {
        map.delete(map.keys().next().value);
    }
}

/**
 * How long a group took, from when its first answer began to its last result; ticking while it is live, without
 * drawing the group again. A group whose stored times do not say how long (a thought, then words) keeps what its clock
 * showed, or shows nothing.
 */
function GroupTime({ id, start, end, live }) {
    const [, tick] = useState(0);

    useEffect(() => {
        if (!live) {
            return;
        }

        const timer = setInterval(() => tick((n) => n + 1), 1000);

        return () => clearInterval(timer);
    }, [live]);

    if (start === undefined) {
        return null;
    }

    let until = end;

    if (live) {
        until = Date.now();
        keep(groupTicked, id, until);
    } else if (!(until > start)) {
        until = groupTicked.get(id);
    }

    if (until === undefined || !Number.isFinite(until) || until < start) {
        return null;
    }

    return html`<span class=${`activity-time ${live ? "live" : ""}`}>${duration(until - start)}</span>`;
}

/**
 * Pi's thinking and tool calls between two of its words, as one line: what they did, and how long they took. It opens
 * into a timeline, a line per call, each drawn again only when what it shows changes. Open while it is live or in the
 * newest turn, closed before, unless opened or closed by hand.
 */
function ActivityGroup({
    item,
    live,
    newest,
    after,
    busy,
    results,
    slots,
    approvals,
    conversationId,
}) {
    const conv = useConversation();
    const id = `${conversationId}:${item.key}`;
    const [, redraw] = useState(0);
    const [fresh] = useState(() => settled.has(conversationId));

    const chosen = openedGroups.get(id);
    const all = item.before.length === 0 ? item.steps : [...item.before, ...item.steps];
    // A thought alone is the group's own line, not a step under a line that says the same: it opens to its words,
    // which stay folded until asked for, as a thought on the timeline does.
    const lone = all.length === 1 && all[0].block.type === "thinking" ? all[0] : null;
    // Show thinking on: thoughts show their words once written.
    const reading = prefs().showThinking === true;
    // A thought whose words have not come yet (`partial`, as a session opens) opens once they have.
    const open =
        !lone?.block.partial &&
        (chosen ??
            (lone
                ? reading && !lone.streaming && Boolean(lone.block.text?.trim())
                : live || newest));
    // Calls that failed, said on the line too: folded, "edited 1" alone would read as done. A call someone denied did
    // not fail, nor a script stopped by a denial: its line says who denied it.
    const failed = all.filter((step) => {
        const result = step.block.type === "toolCall" ? results.get(step.block.id) : undefined;

        return (
            result?.isError === true &&
            !STOPPED.test(result.text ?? "") &&
            decisionOf(conv.view.decisions, step.block, result)?.allow !== false
        );
    }).length;
    const first = all[0];
    let start = first.entry?.at === undefined ? undefined : fromServer(first.entry.at);

    if (start === undefined && first.entry === undefined) {
        if (!groupSeen.has(id)) {
            keep(
                groupSeen,
                id,
                after === undefined ? Date.now() : Math.min(Date.now(), fromServer(after)),
            );
        }

        start = groupSeen.get(id);
    }

    // The last result, or the last answer when the group ends with a thought.
    const times = all
        .flatMap((step) => [
            step.entry?.at,
            step.block.type === "toolCall" ? results.get(step.block.id)?.at : undefined,
        ])
        .filter((at) => at !== undefined);
    const end = times.length === 0 ? undefined : fromServer(Math.max(...times));
    const thinking =
        live && item.steps.at(-1).streaming && item.steps.at(-1).block.type === "thinking";
    // The steps' names, as the timeline draws them (below).
    const keys = new Set();
    // Begun in rows not shown, it goes on from their last call: a thought keeps its name when they show.
    const earlier = item.before.findLast((step) => step.block.type === "toolCall");
    let lastCall = earlier ? `c:${earlier.block.id || "#"}` : "start";
    let thoughts = 0;

    // A jump to one of its answers (Find, a pin, Changes) opens it: `jumpToEntry` says which.
    useReveal(item.anchors.concat(stepTargets(item.steps, results)), () => {
        keep(openedGroups, id, true);
        redraw((n) => n + 1);
    });

    /** Whether a step may share a line with calls of its kind: a call that is done and went well, and made nothing. */
    const joins = ({ block, entry }, newest) => {
        if (block.type !== "toolCall" || entry === undefined || newest || ALONE.has(block.name)) {
            return false;
        }

        const result = stepResult(results, block);
        const slot = slots.get(block.id);

        return (
            result !== undefined &&
            !result.isError &&
            !(result.images > 0) &&
            !(
                block.name === "codemode" &&
                (hasPublishedNestedArtifact(result.details) ||
                    codemodeArtifacts(result.details, conv.view.artifacts).length > 0)
            ) &&
            !(
                slot?.taskId !== undefined && approvals.some((each) => each.taskId === slot.taskId)
            ) &&
            decisionOf(conv.view.decisions, block, result)?.allow !== false
        );
    };

    const draw = ({ block, entry, streaming, canRun, index }) => {
        // A call is named by its id, the same streamed and stored; a thought by the call before it. Not by
        // place: earlier steps join the front when earlier messages show.
        if (block.type === "thinking") {
            return html`<${Memo} key=${`t:${lastCall}:${thoughts++}`} deps=${[block, streaming, reading]}>
                            <${ThoughtStep} block=${block} streaming=${streaming} reading=${reading} />
                        <//>`;
        }

        const slot = slots.get(block.id);
        const approval =
            slot?.taskId === undefined
                ? undefined
                : approvals.find((each) => each.taskId === slot.taskId);
        let key = `c:${block.id || `#${index}`}`;

        // A provider can use an id twice, or none.
        if (keys.has(key)) {
            key = `${key}#${index}`;
        }

        keys.add(key);
        lastCall = key;
        thoughts = 0;

        return html`<${Memo}
                        key=${key}
                        deps=${[
                            block,
                            entry,
                            canRun,
                            busy,
                            conversationId,
                            ...callDeps(block, results, slots, approvals, conv.view),
                        ]}
                    >
                        <${stepComponent(block)}
                            call=${block}
                            result=${stepResult(results, block)}
                            slot=${slot}
                            approval=${approval}
                            entryId=${entry?.id}
                            at=${entry?.endedAt}
                            streaming=${entry === undefined}
                            canRun=${canRun}
                            busy=${busy}
                            conversationId=${conversationId}
                        />
                    <//>`;
    };

    const toolSteps = lone ? [] : all.filter((step) => step.block.type === "toolCall");
    const uniqueIcons = [];

    for (const step of toolSteps) {
        const icon = viewOf(step.block).icon || toolIconName(step.block.name);

        if (icon && !uniqueIcons.includes(icon)) {
            uniqueIcons.push(icon);
        }

        if (uniqueIcons.length >= 3) {
            break;
        }
    }

    const dotSteps = toolSteps.slice(0, 6).map((step, index) => {
        const result = results.get(step.block.id);
        const slot = slots.get(step.block.id);
        const approval =
            slot?.taskId === undefined
                ? undefined
                : approvals.find((each) => each.taskId === slot.taskId);
        const decision = decisionOf(conv.view.decisions, step.block, result);
        const status = callStatus({
            result,
            slot,
            approval,
            decision,
            streaming: step.entry === undefined,
            canRun: step.canRun,
            busy,
        });
        const state =
            status === "running"
                ? "running"
                : status === "error" || status === "denied"
                  ? "error"
                  : status === "approval"
                    ? "warn"
                    : "ok";

        return { key: `${step.block.id || step.block.name}:${index}`, state };
    });

    return html`<div
        class=${`activity ${open ? "open" : ""} ${fresh ? "enter" : ""}`}
        data-part="activity"
        data-state=${open ? "open" : undefined}
    >
        ${item.anchors.map(
            (entryId) => html`<span class="entry-anchor" id=${`entry-${entryId}`}></span>`,
        )}
        <button
            type="button"
            class=${`activity-head ${lone ? "is-thought" : ""}`}
            data-part="activity-head"
            aria-expanded=${open}
            onClick=${() => {
                keep(openedGroups, id, !open);
                redraw((n) => n + 1);
            }}
        >
            <span class="activity-head-left">
                ${
                    lone
                        ? html`<span class="activity-thought-icon" aria-hidden="true">
                              <${Icon} name="sparkle" size=${13} />
                          </span>`
                        : html`${
                              uniqueIcons.length > 0 &&
                              html`<span class="activity-icons" aria-hidden="true">
                                  ${uniqueIcons.map(
                                      (icon) => html`<span class="activity-icon-badge" key=${icon}>
                                          <${Icon} name=${icon} size=${12} stroke=${1.9} />
                                      </span>`,
                                  )}
                              </span>`
                          }
                          ${
                              dotSteps.length > 0 &&
                              html`<span class="activity-dots" aria-hidden="true">
                                  ${dotSteps.map(
                                      (dot) => html`<span
                                          key=${dot.key}
                                          class=${`activity-sdot ${dot.state}`}
                                      ></span>`,
                                  )}
                              </span>`
                          }`
                }
                <span class="activity-summary">${summarize(all, thinking)}</span>
                ${failed > 0 && html`<span class="activity-failed">${failed} failed</span>`}
            </span>
            <span class="activity-head-right">
                <${GroupTime} id=${id} start=${start} end=${end} live=${live} />
                <${Icon} name="chevron" size=${14} class="chev" part="activity-chevron" />
            </span>
        </button>
        ${
            open &&
            lone &&
            html`<div class="activity-thought">
                <div class="thought-body">${lone.block.text}</div>
            </div>`
        }
        ${
            open &&
            !lone &&
            html`<div class="timeline" data-part="timeline">
                ${runsOf(
                    item.steps.map((step, index) => ({ ...step, index })),
                    ({ block }) => groupedKind(block),
                    // The newest call keeps a line of its own while the turn goes on.
                    (step) => joins(step, live && step.index === item.steps.length - 1),
                ).map((run) => {
                    const drawn = run.map(draw);

                    return run.length === 1
                        ? drawn[0]
                        : html`<${StepRun}
                              key=${`r:${drawn[0].key}`}
                              views=${run.map((step) => viewOf(step.block))}
                              took=${runTime(run, results)}
                              targets=${stepTargets(run, results)}
                              opened=${run.some(
                                  (step) =>
                                      openedSteps.get(`${conversationId}:${step.block.id}`) ===
                                      true,
                              )}
                          >
                              ${drawn}
                          <//>`;
                })}
            </div>`
        }
    </div>`;
}

/**
 * How long a run of calls took, from its first call's answer to its last result: the calls of one answer run side by
 * side, all timed from when it ended, so their times do not add up.
 */
function runTime(run, results) {
    const starts = run.map((step) => step.entry?.endedAt).filter((at) => at !== undefined);
    const ends = run.map((step) => results.get(step.block.id)?.at).filter((at) => at !== undefined);

    return starts.length === 0 || ends.length === 0 ? 0 : Math.max(...ends) - Math.min(...starts);
}

/** A step's label (`stepView`), worked out once per block: a live group draws again with every streamed token. */
const stepViews = new WeakMap();

function viewOf(block) {
    let view = stepViews.get(block);

    if (view === undefined) {
        view = stepView(block);
        stepViews.set(block, view);
    }

    return view;
}

/** Whether a step is still at work: a thought being written, or a call that has not finished. */
function stepLive(step, results, slots, approvals, busy, view) {
    if (step.block.type === "thinking") {
        return step.streaming;
    }

    const slot = slots.get(step.block.id);
    const approval =
        slot?.taskId === undefined
            ? undefined
            : approvals.find((each) => each.taskId === slot.taskId);
    const status = callStatus({
        result: results.get(step.block.id),
        slot,
        approval,
        decision: view.decisions?.[step.block.id],
        streaming: step.entry === undefined,
        canRun: step.canRun,
        busy,
    });

    return status === "running" || status === "approval";
}

/**
 * One question on Pi's card (`ask`): the question, a button for each answer (pressed when chosen; with `multiple`, each
 * toggles), and with `other` a line to type an answer of one's own instead.
 */
function AskChoices({ field, chosen, busy, onChange }) {
    const { picked, other } = chosen;

    const pick = (label) => {
        const on = picked.includes(label);
        const next = field.multiple
            ? on
                ? picked.filter((each) => each !== label)
                : [...picked, label]
            : [label];

        onChange({ picked: next, other: "" });
    };

    return html`<fieldset class="ask-choices" disabled=${busy}>
        <legend class="ask-question">
            ${field.header && html`<span class="ask-header">${field.header}</span>`}
            <span>${field.label}</span>
            ${field.multiple && html`<span class="ask-hint">Choose one or more</span>`}
        </legend>
        <div class="ask-options">
            ${field.choices.map(
                (choice) => html`<button
                    type="button"
                    class="ask-option"
                    key=${choice.label}
                    aria-pressed=${picked.includes(choice.label)}
                    onClick=${() => pick(choice.label)}
                >
                    <span class="ask-option-label">${choice.label}</span>
                    ${
                        choice.description &&
                        html`<span class="ask-option-text">${choice.description}</span>`
                    }
                </button>`,
            )}
        </div>
        ${
            field.other &&
            html`<input
                class="ask-other"
                type="text"
                aria-label=${`Your own answer to: ${field.label}`}
                placeholder=${field.placeholder ?? "Or type your own answer"}
                value=${other}
                onInput=${(event) => onChange({ picked: [], other: event.currentTarget.value })}
            />`
        }
    </fieldset>`;
}

/** A question's value: the labels picked, in the card's order and one per line, or what was typed instead. */
function choiceValue(field, { picked, other }) {
    if (other.trim() !== "") {
        return other;
    }

    return field.choices
        .map((choice) => choice.label)
        .filter((label) => picked.includes(label))
        .join("\n");
}

/**
 * A question of Pi's, as its answers are kept: its id and its call (the same call asking again after a restart is the
 * same question), or the time it asked when it has no call (pi-pocket e4f60668, cf44ec00).
 */
const askKey = (approval) => `${approval.id}|${approval.callId ?? approval.createdAt}`;
const answersKey = (id) => `pocket.askAnswers.${id}`;

function keptAnswers(id) {
    const kept = storedJSON(answersKey(id));

    return kept !== null && typeof kept === "object" ? kept : {};
}

/**
 * Keep the answers typed so far to question `key` of conversation `id` (null: none, it was answered), and drop those of
 * questions that no longer wait, as the server's view of that conversation says. Only a view the server sent since the
 * session showed (`viewSynced`): one this tab or the device kept may be old, and miss a question asked since
 * (pi-pocket b009fe46, f8b1fd22).
 */
function keepAnswers(id, key, values) {
    const kept = keptAnswers(id);
    const { view } = store.state;

    if (viewSynced(id)) {
        const waiting = new Set((view.approvals ?? []).filter((each) => each.form).map(askKey));

        for (const each of Object.keys(kept)) {
            if (each !== key && !waiting.has(each)) {
                delete kept[each];
            }
        }
    }

    if (values === null) {
        delete kept[key];
    } else {
        kept[key] = values;
    }

    // With no room, the answers stay while the card shows.
    storeJSON(answersKey(id), Object.keys(kept).length === 0 ? null : kept);
}

/**
 * The answers kept for `field`, if they still fit it: picked from its choices (one, unless it takes several), and typed
 * only where it takes an answer of one's own. Else none.
 */
function keptChoice(field, kept) {
    const picked = Array.isArray(kept?.picked) ? kept.picked : null;
    const other = typeof kept?.other === "string" ? kept.other : null;
    const labels = new Set(field.choices.map((choice) => choice.label));

    return picked === null ||
        other === null ||
        picked.some((label) => typeof label !== "string" || !labels.has(label)) ||
        (!field.multiple && picked.length > 1) ||
        (!field.other && other !== "")
        ? { picked: [], other: "" }
        : { picked, other };
}

/**
 * Pi's questions (`ask`) for the person Pi works for (the owner when nobody is known): sent only by that person, and
 * declined by anyone who can steer. Its answers so far are kept for it, through a switch to another session or a
 * reload, until it ends.
 */
export function AskCard({ approval, ownerOverride, attribution = null, stepped = false, onDone }) {
    const { users } = store.state;
    const form = approval.form;
    const id = approval.conversationId;
    const groupMode = ownerOverride !== undefined;
    const keepDraft = !groupMode && id !== undefined;
    const key = askKey(approval);
    const [values, setAnswers] = useState(() => {
        const kept = keepDraft ? (keptAnswers(id)[key] ?? {}) : {};

        return Object.fromEntries(
            form.fields.map((field) => [field.name, keptChoice(field, kept[field.name])]),
        );
    });
    const [step, setStep] = useState(0);

    const setValues = (next) => {
        if (keepDraft) {
            keepAnswers(id, key, next);
        }

        setAnswers(next);
    };

    const [busy, setBusy] = useState(false);

    // Questions that ended while this session was away leave no answers behind, once the server's view of it comes.
    const synced = keepDraft && viewSynced(id);

    useEffect(() => {
        if (synced) {
            keepAnswers(id, key, keptAnswers(id)[key] ?? null);
        }
    }, [id, key, synced, keepDraft]);
    const mine = groupMode ? ownerOverride : mayAllow(approval);
    const steer = groupMode ? ownerOverride : canSteer();
    const who =
        users?.find?.((each) => each.id === approval.requestedBy)?.name ??
        "the person Pi works for";
    const typed = Object.fromEntries(
        form.fields.map((field) => [field.name, choiceValue(field, values[field.name])]),
    );
    const ready = form.fields.every((field) => typed[field.name] !== "");
    const total = form.fields.length;
    const useSteps = stepped && mine && total > 1;
    const activeStep = Math.max(0, Math.min(step, Math.max(0, total - 1)));
    const activeField = form.fields[activeStep];
    const activeAnswered = activeField ? typed[activeField.name] !== "" : false;
    const onLastStep = !useSteps || activeStep === total - 1;

    const answer = (allow) => {
        setBusy(true);
        attempt(async () => {
            try {
                await actions.approve(approval.id, allow, false, allow ? typed : undefined);

                if (keepDraft) {
                    keepAnswers(id, key, null);
                }

                await onDone?.();
            } catch (error) {
                if (error?.status === 404) {
                    await onDone?.();
                }

                throw error;
            }
        }).finally(() => setBusy(false));
    };

    return html`<form
        class=${`approval ask ${useSteps ? "stepped" : ""}`}
        data-part="approval"
        onSubmit=${(event) => {
            event.preventDefault();

            if (!mine || busy) {
                return;
            }

            if (useSteps && !onLastStep) {
                if (activeAnswered) {
                    setStep((current) => Math.min(total - 1, current + 1));
                }

                return;
            }

            if (ready) {
                answer(true);
            }
        }}
    >
        ${attribution}
        <div class="approval-head">
            <span class="approval-shield" aria-hidden="true"><${Icon} name="shield" size=${16} /></span>
            <div class="approval-title">
                <span class="approval-ask">${form.title}</span>
                ${form.text && html`<span class="approval-reason">${form.text}</span>`}
            </div>
        </div>
        ${
            useSteps &&
            html`<div class="ask-step-bar">
                <div class="ask-step-dots" role="tablist" aria-label="Questions">
                    ${form.fields.map((field, index) => {
                        const answered = typed[field.name] !== "";
                        const current = index === activeStep;

                        return html`<button
                            key=${field.name}
                            type="button"
                            role="tab"
                            class=${`ask-step-dot ${current ? "on" : ""} ${answered ? "done" : ""}`}
                            aria-selected=${current ? "true" : "false"}
                            aria-label=${`Question ${index + 1} of ${total}`}
                            disabled=${busy}
                            onClick=${() => setStep(index)}
                        ></button>`;
                    })}
                </div>
                <span class="ask-step-counter mono">${`${activeStep + 1} / ${total}`}</span>
            </div>`
        }
        ${
            mine
                ? useSteps
                    ? html`<${AskChoices}
                          key=${activeField.name}
                          field=${activeField}
                          chosen=${values[activeField.name]}
                          busy=${busy}
                          onChange=${(chosen) => setValues({ ...values, [activeField.name]: chosen })}
                      />`
                    : form.fields.map(
                          (field) => html`<${AskChoices}
                              key=${field.name}
                              field=${field}
                              chosen=${values[field.name]}
                              busy=${busy}
                              onChange=${(chosen) => setValues({ ...values, [field.name]: chosen })}
                          />`,
                      )
                : html`<div class="muted small">Waiting for ${who} to answer.</div>`
        }
        ${
            steer &&
            html`<div class="approval-actions">
                <button type="button" class="button deny" disabled=${busy} onClick=${() => answer(false)}>
                    Decline
                </button>
                ${
                    useSteps &&
                    activeStep > 0 &&
                    html`<button
                        type="button"
                        class="button ghost ask-step-back"
                        disabled=${busy}
                        onClick=${() => setStep((current) => Math.max(0, current - 1))}
                    >
                        Back
                    </button>`
                }
                ${
                    mine &&
                    (onLastStep
                        ? html`<button type="submit" class="button primary" disabled=${busy || !ready}>
                              ${form.submit}
                          </button>`
                        : html`<button
                              type="button"
                              class="button primary ask-step-next"
                              disabled=${busy || !activeAnswered}
                              onClick=${() => setStep((current) => Math.min(total - 1, current + 1))}
                          >
                              Next
                          </button>`)
                }
            </div>`
        }
    </form>`;
}

/** What the person answered to Pi's `ask`, under its call, for everyone in the session: each question and its answer. */
function AskAnswers({ answers }) {
    return html`<dl class="ask-answers">
        ${answers.map(
            (each, at) => html`<div class="ask-answer" key=${at}>
                <dt>
                    <span class="ask-header">${each.header}</span>
                    <span>${each.question}</span>
                </dt>
                <dd>${each.answer}</dd>
            </div>`,
        )}
    </dl>`;
}

/** What someone did with a call that waited for them: a question (`ask`) is answered or declined. */
function decided(decision) {
    if (decision.ask) {
        return decision.allow ? "Answered" : "Declined";
    }

    return decision.allow ? "Allowed" : "Denied";
}

/**
 * A Secret box (`request_secret`): the owner pastes a value that goes to the vault on its own route, never to Pi. The
 * value lives in this card's state alone: no draft, no storage, gone once sent or closed.
 */
export function SecretCard({
    approval,
    ownerOverride,
    attribution = null,
    lockedRecipients = false,
    onDone,
}) {
    const { name, guide, nonce, bot, bots } = approval.secret;
    const [value, setValue] = useState("");
    const [ticked, setTicked] = useState(() => (bots.some((each) => each.id === bot) ? [bot] : []));
    const [busy, setBusy] = useState(false);
    const [problem, setProblem] = useState("");
    const groupMode = ownerOverride !== undefined;
    const mine = groupMode ? ownerOverride : mayAllow(approval);
    const steer = groupMode ? ownerOverride : canSteer();
    const recipients = lockedRecipients
        ? bots.some((each) => each.id === bot)
            ? [bot]
            : []
        : ticked;
    const ready = value.length >= 8 && recipients.length > 0;

    const save = async () => {
        // The value lives on only in this request: the field is empty from now on, whatever happens.
        const sent = value;

        setValue("");
        setBusy(true);
        setProblem("");

        try {
            await actions.saveSecret(approval.id, nonce, sent, recipients);
            await onDone?.();
        } catch (error) {
            if (error?.status === 404) {
                if (onDone) {
                    notify(
                        "warn",
                        "Secret not saved. Paste it again in the new box if one appears.",
                    );
                }

                await onDone?.();
            }

            // An answer from the server says what happened; no answer means it may have been stored.
            setProblem(
                error.status === undefined
                    ? "It may have been stored: ask the bot to run list_secrets before pasting it again."
                    : error.message,
            );
        } finally {
            setBusy(false);
        }
    };

    const skip = () => {
        setValue("");
        setBusy(true);
        setProblem("");
        attempt(async () => {
            try {
                await actions.approve(approval.id, false, false, undefined, { nonce });
                await onDone?.();
            } catch (error) {
                if (error?.status === 404) {
                    await onDone?.();
                }

                throw error;
            }
        }).finally(() => setBusy(false));
    };

    return html`<form
        class="approval ask secret"
        data-part="approval"
        onSubmit=${(event) => {
            event.preventDefault();

            if (mine && ready && !busy) {
                void save();
            }
        }}
    >
        ${attribution}
        <div class="approval-head">
            <span class="approval-shield" aria-hidden="true"><${Icon} name="shield" size=${16} /></span>
            <div class="approval-title">
                <span class="approval-ask">${approval.reason}</span>
                <span class="approval-reason">
                    Stored as <code>${name}</code>. Pi never sees it.${guide ? ` ${guide}` : ""}
                </span>
            </div>
        </div>
        ${
            mine
                ? html`<label class="field">
                          <span class="label">Value</span>
                          <input
                              type="password"
                              autocomplete="new-password"
                              spellcheck="false"
                              value=${value}
                              disabled=${busy}
                              onPaste=${(event) => {
                                  // A password field drops line breaks: a wrapped key would be stored changed.
                                  if (/[\r\n]/.test(event.clipboardData?.getData("text") ?? "")) {
                                      event.preventDefault();
                                      setProblem(
                                          "A secret is one line: this paste has line breaks.",
                                      );
                                  }
                              }}
                              onInput=${(event) => setValue(event.currentTarget.value)}
                          />
                      </label>
                      <div class="field">
                          <span class="label">Bots that may use it</span>
                          <div class="chips">
                              ${bots.map(
                                  (each) => html`<${ChipPick}
                                      key=${each.id}
                                      label=${each.name}
                                      dataKey=${each.id}
                                      on=${recipients.includes(each.id)}
                                      disabled=${busy || lockedRecipients}
                                      onToggle=${(on) =>
                                          !lockedRecipients &&
                                          setTicked(
                                              on
                                                  ? [...ticked, each.id]
                                                  : ticked.filter((id) => id !== each.id),
                                          )}
                                  />`,
                              )}
                          </div>
                      </div>
                      ${problem && html`<div class="error" role="alert">${problem}</div>`}`
                : html`<div class="muted small">Waiting for the owner to paste it.</div>`
        }
        ${
            steer &&
            html`<div class="approval-actions">
                <button type="button" class="button deny" disabled=${busy} onClick=${skip}>
                    Skip
                </button>
                ${
                    mine &&
                    html`<button type="submit" class="button primary" disabled=${busy || !ready}>
                        ${busy ? "Saving…" : "Save"}
                    </button>`
                }
            </div>`
        }
    </form>`;
}

function RememberApproval({ option: rememberOpt, remember, setRemember, busy }) {
    return html`<label class="bot-check approval-remember">
        <input
            type="checkbox"
            checked=${remember}
            disabled=${busy}
            onChange=${(event) => setRemember(event.currentTarget.checked)}
        />
        <span>
            ${rememberApprovalLabel(rememberOpt)}
        </span>
    </label>`;
}

function rememberApprovalLabel({ mode, bot, botId, addFolder, folder }) {
    if (mode) {
        return html`Remember <span class="mono">${folder}</span> for ${mode} work with <span class="mono">${bot}</span>`;
    }

    if (addFolder && botId) {
        return html`Add <span class="mono">${botId}</span> to allowed delegated Host bots and <span class="mono">${folder}</span> to allowed Host folders`;
    }

    return addFolder
        ? html`Add <span class="mono">${folder}</span> to allowed delegated Host folders`
        : html`Add <span class="mono">${botId}</span> to allowed delegated Host bots (folder <span class="mono">${folder}</span> is already allowed)`;
}

export function ApprovalCard({ approval, ownerOverride, attribution, onDone }) {
    if (approval.secret) {
        return html`<${SecretCard} approval=${approval} />`;
    }

    if (approval.form) {
        return html`<${AskCard} approval=${approval} />`;
    }

    const [busy, setBusy] = useState(false);
    const [remember, setRemember] = useState(false);
    const payment = approval.id.startsWith("noid:every:") && approval.tool === "browser";
    const rememberOpt = approval.hostLaunch ? approval.hostRemember : undefined;

    useEffect(() => {
        setRemember(false);
    }, [approval.id]);

    // The server cut a call too long to hold (the middle of it is not here): it can only be denied (app.ts cannotAllow).
    const cut = /(?:\n|\\n)… \d+ characters not shown …(?:\n|\\n)/.test(approval.subject);

    const answer = (allow) => {
        setBusy(true);
        attempt(async () => {
            const values = allow && remember && rememberOpt ? { remember: true } : undefined;

            await actions.approve(approval.id, allow, false, values);
            await onDone?.();
        }).finally(() => setBusy(false));
    };

    // With approvals that need someone else, a guest cannot allow a call their own message led to (the server checks too).
    const ownCall = !(ownerOverride ?? mayAllow(approval));

    const pending =
        !cut && evalApproval({ approval, attribution, busy, answer, ownCall, ownerOverride });

    return (
        pending ||
        html`<div class="approval" data-part="approval">
        ${attribution}
        <div class="approval-head">
            <span class="approval-shield" aria-hidden="true"><${Icon} name="shield" size=${16} /></span>
            <div class="approval-title">
                <span class="approval-ask"
                    >${approval.hostLaunch ? "Antigravity · Host" : payment ? "Confirm payment" : `Lancet Guard asks before this ${approval.tool} call`}</span
                >
                <span class="approval-reason">${approval.reason}</span>
            </div>
        </div>
        <${ApprovalSubject} approval=${approval} cut=${cut} />
        ${
            !(ownerOverride ?? canSteer())
                ? html`<div class="muted small">Waiting for someone who can steer to answer.</div>`
                : html`${
                      ownCall &&
                      html`<div class="muted small">
                          Someone else has to allow this: it came from your message. You can deny it.
                      </div>`
                  }
                ${
                    cut &&
                    html`<div class="muted small">
                        Part of this call is not shown: it can only be denied. Ask for it in smaller parts.
                    </div>`
                }
                ${
                    !ownCall &&
                    !cut &&
                    rememberOpt &&
                    html`<${RememberApproval} option=${rememberOpt} ...${{ remember, setRemember, busy }} />`
                }
                <div class="approval-actions">
                    <button class="button deny" disabled=${busy} onClick=${() => answer(false)}>
                        Deny
                    </button>
                    ${
                        !ownCall &&
                        !cut &&
                        html`<button
                            class="button primary"
                            disabled=${busy}
                            onClick=${() => answer(true)}
                        >
                            ${approval.hostLaunch ? "Run on Host" : "Allow"}
                        </button>`
                    }
                </div>`
        }
    </div>`
    );
}

// ─── Pi's words ───────────────────────────────────────────────────────────────────────

/** Under Pi's answers: the message time, reactions, and ways to talk about the answer with the people here. */
function AnswerActions({ entry }) {
    const conv = useConversation();
    const { me, users, server } = store.state;
    const view = conv.view;
    const [picking, setPicking] = useState(false);
    const reactions = view.reactions?.[entry.id] ?? {};
    const pinned = (view.pins ?? []).some((pin) => pin.entryId === entry.id);
    const text = replyText(entry);
    const names = (ids) =>
        ids
            .map((id) =>
                id === me?.id ? "you" : (users.find((user) => user.id === id)?.name ?? "someone"),
            )
            .join(", ");

    const react = (emoji) => {
        setPicking(false);
        attempt(() => conv.actions.react(entry.id, emoji));
    };

    const at = entry.at ? new Date(fromServer(entry.at)) : null;

    return html`<div class=${`answer-actions ${picking ? "picking" : ""}`} data-part="reply-actions">
        ${
            at &&
            html`<time class="muted" dateTime=${at.toISOString()} title=${at.toLocaleString()}>
                ${clock(entry.at)}
            </time>`
        }
        ${Object.entries(reactions).map(
            ([emoji, ids]) =>
                html`<button
                    class=${`reaction ${ids.includes(me?.id) ? "mine" : ""}`}
                    title=${`${emoji} ${names(ids)}`}
                    onClick=${() => react(emoji)}
                >
                    ${emoji} <span>${ids.length}</span>
                </button>`,
        )}
        <span class="reaction-host answer-tool">
            <button
                class="reaction add"
                aria-label="React"
                title="React"
                onClick=${() => setPicking(!picking)}
            >
                ☺+
            </button>
            ${
                picking &&
                html`<span class="reaction-picker">
                    ${(server?.reactions ?? []).map(
                        (emoji) => html`<button onClick=${() => react(emoji)}>${emoji}</button>`,
                    )}
                </span>`
            }
        </span>
        ${
            conv.main &&
            html`<button
                class="answer-tool"
                onClick=${() => discuss(entry.id, plainText(text).replace(/\s+/g, " ").slice(0, 280))}
            >
                Discuss
            </button>`
        }
        <button
            class="answer-tool"
            onClick=${() => attempt(() => conv.actions.pin({ entryId: entry.id }))}
        >
            ${pinned ? html`<${Icon} name="pin" size=${12} /> Pinned` : "Pin"}
        </button>
        <button
            class="answer-tool"
            onClick=${() =>
                copyText(text).then(
                    () => notify("info", "Copied."),
                    () => notify("error", "Could not copy."),
                )}
        >
            Copy
        </button>
        ${
            conv.main &&
            html`<button
                class="answer-tool"
                title="Fork, retry"
                onClick=${() => openSheet({ type: "message", entryId: entry.id })}
            >
                More
            </button>`
        }
        <${SpeechButton}
            target=${{ sessionId: view.conversation.id, entryId: entry.id }}
            text=${text}
            title=${sessionBot(view.conversation)?.name}
        />
    </div>`;
}

const CONTEXT_ERROR =
    /context|token limit|too long|maximum context|max_tokens|prompt is too long|exceeds.*limit/i;
const AUTH_ERROR =
    /auth|api[_ ]?key|unauthoriz|forbidden|\b401\b|\b403\b|sign[- ]?in|credential|invalid.*key/i;

/** Retry only a failed answer to one complete, text-only input written by this person. */
function retryTextFor(failedEntry, view) {
    const { me } = store.state;
    let input;

    for (let index = view.order.indexOf(failedEntry.id) - 1; index >= 0; index--) {
        const entry = view.entries.get(view.order[index]);

        if (!entry) {
            return null;
        }

        if (entry.kind === "assistant" && entry.stopReason !== "toolUse") {
            break;
        }

        if (entry.kind === "reset" || entry.kind === "compaction" || entry.kind === "fromPi") {
            break;
        }

        if (entry.kind === "user") {
            if (input) {
                return null;
            }

            input = entry;
        }
    }

    return ownRetryText(input, view.authors, me?.id);
}

function ownRetryText(input, authors, userId) {
    if (!input || !userId || authors?.[input.id] !== userId) {
        return null;
    }

    // The projected attachment list does not contain the original inline file content or send options.
    const [text, attachments] = splitAttachments(input.text);

    if (
        input.images ||
        input.files?.length ||
        attachments !== undefined ||
        text.trim() === "" ||
        /^(?:\[scheduled\]|\[via )/.test(text)
    ) {
        return null;
    }

    return text;
}

/**
 * What to do next under the newest turn when it failed (`error`, with what it said) or was stopped: send the message
 * again, go on, pick another model, compact, or sign in again. Nothing while Pi works or for who may not send now.
 */
function TurnRecovery({ kind, errorText = "", retryId, retryText = null }) {
    const conv = useConversation();
    const { me } = store.state;
    const view = conv.view;
    const [working, setWorking] = useState(false);
    const blocked = collab() && view.turns?.on && view.turns.driver !== me?.id;

    if (!me || !canSteer() || view.live.busy || blocked) {
        return null;
    }

    const run = async (action) => {
        setWorking(true);
        await attempt(action);
        setWorking(false);
    };

    const button = (label, onClick) =>
        html`<button class="answer-tool" disabled=${working} onClick=${onClick}>${label}</button>`;

    if (kind === "stopped") {
        return html`<div class="turn-recovery" data-part="turn-recovery">
            ${button("Continue", () => run(() => conv.actions.submit("Continue", [])))}
        </div>`;
    }

    return html`<div class="turn-recovery" data-part="turn-recovery">
        ${
            retryText !== null &&
            button("Retry", () =>
                run(() =>
                    // A second click after a lost response retrieves the receipt for this same failed answer.
                    conv.actions.submit(retryText, [], undefined, false, `retry-${retryId}`),
                ),
            )
        }
        ${conv.main && button("Switch model", () => openSheet({ type: "model" }))}
        ${CONTEXT_ERROR.test(errorText) && button("Compact", () => run(() => conv.actions.compact()))}
        ${AUTH_ERROR.test(errorText) && button("Providers", () => openSheet({ type: "providers" }))}
    </div>`;
}

function RunFailureLine({ failure }) {
    return html`<div class="error-box run-failure" data-part="run-failure" role="alert">
        Run failed: ${failure}
    </div>
    <${TurnRecovery} kind="error" errorText=${failure} />`;
}

/**
 * How one of Pi's answers ended, under its last words: a failed request, a stop, a cut at the output limit (the words
 * end mid-way), or the answer's actions. The newest turn's failure or stop offers what to do next (`latest`).
 */
function AnswerEnd({ entry, latest, retryText }) {
    // A final answer (not a step between tool calls) with something to say gets reactions and the discuss row.
    const answer = collab() && entry.stopReason !== "toolUse" && entry.blocks.some(says);
    const error = entry.error ?? "The model request failed.";

    return html`${entry.stopReason === "error" && html`<div class="error-box">${error}</div>`}
    ${
        entry.stopReason === "error" &&
        latest &&
        html`<${TurnRecovery}
        kind="error" errorText=${error} retryId=${entry.id} retryText=${retryText}
    />`
    }
    ${entry.stopReason === "aborted" && html`<div class="muted small">Stopped.</div>`}
    ${entry.stopReason === "aborted" && latest && html`<${TurnRecovery} kind="stopped" />`}
    ${entry.stopReason === "length" && html`<div class="muted small">Cut off at the model's output limit.</div>`}
    ${answer && html`<${AnswerActions} entry=${entry} />`}`;
}

/** A run of Pi's words: plain prose, and how the answer ended when they are its last. */
function Reply({ item, conversationId, latest, retryText }) {
    const [fresh] = useState(() => settled.has(conversationId));
    const { entry, blocks } = item;

    return html`<div
        class=${`reply ${fresh ? "enter" : ""}`}
        data-part="reply"
        id=${item.anchor ? `entry-${entry.id}` : undefined}
    >
        ${blocks.map(({ block, growing }, index) => {
            // The block still growing changes on every update: caching each version would only push out finished ones.
            return html`<${Markdown}
                key=${index}
                text=${block.text}
                conversationId=${conversationId}
                class=${growing ? "streaming" : ""}
                cache=${!growing}
            />`;
        })}
        ${item.end && html`<${AnswerEnd} entry=${entry} latest=${latest} retryText=${retryText} />`}
    </div>`;
}

const coldResumeLabel = html`<span>Context refreshed after inactivity · Recent messages kept</span>`;

export function ColdResumeDivider({ show }) {
    return show && html`<div class="divider">${coldResumeLabel}</div>`;
}

function Divider({ entry }) {
    const [open, setOpen] = useState(false);
    const conv = useConversation();

    if (entry.kind === "coldResume") {
        return html`<${ColdResumeDivider} show=${conv.view.order[0] !== entry.id} />`;
    }

    // A session continued from Pi in the terminal: what is above is Pi's, from that session's file.
    if (entry.kind === "fromPi") {
        return html`<div class="divider">
            <span>Continued from Pi in the terminal</span>
            <div class="muted small mono">${entry.file}</div>
        </div>`;
    }

    if (entry.kind === "reset") {
        return html`<div class="divider">
            <span>New context</span>
            ${entry.text && html`<div class="divider-body"><${Markdown} text=${entry.text} /></div>`}
        </div>`;
    }

    return html`<div class="divider">
        <button class="link" aria-expanded=${open} onClick=${() => setOpen(!open)}>
            Context compacted ${open ? "▾" : "▸"}
        </button>
        ${open && html`<div class="divider-body"><${Summary} entry=${entry} /></div>`}
    </div>`;
}

const hasContextHistory = (entry) => ["compaction", "reset", "coldResume"].includes(entry?.kind);

function History({ first, results, keepPlace, conversationId }) {
    const conv = useConversation();
    const history = conv.ui.history;

    if (history === null) {
        return html`<div class="divider">
            ${first.kind === "coldResume" && html`${coldResumeLabel}${" "}`}
            <button
                class="link"
                onClick=${() =>
                    attempt(async () => {
                        const earlier = await conv.actions.history(first.before ?? first.id);

                        // A response belongs to the conversation and context that asked for it, not the one now open.
                        if (conv.id !== conversationId || conv.view.order[0] !== first.id) {
                            return;
                        }

                        keepPlace();
                        conv.set({ history: earlier });
                    })}
            >
                Show earlier messages
            </button>
        </div>`;
    }

    return html`<div class="history">
        <${Items}
            items=${itemsOf(
                history.filter((entry) => isRow(entry) && !conv.view.entries.has(entry.id)),
                null,
                { prefix: "h", talk: collab() },
            )}
            results=${results}
            slots=${NO_SLOTS}
            approvals=${NO_APPROVALS}
            busy=${false}
            past=${true}
            conversationId=${conversationId}
        />
        <${ColdResumeDivider} show=${first.kind === "coldResume"} />
    </div>`;
}

/** How a command someone ran ended, when that is worth saying. */
const SHELL_ENDS = {
    timeout: "timed out",
    failed: "could not run",
    interrupted: "cut off by a restart",
    stopped: "stopped",
};

/** How many of a command's last lines show before "Show all". */
const SHELL_LINES = 12;

/**
 * What a command printed, as a card: a `!` command's, or an extension command's card. A long output shows its last lines
 * until opened, and one the server cut short loads in full on a tap.
 */
function OutputCard({ entry, command, meta, failed = false, longCommand = false, copy = false }) {
    const conv = useConversation();
    const [open, setOpen] = useState(false);
    const [full, setFull] = useState(null);
    const output = (full ?? entry.output).replace(/\s+$/, "");
    const lines = output.split("\n");
    const long = lines.length > SHELL_LINES;
    const whole = async () =>
        full ?? (entry.truncated ? (await conv.actions.fullEntry(entry.id)).output : entry.output);

    return html`<div class="shell-row" id=${`entry-${entry.id}`}>
        <div class=${`shell-card ${failed ? "failed" : ""} ${open ? "open" : ""}`}>
            <div class="shell-head">
                <span class="mono shell-command">${command}</span>
                <span class="muted small">${meta}</span>
            </div>
            ${
                output !== "" &&
                html`<pre class="output">
                    ${long && !open ? `…\n${lines.slice(-SHELL_LINES).join("\n")}` : output}
                </pre>`
            }
            ${
                (long || longCommand) &&
                html`<button class="link small" onClick=${() => setOpen(!open)}>
                    ${open ? "Show less" : long ? `Show all ${lines.length} lines` : "Show all"}
                </button>`
            }
            ${
                entry.truncated &&
                full === null &&
                html`<button
                    class="link small"
                    onClick=${() =>
                        attempt(async () => {
                            setFull(await whole());
                            setOpen(true);
                        })}
                >
                    Load everything
                </button>`
            }
            ${
                copy &&
                html`<button
                    class="link small"
                    onClick=${() =>
                        attempt(async () => {
                            const text = await whole();

                            setFull(text);
                            await copyText(text);
                            notify("info", "Copied the output.");
                        })}
                >
                    Copy output
                </button>`
            }
        </div>
    </div>`;
}

/** An extension command's card: text for the people here, never in Pi's context. */
function CommandEntry({ entry }) {
    return html`<${OutputCard}
        entry=${entry}
        command=${`/${entry.command}`}
        meta=${`${entry.name} · not shown to Pi${entry.clipped ? " · only the end is kept" : ""}`}
        copy=${true}
    />`;
}

/** A command someone ran with `!` (or `!!`, which Pi does not see): what it printed, and how it ended. */
function ShellEntry({ entry }) {
    // A long command (a paste in it, say) shows its first lines until opened.
    const longCommand = entry.command.split("\n").length > 3 || entry.command.length > 240;
    const end =
        entry.status === "done"
            ? entry.code === 0
                ? ""
                : `exit ${entry.code}`
            : SHELL_ENDS[entry.status];

    return html`<${OutputCard}
        entry=${entry}
        command=${`$ ${entry.command}`}
        meta=${`${entry.name}${end ? ` · ${end}` : ""}${entry.context ? "" : " · not shown to Pi"}`}
        failed=${Boolean(end)}
        longCommand=${longCommand}
    />`;
}

/** A note in this thread: some notes are for people only. */
function NoteEntry({ entry }) {
    if (entry.output !== undefined) {
        const byline = [entry.name, entry.text].filter(Boolean).join(" · ");

        return html`<div class="reply script-reply" data-part="reply" id=${`entry-${entry.id}`}>
            <div class="script-byline muted small" title=${byline}>${byline}</div>
            <${Markdown} text=${entry.output} />
        </div>`;
    }

    return html`<div class=${entry.gateNotice ? "note-line gate-note" : "note-line"} id=${`entry-${entry.id}`}>
        ${entry.name} ${entry.text}${entry.gateNotice ? "" : "."} ${!entry.displayOnly && html`<span class="muted">Pi was told.</span>`}
    </div>`;
}

/** How long a `!` command's row may wait for its entry: past the server's limit for a command, something went wrong. */
const PENDING_MS = 11 * 60_000;

/** How long a scroller may glide on after a finger lets go of it, at most. */
const GLIDE_MS = 3000;

/** A touch screen, where scrollers glide on after a flick and their scroll bars take no room. */
const COARSE = matchMedia("(pointer: coarse)");

/**
 * Straight to the bottom of `element`. On an iPhone a scroller can still be gliding from a flick when the way to the
 * bottom is tapped, and WebKit keeps the glide's place over one set from script: the screen goes blank, and the next
 * touch carries on from where it was. Not scrolling for two frames ends the glide, so the jump holds. (Elsewhere a
 * scroll bar that went for a moment would shift the page.)
 */
function toBottom(element) {
    element.scrollTop = element.scrollHeight;

    if (!COARSE.matches) {
        return;
    }

    element.style.overflowY = "hidden";
    requestAnimationFrame(() =>
        requestAnimationFrame(() => {
            element.style.overflowY = "";
            element.scrollTop = element.scrollHeight;
        }),
    );
}

/** `!` commands this tab started that have no entry yet: still running, or waiting for Pi to finish its turn. */
function PendingShells({ conversationId, rows }) {
    const conv = useConversation();
    const pending = store.state.pendingShells.filter(
        (each) =>
            each.conversationId === conversationId &&
            Date.now() - each.at < PENDING_MS &&
            !rows.some((row) => row.kind === "shell" && row.taskId === each.taskId),
    );

    return pending.map(
        (each) => html`<div class="shell-row pending" key=${each.taskId}>
            <div class="shell-card">
                <div class="shell-head">
                    <span class="mono shell-command">$ ${each.command}</span>
                    <span class="muted small"><${Spinner} /> running</span>
                    <button
                        class="link small"
                        onClick=${() => attempt(() => conv.actions.stopShell(each.taskId))}
                    >
                        Stop
                    </button>
                </div>
            </div>
        </div>`,
    );
}

function EntryView({ entry }) {
    const { view } = useConversation();
    const { users } = store.state;

    if (entry.kind === "shell") {
        return html`<${ShellEntry} entry=${entry} />`;
    }

    if (entry.kind === "command") {
        return html`<${CommandEntry} entry=${entry} />`;
    }

    if (entry.kind === "note") {
        return renderNote(entry);
    }

    if (entry.kind === "generatedImage") {
        return html`<figure class="generated-image" id=${`entry-${entry.id}`}>
            <${Thumb} src=${entryImageUrl(entry.id, 0, view.conversation.id)} alt="Generated image" />
            <figcaption class="mono muted small">${entry.file}</figcaption>
        </figure>`;
    }

    if (entry.kind === "user") {
        return html`<${UserEntry} entry=${entry} view=${view} users=${users} />`;
    }

    if (
        entry.kind === "compaction" ||
        entry.kind === "reset" ||
        entry.kind === "fromPi" ||
        entry.kind === "coldResume"
    ) {
        return html`<${Divider} entry=${entry} />`;
    }

    return null;
}

const NO_SLOTS = new Map();

const NO_APPROVALS = [];

/** The subagents as their rows and lines show them: who, where, and how they stand. */
const agentsKey = (view) =>
    (view.subagents ?? [])
        .map(
            (agent) =>
                `${agent.name}:${agent.conversationId}:${stateOf(agent)}:${agent.askedAt ?? ""}:${agent.answeredAt ?? ""}`,
        )
        .join();

/**
 * Everything a row shows besides its entry, as values that compare with Object.is. Each update from the server builds
 * new objects for the whole view, so this picks out the parts one row uses: a row whose parts did not change skips
 * rendering, and a long thread stays cheap while Pi streams into its newest message.
 */
function rowDeps(entry, view) {
    const { users, me, server } = store.state;
    const deps = [
        entry,
        users,
        me,
        server,
        view.conversation?.id,
        view.conversation?.kind,
        markdownRevision(),
    ];

    if (entry.kind === "user") {
        deps.push(view.authors?.[entry.id]);

        if (entry.text.startsWith("[subagent ")) {
            deps.push(agentsKey(view));
        }

        // An Antigravity run's end message opens its report once the antigravity module has loaded (`agy-links.js`).
        if (entry.text.startsWith("[background] ")) {
            deps.push(agyViewer());
        }

        // Bot mail shows its sender's face, which changes when the bot is edited.
        const bot = /^\[via bot ([^\]]+)\]/.exec(entry.text)?.[1];

        if (bot !== undefined) {
            // By value: the session list, and each bot in it, is new with every update.
            const face = store.state.sessions.find((session) => session.bot?.name === bot)?.bot;

            deps.push(face && faceKey(face));
        }
    }

    return deps;
}

/** What a tool call's line shows besides the call: its result, its live slot, who decided on it, what it made. */
function callDeps(block, results, slots, approvals, view) {
    const slot = slots.get(block.id);
    const result = stepResult(results, block);
    const decision = decisionOf(view.decisions, block, result);
    const deps = [
        result,
        slot === undefined ? "" : JSON.stringify(slot),
        decision === undefined ? "" : JSON.stringify(decision),
        // How extensions describe their tools' calls (`nadi.toolCall`).
        describersRevision(),
    ];

    if (slot?.taskId !== undefined) {
        deps.push(approvals.find((each) => each.taskId === slot.taskId)?.id);
    }

    if (block.name === "artifact" || block.name === "codemode") {
        deps.push(
            (view.artifacts ?? [])
                .map(
                    (each) =>
                        `${each.id}:${each.type}:${each.title}:${each.versions?.at(-1)?.version ?? ""}`,
                )
                .join(),
        );
    }

    if (block.name === "subagent") {
        deps.push(agentsKey(view));
    }

    // Whether the browser is there to watch (`browserAvailable`), and open already.
    if (block.name === "browser") {
        deps.push(store.state.browserOpen, store.state.server);
    }

    // The link to an Antigravity run's viewer shows once the antigravity module has loaded.
    if (block.name === "antigravity") {
        deps.push(agyViewer());
    }

    return deps;
}

/**
 * What a run of Pi's words shows besides its text: the answer's reactions and pin, who is looking, and, on the newest
 * (`latest`), whether what to do next shows: not while Pi works, nor while someone else drives.
 */
function replyDeps(item, latest, busy, retryText, view) {
    const { users, me, server } = store.state;
    const { entry } = item;
    const reactions = view.reactions?.[entry.id];

    return [
        entry,
        item.blocks.length,
        item.end,
        item.anchor,
        latest,
        latest && busy,
        latest && view.turns?.on,
        latest && view.turns?.driver,
        retryText,
        users,
        me,
        server,
        view.conversation?.id,
        reactions === undefined ? "" : JSON.stringify(reactions),
        (view.pins ?? []).some((pin) => pin.entryId === entry.id),
        markdownRevision(),
    ];
}

/** One item of the transcript, rendered again only when its `deps` change. Its cards keep their open state. */
class Memo extends Component {
    shouldComponentUpdate(next) {
        const before = this.props.deps;
        const after = next.deps;

        return (
            before.length !== after.length ||
            before.some((value, index) => !Object.is(value, after[index]))
        );
    }

    render({ children }) {
        return children;
    }
}

/** The answer being written, as an entry: the same object for as long as its blocks stay the same. */
const partials = new WeakMap();

function partialEntry(blocks) {
    if (blocks.length === 0) {
        return null;
    }

    if (!partials.has(blocks)) {
        partials.set(blocks, { kind: "assistant", blocks });
    }

    return partials.get(blocks);
}

function replyItem(item, conversationId, latest, busy, view) {
    const retryText =
        latest && item.entry.stopReason === "error" ? retryTextFor(item.entry, view) : null;

    return html`<${Memo} key=${item.key} deps=${replyDeps(item, latest, busy, retryText, view)}>
        <${Reply} item=${item} conversationId=${conversationId} latest=${latest} retryText=${retryText} />
    <//>`;
}

/**
 * The transcript's items, each rendered again only when what it shows changed. A group is live while one of its calls
 * works or waits, or while it is the last thing in a run; groups after the last person's message are the newest turn.
 */
function Items({ items, results, slots, approvals, busy, past = false, conversationId }) {
    const conv = useConversation();
    const newestIndex = past ? -1 : items.length - 1;
    const lastMessage = items.findLastIndex(
        (item) => item.type === "row" && item.entry.kind === "user",
    );

    return items.flatMap((item, index) => {
        if (item.type === "row") {
            return html`<${Memo} key=${item.key} deps=${rowDeps(item.entry, conv.view)}>
                <${EntryView} entry=${item.entry} />
            <//>`;
        }

        // An answer with nothing to show (blank words): only where a jump to it lands.
        if (item.type === "mark") {
            return html`<span
                key=${item.key}
                class="entry-anchor entry-mark"
                id=${`entry-${item.entry.id}`}
            ></span>`;
        }

        if (item.type === "reply") {
            return replyItem(item, conversationId, index === newestIndex, busy, conv.view);
        }

        const live =
            !past &&
            (item.steps.some((step) =>
                stepLive(step, results, slots, approvals, busy, conv.view),
            ) ||
                (busy && index === newestIndex));
        const newest = !past && index > lastMessage;
        // When what came before it was stored: a group still streaming began about then, also before a reload.
        const after = items[index - 1]?.entry?.at;
        const deps = [
            item.steps.length,
            item.before.length,
            item.before[0]?.block,
            item.before.at(-1)?.block,
            item.anchors.join(),
            live,
            newest,
            busy,
            conversationId,
            after,
            prefs().showThinking === true,
        ];

        // The calls before the rows shown count in the group's line: their results, for its time.
        for (const step of item.before) {
            if (step.block.type === "toolCall") {
                deps.push(results.get(step.block.id));
            }
        }

        for (const step of item.steps) {
            deps.push(step.block, step.entry, step.streaming, step.canRun);

            if (step.block.type === "toolCall") {
                deps.push(...callDeps(step.block, results, slots, approvals, conv.view));
            }
        }

        const group = html`<${Memo} key=${item.key} deps=${deps}>
            <${ActivityGroup}
                item=${item}
                live=${live}
                newest=${newest}
                after=${after}
                busy=${busy}
                results=${results}
                slots=${slots}
                approvals=${approvals}
                conversationId=${conversationId}
            />
        <//>`;
        const lastCall = item.steps.findLast((step) => step.block.type === "toolCall");
        const receipts = stepReceipts(item.steps, results, conv.view, conversationId);

        // Stopped in a call, no answer follows to say so: the run ends here, as a stopped answer does.
        if (
            busy ||
            index !== newestIndex ||
            !STOPPED.test(results.get(lastCall?.block.id)?.text ?? "")
        ) {
            return receipts.length === 0 ? group : [group, ...receipts];
        }

        return [
            group,
            ...receipts,
            html`<div key=${`${item.key}:stopped`} class="reply" data-part="reply">
                <div class="muted small">Stopped.</div>
                <${TurnRecovery} kind="stopped" />
            </div>`,
        ];
    });
}

/** What shows under a group of calls, outside its fold: hand-off receipts, eval runs, and extensions' tool cards. */
function stepReceipts(steps, results, view, conversationId) {
    return (
        steps
            .flatMap(({ block }) =>
                block.type === "toolCall" ? startedTasks(block, results.get(block.id)?.text) : [],
            )
            .flatMap((id) => (view.delegations ?? []).filter((row) => row.id === id))
            // A 1:1 hand-off always goes to a bot: its receipt says so (`Bot · Host`), as a Group's does.
            .map(
                (task) =>
                    html`<${TaskReceipt} key=${task.id} task=${{ ...task, kind: task.kind ?? "bot" }} />`,
            )
            .concat(
                evalReceipts(steps, results),
                toolCards(steps, results, conversationId, stepResult),
            )
    );
}

/** When the runs this tab saw started, per conversation: the newest message then, and the time. */
const runsSeen = new Map();

/**
 * When the running work started: when the newest message was sent, if this run is its answer; otherwise when this tab
 * first saw it run (a retry, or a run this tab opened in the middle of). A steer joins the run on the clock; a message
 * queued for after a run starts the clock again, once that run gave its answer.
 */
function runStart(conversationId, entries, busy) {
    if (!busy) {
        runsSeen.delete(conversationId);

        return undefined;
    }

    const at = entries.findLastIndex((entry) => entry.kind === "user");
    const newest = entries[at];
    const finished = (from, to) =>
        entries
            .slice(from, to)
            .some((entry) => entry.kind === "assistant" && entry.stopReason !== "toolUse");

    const begin = () => {
        // Pi answered it already (stopped, failed, or done): this run is not that message's.
        const sent =
            newest?.at === undefined || finished(at + 1)
                ? undefined
                : Math.min(Date.now(), fromServer(newest.at));

        return { message: newest?.id, at: sent ?? Date.now() };
    };

    let seen = runsSeen.get(conversationId);

    if (seen === undefined) {
        seen = begin();
    } else if (seen.message !== newest?.id) {
        const before = entries.findIndex((entry) => entry.id === seen.message);

        seen = finished(before + 1, at) ? begin() : { ...seen, message: newest?.id };
    }

    keep(runsSeen, conversationId, seen);

    return seen.at;
}

/** Whether this person can answer one of the approvals waiting: one who can steer, and for a call not of their own asking where that needs someone else. */
function canAnswer(approvals) {
    return approvals.some(mayAllow);
}

/**
 * The sessions whose live thinking is folded, in this tab. With Show thinking on, the thought shows until folded, and a
 * fold holds from one run to the next, and over a reload.
 */
const THINKING_FOLDED_KEY = "nadi.thinkingFolded";
const thinkingFolded = new Set(
    (() => {
        try {
            return JSON.parse(readBrowserPreference(sessionStorage, THINKING_FOLDED_KEY) ?? "[]");
        } catch {
            return [];
        }
    })(),
);

/**
 * The active response is authoritative, even before it shares any thinking: never pass an old thought off as the new
 * one. While tools work, use only the latest response in this turn, even if it shared no thinking. Keys follow
 * responses and block positions, not text prefixes: two thoughts may start with the same words.
 */
function newestThought(generation, entries) {
    if (generation !== undefined) {
        const blocks = generation.message?.blocks ?? [];
        const index = blocks.findLastIndex((block) => block.type === "thinking");

        if (index === -1) {
            return null;
        }

        const previous = entries.findLast((entry) => entry.kind === "assistant")?.id;

        return {
            block: blocks[index],
            key: `live:${previous}:${generation.attempt}:${index}`,
            handoff: `${previous}:${index}`,
            writing: true,
            streaming: index === blocks.length - 1,
        };
    }

    for (let index = entries.length - 1; index >= 0; index--) {
        const entry = entries[index];

        if (entry.kind === "user") {
            break;
        }

        if (entry.kind !== "assistant") {
            continue;
        }

        const at = entry.blocks.findLastIndex((block) => block.type === "thinking");
        const previous = entries.findLast(
            (each, before) => before < index && each.kind === "assistant",
        )?.id;

        return at === -1
            ? null
            : {
                  block: entry.blocks[at],
                  key: `entry:${entry.id}:${at}`,
                  handoff: `${previous}:${at}`,
                  writing: false,
                  streaming: false,
              };
    }

    return null;
}

/**
 * A quiet reading area above the live line, separate from the timeline's Thought steps. Follow new words until the
 * reader scrolls up; follow again for a new thought, but not when the current response is saved for the tool phase.
 * Mounted only when open, and memoized away from the live timer: no selection, text diff, or layout work while hidden.
 */
function LiveThought({ generation, entries, id }) {
    const box = useRef(null);
    const follow = useRef(true);
    const previous = useRef(null);
    const thought = newestThought(generation, entries);
    const text = thought?.block.text ?? "";
    // A coalesced update can skip whole responses. Only the same response/block keeps the reader's scroll.
    const handedOff =
        previous.current?.writing === true &&
        thought?.writing === false &&
        previous.current.handoff === thought.handoff;

    if (thought?.key !== previous.current?.key && !handedOff) {
        follow.current = true;
    }

    previous.current = thought;

    useLayoutEffect(() => {
        if (follow.current) {
            box.current.scrollTop = box.current.scrollHeight;
        }
    }, [text, thought?.key]);

    const onScroll = () => {
        const element = box.current;

        follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 8;
    };

    const empty = text === "";
    const streaming = thought?.streaming && !empty;
    const label = empty ? "Thinking" : thought.writing ? "Current thought" : "Latest thought";
    const shown = !empty
        ? text
        : thought?.block.redacted
          ? "The model has hidden its thinking."
          : generation !== undefined && generation.message === undefined
            ? "Waiting for thinking text…"
            : "No thinking text shared for this response.";

    return html`<section class="live-thought" id=${id} aria-label="Pi's thinking">
        <div class="live-thought-label">${label}</div>
        <div
            class=${`live-thought-text ${empty ? "is-empty" : ""} ${streaming ? "streaming" : ""}`}
            ref=${box}
            onScroll=${onScroll}
            tabindex="0"
            role="region"
            aria-label=${label}
        >${shown}</div>
    </section>`;
}

/**
 * The end of the live turn, in one line: what Pi does (thinks, works, waits for an approval, retries a failed request,
 * compacts its context), for how long, and how to stop it. Screen readers hear what it does when that changes, not the
 * seconds counting. With Appearance → Show thinking on, Pi's newest thought shows above the line, and a chevron before
 * the line's dot folds it; folded, nothing of the thought is drawn or looked for.
 */
function LiveLine({ live, approvals, start, entries, conversationId }) {
    const [, tick] = useState(0);
    const line = useRef(null);
    /** Where the line was on screen as the thought above it opened or closed, to keep it there. */
    const was = useRef(null);

    useEffect(() => {
        const timer = setInterval(() => tick((n) => n + 1), 1000);

        return () => clearInterval(timer);
    }, []);

    const thinking = prefs().showThinking === true;
    const open = thinking && !thinkingFolded.has(conversationId);

    // Only as the thought opens or closes: not on the line's every tick.
    useLayoutEffect(() => {
        if (was.current === null) {
            return;
        }

        line.current.closest(".scroller").scrollTop +=
            line.current.getBoundingClientRect().top - was.current;
        was.current = null;
    }, [open]);

    const fold = () => {
        was.current = line.current.getBoundingClientRect().top;

        if (open) {
            thinkingFolded.add(conversationId);
        } else {
            thinkingFolded.delete(conversationId);
        }

        try {
            sessionStorage.setItem(THINKING_FOLDED_KEY, JSON.stringify([...thinkingFolded]));
        } catch {
            // Storage is full or off: the fold still holds in this page.
        }

        tick((n) => n + 1);
    };

    const partial = live.generation?.message?.blocks ?? [];
    const retry = live.generation?.retry;
    const working = (live.tools ?? []).some((slot) => slot.status !== "done");
    const waiting = approvals.length > 0;
    const seconds = retry ? Math.ceil((fromServer(retry.at) - Date.now()) / 1000) : 0;
    let state;

    if (waiting) {
        // Pi's questions (`ask`) wait for an answer, not an approval.
        const asks = approvals.every((approval) => approval.form || approval.secret);

        state = canAnswer(approvals)
            ? asks
                ? "Waiting for your answer"
                : "Waiting for your approval"
            : asks
              ? "Waiting for an answer"
              : "Waiting for approval";
    } else if (retry) {
        state = "Retrying";
    } else if ((live.compactions ?? []).length > 0) {
        state = "Compacting context";
    } else if (working || (partial.length > 0 && partial.at(-1).type !== "thinking")) {
        state = "Working";
    } else {
        state = "Thinking";
    }

    const thoughtId = `live-thought-${conversationId}`;

    return html`${
        open &&
        html`<${Memo} deps=${[live.generation, entries, conversationId]}>
            <${LiveThought} generation=${live.generation} entries=${entries} id=${thoughtId} />
        <//>`
    }
        <div class=${`live-line ${waiting ? "waiting" : ""}`} data-part="live-line" ref=${line}>
        ${
            thinking &&
            html`<button
                class=${`live-fold ${open ? "open" : ""}`}
                aria-expanded=${open}
                aria-controls=${thoughtId}
                aria-label=${open ? "Hide Pi's thinking" : "Show Pi's thinking"}
                title=${open ? "Hide Pi's thinking" : "Show Pi's thinking"}
                onClick=${fold}
            ><${Icon} name="chevron" size=${14} class="chev" /></button>`
        }
        <span class="live-dot" data-part="live-mark" aria-hidden="true"></span>
        <span class="live-state" role="status">
            ${state}${retry && !waiting && seconds > 0 && html`<span aria-hidden="true"> in ${seconds}s</span>`}
        </span>
        ${start !== undefined && html`<span class="live-time" aria-hidden="true">${duration(Date.now() - start)}</span>`}
        ${
            retry &&
            !waiting &&
            html`<span
                class="live-why"
                title=${`Attempt ${live.generation.attempt + 1}, after: ${retry.error}`}
            >
                ${retry.error}
            </span>`
        }
        ${
            live.busy &&
            canSteer() &&
            !COARSE.matches &&
            html`<span class="live-esc" title="Press Esc twice">Esc stops</span>`
        }
    </div>`;
}

/**
 * Which rows to render: from the row `store.state.transcriptFrom` names down. Older rows wait behind "Show earlier
 * messages", so opening a long session and streaming into it stay fast on a phone. Without that row (none chosen yet,
 * or gone after a compaction), the newest `TRANSCRIPT_ROWS`.
 */
function windowStart(rows, from) {
    const index = from === null ? -1 : rows.findIndex((row) => row.id === from);

    return index === -1 ? Math.max(0, rows.length - TRANSCRIPT_ROWS) : index;
}

const JUMP_START_PX = 12;
const JUMP_SPAN_PX = 100;

/** Mirrors scroll distance off the bottom into `--jump-p` (0..1) on Jump and Scratch only so scrolling skips transcript restyle. */
function syncJumpProgress(element, forceZero = false) {
    const host = element?.parentElement;

    if (!host) {
        return 0;
    }

    const dist = forceZero
        ? 0
        : Math.max(0, element.scrollHeight - element.scrollTop - element.clientHeight);
    const p = dist <= JUMP_START_PX ? 0 : Math.min(1, (dist - JUMP_START_PX) / JUMP_SPAN_PX);
    const next = p.toFixed(3);
    const setAttr = (name, on) => host.hasAttribute(name) !== on && host.toggleAttribute(name, on);

    for (const target of host.querySelectorAll(
        ":scope > .jump-anchor > .jump, :scope > .scratch-anchor",
    )) {
        if (target.style.getPropertyValue("--jump-p") !== next) {
            target.style.setProperty("--jump-p", next);
        }
    }

    setAttr("data-jump-up", p > 0);
    setAttr("data-jump-ready", p >= 0.2);

    return dist;
}

function JumpAnchor({ onJump }) {
    return html`<div class="jump-anchor">
        <button type="button" class="jump" aria-label="To the bottom" title="To the bottom" onClick=${onJump}>
            <${Icon} name="down" />
        </button>
    </div>`;
}

function usePaneRoom(scroller, stick) {
    // The room the pane gives, for what may run wider than the column (a reply's code blocks and tables: style.css).
    useEffect(() => {
        const element = scroller.current;

        if (!element || typeof ResizeObserver !== "function") {
            return undefined;
        }

        const measure = new ResizeObserver(() => {
            element.style.setProperty("--pane-room", `${element.clientWidth}px`);

            if (!stick.current) {
                syncJumpProgress(element);
            }
        });

        measure.observe(element);

        return () => {
            measure.disconnect();
            syncJumpProgress(element, true);
        };
    }, [scroller.current]);
}

export function Transcript() {
    const conv = useConversation();
    const { view, missing, history, transcriptFrom } = conv.ui;
    const scroller = useRef(null);
    const { stick, keep } = useTranscriptScroll(scroller, conv.main);
    /** A jump to a message is under way: the reader has not scrolled or tapped since. */
    const jumping = useRef(false);
    const counted = useRef(0);

    // Keep the snapshot's rows stable across unrelated UI updates, including scrolling the thought reading area. Only
    // the entries this tab has, which are the newest: earlier ones load as "Show earlier messages" shows them.
    const unloaded = useMemo(() => loadedFrom(view), [view.order, view.entries]);
    const entries = useMemo(
        () => view.order.slice(unloaded).map((id) => view.entries.get(id)),
        [view.order, view.entries, unloaded],
    );
    const rows = entries.filter(isRow);
    const start = windowStart(rows, transcriptFrom);
    const [fetching, setFetching] = useState(false);

    usePaneRoom(scroller, stick);

    useLayoutEffect(() => {
        const element = scroller.current;

        if (!element) {
            return;
        }

        const grew = rows.length > counted.current;
        const newest = rows.at(-1);

        // A message of your own just sent: the reader goes down to it, from wherever they had scrolled to.
        if (
            grew &&
            counted.current > 0 &&
            newest?.kind === "user" &&
            view.authors?.[newest.id] === store.state.me?.id &&
            !stick.current
        ) {
            stick.current = true;
            keep.current = null;
            setShowJump(false);
            syncJumpProgress(element, true);
        }

        if (keep.current !== null) {
            element.scrollTop = element.scrollHeight - keep.current;
            keep.current = null;
        } else if (stick.current) {
            element.scrollTop = element.scrollHeight;
            syncJumpProgress(element, true);
        }

        counted.current = rows.length;

        if (rows.length === 0) {
            return;
        }

        // Fix the first row shown, so rows arriving below never push the ones being read off the top. While the reader
        // follows along at the bottom, drop the oldest once there are twice as many as a fresh open shows.
        if (rows[start].id !== transcriptFrom) {
            conv.set({ transcriptFrom: rows[start].id });
        } else if (grew && stick.current && rows.length - start > 2 * TRANSCRIPT_ROWS) {
            conv.set({ transcriptFrom: rows[rows.length - TRANSCRIPT_ROWS].id });
        }
    });

    // Once the rows a session opens with are on screen, rows that mount later are new and animate in.
    const conversationId = view.conversation?.id;
    const hasRows = rows.length > 0;

    useEffect(() => {
        settled.delete(conversationId);

        if (conversationId === undefined) {
            return;
        }

        const timer = setTimeout(() => settled.add(conversationId), hasRows ? 350 : 0);

        // A chat left and opened again shows its rows as they were, not rising in.
        return () => {
            clearTimeout(timer);
            settled.delete(conversationId);
        };
    }, [conversationId, hasRows]);

    // The conversation gets shorter or taller as what is above the message box changes (the queue, the subagents' list,
    // a message box that grows): stay at the bottom if we were there, before the change shows.
    useEffect(() => {
        const element = scroller.current;

        if (!element) {
            return;
        }

        // Not while a finger moves it, or it glides after one: where it goes is the person's, and on an iPhone a scroll
        // set from script mid-glide does not hold (see `toBottom`).
        let touching = false;
        // Never yet: the page's clock starts at 0 when it loads, so 0 would read as a finger let go just now.
        let released = -Infinity;
        let moved = -Infinity;

        const down = () => {
            touching = true;
        };

        const up = () => {
            touching = false;
            released = performance.now();
        };

        const scrolled = () => {
            moved = performance.now();
        };

        const gliding = () =>
            touching ||
            (performance.now() - released < GLIDE_MS && performance.now() - moved < 100);
        const observer = new ResizeObserver(() => {
            if (stick.current && !gliding()) {
                element.scrollTop = element.scrollHeight;
            }
        });

        element.addEventListener("touchstart", down, { passive: true });
        element.addEventListener("touchend", up, { passive: true });
        element.addEventListener("touchcancel", up, { passive: true });
        element.addEventListener("scroll", scrolled, { passive: true });
        observer.observe(element);

        return () => {
            observer.disconnect();
            element.removeEventListener("touchstart", down);
            element.removeEventListener("touchend", up);
            element.removeEventListener("touchcancel", up);
            element.removeEventListener("scroll", scrolled);
        };
    }, [view.conversation?.id]);

    // A jump to a message (`jumpToEntry`) leaves the bottom, until the reader scrolls or taps: its smooth scroll starts
    // near the bottom, where `onScroll` would follow along again, and the next update (earlier rows that load for it)
    // would take them back down.
    useReveal(null, () => {
        jumping.current = true;
        stick.current = false;
        keep.current = null;
    });
    useEffect(() => {
        const root = scroller.current;

        if (!root) {
            return undefined;
        }

        const back = () => (jumping.current = false);
        const takes = ["wheel", "touchstart", "pointerdown", "keydown"];

        for (const name of takes) {
            root.addEventListener(name, back, { capture: true, passive: true });
        }

        return () => {
            for (const name of takes) {
                root.removeEventListener(name, back, { capture: true });
            }
        };
    }, [conversationId]);

    // Images finish loading after the transcript renders and make it taller: stay at the bottom if we were there.
    useEffect(() => {
        const element = scroller.current;

        if (!element) {
            return;
        }

        const onLoad = (event) => {
            if (event.target?.tagName === "IMG" && stick.current) {
                element.scrollTop = element.scrollHeight;
            }
        };

        element.addEventListener("load", onLoad, true);

        return () => element.removeEventListener("load", onLoad, true);
    }, [view.conversation?.id]);

    // A `!` command whose entry arrived is no longer pending.
    const shells = rows.filter((row) => row.kind === "shell").length;

    useEffect(() => {
        const pending = store.state.pendingShells;
        const left = pending.filter(
            (each) =>
                Date.now() - each.at < PENDING_MS &&
                !rows.some((row) => row.kind === "shell" && row.taskId === each.taskId),
        );

        if (left.length !== pending.length) {
            store.set({ pendingShells: left });
        }
    }, [shells]);

    const onScroll = () => {
        const dist = syncJumpProgress(scroller.current);

        stick.current = dist <= JUMP_START_PX && !jumping.current;
    };

    if (missing) {
        return html`<main class="scroller">
            <div class="empty">
                <p>${missing}</p>
                <button class="button" onClick=${() => navigate(null)}>All sessions</button>
            </div>
        </main>`;
    }

    if (!view.conversation) {
        const { connection, sessions } = store.state;
        const title = sessions.find((session) => session.id === conv.id)?.title;
        const caption =
            connection === "connecting"
                ? "connecting"
                : connection === "open"
                  ? "loading session"
                  : "reconnecting";

        return html`<main class="scroller">
            <${Boot} inline caption=${caption} detail=${title ?? ""} />
        </main>`;
    }

    const keepPlace = () => {
        // Earlier rows arriving above are not new: they appear without sliding in.
        const id = view.conversation?.id;

        settled.delete(id);
        setTimeout(() => settled.add(id), 400);
        const element = scroller.current;

        if (!element) {
            return;
        }

        keep.current = element.scrollHeight - element.scrollTop;
        stick.current = false;
    };

    const showEarlier = () => {
        if (start >= TRANSCRIPT_ROWS || unloaded === 0) {
            keepPlace();
            conv.set({ transcriptFrom: rows[Math.max(0, start - TRANSCRIPT_ROWS)].id });

            return;
        }

        // Not here yet: load the rows to show (and as many more), then show them.
        const id = conversation.id;

        setFetching(true);
        attempt(async () => {
            await conv.loadEarlier({ rows: 2 * TRANSCRIPT_ROWS });
            const now = conv.view;

            if (now.conversation?.id !== id) {
                return;
            }

            const loaded = now.order
                .slice(loadedFrom(now))
                .map((entryId) => now.entries.get(entryId))
                .filter(isRow);
            const at = loaded.findIndex((row) => row.id === rows[start]?.id);

            keepPlace();
            conv.set({ transcriptFrom: loaded[Math.max(0, at - TRANSCRIPT_ROWS)]?.id ?? null });
        }).finally(() => setFetching(false));
    };

    const results = historyResults(history);

    for (const entry of [...(history ?? []), ...entries]) {
        if (entry.kind === "toolResult") {
            results.set(entry.callId, entry);
        }
    }

    const slots = new Map((view.live.tools ?? []).map((slot) => [slot.callId, slot]));
    const approvals = view.approvals ?? [];
    const first = entries[0];
    const partial = partialEntry(view.live.generation?.message?.blocks ?? []);
    const busy = view.live.busy;
    const compacting = (view.live.compactions ?? []).length > 0;
    const conversation = view.conversation;
    const started = runStart(conversation.id, entries, busy);
    const copied = copiedRows(conversation.scratch, rows.slice(start));
    // Only a session this person can see is in their list.
    const { sessions } = store.state;
    // The last run failed with no answer that says so (its compaction failed, say): the line stays until a run starts.
    // A failed answer after the newest message says it under itself already.
    const said =
        entries.findLast((entry) => entry?.kind === "assistant" || entry?.kind === "user")
            ?.stopReason === "error";
    const failure =
        busy || said
            ? undefined
            : sessions.find((each) => each.id === conversation.id && each.failed === true)?.failure;

    return html`<main class="scroller" ref=${scroller} onScroll=${onScroll}>
        <div class="transcript" data-part="transcript">
            <${TranscriptPrelude} skills=${view.preloadedSkills} />
            ${
                start > 0 || unloaded > 0
                    ? html`<div class="divider">
                        <button class="link" disabled=${fetching} onClick=${showEarlier}>
                            ${fetching ? html`<${Spinner} /> Loading earlier messages` : "Show earlier messages"}
                        </button>
                    </div>`
                    : hasContextHistory(first) &&
                      html`<${History}
                          first=${first}
                          results=${results}
                          keepPlace=${keepPlace}
                          conversationId=${conversation.id}
                      />`
            }
            ${
                entries.length === 0 &&
                !view.live.busy &&
                html`<div class="empty hint">
                    <${NadiMark} size=${44} />
                    <p>
                        ${
                            conversation.kind === "subagent"
                                ? "This subagent has no messages yet."
                                : sessionBot(conversation.id)
                                  ? `${sessionBot(conversation.id).name} works on the shared computer, and keeps working if the server restarts.`
                                  : "Ask anything. Pi works in this session's folder, and keeps working if the server restarts."
                        }
                    </p>
                    ${sessionBot(conversation.id)?.main === true && html`<${MainBotStarters} />`}
                </div>`
            }
            <${ScratchCopied} of=${conversation} rows=${rows} start=${start} results=${results} />
            <${Items}
                items=${itemsOf(rows.slice(start + copied.length), partial, {
                    from: rowsBefore(rows, start + copied.length, collab()),
                    talk: collab(),
                })}
                results=${results}
                slots=${slots}
                approvals=${approvals}
                busy=${busy}
                conversationId=${conversation.id}
            />
            <${PendingShells} conversationId=${conversation.id} rows=${rows} />
            ${approvals.map(
                (approval) => html`<${ApprovalCard} key=${approval.id} approval=${approval} />`,
            )}
            ${failure && html`<${RunFailureLine} failure=${failure} />`}
            ${
                (busy || compacting) &&
                html`<${LiveLine}
                    live=${view.live}
                    approvals=${approvals}
                    start=${started}
                    entries=${entries}
                    conversationId=${conversation.id}
                />`
            }
        </div>
    </main>
    <${JumpAnchor}
        onJump=${() => {
            stick.current = true;
            toBottom(scroller.current);
            syncJumpProgress(scroller.current, true);
        }}
    />`;
}

/** The rows a Scratch copied from its chat (`upTo`), folded above its own: none for any other chat. */
const copiedRows = (scratch, rows) => (scratch ? rows.filter((row) => row.id <= scratch.upTo) : []);

/** Above a Scratch's own rows: what it copied, then the line that says from where and when. */
function ScratchCopied({ of, rows, start, results }) {
    const { scratch } = of;

    if (!scratch) {
        return null;
    }

    const copied = copiedRows(scratch, rows.slice(start));

    const title = store.state.sessions.find((each) => each.id === scratch.of)?.title ?? "the chat";

    return html`${
        copied.length > 0 &&
        html`<${CopiedRows} count=${copied.length} title=${title}>
            <${Items}
                items=${itemsOf(copied, null, { from: rowsBefore(rows, start, collab()) })}
                results=${results}
                slots=${NO_SLOTS}
                approvals=${NO_APPROVALS}
                busy=${false}
                past=${true}
                conversationId=${of.id}
            />
        <//>`
    }
        <div class="divider" data-part="scratch-copied">
            <span>Copied from ${title} · ${clock(scratch.at)}</span>
        </div>`;
}

/** What a Scratch copied: dimmed, without turn actions; folded to one line on a phone. */
function CopiedRows({ count, title, children }) {
    const narrow = matchMedia("(max-width: 699px)").matches;
    const [open, setOpen] = useState(!narrow);

    return html`${
        narrow &&
        html`<button
            type="button"
            class="link scratch-context"
            data-part="scratch-context"
            aria-expanded=${open}
            onClick=${() => setOpen(!open)}
        >
            ${count} ${count === 1 ? "message" : "messages"} from ${title}
            <${Icon} name="chevron" size=${12} />
        </button>`
    }
    ${open && html`<div class="scratch-copied-rows">${children}</div>`}`;
}

function useTranscriptScroll(scroller, main) {
    const stick = useRef(true);
    /** Distance from the bottom edge to the viewport's top, for prepending earlier rows. */
    const keep = useRef(null);

    useLayoutEffect(() => {
        // Kept across navigation for the open chat only.
        if (!main) {
            return undefined;
        }

        const scroll = takeTranscriptScroll();
        const mountedId = store.state.conversationId;
        const element = scroller.current;

        if (scroll && element && !scroll.stick) {
            stick.current = false;
            element.scrollTop = element.firstElementChild.offsetHeight - scroll.bottomOffset;
            syncJumpProgress(element);
        }

        return watchTranscriptScroll((id) => {
            const element = scroller.current;

            if (!element || id !== mountedId) {
                return undefined;
            }

            return {
                from: store.state.transcriptFrom,
                // Use the transcript itself, excluding the jump button that appears when scrolled up.
                bottomOffset: element.firstElementChild.offsetHeight - element.scrollTop,
                stick: stick.current,
            };
        });
    }, [main]);

    return { stick, keep };
}

function renderNote(entry) {
    return entry.requestedResult
        ? html`<div class="report" id=${`entry-${entry.id}`}>
              <div class="report-head"><span class="report-name">${entry.name}</span></div>
              <pre class="output">${entry.text}</pre>
          </div>`
        : html`<${NoteEntry} entry=${entry} />`;
}

function stepComponent(block) {
    return viewOf(block).kind === "skill-read" ? SkillReadStep : ToolStep;
}

function groupedKind(block) {
    const { kind } = viewOf(block);

    return kind === "skill-read" ? undefined : kind;
}

function SkillReadStep({
    call,
    result,
    slot,
    approval,
    entryId,
    at,
    streaming,
    canRun,
    busy,
    conversationId,
}) {
    const conv = useConversation();
    const key = `${conversationId}:${call.id}`;
    const [open, setOpen] = useStepOpen(key, result);
    const decision = decisionOf(conv.view.decisions, call, result);
    const status = callStatus({ result, slot, approval, decision, streaming, canRun, busy });
    // The name from the header may not be known until a result replaces the running or light projection.
    const look = useMemo(() => stepView(call, result), [call, result]);
    const took = callTime(at, result);
    const said = outcome({ call, result, status, view: conv.view });

    const toggle = () => setOpen(!open);

    return html`<div
        class=${`step ${open ? "open" : ""}`}
        data-part="tool-call"
        id=${stepId(result)}
        data-state=${CALL_STATES[status]}
        data-status=${status}
    >
        <div class="step-line">
            <button class="step-head" data-part="step-head" aria-expanded=${open} onClick=${toggle}>
                <${StepMark} status=${status} icon=${look.icon} />
                <span class="step-label" data-part="step-label">${look.verb}</span>
                <${StepTarget} view=${look} />
                ${look.detail && html`<span class="step-more">${look.detail}</span>`}
                ${took !== undefined && html`<span class="step-time">${duration(took)}</span>`}
                ${said && html`<span class=${`step-meta ${said.tone}`}>${said.text}</span>`}
                <${Icon} name="chevron" size=${12} class="step-chev" />
            </button>
        </div>
        ${
            decision &&
            html`<div class=${`step-decision ${decision.allow ? "allowed" : "denied"}`}>
            <${Icon} name="shield" size=${13} /> ${decided(decision)} by ${decision.by}
        </div>`
        }
        <${SkillReadTrace} open=${open} call=${call} result=${result} slot=${slot} entryId=${entryId} />
    </div>`;
}

function useSkillReadTrace(call, result, slot, entryId) {
    const conv = useConversation();
    const [full, setFull] = useState(null);
    const args = full?.args ?? call.args;
    const output = full?.output ?? result?.text ?? slot?.output;
    const clipped = !full && entryId !== undefined && (call.clipped || result?.clipped);
    const loadFull = () =>
        attempt(async () => {
            const entry = await conv.actions.fullEntry(entryId);
            const exact = entry.blocks?.find(
                (block) => block.type === "toolCall" && block.id === call.id,
            );
            const output = result?.clipped
                ? (await conv.actions.fullEntry(result.id)).text
                : undefined;

            setFull({ args: exact?.args, output });
        });

    return { args, output, loadFull: clipped ? loadFull : undefined };
}

function SkillReadTrace({ open, call, result, slot, entryId }) {
    const { args, output, loadFull } = useSkillReadTrace(call, result, slot, entryId);

    if (!open) {
        return null;
    }

    const at = args.offset ? `:${args.offset}` : "";

    return html`<div class="step-body" data-part="step-detail">
        <pre class="output">${JSON.stringify(args, null, 2)}</pre>
        <button class="link small tool-open" onClick=${() => openFile(`${args.path}${at}`)}>
            Open SKILL.md →
        </button>
        ${output && html`<pre class=${result?.isError ? "output error" : "output"}>${output}</pre>`}
        ${
            result?.images > 0 &&
            html`<${EntryImages}
            entryId=${result.id}
            count=${result.images}
            label="read image"
        />`
        }
        ${loadFull && html`<button class="link" onClick=${loadFull}>Load everything</button>`}
    </div>`;
}

function TranscriptPrelude({ skills }) {
    return skills?.length > 0 && html`<${PreloadedSkills} skills=${skills} />`;
}

function PreloadedSkills({ skills }) {
    return html`<section class="preloaded-skills" aria-label="Skill preloads">
        ${skills.map(
            (skill) => html`<details class="preloaded-skill" key=${skill.name}>
            <summary>
                <${Icon} name="book" size=${14} />
                <span>${skill.pending ? "Configured skill:" : "Loaded skill:"} ${skill.name}</span>
                <small>${skill.pending ? "preload pending" : "preloaded"}</small>
                <${Icon} name="chevron" size=${12} class="preloaded-chevron" />
            </summary>
            <div class="preloaded-metadata">
                <p>${skill.pending ? "Not loaded yet in this server process." : "Preloaded via warm_trunk (preloadSkills)."}</p>
                <pre class="output">${JSON.stringify(skill, null, 2)}</pre>
            </div>
        </details>`,
        )}
    </section>`;
}
