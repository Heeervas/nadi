# Run and access Computer apps

Computer apps run as supervised foreground processes inside Nadi's shared Docker Computer. They use
one of ten reserved ports, `12100–12109`. Nadi does not ship a standalone homepage on `12100`; it is
an ordinary app port. The built-in watchdog (`/opt/nadi/app-home/app_runtime.py`) manages enrolled
apps. To publish an app, ask a Computer bot to follow the `noid-app-publishing` skill. The app binds
to `0.0.0.0` inside the Computer, uses the `PORT` supplied by the watchdog, and keeps its working
directory under `/home/nadi`. Registering an app does not enroll it: the watchdog also needs a valid
`launch/<port>.json` file.

## Enable the internal Docker bridge

The app bridge is opt-in. Nadi verifies and attaches the bridge, but it does not create the network
or publish Computer ports directly on the Host.

1. On the Docker engine that runs the Computer, create an internal bridge:

    ```bash
    docker network create --internal nadi-apps-net
    ```

2. Set `NADI_COMPUTER_APP_NETWORK=nadi-apps-net` in the Nadi server's launch environment. Restart
   Nadi with its launcher or service manager so it reads the new setting.
3. For an existing Computer, open **Settings → Computer → Recreate computer** to apply the
   attachment. Restarting Nadi alone does not change an existing container's network. Wait for
   maintenance to finish before checking app status.

## Expose only the apps you want to reach

Nadi does not bundle a reverse proxy for `12100–12109`. MagicDNS resolves the Host's name on your
Tailscale network; it does not forward these ports. Use a private HTTPS reverse proxy that can
reach both tailnet clients and the internal Docker bridge. For example:

```text
Tailnet browser → https://<tailnet-host>:12102/ → Caddy → http://nadi-computer:12102/
```

Attach a Caddy container to `nadi-apps-net` for the upstream and give it a separate frontend
network for incoming traffic. Publish **Caddy's** frontend port only on the Docker Host's tailnet
address; do not bind it on all interfaces or publish the Computer's ports. Restrict access to the
intended users and ports with tailnet access rules. Do not use Tailscale Funnel for this setup.

A minimal Caddy site for one port looks like this after you replace the placeholders and supply
readable certificate and key files. Use the full MagicDNS hostname for `<tailnet-host>` and a
browser-trusted certificate for that name. Generate a password hash with `caddy hash-password`.

```caddyfile
https://<tailnet-host>:12102 {
    tls /certs/tailnet.crt /certs/tailnet.key
    basic_auth {
        app-user <password-hash>
    }
    reverse_proxy nadi-computer:12102 {
        header_up -Authorization
        header_up -Cookie
    }
}
```

Repeat the site and frontend mapping for each port you want to expose in `12100–12109`, keeping the
listener and upstream port numbers the same. Substitute your Computer container's name if it is
not `nadi-computer`. Keep the TLS certificate current. With another private proxy, keep the same
HTTPS, port mapping, and authentication pattern. Signing in to Nadi does not sign you in to the
proxy or the apps. Because cookies are shared by hostname across ports, Nadi's `pocket_auth` cookie
is sent by the browser to same-host app ports; strip `Cookie` (or Nadi's auth cookie) before
forwarding, and use a separate hostname configured via **Public host** for apps that need their own
cookies. Only publish mutually trusted apps on the same hostname.

## Use the Apps extension

The built-in **Apps** extension is off by default and available only to the owner. Turn it on in
**Settings → Extensions → Apps**, then open **Apps**. The page lists all ten slots, including open
listeners, registered apps, and free slots. It shows discovered routes where available. Checking
status or clicking **Refresh** does not wake a stopped Computer. If the bridge is not configured,
follow the bridge setup above. If it is detached, verify the bridge and recreate the Computer.
If the Computer is stopped, choose **Start Computer**. Apps checks whether active enrolled apps
are listening, and offers **Retry** if they are not ready in time. If the image is outdated, use
**Settings → Computer → Recreate computer** to apply the current image before checking app status.

To start the Computer when Nadi starts, turn on **Settings → Computer → Start Computer automatically
when Nadi starts** and click **Save**. It is off by default. Saving does not start or stop the
Computer, and idle stopping still works as before.

By default, links use the hostname in the browser's Nadi URL (`location.hostname`). When you open
Nadi at its MagicDNS name, **Open** points to `https://<tailnet-host>:<port>/`, regardless of the
port Nadi itself uses. On `localhost` or `127.0.0.1`, the default link keeps the page's scheme.
If you open Nadi locally but reach apps over the tailnet, or if your proxy uses a different
hostname, enter the proxy hostname in **Public host**, without a scheme, port, or path. The override
uses HTTPS; it does not configure the proxy or make an app reachable.

**Restart** asks the watchdog to stop only a verified enrolled app (`--stop <port>`) and then runs
one watchdog tick. An unenrolled listener is shown as observed and is never force-killed. If an app
stays closed after a restart, check its watchdog log under `run/<port>/runtime-port-home.log` in
the registry directory.

## Check older installations

The watchdog reads `/home/nadi/.local/share/nadi-apps/`. It does not automatically migrate an
older `noid-apps` registry. Back up the old registry before moving enrollments, and use canonical
`/home/nadi/...` paths in `launch/<port>.json`, not the `/home/noid/...` compatibility path.
Keep the launch directory and the corresponding registry entry in agreement. If you might restore
an older image that shipped a homepage on `12100`, use `12101–12109` for apps you need after that
[image restore](computer-image-recovery.md).
