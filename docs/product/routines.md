# Routines and Host gate scripts

A **routine** can [react to a webhook](#run-a-program-on-webhook-posts) or be a scheduled job (repeating; a script-only one may [run once](#running-once)). Its schedule lives in a dedicated bot chat, listed under **Routines** instead of ordinary Sessions. New model routines default to a **fresh private chat for each run**, including when a gate script wakes the bot. An unsigned generic webhook can also attach an owner-written **Host gate script** and run it before deciding whether the bot wakes.

For a one-off "remind me" or "check in a week", ask in the chat: the bot's `schedule` tool answers in that same chat. To check once with a script and no model, see [Running once](#running-once).

## A routine's page

Open a card in **Routines** to see its schedule and run history. The **+** in **Routines** (or **New routine** in a bot's Manage tab) opens a blank page. Choose a bot, a time and what the routine should do, then select **Create routine**.

- Turn **Active** off to pause scheduled runs. Turn it back on to resume at the next time still ahead. In **Next runs**, use **Skip** to pass over a time or **Undo** to restore it.
- Use **Run early** to run in place of the selected time. For a **Script only** routine, the selected time stays scheduled if the script stays silent or fails. Check **Next runs** to see whether it was replaced.
- **Run now** is available even when **Active** is off. For a model routine with a gate, this sends the prompt without running the gate. A model run counts when Nadi accepts the prompt into the destination chat; for a repeating **Script only** routine it counts when the script delivers output. A manual run can use up the last run. Model runs still respect spend limits.

The settings (bot, time, how many times, title, prompt, gate script, chat and spend cap) save together with one **Save**. Time takes a common pick, a repeat (every day, weekdays, chosen days, every N minutes or hours, a cron line), or, for a script routine or a prompt with no gate, a one-time phrase. **Ends** says whether a repeat goes on or ends after a number of runs, and **Remove when done** whether it then leaves Routines (see [Runs a set number of times](#runs-a-set-number-of-times)). Changing the time keeps your skips of times it still has, and a routine waiting for its old time moves to the new one. The page also has **Duplicate** (a New routine filled in from this one), **Copy link** and **Delete routine**. On a phone it has Overview, Settings and Runs tabs; Back returns to the list. Only repeating routines have **Active**, **Skip** and **Run early**. You can still edit a pending one-time routine or use **Run now**. **Delete routine** (called **Stop routine** in the scheduled messages list) cancels future runs, but it does not stop a reply already in progress. To stop that reply, open its chat and use **Stop**.

To give a routine to another bot, pick that bot on its page and **Save** (it asks first). A chat's bot cannot change, so the routine moves to a new routine chat of that bot with its time, skips, pause, prompt, gate (and what its script remembers), chat, runs left and cap. The old chat is archived and keeps the earlier runs and their spend; the cap counts again from zero in the new one, whose card says where it came from. It cannot move while one of its runs is going.

## Program routines (private bots)

Ask in a private owner chat with the routine permission to create a program for a non-main Host or Computer bot. The card identifies the bot’s environment and effective working folder. A Computer read goes through the Computer, never the Host; an unavailable or changed workspace cannot silently select another folder. Use the `routine` tool directly, not inside CodeMode. Use `action: "create"` with `bot`, `when`, `title`, optional wake `prompt` and `program: { source, reads }` instead of a gate, script or chat selection. A program is not an executable Host script. Its JavaScript body runs in CodeMode with `event` (schedule, name, time and manual flag), `state` (initially `{}`) and the approved reads. It must return one decision, not print extra output:

- `{ kind: "skip", reason }` stays silent. `{ kind: "report", reason, text }` posts a passive note in the routine's chat. Neither needs model spend or quota.
- `{ kind: "wake", reason, text }` starts a fresh private chat with the same bot and fenced data, subject to spend and quota. That first automated turn can repeat only the program’s approved reads, using CodeMode for MCP operations that require it. It cannot change a file, use different arguments or obtain more permissions; later human messages use the usual grants.
- Optional object `state` commits with a skip or posted report, or after a wake answers with a clean stop. Errors, refusal, interruption of a wake or a cut answer do not advance state. The private CodeMode store is not carried to the next occurrence.
- A bot a routine woke in the routine's own chat or a run's chat that finds nothing the owner needs calls `routine_quiet` with a short reason instead of answering. **Runs** shows the run as **Quiet** with that reason. It sends no notification, adds no unread mark or chat link, and archives the run's fresh chat. A wake's `state` does not commit on a quiet run; an optional `quietState` commits instead (for example only `lastObserved`), so what the owner was told never advances. A failure or cut answer after the call is not quiet: it notifies and keeps its chat, and a message you send while it finishes gets its answer as usual. Never offered in another chat a routine posts into.
- Size limits, in UTF-8 bytes: source 128 KiB, `state` 512 KiB, `text` 512 KiB, the webhook event 256 KiB (a post is first cut to **Settings → Limits → Webhook post shown**, 100,000 characters by default) and the whole decision 1 MiB. The program's answer may use up to 262,144 output tokens, the most CodeMode keeps before it cuts the output. A run over a limit fails, and **Runs** names the field, its size and the limit, for example `Program state is 540120 bytes (limit 524288 bytes)`.

The owner confirms the scope on a card. List exact reads, for example `{ tool: "read", path: "orders.json" }` under the bot's folder, or an exact registered MCP read name and `args` object. The bot must already have CodeMode and each read. A changed server or schema, required per-call approval or revoked access cannot silently expand that scope. Use `set_program` with the session, schedule ID, current revision and complete replacement program. Edits within the existing scope need no new card. Moving, changing chat, attaching a gate or duplicating as an ordinary prompt is refused. The versioned file under `~/Nadi/routines/<id>/<version>/main.js` is inert; a changed file fails its hash check until replaced through chat. The tool view omits source; the underlying owner conversation still records the tool request. Do not include secrets.

Run now and Run early queue the same filter as a due time, not an unconditional wake. A repeat keeps its next time; Run early replaces the selected time. A paused or already running program cannot be started manually. A one-time program ends even on silence or failure. For finite repeats, delivered reports and admitted wakes consume a run. API retries can send the same `Idempotency-Key` (1–128 letters, digits, underscores or hyphens) while the occurrence is pending or in recent history; separate clicks without a key are distinct requests. Cancel program routines before downgrading: older code does not know to filter them.

Each observation creates a hidden session, even when the program decides to skip. Frequent schedules can accumulate many sessions. Archiving an idle session does not delete it. Do not rely on automatic deletion or a fixed retention period.

To report only real changes in a watched list (new, closed, or a changed status, deadline or blocker) and stay silent otherwise, see [Recipe: watch a list for material changes](watch-recipe.md).

### Approved actions after a decision

To let a program act, list the operations it may request in `program.actions`. The entire approved scope must fit on the approval card. Each has a unique `id` (1–48 letters A–Z or a–z, digits, underscores or hyphens), a `tool` and its exact `args`. For example:

```json
[{ "id": "report", "tool": "write", "args": { "path": "report.csv", "content": "orders,1" } }]
```

- Native `write` replaces the entire contents of an **existing regular file** under the approved Host or Computer workspace. There is no required file extension. Use an exact relative path, not a link. There is no shell action, file creation or path chosen from a post.
- An MCP action must be an available operation explicitly classified as **write** in the server configuration, not marked destructive and not requiring approval for each call. Specify the registered tool and its exact arguments. Server generation, operation and schema are pinned. The bot must already have the tool. A guard can still refuse it.
- Check the exact actions on the owner approval card. New or changed operations need approval; removing entries does not. Do not put secrets in arguments. The approved scope, including the read list and action arguments, must fit on the card (16,000 UTF-8 bytes). Declare each exact read only once; the same read tool with different arguments can have different simulated answers.

Return the names in execution order with a nonblank `operation` string (up to 128 characters), for example `{ kind: "report", reason: "Order ready", text: "Order P104 was ready", actions: ["report"], operation: "order:P104:ready" }`. No repeated names or runtime arguments. The program itself and the awakened bot cannot run these actions. **Test** shows requested names, never performs actions or consumes a receipt. A skip suppresses delivery, not explicitly requested actions.

**Choose the key for the work, not the retry.** The same permission applies to new operations. Use a stable order ID and transition when later checks can see the same work. Use a different key for the next order. When each scheduled time or manual run really is separate work, a key such as `(event.manual ? "manual:" : "due:") + event.at` distinguishes the stored occurrence times in milliseconds. Use a business ID instead if two events could share a time or the same job could be observed again. Do not generate a fresh random key to retry. For posts use a stable identifier from the screened data, not the whole payload.

The receipt belongs to the routine, action ID and operation key. It survives restarts, edits, removal of old Runs rows and expiry of the webhook retry window. It has no time-based expiry; it stays in the routine's stored conversation. Recreating the routine gives it a new identity. If Nadi restarts between actions, it keeps the original decision and skips confirmed effects. It can continue with the next action only when that action has not started. An unknown outcome stops the batch, including any later actions. This is not a guarantee of exactly-once execution at another service.

**Held · see Runs** means the next occurrence waits. The row separates the decision and delivery from each action. **Retry delivery only** uses the saved result and destination, not the program or actions. It is offered only before delivery was admitted. A turn that already started is not sent again. A failed or interrupted turn does not promote its proposed state. **Failed before action** means no effect was issued; later steps are **Not attempted**. **Unknown** means an effect may have occurred: check the destination yourself. **Close without replay** ends the held occurrence without delivery or promotion of its proposed state. Closing does not undo prior effects or make an unknown key safe to resend.

### Ask the classifier only when the program is unsure

Opt in with `program.classify: true` and confirm the scope in chat. The target bot must already have persistent **classify** access. On an ambiguous result, return `{ kind: "classify", state, questions: { priority: "Is this urgent?" }, yes, no }`. `yes` and `no` are ordinary decisions, fixed by your program. Up to eight named yes/no questions are allowed. The program chooses `yes` only if all probabilities are at least 0.5; a valid lower answer selects `no`. A missing, refused or invalid answer selects neither. Neither branch may specify `actions` or `operation`, even if the program has approved actions. Nadi rejects the request before any provider call if either branch is invalid. Deterministic results may still request approved actions.

Only include the data needed to answer the questions. This state and the questions go to the current classifier provider and may cost money, including attempts after a batch refusal. Ordinary decisions do not classify. A cache hit does not dispatch. The run records reported usage and distinguishes an answer, a cache hit, pending classification and an uncertain interrupted request; Nadi does not retry the last one on restart. Recorded calls, tokens and cost are the amounts Nadi could confirm. An interrupted provider may still bill an unreported attempt.

For **Test**, supply the extra classifier fixture only when the program returns ambiguity, e.g. `{"priority": 0.9}`. On a webhook this is separate from the simulated payload. Test never asks the provider or runs actions.

### Run a program on webhook posts

In a private owner chat with both `routine` and `webhook` permissions, use the same `routine` creation request but set `when` to `"webhook"` for another service or `"github"` for signed GitHub posts. Omit times and drop. Check the external trigger, destination and read scope on the approval card. Open **Routines → Hooks** to copy the address and, for GitHub, the secret. Keep both out of chat. The existing GitHub signature and repository screening apply; this does not enable Host gates on signed hooks.

There is no timer or **Run now**. A post supplies `event.kind === "webhook"` and `event.payload`, the screened, trimmed text, not the request headers or credentials. Treat it as untrusted data. Do not copy sensitive content into the decision, reason or saved state. An external wake can repeat only the approved reads. Use **Test** with a simulated payload and responses to try the logic without posting or contacting the sender. **Runs** shows the actual outcome. Pause, edit the logic in chat, or delete the routine to retire its address. To change the trigger or target, create another program instead.

A queued response confirms acceptance, not delivery. Send a stable `Idempotency-Key`, `webhook-id`, `svix-id` or GitHub delivery ID on retries. Nadi remembers the last 200 accepted keys per hook across restarts. Without a stable key each post is separate. A different post while the program is busy or paused is refused, not queued for later. The limit is 30 accepted posts an hour per hook.

### Test a program without running it

On the routine’s page (Overview on a phone), enter a simulated response for each approved read and press **Test**. For example, try `normal`, `delays` or `priority` if those are values your program expects. The owner-only test uses the saved source and current state with a simulated manual or webhook event. It does not read the target files, contact MCP, invoke a model, send messages, store changes or consume a scheduled time. An empty response, missing fixture, changed file, timeout or invalid decision produces an error, not a live fallback.

**Run now** is different: it queues a real check. **Runs** shows the decision and what actually happened, including when a wake was refused or the turn failed. Open a delivered report or a wake to see its chat. **Edit in chat** prepares a message; review and send it yourself. The location and revision refer to the current program, not a copy in the browser.

## Script-only routines (no model)

A routine can run only a script. On the new routine's page choose **Script only**, or ask a bot to write the script with the `gate` tool and create the routine with `routine` (`script: true`). The script follows the [gate script contract](#gate-script-contract) below:

- `wake: true` with a `context` delivers that context as the message: it stays in the chat's history and you get a push with its start. The bot reads it fenced as data on its later turns, so you can carry on from there.
- `wake: false`, or an empty `context`, stays silent.
- `state` is saved as soon as the run is recorded, together with the output.
- A failure writes the usual [failure note](#when-a-gate-script-fails) and leaves `state` unchanged.

No model runs, so spend limits and provider quotas do not hold it, and it takes no spend cap. **Run now** tries the script once and saves its result as for a scheduled run. It only posts a message if the script returns `wake: true` and non-empty `context`. Nadi refuses a manual run while a script run is still going. A scheduled run that the server stops before its record is saved runs again, so keep scripts safe to repeat. A **Run now** interrupted by a restart is lost: press it again.

### Running once

A script-only routine can have a time that does not repeat (`in 7d`, `tomorrow 9:00`, `fri 17:30`): create it on the new routine's page, or ask a bot to "check this in a week and tell me here" (it writes the script with the `gate` tool, then uses the `routine` tool with `script=true`, `when="in 7d"`, `chat="here"`). It needs a non-main bot, like any routine. A prompt routine without a gate can run once too (see [Runs a set number of times](#runs-a-set-number-of-times)); a gated one must repeat.

It has one run, and that run ends it, whether it delivered, stayed silent or failed. A failure leaves the failure note and its push; there is no automatic retry. **Run now** is that one run: nothing more happens at the set time. A run that could not start (Om coordinating, the previous attempt still going) tries again shortly. The ended routine stays at the end of the **Routines** list with its outcome and log until you **Remove** it. What it delivered to another chat stays visible there. What it delivered to its own chat is only listed while the routine is: after **Remove** (as after **Stop routine**), that chat is in no list, so read or copy what you need first. It cannot be run or edited again: create a new one.

The output is the message itself: everyone who can see that chat sees it, and its start goes in their push. Unlike failure diagnostics, stored secrets are not blanked from it. Do not print secrets.

### Runs a set number of times

A routine can run a set number of times and stop (a reminder is one time; a prompt routine at a time that does not repeat always is). Each run that goes out counts, even if the model then fails; for a script-only routine only a delivered result counts. Times skipped, paused or passed at the spend cap do not count. With **Remove when done** ticked, the routine leaves **Routines** once its last run answered, and its own chat is archived; its run chats stay. Without it, or when the last run failed, it stays at the end of the list as done or failed until you **Remove** it. A routine that ran all its times cannot run or change again. Bots that make a reminder this way get **Remove when done** by default.

## Where a routine runs

Choose **Chat** when creating a routine or on its page:

- **New chat each run** (default for new model routines): every wake or **Run now** opens a private chat with the routine's bot and its pinned model and thinking. If that model or thinking is unavailable, the run is refused and **Routines** says why; it does not switch models or send to the home chat. Gate state, the log and gate failures stay in the routine's home chat. A skip or gate error creates no run chat. A fresh chat is not available to open or choose until its first routine message has been accepted.
- **Its own chat** keeps one continuing chat. This is the default for script-only routines. In the `routine` tool, choose `chat: "own"` for this mode, or omit `chat` for the default.
- **Another session** uses that chat's bot, history and limits. Its failure notes and script output go there too. In the `routine` tool, use `chat: "here"` or a session id.

Existing routines keep their current mode until you switch them. **New chat each run** keeps the prompt, schedule, next time, gate state and open failure streak. It pins the model and thinking of the chat the routine was actually using. An admitted turn still settles where it started.

**Routines** links the latest run chat directly and puts up to four more under **Older runs** in the same card. These chats do not appear in ordinary Sessions. Open a run to continue manually; your follow-up does not count against the routine's spend cap. **Settings → Limits → Routine run chats archived after** controls how long idle run chats stay unarchived (30 days by default; checked at startup and hourly). Archiving is not deletion, and it still works if you change delivery or stop the routine. Unarchiving a run chat starts a new idle period.

- **Spend cap:** a routine's cap counts what its runs spend wherever they run, including across different run chats. The **Routines** list shows that total against the cap. Only the routine's cap counts the other chat's spend: that chat's own totals and limits, the team totals and the spend lists show it as before, so nothing is counted twice. What you write in that chat afterwards is not charged to the routine. A run that reaches the cap is stopped (that run only; messages queued behind it are withdrawn, so send them again), and the routine holds: each of its times passes without running (its chat says so once, and **Routines** shows the cap reached) until you raise the cap, then the next time runs. A cap that is reached in the routine's own chat also refuses your messages there, as for any session (raise the cap to write there again). A cap counts from when the server first counts it: earlier runs are not added.
- **Where the count is approximate:** spend goes to the work Pi is doing for the routine, the way per-person spend goes to whoever Pi works for. A message you steer into a routine's run, a subagent started around it, or an abrupt crash right after an answer can move a small amount to or from the routine, and a cache warm in that chat is not added. A routine queued behind your message can start after the cap was reached; its first answer then stops it.
- **A deleted or archived chosen session:** the routine runs in its own chat instead and says so. A fresh run chat that becomes unavailable before admission is different: that attempt is refused, not sent to the home chat.
- **A chat you share later:** if it was private when chosen and others can see it now (or it became Om's), the routine runs in its own chat instead and says so. To deliver there anyway, set Chat to its own and choose that chat again. A bot's tool can never choose a shared chat.
- **Bots:** only you or Om can point a routine at one of Om's chats.
- **Another bot answers:** the chosen chat's bot and model run the prompt, not the routine's bot.
- A bot's tools cannot run, re-point or stop a routine pointed at a shared chat; use the app.
- Changing the chat applies to new occurrences. If a scheduled occurrence already reserved a fresh chat, a retry of that occurrence uses the same destination.

### Model settings for fresh runs

In **Settings → Model**, pick a model; **Thinking** and **Fast** appear where supported. For a routine that runs in an existing chat, Settings shows that chat’s model. Select **Chat → New chat each run** to save a routine choice with the delivery change. Cancel leaves the destination and preferences as they were. **Save** applies the choice to the routine, not to the bot or its other chats. **Use default model** clears the override and restores the routine's original fresh-run pin. A choice is checked again when a run wakes the bot; it never falls back to another model. A deterministic skip, passive report or program **Test** uses no model. An explicit [classifier request](#ask-the-classifier-only-when-the-program-is-unsure) is separate from the model that answers a wake.

## Gate script contract

Place executable scripts in `<dataDir>/gates/<name>` (by name only, matching `^[a-z0-9-]{1,40}$`).

Before every run, Nadi checks that:

- `<dataDir>/gates` and its parent directories up to `$HOME` are real directories owned by the server's user and not group- or world-writable;
- `<dataDir>/gates` is not inside any bot workspace or Computer bind;
- `<name>` is a regular file (not a symlink), owned by the server's user, not group- or world-writable, and executable (`chmod 700`).

The script runs directly (`shell: false`, no arguments) in its own process group with `cwd = <dataDir>/gates` and a scrubbed environment (`PATH`, `HOME`, `LANG`). Limits (the owner's, in **Settings → Limits**; defaults here): 4 MiB stdout and 5 minutes (the whole process group is killed on timeout or cancel). Stdin holds the state plus up to 64 KiB for the event; a longer event payload is cut. Nadi keeps enough stderr for the failure note. A failed gate writes a clipped stderr excerpt to the server log.

### Stdin (JSON)

```json
{
    "state": { "lastWake": "2026-11-30" },
    "event": {
        "kind": "schedule",
        "name": "Daily smoke check",
        "at": 1796032800000
    }
}
```

For generic webhooks, `event.payload` contains only the screened, trimmed payload. Raw headers, secrets, addresses and delivery IDs are never passed to stdin.

### Stdout (one JSON object)

```json
{
    "wake": true,
    "context": "Optional data for the bot: text, or a JSON object or array",
    "state": { "lastWake": "2026-11-30" }
}
```

- `wake` (required boolean): `false` records `skipped` with no model turn; `true` wakes the bot with `context` fenced as untrusted data (`<gate-context>...</gate-context>`).
- `context` (optional string, object or array): an object or array reaches the bot as JSON text. Past 200,000 characters (a limit) the middle is left out, with a notice saying how much.
- `state` (optional object, `<= 256 KiB` serialized by default, a limit): omitted keeps prior state. On `wake: false`, `state` updates immediately. On `wake: true`, `state` becomes current only after the turn ends with `stopReason: "stop"` (errors, `aborted`, or `length` leave the previous state intact). While a wake turn is queued or running, overlapping occurrences or deliveries are `busy` (no gate run, no state change; busy hooks answer retryable `503` with `Retry-After`).
- Nonzero exit, timeout, invalid JSON, extra keys or failed safety checks record `error` with a fixed short reason and leave state unchanged.

### When a gate script fails

The first failure of a streak leaves one **Gate · `<name>`** note in the routine's chat or the generic webhook's target chat (including Om's chat). The push identifies the gate and gives the fixed reason, not the output. A skip or a wake decision ends the streak. A failed safety check has no output because the script did not run.

- The owner sees the reason, up to 40,000 characters of stdout and up to 20,000 of stderr by default (both limits). Both retain the start and end of the captured text, marking an omitted middle. Guests see only the fixed reason, even if the chat is shared after the note was written. Nadi redacts exact matches for stored secrets before clipping; don't print credentials or other sensitive material.
- The note neither starts a model turn nor moves anything in the inbox. Nadi saves it in the same commit as the gate outcome. The note survives restart; push is best effort after commit. If the server stops before a webhook's failure commits, the sender still needs to retry.
- The bot reads the fenced diagnostics on the owner's next reply, including a Steer into an automated turn. A run with guest input does not receive them. Nadi sends at most 24,000 bytes of notice context per request, and less when the model is short on context space. It tells the bot how many notices were left out when there is room to say so. A first note too large for the room on its own is cut to fit and says so; its full text stays in the transcript. Omitted notices stay in the transcript and pending for later owner replies. A failed reply does not clear them. If a provider rejects a batch for size, Nadi leaves the output in the transcript rather than resend it at the same context size.
- In a shared chat, the bot's reply can repeat diagnostics to guests. The fence marks the text as untrusted data; it does not prevent disclosure. Keep gates that print sensitive diagnostics in private chats.
- `gate test` returns the outcome, reason, and both clipped, redacted streams without writing a failure note. Sharing a chat also shares its stored tool results, including the output of `gate test`.

## Safe gate examples (read JSON from stdin, never shell out on payload text)

Always parse the event JSON directly from `stdin` in a language with native JSON parsing (such as Node or Python). **Never interpolate or pass `event.payload` text to a shell** (`sh -c`, `eval`, backticks, or unquoted shell variables) — webhook payloads are untrusted external data.

### Daily `smoke` routine gate (wake once a day)

Set `DATA_DIR` to the data folder shown in the launcher. Save the script as `gates/smoke` in that folder and run `chmod 700 "$DATA_DIR/gates/smoke"`:

```js
#!/usr/bin/env node
import { readFileSync } from "node:fs";

const input = JSON.parse(readFileSync(0, "utf8"));
const today = new Date(input.event.at).toISOString().slice(0, 10);

if (input.state?.lastWake === today) {
    process.stdout.write(JSON.stringify({ wake: false, state: input.state }));
} else {
    process.stdout.write(
        JSON.stringify({
            wake: true,
            context: `First run on ${today}`,
            state: { lastWake: today },
        }),
    );
}
```

### Safe generic webhook gate (filter payload fields in JS, no shell)

```js
#!/usr/bin/env node
import { readFileSync } from "node:fs";

const input = JSON.parse(readFileSync(0, "utf8"));
const payload = input.event.payload;
const severity =
    typeof payload === "object" && payload !== null ? String(payload.severity ?? "") : "";

if (severity !== "critical") {
    process.stdout.write(JSON.stringify({ wake: false }));
} else {
    const service = typeof payload.service === "string" ? payload.service.slice(0, 80) : "unknown";

    process.stdout.write(
        JSON.stringify({
            wake: true,
            context: `Critical alert for service: ${service}`,
            state: { lastAlertAt: input.event.at },
        }),
    );
}
```

## Conventions and limits

- **Scripts observe; they do not act.** A gate script may be re-run if the server crashes after claiming a webhook delivery and before committing its decision (stale claims expire after 60 s). Keep scripts read-only and idempotent.
- **Trust limits (D6):**
    - **Same-user scripts:** gate scripts run as the Nadi server's OS user with access to `$HOME`, outside the bot guard. Observe-only is a convention, not a sandbox.
    - **Loopback owner:** a local Host process calling Nadi over loopback counts as the owner (`localOwner`) by design, so it can attach or change gates.
    - **Private owner turns for bot tools (`gate`, `routine`, `webhook`):** the main bot has these tools by default, and any other bot gets them when opted into `nadi-scheduling-tools` (_Routines, gates & webhooks_). They work across direct owner chats, bot delegations (`bot_delegate`), `bot_mail` / `requested-result` wakes, owner group chats, and routines, while blocking external webhook wakes, guests/shared sessions, active invites, and `eval://` trials. A Computer bot granted `gate` can execute Host gate scripts via `gate test` or attached routines.
    - **Webhook credentials stay in the UI:** the `webhook` tool returns only allowlisted metadata (id, name, target, gate, counts, outcomes) and never outputs secret URLs or signing secrets into model transcripts; copy them from **Routines → Hooks** or **Settings → Webhooks and watches**.
    - **Residual delete/attach race:** deleting a gate scans all stored schedules and hooks (including archived/held and when Triggers is off) and refuses while referenced; a concurrent UI attach racing with a tool delete is an accepted single-owner limit.
- **Routines a bot makes:** the `routine` tool refuses a second routine with the same bot and name while the first is still in **Routines** (case and spaces aside): the bot is told to change or cancel that one instead. Each bot may have made at most **Routines a bot makes** (Settings → Limits, 20 by default) routines that are still listed; yours do not count. A reminder a bot makes with `times` is removed when done unless it says `drop=false`.
- **Generic webhooks only:** signed GitHub webhooks cannot take a gate in the pilot. Posts without a delivery ID header (`Idempotency-Key`, `webhook-id`, `svix-id`, `X-GitHub-Delivery`) cannot be deduplicated on retry.
- **200-receipt window:** gated webhooks keep the newest 200 handled delivery keys (including skips and errors). Redelivering a handled key answers `"Already handled."`. To retry an errored event deliberately, send it with a new delivery ID.
- **Owner-only UI & legacy tools:** only the owner can use the Routines/Gates UI routes or manually `Run now` on gated schedules (which wakes the bot immediately with automated attribution without modifying gate state, while refusing if a gated turn is already running). Legacy `schedule` and `session_schedule` tools remain unable to set or cancel gates.

## Downgrading or rolling back

Stored gate fields are additive on existing `Schedule` and `Hook` records, so an older version ignores them and would send without running the gate. Before downgrading:

1. Cancel every gated routine/schedule and remove or disable every gated webhook first. An older version would also send a script-only routine's name to the model, and would run a re-pointed routine in its own chat.
2. **Never roll back only the code while a [one-time routine](#running-once) is still pending.** An older version runs its script at the due time, delivers nothing and saves nothing, and upgrading again does not bring it back. First write down each pending one (bot, time, script, chat) so you can create it again, then **Stop routine** on it. Remove ended ones too.
3. Stop or switch any **New chat each run** routines before downgrading. Older binaries ignore the fresh-chat setting and its model pin, and do not list or automatically archive run chats. Keep the links to any run chats you still need.
4. An older version does not know a routine's set number of times or **Remove when done**, nor holding at the spend cap: it would run a finished routine again and cancel one at its cap. Remove finished and disposable routines first, or restore the copy taken before the upgrade.
5. Prefer a forward fix over downgrading; restoring a backup taken with Nadi stopped discards changes made after that backup.
