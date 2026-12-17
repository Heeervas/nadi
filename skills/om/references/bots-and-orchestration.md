# Bots, Sessions & Orchestration

## Choosing the Right Delegation Path

| Mechanism                        | Target                                                             | Context                                  | Return path                                                                 | Use when                                                                                        |
| -------------------------------- | ------------------------------------------------------------------ | ---------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `bot_delegate`                   | Eligible named bot (`profile`, `chat: "new"` or decimal ID string) | Fresh or existing bot chat               | Tracked receipt; wakes you automatically when done                          | Handing real work to a specialist bot                                                           |
| `bot_delegate` `send`/`ask`      | Live sibling task (`peer` from `list`)                             | Sibling task chat                        | `send` queues a note; `ask` waits up to 120 s for `reply` with its `askId`  | FYI or question; direct `send` with `to` needs Direct intercom; only Can delegate to bots or Om |
| `team` `mode: "quick"`           | Named persistent worker inside _this_ conversation                 | Isolated chat, **shared working folder** | Reports back to this session at your next pause                             | Parallel read/search/build subtask in your own folder/scope                                     |
| `session_start` / `session_send` | Ordinary Host Pi session in a folder/repo                          | New or existing session `/s/ID`          | **Reports back by default** when `message` is sent (unless `report: false`) | Hands-on coding in a Host repo (`worktree: true` for edits)                                     |
| `session_follow`                 | An already-running session `/s/ID`                                 | Existing session                         | Wakes you once when its current run ends                                    | Subscribing to a session you did not just start/message                                         |
| `team` `mode: "session"`         | Linked ordinary session in a team tree                             | Separate session with team address       | Automatic return to creator; do not poll                                    | Multi-session tree collaboration; `worktree: true` for edits                                    |

## Managing Bots (Om Only)

- **Inspect roster:** call `bot_delegate({ action: "list" })` (bots you may reach; `bot_brief` covers all) to get exact bot names, roles, placement (Host vs Computer), and state (`idle`, `busy`, `waiting for the owner`).
- **Status digest:** `bot_brief` (all bots, or `name` for one) returns recent replies, busy/waiting state, and routine summaries.
- **Recent chats of a bot:** `bot_delegate({ action: "list", profile: "<exact name>" })` lists up to 10 recent unarchived chats with IDs and status.
- **Create / update / archive:** `bot_create`, `bot_update`, `bot_archive` manage other bots. Always check `bot_brief` before creating duplicates. `bot_create` writes the bot as `~/.agents/agents/<name>.md`; `bot_update` on such a bot edits that file and applies it to the bot's chat.
- **Self settings:** call `bot_settings` with no setting fields to read _your own_ settings. To change your name, instructions, model, or thinking, pass `action: "update"` and the fields to change. Inline changes show an undoable card.

### Delegating Cleanly (`bot_delegate`)

1. Prefer `chat: "new"` unless continuation in an existing chat is clearly needed. If the owner already supplied an eligible chat ID, use that exact decimal ID string directly (even if it is older than the recent 10); otherwise call `bot_delegate` `list` with `profile` only when you need to choose an existing chat.
2. Start a delegation with `profile`, `chat` (`"new"` or decimal session ID as a string), `brief` (self-contained task with clear done criteria), and `reason` (short why).
3. Pass `model` (`provider/modelId`) and/or `thinking` **only** when `chat: "new"` and the owner asked for an override (or Om explicitly selects a configured model). Otherwise omit them to inherit the recipient bot's defaults.
4. Check status later with `bot_delegate({ id: "delegation-..." })` (add `includeAnswer: true` to fetch the bounded answer once complete). Never pass both `brief` and `id`.
5. **Never fall back to `bot_delegate` `send` after a refused delegation** — report the refusal and reason instead.
6. For files exchanged between Computer bots, put them under `/nadi/shared/` and give the exact path in the brief.

## Managing Pi Sessions (`session_*`)

- **Earlier work in other chats:** in the owner's own messages, `session_read` `mode: "list"` (filters, `nextCursor`), `page`, `head_tail`, or `scope: "history"` search/read reads your bots' chats read-only; it never counts as a check before acting.
- **Check before acting:** call `sessions` to find the numeric ID, then `session_read` before sending or stopping.
- **Starting work:** `session_start` takes `folder` (absolute or `~/`) or `repo` (`"owner/name"`, reuses existing checkout or clones). Set `worktree: true` whenever the task modifies code. When you pass `message`, reporting is arranged automatically unless `report: false` — do not make a redundant `session_follow` call.
- **Sending tasks:** `session_send` writes a self-contained task (the target session has not seen your conversation) and arranges a report by default unless `report: false`. Set `steer: true` only to interrupt active work.
- **Following:** use `session_follow` only to subscribe to an already-running session; when the report arrives, summarize outcome, verification status, and blockers in 1–2 lines, linking `[its title](/s/ID)`.
- **Approvals:** `approvals(action="list")` lists waiting calls; you may `deny` one, never allow one — link the session so the owner taps Allow.
- **Cleanup:** `session_stop` halts a running session; `session_archive` archives or restores (`archived: false`).

## Group Chats & Moving Bots

- **Group chats:** Owner creates them in Rail → **Groups**. Bots respond in order; keep replies concise, build on what was said, and avoid echoing other bots.
- **Change direction on a live Group task:** When the owner asks you in that Group, use `bot_delegate({ action: "list" })` and `bot_delegate({ action: "send", peer: "delegation-…", message: "Wrap up now." })` with your exact receipt, even for a non-member. Never use `to`, `ask`, or a new hand-off for this. Report acceptance for the next model step, if any, not delivery. A refusal queues nothing.
- **Moving a bot (Host ↔ Computer):** Owner-only via **Edit bot → Manage → Move to Host / Move to Computer**. It previews first, keeps chat IDs and history, copies regular non-secret files to the isolated destination root (`~/Nadi/bots/<bot>` ↔ `/nadi/bots/<bot>`) without overwriting existing files, and lets the owner pause routines/webhooks/mail/delegations while on Host. Never move files by hand to simulate a move.
