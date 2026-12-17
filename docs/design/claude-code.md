# Claude through Claude Code: what a request costs

Nadi can use Claude models through the owner's own `claude` command (Claude Code, signed in there). The code is `src/server/nadi/function-models/claude-cli.ts`. This page says what Nadi sends, what it keeps, and what it cannot change about how Anthropic counts that use.

## What Nadi sends

Each model request is one `claude -p` run with none of Claude Code's own tools, Nadi's system prompt in place of Claude Code's, and a JSON schema for the answer. Claude Code's advisor stays enabled when the owner has configured an `advisorModel` in Claude Code: it runs as a server-side tool (`server_tool_use`), so `directCalls` ignores it and its tokens are logged apart from the main request.

- **The prompt stays the same.** The line that begins each turn uses one marker for the life of the server. Until this change it used a new one in every request, at the top of the system prompt, so no two requests shared a prefix and Claude could read nothing from its cache. The marker is taken out of whatever a turn holds, so a page a bot read still cannot begin a turn.
- **A conversation keeps its Claude Code session.** The first request of a conversation begins a session (`--session-id`). While the conversation only grows, each later request resumes that session (`--resume`) and sends only the turns since Claude's last answer (with that answer's tool calls again, when it made any, because their results name them by ids only Nadi gave). Claude Code sends Claude the earlier turns exactly as before, so they are read from the cache. When Claude calls a Nadi tool as its own and Claude Code refuses it, Nadi takes the call, stops `claude`, and once it closes checks that session's saved file: if every refused call of that message has its `tool_result` saved and no assistant entry of another message follows, Nadi keeps the session and resumes it next time with a short `Instructions` turn before the delta; otherwise Nadi drops the session (`not saved whole`) and the next request starts fresh.
- **Adjacent text blocks are joined per request.** Before sending a full conversation or a resumed delta, Nadi joins adjacent text blocks into one block while keeping images apart and in order, leaving turn boundaries and session fingerprints unchanged. That keeps multi-turn resumed deltas under Anthropic's 20-block prompt-cache lookback limit.
- **Context window and compaction.** Nadi owns compaction in these runs (`DISABLE_AUTO_COMPACT=1` turns Claude Code's own auto-compaction off). The owner sets the window in **Settings → Limits** (`claudeCodeWindow`, default `0` = automatic: `400,000` for Opus and Sonnet, `200,000` for Haiku; or `150,000`–`1,000,000`), never above what Claude Code reports for that model (`modelUsage.<model>.contextWindow`). Changes apply without a restart across compaction thresholds, context %, tool output ceilings and the Limits table.
- **A session is never shared.** It belongs to one conversation, model, thinking level and system prompt. A request starts a new session when the conversation no longer begins with exactly what the session holds followed by Claude's own last answer: after a fork, a compaction, an edit, a new context, or a changed prompt or tool list. A second request of a conversation that is still being answered uses no session at all.
- **A session is dropped** when its request fails or is stopped by the owner or a timeout (a timeout wins over a direct call; a lost session logs its failed resume attempt and asks once more, whole, on a new session; no other failure is asked again), when a stopped direct call's saved file does not end cleanly at the refused call (`not saved whole`), once it has gone an hour unused (Claude Code caches a prompt for an hour, so an older session saves nothing), when more than 64 are kept (the ones unused longest go first), and when the server stops.

## What is kept on disk

Claude Code saves a resumable session as a file under `~/.claude/projects/`, in a folder named after the session's own temporary folder. Nadi also sets `TMPDIR` inside that temporary folder so temporary image copies written by Claude Code stay there too. That data holds what the bot was sent. Nadi removes both the temporary folder (including its `TMPDIR` copies) and the saved session file whenever it drops the session, and removes a stateless run's temporary folder when it closes. If the server is killed without stopping, the files of the sessions kept at that moment stay until OS/manual cleanup or Claude Code's own cleanup (30 days by default).

## Reading the log

The server log has a line for each request, with Claude Code's own figures:

```text
Claude Code sonnet (resumed): 1,204 new input, 48,112 read from cache, 310 written to cache, 220 output tokens
```

`new session, <reason>`, `resumed` or `no session` says how the request went (the reason says whether it is the first request, a prompt/model/effort change, a conversation that no longer matches, a session lost by Claude Code, or one dropped before). A run that Nadi stops early (a stop, a timeout, or a tool Claude called as its own) sums the usage from its `assistant` events once per message id and marks the line `partial` (or `no usage` when none arrived). Advisor tokens from `usage.iterations` (`advisor_message`) are logged apart as `advisor: ...`. No prompt, answer, tool argument or session content is logged. A healthy conversation shows `resumed` with most of its input read from cache. The app's context % and compaction use the last real API request's usage from Claude Code (skipping zero-usage synthetic entries and keeping advisor tokens out of context size; runs where no usage arrived fall back to the scripted provider's estimate, and cost stays 0). The log line shows the run's full sum. The line also says when the account's limit is not `allowed`, and when Claude Code reports that it is using extra usage.

## What Nadi cannot change: the five-hour meter

Tokens and the share of the five-hour limit a request uses are two different things. Nadi can lower the first. The second is counted by Anthropic.

Several people have measured that the same tokens use more of the five-hour limit when they come from `claude -p` or the Agent SDK than from the interactive app: between 1.5 and 3 times more per token in their reports ([claude-code#97074](https://github.com/anthropics/claude-code/issues/97074), open; [#111890](https://github.com/anthropics/claude-code/issues/111890), closed as its duplicate). They ruled out cache lifetime, extra requests and retries. Anthropic had not explained it when this was written (2026-12-06). Nadi's requests are of that kind: Claude Code labels them `sdk-cli`.

Some tools change that label so their requests are counted as another client's. Nadi does not: it removes `CLAUDE_CODE_*` variables from the environment of `claude` and sets none, so Claude Code reports what it is. If the meter still moves faster than the log's tokens explain, that difference is Anthropic's to answer, not something this code has solved.

Measured on 2026-12-06 with Claude Code 2.1.337 and Haiku, one conversation of three requests with a system prompt of about 21,000 tokens: the first request wrote 21,786 tokens to the cache; the two resumed ones wrote 235 each and read about 43,000 (a run makes two API requests: the answer in the schema costs a second one, read from the cache). Not measured: the old code on the real API, and the meter itself.
