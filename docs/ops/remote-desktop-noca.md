# Connect remote desktops with NOCA over MCP

Nadi's built-in Computer runs a shared Linux desktop inside Docker. When a bot needs to operate a
native **Windows**, **macOS**, or **Linux** desktop or VM outside that container, run a standalone
[NVIDIA/NOCA](https://github.com/NVIDIA/NOCA) target controller on the remote machine and connect
it to Nadi through an OpenAPI-to-MCP gateway behind your MCP hub (such as `spartan-mcphub`).

This integration requires **no Nadi core code changes**, no custom Nadi extension, and no Docker
Computer rebuild. Keep the gateway deployment separate from Nadi's checkout and connect Nadi over
its existing Streamable HTTP MCP client ([MCP Servers in Settings](../product/customizing.md#mcp-servers-in-settings)).

## Architecture and rollout scope

```text
Nadi (MCP client)
  → HTTPS + bearerEnv (NADI_MCP_ALLOWED_HOSTS)
  → MCP hub (spartan-mcphub) / Tier-2 generic OpenAPI-to-MCP gateway
  → Private HTTPS + scoped credentials + CA verification
  → NOCA standalone Computer controller (:8000) on Windows / macOS / Linux target
```

Follow the three-tier MCP connector approach instead of adding bespoke plugins to Nadi or granting
shell access:

1. Check whether a pinned community MCP server (Tier 1) covers the controller's API and visual
   contract.
2. Otherwise, expose the controller's OpenAPI specification through a single generic OpenAPI-to-MCP
   gateway (Tier 2) behind `spartan-mcphub`.
3. **Start with the Computer controller (`:8000`) alone.** Defer NOCA's Browser and Terminal
   controllers until a concrete workflow requires them and you have reviewed their permissions
   separately.

## Bind Nadi to the MCP hub endpoint

Private and tailnet MCP endpoints are opt-in. Set `NADI_MCP_ALLOWED_HOSTS` in the **Nadi server
launch environment before startup** as a JSON array of `{ url, address, bearerEnv? }` objects:

```sh
export SPARTAN_MCPHUB_TOKEN='<bearer-token-for-mcphub>'
export NADI_MCP_ALLOWED_HOSTS='[{"url":"https://mcphub.example.ts.net/mcp","address":"100.64.0.10","bearerEnv":"SPARTAN_MCPHUB_TOKEN"}]'
```

Rules enforced by Nadi (`src/server/nadi/mcp/config.ts`):

- **`url`** must be the exact canonical Streamable HTTP endpoint (scheme, host, port, and path) with
  no wildcards, query strings, fragments, or embedded credentials.
- **`address`** must be a single literal private IPv4 or IPv6 address (loopback, RFC 1918,
  `100.64.0.0/10` Tailscale CGNAT, or IPv6 unique-local; no brackets or zone suffix). Link-local and
  cloud metadata addresses remain blocked, and every DNS answer must match `address`.
- **`bearerEnv`** is optional, **requires an `https:` URL**, and must be a valid uppercase
  environment variable name (`[A-Z_][A-Z0-9_]*`). It names an environment variable on the Nadi
  server process holding the bearer token for the MCP hub; missing tokens fail without sending a
  request.
- **Fail-closed parsing:** unknown keys, duplicate URLs, invalid addresses, or more than 32 entries
  disable all private bindings rather than applying a partial list.

After restarting Nadi with the updated environment:

1. Open **Settings → Tools & skills → MCP servers → Add server**.
2. Enter a server name and the exact `url` from `NADI_MCP_ALLOWED_HOSTS`, then click **Save**.
3. Click **Connect** to discover the catalog. Discovery uses Streamable HTTP with a 256 KiB per
   message/response limit, up to 8 POSTs, redirects refused, and a maximum 60-second timeout.

## Security and network boundary

- **Keep controller secrets at the gateway only.** NOCA controller credentials and any private CA
  certificates live exclusively on the OpenAPI-to-MCP gateway host. Never put controller tokens,
  keys, or CA material in Nadi chats, server URLs, `config.json`, bot agent files, or Nadi's
  environment.
- **Override NOCA's default `0.0.0.0` listener.** NOCA's standalone Computer controller defaults to
  binding all interfaces (`0.0.0.0`) and exposing protected API docs. Explicitly configure it to
  listen only on loopback (`127.0.0.1`) or the target machine's Tailscale address, never on LAN or
  public interfaces, and never behind Tailscale Funnel. Restrict port `:8000` with tailnet ACLs so
  only the gateway host can reach it.
- **Require authenticated schema discovery.** Configure the gateway to authenticate when fetching
  `/openapi.json` from the controller; do not open `/openapi.json` to unauthenticated callers.

## Authorization, approval, and 30-second state expiry

- **Grant explicit individual tools, read-only first.** Bots have no MCP access by default. In
  **Edit bot → Tools** (or `mcp:` in the bot's agent file), grant only read-only observation tools
  first. Verify observations end-to-end before deliberately opting into specific action tools. Avoid
  whole-server grants on remote desktops.
- **Understand `toolAccess` vs `requireApproval`:**
    - `toolAccess` (`"read"` or `"write"`, by exact tool name or glob) classifies tools for access
      checks.
    - **`requireApproval` (Ask before each call) is server-wide.** Enabling it on an MCP server
      prompts the owner before _every_ call on that server (including read-only observations) and
      denies background/programmatic callers. If you want unprompted observations alongside
      approval-gated mutations, expose read and write tools on separate MCP server entries or manage
      access through explicit per-tool grants.
- **Limits are not authorization.** Spend caps, rate limits, and call-count limits protect against
  runaway loops and cost spikes; they never replace explicit per-tool grants, private binding, or
  scoped controller credentials.
- **Account for NOCA's 30-second retained state window.** NOCA's Computer controller retains each
  observation's `state_id` for **30 seconds**. If a human approval prompt (**Ask before each call**)
  or a long model turn pauses past 30 seconds, the action will be rejected as expired—the bot must
  re-observe to get a fresh `state_id` before acting again.

## Visual response contract (critical)

Two runtime behaviors in Nadi's MCP stack require explicit gateway and exposure configuration so
screenshots and `state_id` metadata are not silently lost:

### 1. Never expose visual observation tools via `codemode`

Nadi's default MCP server exposure is `codemode`. **Do not** use `exposure: "codemode"` for visual
remote-desktop observation tools: nested Codemode calls in Pi Durable drop image blocks from tool
results.

In **Settings → Tools & skills → MCP servers → Edit**, set the server's default exposure to
**`direct`** or **`deferred`**, or set per-tool `toolExposure` overrides to `"direct"` or
`"deferred"` on every observation tool that returns a screenshot:

- **`direct`** places the tool directly in the model's tool list.
- **`deferred`** keeps the tool out of the initial prompt until the bot loads it with `tool_search`.

### 2. Fit screenshots inside Nadi's 1 MiB response cap via gateway JPEG conversion

Nadi limits every MCP execution response to **1 MiB** (`MAX_CALL_RESPONSE_BYTES` in
`src/server/nadi/mcp/connections.ts`) and discovery messages to **256 KiB**. Keep the global 1 MiB
cap unchanged—raising it widens every MCP execution response across all servers, including text and
initialization payloads.

Because base64 encoding expands binary data by ~33% (768 KiB raw already reaches 1 MiB base64 before
JSON framing), the OpenAPI-to-MCP gateway must:

1. **Resolve authenticated NOCA image artifacts at the gateway.** Never return raw controller
   artifact URLs or expect Nadi to fetch them directly.
2. **Convert and resize screenshots to bounded JPEG under 700 KB binary** (under ~950 KB base64),
   leaving headroom for JSON envelope and text metadata inside the 1 MiB limit.
3. **Preserve coordinate scaling metadata** (source display resolution, resized image resolution,
   and scale factor or offset) so coordinates picked from the resized JPEG map accurately back to
   the target desktop.

### 3. Return both an MCP `image` block and an explicit `text` block

Nadi's MCP content adapter (`@earendil-works/pi-mcp`) ignores `structuredContent` whenever standard
`content` blocks are present. If the gateway returns an `image` block and places `state_id` or
coordinate scaling only in `structuredContent`, the image arrives while `state_id` is dropped.

Every observation response from the gateway must return **both**:

1. A standard MCP `image` content block (`type: "image"`, `mimeType: "image/jpeg"`, base64 `data`).
2. An explicit MCP `text` content block containing the operational metadata in plain text or JSON:
    - `state_id`
    - target identifier (host / display)
    - coordinate mapping / scale (original dimensions, image dimensions, scale factor)
    - state expiry (`expires_at` or TTL in seconds)
    - action outcome or rejection reason

For example:

```json
{
    "content": [
        {
            "type": "image",
            "mimeType": "image/jpeg",
            "data": "<base64-jpeg-under-700kb-raw>"
        },
        {
            "type": "text",
            "text": "{\"state_id\":\"st_abc123\",\"target_id\":\"win-workstation:display0\",\"source_size\":[1920,1080],\"image_size\":[1280,720],\"scale_x\":1.5,\"scale_y\":1.5,\"expires_in_s\":30,\"outcome\":\"ok\"}"
        }
    ]
}
```

Nadi fences MCP text output as untrusted data and redacts known server bearer tokens before passing
results to the model. Never include upstream controller tokens in gateway text or image payloads.

## Cross-platform target checklists

Prepare the remote host before exposing its Computer controller (`:8000`) to the gateway:

### Windows

- Run the controller inside a dedicated **non-admin interactive user session** (signed-in desktop
  session, not a headless service in Session 0).
- Confirm **UI Automation** is enabled and reachable from that user session.
- Keep the desktop unlocked during active sessions; note that UAC secure desktop prompts cannot be
  controlled from a non-admin session.
- Bind `:8000` to loopback (`127.0.0.1`) or the Tailscale interface only, with TLS and scoped
  credentials.

### macOS

- Run the controller inside a dedicated **unlocked Aqua graphical user session** (lock screen and
  screen saver block capture and input).
- Grant **Screen Recording** and **Accessibility** permissions explicitly in **System Settings →
  Privacy & Security** to the exact runtime binary hosting the controller.
- Bind `:8000` to loopback (`127.0.0.1`) or the Tailscale interface only, with TLS and scoped
  credentials.

### Linux

- Run the controller inside a dedicated **X11** graphical session with `DISPLAY` and a readable
  `XAUTHORITY` exported to the controller process.
- Ensure a live session **D-Bus** (`DBUS_SESSION_BUS_ADDRESS`) and **AT-SPI2** accessibility bus are
  running (`ACCESSIBILITY_ENABLED=1`, `NO_AT_BRIDGE=0`, plus toolkit accessibility bridges as
  needed).
- Bind `:8000` to loopback (`127.0.0.1`) or the Tailscale interface only, with TLS and scoped
  credentials.

## End-to-end validation protocol

Run these checks after deploying the separate OpenAPI-to-MCP gateway behind `spartan-mcphub` and
connecting it in Nadi:

1. **Network and discovery preflight**
    - Verify the NOCA Computer controller (`:8000`) is unreachable from non-tailnet/public interfaces
      and rejects unauthenticated requests to `/openapi.json`.
    - Start Nadi with `NADI_MCP_ALLOWED_HOSTS` set, click **Connect** in **Settings → Tools & skills
      → MCP servers**, and confirm discovery succeeds within the 256 KiB message limit.
    - Verify visual observation tools use `direct` or `deferred` exposure (never `codemode`) and
      grant only read-only observation tools to a test bot.
2. **Observation through MCP hub → Nadi**
    - Trigger one observation call from the test bot.
    - Confirm the response stays under Nadi's 1 MiB execution cap and delivers **both** a readable
      JPEG `image` block **and** the explicit `text` block carrying `state_id`, target ID,
      coordinate scaling metadata, and 30-second expiry.
3. **One harmless state-bound action**
    - Grant one low-impact action tool (for example, moving the pointer or clicking an empty area of
      a scratch window).
    - Call it with the fresh `state_id` within 30 seconds and verify the action lands at the expected
      scaled coordinate on the remote desktop and returns an explicit text outcome.
4. **Expired-state rejection**
    - Capture a fresh `state_id`, wait longer than 30 seconds (simulating a human approval pause),
      and invoke the harmless action with the expired `state_id`.
    - Confirm the controller rejects the action as expired without delivering input, and that a fresh
      observation produces a new working `state_id`.
