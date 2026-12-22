# Copyable bot-home micro-templates (`AGENTS.md` & `GOALS.md`)

Nadi loads `AGENTS.md` and non-empty `GOALS.md` from a bot's workspace root. Keep both tiny to protect prompt tokens; omit sections that do not apply. If `AGENTS.md` already exists, keep its instructions and propose the smallest addition instead of replacing it.

## Minimal `AGENTS.md` (starter)

```markdown
# <Bot role>

Own: <responsibilities and folders this bot maintains>.
Refer to: <authoritative external systems; never duplicate>.
Boundaries: <what requires owner approval; keep drafts in outbox/>.
```

## Minimal `GOALS.md` (create lazily when a multi-day goal arises)

```markdown
# Goals

<!-- Multi-day owner outcomes only. Max 5-8 active; prune done/abandoned >14d; never create a polling routine per goal. -->

- [active] <goal title> | outcome: <desired result> | done when: <criterion> | state: <current state> | next: <next step> | updated: <YYYY-MM-DD>
```

## Expanded `AGENTS.md` (when a bot uses multiple folders)

```markdown
# <Bot role>

Own: <responsibilities and files this bot maintains>.
Refer to: <who owns external records and projects; where to look with permission>.

## Where work goes

- Use this assigned home and its existing folders. Confirm the chat CWD and grants before writing.
- <inbox path> for unfiled captures; <area path> for ongoing work; <project path> for finite bot-owned work.
- <routine path> for recipes only. Scheduling, sending, and publishing need separate authority.
- Keep the source link and next action with the working note. Use <desk path, if any> for review links only.
- <outbox path> for pending drafts. Record the latest delivery and receipt with the work; use only the approved shared location for handoffs.
- Create folders as needed. Do not copy external records wholesale, collect secrets, or move existing files without approval.
```

See the [full map and placement rules](bot-home.md) and [worked examples](bot-home-examples.md).
