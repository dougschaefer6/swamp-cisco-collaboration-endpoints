# @dougschaefer/cisco-collaboration-endpoints

Cisco RoomOS device and macro management for [Swamp](https://swamp.club) via the
Webex Control Hub cloud xAPI. The device model covers inventory, health checks,
xAPI command execution, configuration patches, status queries, and workspace
management, while the macro model handles the full lifecycle from save and
activate through fleet-wide deployment with per-device error isolation. Works
with Room Kit, Board, Desk, and codec endpoints, including devices running in
MTR mode where xAPI commands and macros remain fully functional even though the
configuration and status surfaces are reduced.

## Models

The extension ships two model types that share the same Webex access token. The
device model works against Control Hub's device and workspace records and the
xAPI proxy, and the macro model manages macro source and runtime state on one
device or across a fleet:

| Model Type                             | Description                                                                              |
| -------------------------------------- | ---------------------------------------------------------------------------------------- |
| `cisco-collaboration-endpoints-device` | Device inventory, health, xAPI commands, configuration, status, and workspace management |
| `cisco-collaboration-endpoints-macro`  | Macro save, activate, deploy, and fleet push with audit trails                           |

### cisco-collaboration-endpoints-device

The device model covers inventory, per-device health and status, xAPI command
execution, configuration changes and workspace lookups. Methods that change a
device note the record type they persist:

| Method             | Description                                                                                                                |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `list`             | List all devices in the org, with optional filters by product, connection status, tag, or type                             |
| `get`              | Get a single device by ID                                                                                                  |
| `getStatus`        | Query xAPI status values using specific paths safe for both native and MTR modes, persisted as a `device-status` resource  |
| `healthCheck`      | Connection status, firmware version, uptime, standby state, network info, and platform detection, persisted as `health`    |
| `executeCommand`   | Execute an xAPI command via the Webex cloud proxy, persisted as `command-result`; destructive commands need `confirm=true` |
| `setConfiguration` | Apply configuration patches in JSON Patch format, persisted as `config-change`                                             |
| `enableMacros`     | Enable the macro framework (auto-start/mode) on a device, persisted as `config-change`                                     |
| `listExtensions`   | List the UI extension panels installed on a device                                                                         |
| `exportExtensions` | Export a device's UI extensions configuration as XML                                                                       |
| `updateTags`       | Replace the device's tags in Control Hub                                                                                   |
| `listWorkspaces`   | List Webex workspaces with calendar and calling information                                                                |
| `getWorkspace`     | Get workspace details by ID                                                                                                |
| `sync`             | Refresh and persist the cached device inventory from Control Hub                                                           |

### cisco-collaboration-endpoints-macro

The macro model handles each step of the macro lifecycle individually, and
`deploy` and `deployFleet` chain those steps together for one device or many:

| Method           | Description                                                                                                                                  |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `list`           | List all macros on a device with names and activation state                                                                                  |
| `get`            | Retrieve a macro's source code from a device                                                                                                 |
| `save`           | Upload macro source to a device (with optional ES6 to ES5 transpile)                                                                         |
| `activate`       | Activate a saved macro, persisted as `macro-state`                                                                                           |
| `deactivate`     | Deactivate a macro without removing it, persisted as `macro-state`                                                                           |
| `remove`         | Remove a macro from a device                                                                                                                 |
| `restartRuntime` | Restart the device's macro runtime, persisted as `runtime-restart`                                                                           |
| `deploy`         | Full lifecycle deployment: enable macro mode, optionally remove existing, save, activate, and restart the runtime; stops after a failed save |
| `deployFleet`    | Deploy a macro to multiple devices with error isolation per device                                                                           |
| `sync`           | Refresh and persist the cached macro inventory                                                                                               |

## Installation

Both model types come in one package from the swamp registry:

```bash
swamp extension pull @dougschaefer/cisco-collaboration-endpoints
```

## Setup

The extension authenticates against the Webex Control Hub API with a single
bearer access token. You can use a token from a Webex Service App (recommended
for production) or a personal access token for testing. The extension does not
refresh the token; see [Token lifetime](#token-lifetime).

1. Create a Webex integration or service app at
   [developer.webex.com](https://developer.webex.com). Grant only the scopes for
   the methods you will run. A token with `spark:xapi_commands` can run any xAPI
   command on every device it can see, so leave that scope (and the write
   scopes) off tokens used only for inventory and health checks. The full set
   is:

   - `spark:devices_read`, `spark:devices_write` (device inventory and metadata)
   - `spark:xapi_statuses`, `spark:xapi_commands` (xAPI status queries and
     command execution)
   - `spark-admin:devices_read`, `spark-admin:devices_write` (admin-level device
     operations)
   - `spark:workspaces_read` (workspace listing)

2. Create a Swamp vault and store the access token:

```bash
swamp vault create local_encryption webex
swamp vault put webex access-token    # prompts for the value
```

3. Create a model instance, wiring credentials from vault:

```bash
swamp model create @dougschaefer/cisco-collaboration-endpoints-device cisco-devices \
  --global-arg accessToken='${{ vault.get(webex, access-token) }}'
```

`accessToken` is the only required global argument. `baseUrl` defaults to
`https://webexapis.com/v1`; pass `--global-arg baseUrl=...` only to point at a
different Webex API root. Create the macro model the same way with
`@dougschaefer/cisco-collaboration-endpoints-macro`.

4. Run methods against the instance:

```bash
swamp model method run cisco-devices list
swamp model method run cisco-devices healthCheck --input deviceId=<usableId>
```

Every per-device method takes `deviceId`; use the `usableId` that `list` or
`sync` writes for the device.

## Identifying Device Models

`list` and `get` return one flat collection that holds both endpoints and the
peripherals attached to them, discriminated by the `type` field: `roomdesk` is
the codec or desk device, and `camera`, `microphone`, `monitor`, `accessory`,
and `controlsystem` are the components hanging off it. Filter on
`type == "roomdesk"` when you want one record per room; the peripherals are
joined back to their parent through `workspaceId` or `placeId`. Code that
iterates the whole collection as though every row were an endpoint will see
peripheral names such as `Cisco Quad Camera` sitting beside `Cisco Room Kit EQ`
and read them as vague model data, when in fact that is the peripheral's actual
product name.

The `product` field carries the Cisco marketing model name (`Cisco Room Kit EQ`,
`Cisco Codec Pro`, `Cisco Desk Pro`), and that is as specific as the identity
gets. There is no orderable SKU or part number for the endpoint itself: over
xAPI, `SystemUnit.ProductId` returns the same string as `product`,
`SystemUnit.ProductPlatform` returns the short form, `SystemUnit.ProductType`
returns a coarse class such as `Cisco Codec`, and `SystemUnit.Hardware.Module`
exposes only a serial number and a compatibility level.

Peripherals do carry a hardware part number, but only through xAPI and only when
queried against the parent codec. `Peripherals.ConnectedDevice[*].HardwareInfo`
returns Cisco's board identifier (`73-101864-0` for a Room Navigator, for
example) alongside the peripheral's serial number, type, and MAC address.
MTR-mode devices filter this path and return nothing for it, so read peripherals
from natively registered endpoints.

Products reported for third-party equipment come from EDID and USB descriptors
rather than from Cisco, which is why display rows arrive as strings like
`SAM SAMSUNG` or `EXN Extron HDMI`. Nothing in Control Hub improves those
values.

## API Compatibility

All device and macro operations use the Webex Control Hub REST API at
`https://webexapis.com/v1`, specifically the `/v1/devices`, `/v1/xapi/command`,
`/v1/xapi/status`, `/v1/deviceConfigurations`, and `/v1/workspaces` endpoints.

MTR-mode devices accept xAPI commands normally through the cloud proxy. The
`include_for_extension` flag that limits certain configurations and statuses in
MTR mode only applies to config and status queries, not to commands, so macro
lifecycle operations (save, activate, remove, restart runtime) work on MTR
devices the same as native RoomOS. `healthCheck` queries a fixed set of status
paths that MTR-mode devices also expose (`SystemUnit.Software.Version`,
`SystemUnit.Uptime`, `Standby.State`, `Network.1.IPv4.Address`,
`SystemUnit.State.System`). `getStatus` has no default: it queries exactly the
`statusPaths` you pass (1 to 10), so on MTR-mode devices choose paths that are
not filtered there.

### Token lifetime

Every call uses `accessToken` exactly as stored; nothing refreshes it. When the
token expires, methods fail with HTTP 401 until the token in the vault is
replaced, so schedule the rotation alongside the token's expiry.

### Timeouts, throttling, and paging

Every request carries a 30-second deadline, so a codec that never answers an
xAPI call fails the method with a timeout message instead of holding it until
swamp's own limit. A 429 response is retried up to three times, waiting for the
`Retry-After` the server sends (capped at 30 seconds) or an exponential backoff.
A 5xx is retried the same way for idempotent requests (reads and configuration
patches) but never for an xAPI command POST, which may already have run on the
device.

List calls follow the `Link` header for at most 20 pages of 100. When a list
reaches that cap with more rows left, the method logs it and every row it wrote
carries `listTruncated: true`, so a workflow can tell a capped listing from the
whole org. `baseUrl` may be given with or without the trailing `/v1`; every
endpoint is built from the same versioned root.

### Destructive commands

`executeCommand` refuses `SystemUnit.FactoryReset`, `SystemUnit.Boot`,
`SystemUnit.SoftReset`, `SystemUnit.SoftwareUpgrade`, the other commands in
`DESTRUCTIVE_COMMANDS` (device.ts, which also lists `Security.Persistency`,
`Webex.Registration.Start`, `Security.FIPSMode.Activate` (activating FIPS mode
factory-resets the device), and `Peripherals.Purge`), and any command whose last
segment starts with `Delete`, `Remove`, `Clear`, or `Reset` (`Delete`,
`DeleteAll`, `DeleteEntry`, `RemoveAll`, `Audio.Setup.Reset`, ...) unless the
call passes `confirm: true`. `Provisioning.RoomType.Activate` and
`Webex.Deregister` are in the list too, and a listed command is matched on
segment boundaries anywhere in the name, so `xCommand.SystemUnit.Boot` is gated
as well. `Peripherals.Pairing.Unpair` is on the list.

A small allow-set of routine commands is checked before the last-segment rule
and always runs without `confirm`, because each one only dismisses on-screen UI,
restarts a timer, resets the video matrix, drops external-source entries from
the share tray, or clears the notification list, and none changes device
configuration: `Standby.ResetTimer`, `Standby.ResetHalfwakeTimer`,
`UserInterface.Message.Prompt.Clear`, `UserInterface.Message.Alert.Clear`,
`UserInterface.Message.TextLine.Clear`, `UserInterface.Message.Rating.Clear`,
`UserInterface.Message.TextInput.Clear`, `UserInterface.WebView.Clear`,
`Video.Matrix.Reset`, `UserInterface.Presentation.ExternalSource.Remove`,
`UserInterface.Presentation.ExternalSource.RemoveAll`, and
`SystemUnit.Notifications.RemoveAll` (`ROUTINE_COMMANDS` in device.ts). The
match is exact after canonicalisation.

The gate covers `executeCommand` only. A macro runs on the device with the macro
runtime's own access to the xAPI, so a macro saved and activated through the
macro model can call any command, including gated ones. That is inherent to the
xAPI token scope: a token that can save macros can reach every command
indirectly, so grant `spark:xapi_commands` only where that is acceptable.

The command name is canonicalised once, and that single string drives both the
gate and the request URL: it is trimmed, split on any run of whitespace or dots,
and rejoined with dots, so `SystemUnit .Boot` and `SystemUnit\tBoot` are gated
as `SystemUnit.Boot` and sent as `SystemUnit.Boot`. Each segment must be plain
ASCII letters and digits; a name with an empty segment, a slash, a
percent-escape, or a look-alike or invisible character is refused before
anything is sent.

### Secrets in recorded arguments and results

The device always gets the real values. The `command-result` record (arguments
and the device's response), the `config-change` record, the `device-status`
record written by `getStatus`, and the `xapiStatus` field of the `health` record
written by `healthCheck` store secrets as `[redacted]`, using this rule. Status
values can carry credentials (an `HttpFeedback[n].URL` with `user:pass@` or
`?token=`, a `UserInterface.WebView` URL), so they get the same treatment.

**Secret names.** A name is split into words on camelCase boundaries, `_`, `-`,
`.`, `/` and whitespace, after URL-decoding (`+` counts as a space). It is
secret only when:

- its **last** word is one of `password`, `passphrase`, `passwd`, `pwd`, `pw`,
  `pass`, `passcode`, `secret`, `token`, `key`, `apikey`, `credential`,
  `credentials`, `psk`, `pin`, `pincode`, `otp`, `cookie`, `bearer`,
  `signature`, `sig`, `authorization`, `auth`, or `jsessionid` (its last two
  words joined also count, so `PassPhrase` and `ApiKey` qualify). The last word
  may carry trailing digits (`password1`) or a plural `s` (`Secrets`, `Tokens`),
  except that `pin` takes neither (`Pin1` and `Pins` are GPIO pins) and `key`
  takes no plural (`OptionKeys`); a trailing version word such as `_v2` is
  ignored; or
- its last two words are a secret word followed by `value`, `hash`, `data`,
  `string` or `text` (`tokenValue`, `PasswordHash`, `secretData`); or
- its last two words are `community name`, or one of `activation`, `access`,
  `host`, `pairing`, `verification` or `auth` followed by `code`.

So `Password`, `ApiKey`, `X-Auth-Token`, `CommunityName` and `HostCode` are
secret, while `Keyboard`, `KeyTones`, `OptionKeys`, `InactivityTimeout`,
`Authentication`, `PassphraseChangeRequired`, `Bypass`, `Author`, `Pin1` and
`DisplayValue` are not. `code`, `sid` and `p` are secret only as URL or form
parameter names, never as object keys or header names, so `code: 200` survives.
For a configuration patch the rule is applied to the last dotted segment of the
path before `/sources`
(`NetworkServices.SNMP.CommunityName/sources/configured/value` →
`CommunityName`).

**What is redacted.**

- Under an object key with a secret name, every string and number leaf (booleans
  and `null` are kept).
- In a pair object (`{Key|Name|Header|Field, Value|Val|Data}`, any case) whose
  name is secret, the value. The name field itself is never redacted, so
  `Headers[].Key` survives.
- In a tuple (`["Authorization", …]`) whose first element is a secret name,
  every following element.
- Inside any other string:
  - JSON text (starting with `{` or `[`) is parsed, redacted by these rules, and
    re-serialised, and so is each balanced `{…}`/`[…]` span inside prose that
    parses as JSON (at most 20 spans of at most 64 KiB per string, and at most
    64 opening brackets tried, so a string of stray brackets stays cheap to
    scan), so values under secret keys there are redacted too, including arrays
    and objects;
  - PEM `PRIVATE KEY` blocks, through the END line, or to the end of the string
    when the END line is missing;
  - `Basic <x>` anywhere when `x` looks like base64 (8 or more of
    `[A-Za-z0-9+/=]` containing a digit, `+`, `/` or `=`, or decoding to text
    with a `:`), and `Bearer <x>` when `x` is 16 or more token characters
    containing a digit or a dot, so prose such as "Basic settings" or "Bearer
    arms" is kept (an `Authorization:` header line is always redacted);
  - `"name": value`, `'name': value` and `"name" => value` fragments with a
    secret name;
  - XML elements with a secret local name, with or without a `prefix:`
    (`<ns:Password>`), including CDATA and nested child content; ordinary
    elements are searched for secret children;
  - `Name: value` header text with a secret name (also `Name：value`), on its
    own line or inline (`curl -H "Authorization: …"`), with the value optionally
    quoted and redacted through the closing quote;
  - URL userinfo after `scheme://`, `//`, `sip:`/`sips:` (`sip:user:pass@host`)
    or a bare `user:pass@host`, with any non-`@` characters in the password
    (`/`, `:`, `#`); a bare form needs a host that looks like a hostname (has a
    dot), `localhost`, or an IP address, so text such as `Ops:Daily@HQ` is kept,
    and a URI scheme such as `sip:alice@host` or `mailto:` is not taken for a
    user;
  - well-known self-identifying tokens anywhere: GitHub (`ghp_`, `gho_`, `ghu_`,
    `ghs_`, `ghr_`, `github_pat_`), Slack (`xoxb-`, `xoxp-`, `xoxa-`, `xoxs-`),
    `sk-` API keys (only at a token boundary, so `mtr-sk-bratislava-room-01` is
    kept), AWS access key ids (`AKIA` + 16), and JWTs (`eyJ…` with two dots);
  - command-line flags with a secret name: any `--password x` or `--token=x`,
    and a single-dash flag only as `-pwd=x` or `-pwd "x"`, so prose such as
    "-Pass through" is kept;
  - `name=value` parameters at the start or after `?`, `&`, `#`, `;`, whitespace
    or an encoded `&`/`?` (query strings, fragments, matrix parameters and form
    bodies) and XML attributes, when the name is secret or is `code`, `sid`, or
    `p`. A quoted value (`password="x"`, `token='x'`, `password = "x"`) is
    redacted through its closing quote, and `Authorization=Bearer x` loses the
    whole credential.

**This is best-effort pattern matching, not a guarantee.** The rules catch the
common shapes credentials take in xAPI arguments and responses, but a secret in
an unusual format can get through: double-escaped JSON, percent-encoded JSON in
a URL, pair objects whose name field is not `Key`/`Name`/`Header`/`Field` (or is
not a string), plural `Keys`, and tokens with no recognisable name, scheme or
prefix. Treat `command-result` and `config-change` data as sensitive, and
restrict who can read this model's data accordingly.

### What records do not redact

`macro` records store the full macro source as read from or saved to the device,
and `ui-extensions` records store the full UI-extension XML. Macro code can
embed tokens or passwords, and UI-extension XML can hold web-app launcher URLs
with credentials in them. Neither is scrubbed, so keep secrets out of macro
source and launcher URLs, and treat this model's data as sensitive.

### Pre-flight check

The live `webex-api-reachable` check runs before every method that changes a
device or a macro, including `updateTags` and `deactivate`.

### Paging origin

List calls follow a `Link: rel="next"` URL only when it has the same scheme,
host, and port as the configured API root, so the bearer token is never sent to
another host. A foreign link ends the listing, which is then flagged
`listTruncated`.

## Records and lifetimes

Every record the extension writes has a bounded lifetime, short for inventory
and status snapshots and longer for change and deployment history, and an
instance name built from the device or workspace id so repeated runs update the
same record:

| Spec              | Instance name                                  | Lifetime |
| ----------------- | ---------------------------------------------- | -------- |
| `device`          | `<displayName>-<last 12 of usableId>`          | 7d       |
| `workspace`       | `<displayName>-<last 8 of id>`                 | 7d       |
| `device-status`   | `device-status-<last 12 of deviceId>`          | 1d       |
| `health`          | `health-<last 12 of deviceId>`                 | 1d       |
| `config-change`   | `config-<id>` / `macros-enabled-<id>`          | 90d      |
| `command-result`  | `cmd-<command>-<last 12 of deviceId>`          | 30d      |
| `ui-extensions`   | `ui-ext-<id>` / `ui-ext-export-<id>`           | 30d      |
| `macro`           | `<last 12>-<hash6>-<macroName>-<mhash6>`       | 30d      |
| `macro-state`     | `state-<last 12>-<hash6>-<macroName>-<mhash6>` | 30d      |
| `runtime-restart` | `runtime-restart-<last 12 of deviceId>`        | 30d      |
| `deployment`      | `<last 8>-<macroName>-<timestamp>[-<n>]`       | 90d      |

Inventory records expire so a retired device or workspace stops reading as
current state; re-run `sync` (or `list`) on a schedule to keep them fresh.

For macros, `<last 12>` is the last 12 characters of the device id and `<hash6>`
is a 6-hex hash of the full id, so two devices whose ids end alike still get
separate records; `<mhash6>` is a 6-hex hash of the exact macro name, so names
that sanitize alike (`My_Macro` and `my-macro`) stay apart. `deployFleet` adds
the entry's index to each `deployment` name, so null entries in one run never
overwrite each other.

`macro-state` is the source of truth for whether a macro is on a device and
running. `activate`, `deactivate`, and `remove` write it (`present`, `active`,
`removed`); `remove` writes a tombstone with `present: false` and
`removed: true`. The `macro` record is a snapshot of what `list`, `sync`, `get`,
`save`, or `deploy` last saw, and its `active` flag is not updated by those
three methods.

## Upgrading to 2026.12.14.1

Release 2026.12.14.1 changes stored records, argument handling and the
destructive-command gate, so existing definitions and workflows that read this
model's data should be checked against the list below before upgrading:

- The `clientId`, `clientSecret`, and `refreshToken` global arguments are
  removed. They were never used, because no token refresh was ever implemented.
  The upgrade drops them from existing definitions; you can delete the matching
  vault entries.
- `healthCheck`, `enableMacros`, `setConfiguration`, `executeCommand`,
  `activate`, `deactivate`, and `restartRuntime` previously returned their
  results without persisting them. They now write `health`, `config-change`,
  `command-result`, `macro-state`, and `runtime-restart` records.
- `get` and `updateTags` now name device records the same way as `list` and
  `sync` (display name plus the last 12 characters of `usableId`), so one device
  has one record. Records written under the old `get` name (last 8 of the
  serial) are no longer updated and expire with the new lifetime.
- `executeCommand` refuses destructive commands, including any `*.Delete*`,
  `*.Remove*`, or `*.Clear*` command, without `confirm: true`, and rejects
  command names with empty, `.` or `..` segments.
- `command-result` and `config-change` records store secret-looking argument and
  configuration values as `[redacted]`.
- `deactivate`, `remove`, and `deploy`'s `removeExisting` step treat only the
  device's own "no such macro" reason (an HTTP 400 or 409 whose `message` or
  `errors[].description` is exactly that reason) as an absent macro. A Webex 404
  (the device id is wrong), 401, 403 and every other error now propagate instead
  of being read as "already gone".
- `remove` writes a `macro-state` tombstone, and `macro-state` gains `present`
  and `removed`.
- `executeCommand` canonicalises the command name once (see Destructive
  commands) and records the canonical name; malformed names are refused, and
  `Security.FIPSMode.Activate` and `Peripherals.Purge` need `confirm: true`. The
  stored `result` is redacted as well as the arguments.
- Secret detection uses the last-word name rule described under "Secrets in
  recorded arguments and results", so ordinary fields such as `Keyboard`,
  `Authentication` or `code` are stored as-is. `Reset*` commands,
  `Provisioning.RoomType.Activate`, `Webex.Deregister` and
  `Peripherals.Pairing.Unpair` need `confirm: true`; the routine commands in
  `ROUTINE_COMMANDS` (UI dismissals, standby timer resets, `Video.Matrix.Reset`,
  external-source removal, `SystemUnit.Notifications.RemoveAll`) run without it.
- `getStatus` (`device-status`) and `healthCheck` (`health.xapiStatus`) store
  their status results redacted.
- Macro `get` fails without writing when the device returns no macro with that
  name, instead of writing a record with empty content. `list` and `sync` skip
  macro rows that have no `Name` and log how many they skipped.
- Macro record names change from `<last 8 of deviceId>-<macroName>` to
  `<last 12>-<hash6>-<macroName>-<mhash6>`; records under the old names expire.
- List calls stop at a `Link` URL on another origin and flag the listing
  truncated.
- `deploy` and `deployFleet` stop after a failed save instead of activating and
  restarting the runtime.
- Device and workspace records keep only the documented API fields and gain
  `listTruncated`; every spec now has a bounded lifetime instead of `infinite`.

## Null device ids

Since April 27, 2026 the Webex Devices API may return `null` for a device's
`id`, `webexDeviceId`, and `callingDeviceId`. The extension handles that in
three places. `list`, `sync`, `get`, and `updateTags` write every device with
two extra fields: `usableId`, which is `id`, else `webexDeviceId`, else `null`,
and `idMissing`, which is true when neither is present. A device with no usable
id is still written to inventory (named from its serial) instead of failing the
run. `callingDeviceId` is not used as a fallback because it addresses Webex
Calling APIs, not RoomOS xAPI.

Every method that targets one device refuses an empty, `null`, or `undefined`
device id before making a request, with an error that names the method and
points at `usableId`. `deployFleet` accepts null entries and records each one as
a failed deployment with a single `validateDeviceId` step, then carries on with
the rest of the fleet.

When wiring device ids through CEL, read `attributes.usableId` rather than
`attributes.id`.

## License

MIT. See [LICENSE](LICENSE.txt).
