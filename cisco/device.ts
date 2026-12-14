import { z } from "npm:zod@4.3.6";
import {
  assertDeviceId,
  canonicalCommand,
  dropRetiredGlobalArgs,
  MAX_PAGES,
  patchDeviceConfig,
  redactPatch,
  redactSecrets,
  sanitizeId,
  usableDeviceId,
  webexApi,
  WebexGlobalArgsSchema,
  webexPaginate,
  xapiCommand,
  xapiStatus,
} from "./_client.ts";

/**
 * `@dougschaefer/cisco-collaboration-endpoints-device` — Cisco RoomOS device management via Webex Control Hub
 *
 * ═══════════════════════════════════════════════════════════════════════
 * WEBEX CONTROL HUB API REFERENCE
 * ═══════════════════════════════════════════════════════════════════════
 *
 * Base URL: https://webexapis.com/v1
 * Auth: Bearer access token from globalArguments (vault-sourced). The model
 *   uses it as stored and never refreshes it; rotate it in the vault.
 *
 * Key API surfaces used by this model and the companion `@dougschaefer/cisco-collaboration-endpoints-macro` model:
 *
 * DEVICES API
 *   GET    /devices              — List all devices in the org (paginated, Link header)
 *   GET    /devices/{id}         — Get a single device by ID
 *   PATCH  /devices/{id}         — Update device metadata (displayName, tags)
 *   DELETE /devices/{id}         — Deactivate/remove a device from Control Hub
 *
 * xAPI COMMAND EXECUTION (cloud proxy — works on connected devices in any mode)
 *   POST   /xapi/command/{commandName}   — Execute an xAPI command on a device
 *     Body: { deviceId, arguments: {}, body?: string }
 *     Macro-relevant commands:
 *       Macros.Macro.Save       — Upload macro source (body = JS code, args: Name, Overwrite, Transpile)
 *       Macros.Macro.Activate   — Enable a saved macro
 *       Macros.Macro.Deactivate — Disable without removing
 *       Macros.Macro.Remove     — Delete a macro from the device
 *       Macros.Macro.Get        — List/retrieve macros (args: Name="*", Content="True"|"False")
 *       Macros.Runtime.Restart  — Restart the macro runtime engine
 *
 * xAPI STATUS QUERIES
 *   GET    /xapi/status?deviceId={id}&name={path}  — Query device status values
 *     Accepts up to 10 name params per request.
 *     Safe paths for all modes: SystemUnit.Software.Version, SystemUnit.Uptime,
 *       Standby.State, Network.1.IPv4.Address, Peripherals.ConnectedDevice
 *
 * DEVICE CONFIGURATIONS API (JSON Patch)
 *   PATCH  /deviceConfigurations?deviceId={id}
 *     Content-Type: application/json-patch+json
 *     Body: [{ op: "replace", path: "Config.Path/sources/configured/value", value: "..." }]
 *     Macro-relevant configs:
 *       Macros.Mode              — "On" to enable the macro engine
 *       Macros.AutoStart         — "On" to auto-run macros on boot
 *
 * WORKSPACES API
 *   GET    /workspaces           — List workspaces (rooms/spaces with assigned devices)
 *   GET    /workspaces/{id}      — Get workspace details
 *
 * LOCATIONS API
 *   GET    /locations            — List physical locations
 *
 * ═══════════════════════════════════════════════════════════════════════
 * MTR MODE — xAPI AVAILABILITY RULES
 * ═══════════════════════════════════════════════════════════════════════
 *
 * When a Cisco device runs Microsoft Teams Rooms (MTR), the RoomOS xAPI schema
 * uses the `include_for_extension: "mtr"` flag to control which Configurations
 * and Statuses are exposed. This flag does NOT apply to Commands or Events.
 *
 * COMMANDS (0% tagged): Commands are base RoomOS platform operations available
 *   in ALL modes — Webex native, MTR, Zoom, etc. All macro lifecycle commands
 *   (Save, Activate, Remove, Get, Runtime.Restart) work on MTR devices through
 *   the cloud xAPI. Macros run in the RoomOS layer underneath the Teams app.
 *
 * CONFIGURATIONS (~83% tagged for MTR): Settings tagged with include_for_extension
 *   are available in MTR mode. Untagged configs (like Conference.DefaultCall.Protocol)
 *   are managed by the Teams application and not exposed through xAPI.
 *   Macro-relevant configs (Macros.Mode, Macros.AutoStart) ARE available in MTR mode.
 *
 * STATUSES (~70% tagged for MTR): Tagged statuses respond normally. Untagged ones
 *   will timeout or return empty. CRITICAL: wildcard status queries that hit
 *   untagged paths cause timeouts on MTR devices. Always use specific named
 *   status paths (e.g., "SystemUnit.Software.Version") instead of broad wildcards.
 *
 * EVENTS (0% tagged): Like commands, events are base platform. The macro engine
 *   can subscribe to xAPI events normally in MTR mode.
 *
 * PRACTICAL NOTES FOR MTR MACRO DEVELOPMENT:
 *   - The macro engine runs in the RoomOS layer, below the Teams application
 *   - Macros can use xapi.Config, xapi.Status, xapi.Command, xapi.Event normally
 *   - Some xapi.Status reads will timeout if the path isn't MTR-tagged — wrap
 *     status reads in a timeout helper (e.g., Promise.race with a 5s deadline)
 *   - Use PascalCase xAPI paths: xapi.Status.SystemUnit.Software.Version.get()
 *   - Macro files must be .js (not .json) — RoomOS won't load JSON as macros
 *   - The macro engine transpiles ES6+ to ES5 internally (Transpile: "True")
 *   - xapi.Command.Presentation.Stop() takes no args or ConnectorId (integer),
 *     NOT PresentationSource strings
 *   - Call state detection: use xapi.Status.SystemUnit.State.System.get() and
 *     check for "InCall", not xapi.Status.Call.NumberOfActiveCalls (nonexistent)
 *   - Older firmware (e.g., 26.3.1.5) may have slower xAPI response times in
 *     MTR mode compared to native mode — build in timeouts and retries
 *
 * Source: Cisco roomos.cisco.com schema + doc/MTR/APIAndCustomizations.md
 */

const optStr = () => z.string().nullable().optional();

/** The method context every device method receives. */
type Ctx = {
  globalArgs: z.infer<typeof WebexGlobalArgsSchema>;
  logger: { info: (msg: string, vars?: Record<string, unknown>) => void };
  writeResource: (
    type: string,
    name: string,
    data: unknown,
  ) => Promise<unknown>;
};

/**
 * A Devices API row. Every field the Webex Devices API documents is declared;
 * anything else is dropped rather than stored unchecked.
 */
const DeviceSchema = z.object({
  // Since 2026-04-27 the Devices API may return null for all three ids.
  id: optStr(),
  webexDeviceId: optStr(),
  callingDeviceId: optStr(),
  /** id, else webexDeviceId — the value to pass as deviceId; null if neither. */
  usableId: optStr(),
  /** true when the API returned neither id nor webexDeviceId. */
  idMissing: z.boolean().optional(),
  displayName: z.string(),
  product: z.string(),
  type: optStr(),
  placeId: optStr(),
  workspaceId: optStr(),
  personId: optStr(),
  orgId: optStr(),
  locationId: optStr(),
  workspaceLocationId: optStr(),
  capabilities: z.array(z.unknown()).nullable().optional(),
  permissions: z.array(z.unknown()).nullable().optional(),
  tags: z.array(z.string()).nullable().optional(),
  ip: optStr(),
  activeInterface: optStr(),
  mac: optStr(),
  primarySipUrl: optStr(),
  sipUrls: z.array(z.unknown()).nullable().optional(),
  serial: optStr(),
  software: optStr(),
  upgradeChannel: optStr(),
  created: optStr(),
  firstSeen: optStr(),
  lastSeen: optStr(),
  managedBy: optStr(),
  devicePlatform: optStr(),
  connectionStatus: optStr(),
  errorCodes: z.array(z.unknown()).nullable().optional(),
  plannedMaintenance: z.unknown().optional(),
  /** true when the list call that wrote this row hit the page cap. */
  listTruncated: z.boolean().optional(),
});

/** Keep only the declared device fields, so the stored row matches the schema. */
function pickDeclared(
  shape: Record<string, unknown>,
  row: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(shape)) {
    if (row[k] !== undefined) out[k] = row[k];
  }
  return out;
}

/**
 * Annotate a Devices API record with `usableId` (id, else webexDeviceId) and
 * `idMissing`, so CEL consumers address devices by a field that is never
 * silently null.
 */
function annotateDevice(
  device: Record<string, unknown>,
): Record<string, unknown> {
  const usableId = usableDeviceId(device);
  return pickDeclared(DeviceSchema.shape, {
    ...device,
    displayName: (device.displayName as string | null) ?? "",
    product: (device.product as string | null) ?? "",
    usableId,
    idMissing: usableId === null,
  });
}

/**
 * The one instance name for a device record, used by list, sync, get and
 * updateTags alike: display name plus the last 12 characters of its usable
 * id, else of its serial, else `fallback` — never a crash on a null id.
 */
export function deviceInstanceName(
  device: Record<string, unknown>,
  fallback: string,
): string {
  const tail = (usableDeviceId(device) ?? (device.serial as string) ?? "")
    .slice(-12) || fallback;
  return sanitizeId(`${(device.displayName as string) || "device"}-${tail}`);
}

/**
 * The one instance name for a workspace record (listWorkspaces and
 * getWorkspace): display name plus the last 8 characters of its id, else
 * `fallback` when the API returned no id.
 */
export function workspaceInstanceName(
  ws: Record<string, unknown>,
  fallback: string,
): string {
  const id = typeof ws.id === "string" ? ws.id.trim() : "";
  const tail = id.slice(-8) || fallback;
  return sanitizeId(`${(ws.displayName as string) || "workspace"}-${tail}`);
}

/** Last 12 characters of a device id, sanitized, for per-device record names. */
function idTail(deviceId: string): string {
  return sanitizeId(deviceId.trim()).slice(-12);
}

/**
 * xAPI commands that wipe, reboot or reflash a device. executeCommand runs
 * them only with confirm=true. Matched case-insensitively on the dotted
 * name, with spaces treated as dots.
 */
export const DESTRUCTIVE_COMMANDS = [
  "SystemUnit.FactoryReset",
  "SystemUnit.Boot",
  "SystemUnit.SoftReset",
  "SystemUnit.SoftwareUpgrade",
  "SystemUnit.ProductPlatform.Set",
  "Macros.Macro.RemoveAll",
  "UserInterface.Extensions.Clear",
  "Provisioning.CompleteUpgrade",
  "Security.Session.Terminate",
  "Security.Persistency",
  "Webex.Registration.Start",
  // RoomOS: activating FIPS mode factory-resets the device.
  "Security.FIPSMode.Activate",
  "Peripherals.Purge",
  "Provisioning.RoomType.Activate",
  "Webex.Deregister",
  "Peripherals.Pairing.Unpair",
];

/**
 * Routine commands that the Delete/Remove/Clear/Reset last-segment rule would
 * otherwise refuse. They dismiss on-screen UI, restart a timer, reset the
 * video matrix, drop external-source entries from the share tray or clear
 * the notification list, and change no device configuration, so they run
 * without confirm. Compared after
 * {@link canonicalCommand}, case-insensitively. A command on this list is
 * never also on {@link DESTRUCTIVE_COMMANDS}.
 */
export const ROUTINE_COMMANDS = [
  "Standby.ResetTimer",
  "Standby.ResetHalfwakeTimer",
  "UserInterface.Message.Prompt.Clear",
  "UserInterface.Message.Alert.Clear",
  "UserInterface.Message.TextLine.Clear",
  "UserInterface.Message.Rating.Clear",
  "UserInterface.Message.TextInput.Clear",
  "UserInterface.WebView.Clear",
  "Video.Matrix.Reset",
  "UserInterface.Presentation.ExternalSource.Remove",
  "UserInterface.Presentation.ExternalSource.RemoveAll",
  "SystemUnit.Notifications.RemoveAll",
];

/**
 * true when `command`, after {@link canonicalCommand}, is (or is nested
 * under) a destructive command, or when
 * its last segment deletes, removes, clears or resets something: `*.Delete*`
 * (Delete, DeleteAll, DeleteEntry, ...), `*.Remove*`, `*.Clear*` or
 * `*.Reset*` (e.g. Audio.Setup.Reset). Commands on {@link ROUTINE_COMMANDS}
 * are checked first and are never gated.
 */
export function isDestructiveCommand(command: string): boolean {
  let norm: string;
  try {
    norm = canonicalCommand(command).toLowerCase();
  } catch {
    // A name that cannot be canonicalised is never sent; gate it anyway.
    return true;
  }
  const last = norm.split(".").pop() ?? "";
  if (ROUTINE_COMMANDS.some((c) => c.toLowerCase() === norm)) return false;
  if (
    last.startsWith("delete") || last.startsWith("clear") ||
    last.startsWith("remove") || last.startsWith("reset")
  ) {
    return true;
  }
  // Match anywhere on segment boundaries, so a prefixed spelling such as
  // xCommand.SystemUnit.Boot is gated too.
  const dotted = `.${norm}.`;
  return DESTRUCTIVE_COMMANDS.some((c) =>
    dotted.includes(`.${c.toLowerCase()}.`)
  );
}

/**
 * Write every device from a list call. Rows with no usable id are still
 * written (flagged idMissing) so inventory stays complete, and counted.
 */
async function writeDeviceRows(
  devices: Array<Record<string, unknown>>,
  truncated: boolean,
  context: {
    logger: { info: (msg: string, vars?: Record<string, unknown>) => void };
    writeResource: (
      type: string,
      name: string,
      data: unknown,
    ) => Promise<unknown>;
  },
): Promise<unknown[]> {
  const handles = [];
  let missing = 0;
  for (const [i, device] of devices.entries()) {
    const row: Record<string, unknown> = {
      ...annotateDevice(device),
      listTruncated: truncated,
    };
    if (row.idMissing) missing++;
    handles.push(
      await context.writeResource(
        "device",
        deviceInstanceName(device, `noid-${i}`),
        row,
      ),
    );
  }
  if (truncated) {
    context.logger.info(
      "Device list truncated at {pages} pages — more devices exist than were written; narrow the filters. Rows carry listTruncated=true",
      { pages: MAX_PAGES },
    );
  }
  if (missing > 0) {
    context.logger.info(
      "{n} device(s) returned with no id or webexDeviceId — written with idMissing=true; xAPI methods cannot target them",
      { n: missing },
    );
  }
  return handles;
}

/**
 * A Workspaces API row. Scalar fields are declared; the nested calling,
 * calendar and device-hosted-meetings objects are kept as opaque values.
 */
const WorkspaceSchema = z.object({
  id: optStr(),
  displayName: z.string(),
  orgId: optStr(),
  locationId: optStr(),
  workspaceLocationId: optStr(),
  floorId: optStr(),
  capacity: z.number().nullable().optional(),
  type: optStr(),
  sipAddress: optStr(),
  created: optStr(),
  hotdeskingStatus: optStr(),
  supportedDevices: optStr(),
  devicePlatform: optStr(),
  health: z.unknown().optional(),
  calling: z.unknown().optional(),
  calendar: z.unknown().optional(),
  deviceHostedMeetings: z.unknown().optional(),
  indoorNavigation: z.unknown().optional(),
  /** true when the list call that wrote this row hit the page cap. */
  listTruncated: z.boolean().optional(),
});

/** Keep only declared workspace fields. */
function workspaceRow(
  ws: Record<string, unknown>,
  truncated?: boolean,
): Record<string, unknown> {
  const row = pickDeclared(WorkspaceSchema.shape, {
    ...ws,
    displayName: (ws.displayName as string | null) ?? "",
  });
  if (truncated !== undefined) row.listTruncated = truncated;
  return row;
}

const DeviceStatusSchema = z.object({
  deviceId: z.string(),
  statusPaths: z.array(z.string()),
  result: z.unknown().optional(),
  queriedAt: z.string().optional(),
});

const HealthSchema = z.object({
  deviceId: z.string(),
  displayName: optStr(),
  product: optStr(),
  connectionStatus: optStr(),
  software: optStr(),
  upgradeChannel: optStr(),
  devicePlatform: optStr(),
  isMtr: z.boolean(),
  serial: optStr(),
  mac: optStr(),
  ip: optStr(),
  tags: z.array(z.string()).nullable().optional(),
  errorCodes: z.array(z.unknown()).nullable().optional(),
  lastSeen: optStr(),
  /** The xAPI status response, or { error } when the status query failed. */
  xapiStatus: z.unknown(),
  checkedAt: z.string(),
});

const ConfigChangeSchema = z.object({
  deviceId: z.string(),
  patches: z.array(z.object({ path: z.string(), value: z.string() })),
  patchesApplied: z.number(),
  appliedAt: z.string(),
});

const CommandResultSchema = z.object({
  deviceId: z.string(),
  command: z.string(),
  arguments: z.unknown().optional(),
  confirmed: z.boolean(),
  result: z.unknown(),
  executedAt: z.string(),
});

const UiExtensionsSchema = z.object({
  deviceId: z.string(),
  extensions: z.record(z.string(), z.unknown()).optional(),
  panelCount: z.number().optional(),
  xml: z.string().optional(),
  byteLength: z.number().optional(),
  pulledAt: z.string().optional(),
  exportedAt: z.string().optional(),
});

/**
 * `@dougschaefer/cisco-collaboration-endpoints-device` model — Cisco
 * RoomOS device management via Webex Control Hub. List enumerates the
 * fleet of registered endpoints with product type, workspace binding,
 * and connectivity state. Get returns full device detail including
 * software, network, and platform attributes. getStatus issues xAPI
 * status queries against specific named paths (e.g.,
 * `SystemUnit.Software.Version`, `Conference.DoNotDisturb`) so workflows can
 * poll telemetry without retrieving the full device body; avoid wildcards,
 * which time out on MTR-mode devices. enableMacros
 * gates macro execution on a device — RoomOS ships with macros
 * disabled by default and requires explicit activation per endpoint.
 */
export const model = {
  type: "@dougschaefer/cisco-collaboration-endpoints-device",
  version: "2026.12.14.2",
  globalArguments: WebexGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "Device ids are nullable (Webex Devices API change effective " +
        "2026-04-27); rows gain usableId, idMissing and listTruncated. Removes " +
        "the unused clientId, clientSecret and refreshToken global arguments " +
        "(no token refresh was ever implemented). get and updateTags now name " +
        "device records like list/sync (display name + last 12 of usableId). " +
        "healthCheck, enableMacros, setConfiguration and executeCommand now " +
        "persist health, config-change and command-result records. " +
        "executeCommand refuses destructive commands, including any *.Delete*, " +
        "*.Remove* or *.Clear* command, Security.Persistency and " +
        "Webex.Registration.Start, without confirm=true, and rejects command " +
        "names with empty, . or .. segments. command-result and config-change " +
        "store secret-looking argument and configuration values as [redacted], " +
        "including credential header lines, URL userinfo and secret query " +
        "parameters; the stored result is redacted too, and the command name is " +
        "canonicalised once for both the gate and the URL (Security.FIPSMode." +
        "Activate, Peripherals.Purge, Provisioning.RoomType.Activate, " +
        "Webex.Deregister, Peripherals.Pairing.Unpair and any Delete*, " +
        "Remove*, Clear* or Reset* last segment are gated, except the routine " +
        "UI/timer commands in ROUTINE_COMMANDS, e.g. Standby.ResetTimer and " +
        "UserInterface.Message.Prompt.Clear). getStatus and healthCheck " +
        "store their status results redacted. Secret " +
        "detection uses a last-word name rule (see README). List paging stops at a Link URL on another origin and " +
        "flags the listing truncated. " +
        "Inventory and telemetry records have bounded lifetimes.",
      upgradeAttributes: dropRetiredGlobalArgs,
    },
    {
      toVersion: "2026.12.14.2",
      description:
        "License metadata only. No change to globalArguments, methods or resource data.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  resources: {
    device: {
      description:
        "Cisco RoomOS device registered to Webex Control Hub — codecs, boards, desk devices, and room navigators. Expires after 7 days so retired devices age out; re-run sync to refresh.",
      schema: DeviceSchema,
      lifetime: "7d" as const,
      garbageCollection: 10,
    },
    workspace: {
      description:
        "Webex workspace (room/space) with assigned devices, calendar integration, and calling configuration. Expires after 7 days.",
      schema: WorkspaceSchema,
      lifetime: "7d" as const,
      garbageCollection: 10,
    },
    "device-status": {
      description:
        "xAPI status values read back from a RoomOS endpoint — the raw response body keyed by the requested status paths, so a workflow can reference telemetry (product identifiers, uptime, peripherals) that the Control Hub device record does not carry.",
      schema: DeviceStatusSchema,
      lifetime: "1d" as const,
      garbageCollection: 10,
    },
    health: {
      description:
        "healthCheck result for one device — Control Hub metadata (connection status, software, platform, MTR flag) plus MTR-safe xAPI status values.",
      schema: HealthSchema,
      lifetime: "1d" as const,
      garbageCollection: 10,
    },
    "config-change": {
      description:
        "Configuration patches applied to a device by setConfiguration or enableMacros — the audit record of what was set and when.",
      schema: ConfigChangeSchema,
      lifetime: "90d" as const,
      garbageCollection: 20,
    },
    "command-result": {
      description:
        "Result of one xAPI command run by executeCommand — command, arguments, whether a destructive command was confirmed, and the device's response.",
      schema: CommandResultSchema,
      lifetime: "30d" as const,
      garbageCollection: 20,
    },
    "ui-extensions": {
      description:
        "UI Extensions (in-room controls) pulled from a RoomOS device — custom panels, action buttons, and web-app launchers as configured on the endpoint, retrieved via the 'UserInterface Extensions List' xAPI command (the extraction analog of macro retrieval).",
      schema: UiExtensionsSchema,
      lifetime: "30d" as const,
      garbageCollection: 10,
    },
  },
  methods: {
    list: {
      description:
        "List all devices in the Webex org. Optionally filter by product type, connection status, or tag.",
      arguments: z.object({
        product: z.string().optional().describe(
          "Filter by product name (e.g., 'Cisco Codec Pro', 'Cisco Room Kit Pro')",
        ),
        connectionStatus: z.string().optional().describe(
          "Filter by connection status: connected, disconnected, connected_with_issues",
        ),
        tag: z.string().optional().describe("Filter by device tag"),
        type: z.string().optional().describe(
          "Filter by device type: roomdesk, phone, accessory, camera",
        ),
      }),
      execute: async (args: Record<string, string | undefined>, context: {
        globalArgs: z.infer<typeof WebexGlobalArgsSchema>;
        logger: { info: (msg: string, vars?: Record<string, unknown>) => void };
        writeResource: (
          type: string,
          name: string,
          data: unknown,
        ) => Promise<unknown>;
      }) => {
        const params: Record<string, string> = {};
        if (args.product) params.product = args.product;
        if (args.connectionStatus) {
          params.connectionStatus = args.connectionStatus;
        }
        if (args.tag) params.tag = args.tag;
        if (args.type) params.type = args.type;

        context.logger.info("Listing devices (filters: {filters})", {
          filters: JSON.stringify(params),
        });
        const { items: devices, truncated } = await webexPaginate(
          "/devices",
          context.globalArgs,
          params,
        );

        context.logger.info("Found {count} devices", { count: devices.length });

        return {
          dataHandles: await writeDeviceRows(devices, truncated, context),
        };
      },
    },

    get: {
      description: "Get detailed information about a specific device by ID.",
      arguments: z.object({
        deviceId: z.string().describe("Webex device ID"),
      }),
      execute: async (args: { deviceId: string }, context: {
        globalArgs: z.infer<typeof WebexGlobalArgsSchema>;
        logger: { info: (msg: string, vars?: Record<string, unknown>) => void };
        writeResource: (
          type: string,
          name: string,
          data: unknown,
        ) => Promise<unknown>;
      }) => {
        const id = assertDeviceId(args.deviceId, "get");
        context.logger.info("Getting device {id}", { id });
        const device = (await webexApi(
          `/devices/${encodeURIComponent(id)}`,
          context.globalArgs,
        )) as Record<string, unknown>;

        const handle = await context.writeResource(
          "device",
          deviceInstanceName(device, idTail(id)),
          annotateDevice(device),
        );

        context.logger.info("Retrieved device {name}", {
          name: device.displayName,
        });

        return { dataHandles: [handle] };
      },
    },

    getStatus: {
      description:
        "Query xAPI status values from a device. Use specific paths (e.g., 'SystemUnit.Software.Version') rather than broad wildcards for MTR devices.",
      arguments: z.object({
        deviceId: z.string().describe("Webex device ID"),
        statusPaths: z.array(z.string()).min(1).max(10).describe(
          "Status paths to query (max 10). Examples: SystemUnit.Software.Version, SystemUnit.Uptime, Standby.State",
        ),
      }),
      execute: async (
        args: { deviceId: string; statusPaths: string[] },
        context: {
          globalArgs: z.infer<typeof WebexGlobalArgsSchema>;
          logger: {
            info: (msg: string, vars?: Record<string, unknown>) => void;
          };
          writeResource: (
            type: string,
            name: string,
            data: unknown,
          ) => Promise<unknown>;
        },
      ) => {
        context.logger.info("Querying {count} status paths on device {id}", {
          count: args.statusPaths.length,
          id: args.deviceId,
        });
        const result = await xapiStatus(
          args.deviceId,
          context.globalArgs,
          ...args.statusPaths,
        );

        const name = `device-status-${idTail(args.deviceId)}`;
        const handle = await context.writeResource("device-status", name, {
          deviceId: args.deviceId,
          statusPaths: args.statusPaths,
          // Status values can carry credentials (HttpFeedback URLs, WebView URLs).
          result: redactSecrets(result.result),
          queriedAt: new Date().toISOString(),
        });

        context.logger.info(
          "Queried {count} status paths on device {id}",
          { count: args.statusPaths.length, id: args.deviceId },
        );

        return { dataHandles: [handle] };
      },
    },

    enableMacros: {
      description:
        "Enable the macro runtime on a device by setting Macros.Mode=On and Macros.AutoStart=On.",
      arguments: z.object({
        deviceId: z.string().describe("Webex device ID"),
      }),
      execute: async (args: { deviceId: string }, context: Ctx) => {
        context.logger.info("Enabling macros on device {id}", {
          id: args.deviceId,
        });
        const patches = [
          { path: "Macros.Mode/sources/configured/value", value: "On" },
          { path: "Macros.AutoStart/sources/configured/value", value: "On" },
        ];
        await patchDeviceConfig(
          args.deviceId,
          context.globalArgs,
          patches.map((p) => ({ op: "replace", ...p })),
        );

        const handle = await context.writeResource(
          "config-change",
          `macros-enabled-${idTail(args.deviceId)}`,
          {
            deviceId: args.deviceId,
            patches: patches.map(redactPatch),
            patchesApplied: patches.length,
            appliedAt: new Date().toISOString(),
          },
        );

        context.logger.info("Enabled macros on device {id}", {
          id: args.deviceId,
        });

        return { dataHandles: [handle] };
      },
    },

    healthCheck: {
      description:
        "Run a health check on a device — queries connection status, firmware version, uptime, standby state, and network address. Uses specific status paths safe for both native and MTR mode devices.",
      arguments: z.object({
        deviceId: z.string().describe("Webex device ID"),
      }),
      execute: async (args: { deviceId: string }, context: Ctx) => {
        const id = assertDeviceId(args.deviceId, "healthCheck");
        context.logger.info("Running health check on device {id}", { id });
        // Get device metadata from Devices API
        const device = (await webexApi(
          `/devices/${encodeURIComponent(id)}`,
          context.globalArgs,
        )) as Record<string, unknown>;

        // Query MTR-safe status paths
        const statusPaths = [
          "SystemUnit.Software.Version",
          "SystemUnit.Uptime",
          "Standby.State",
          "Network.1.IPv4.Address",
          "SystemUnit.State.System",
        ];

        let statusResult: Record<string, unknown> = {};
        try {
          statusResult = await xapiStatus(
            args.deviceId,
            context.globalArgs,
            ...statusPaths,
          );
        } catch (e) {
          statusResult = { error: (e as Error).message };
        }

        const isMtr = (device.devicePlatform as string || "")
          .toLowerCase()
          .includes("mtr");

        context.logger.info("Health check on {name} ({product})", {
          name: device.displayName,
          product: device.product,
        });

        const handle = await context.writeResource(
          "health",
          `health-${idTail(id)}`,
          {
            deviceId: id,
            displayName: device.displayName,
            product: device.product,
            connectionStatus: device.connectionStatus,
            software: device.software,
            upgradeChannel: device.upgradeChannel,
            devicePlatform: device.devicePlatform,
            isMtr,
            serial: device.serial,
            mac: device.mac,
            ip: device.ip,
            tags: device.tags,
            errorCodes: device.errorCodes,
            lastSeen: device.lastSeen,
            xapiStatus: redactSecrets(statusResult),
            checkedAt: new Date().toISOString(),
          },
        );

        return { dataHandles: [handle] };
      },
    },

    setConfiguration: {
      description:
        "Set one or more device configurations via JSON Patch. Use the path format " +
        "'Config.Path/sources/configured/value'. On MTR devices, only configs tagged " +
        "with include_for_extension='mtr' are available. The device gets the real " +
        "values; the config-change record stores a value as [redacted] when the last " +
        "dotted segment of its path before /sources is secret. " +
        "A name is secret only when its last word (names split on camelCase, _, -, . and /) is " +
        "password, passphrase, passwd, pwd, pw, pass, passcode, secret, token, key, apikey, " +
        "credential(s), psk, pin, pincode, otp, cookie, bearer, signature, sig, authorization, " +
        "auth or jsessionid, or its last two words are community+name or " +
        "activation/access/host/pairing/verification/auth+code. " +
        "Other values are scrubbed for embedded credentials (header lines, URL " +
        "userinfo and secret parameters, Bearer/Basic tokens, PEM private keys).",
      arguments: z.object({
        deviceId: z.string().describe("Webex device ID"),
        patches: z.array(z.object({
          path: z.string().describe(
            "Configuration path (e.g., 'Macros.Mode/sources/configured/value')",
          ),
          value: z.string().describe("Configuration value to set"),
        })).min(1).describe("Array of configuration patches to apply"),
      }),
      execute: async (
        args: {
          deviceId: string;
          patches: Array<{ path: string; value: string }>;
        },
        context: Ctx,
      ) => {
        context.logger.info("Applying {count} config patches to device {id}", {
          count: args.patches.length,
          id: args.deviceId,
        });
        const ops = args.patches.map((p) => ({
          op: "replace" as const,
          path: p.path,
          value: p.value,
        }));

        await patchDeviceConfig(args.deviceId, context.globalArgs, ops);

        context.logger.info(
          "Applied {count} config patches to device {id}",
          { count: args.patches.length, id: args.deviceId },
        );

        const handle = await context.writeResource(
          "config-change",
          `config-${idTail(args.deviceId)}`,
          {
            deviceId: args.deviceId,
            // Values on secret-looking paths (passwords, keys, PSKs, tokens)
            // are sent to the device but never stored.
            patches: args.patches.map(redactPatch),
            patchesApplied: args.patches.length,
            appliedAt: new Date().toISOString(),
          },
        );

        return { dataHandles: [handle] };
      },
    },

    executeCommand: {
      description:
        "Execute an xAPI command on a device via the Webex cloud API and " +
        "persist the response as a command-result record. Commands work in all " +
        "device modes (native, MTR, Zoom). Destructive commands " +
        "(SystemUnit.FactoryReset, SystemUnit.Boot, SystemUnit.SoftReset, " +
        "SystemUnit.SoftwareUpgrade, the others in DESTRUCTIVE_COMMANDS, and " +
        "any command whose last segment starts with Delete, Remove, Clear or " +
        "Reset, except the routine UI/timer commands in ROUTINE_COMMANDS) " +
        "are refused unless " +
        "confirm=true. The device gets the real arguments; the command-result " +
        "record stores arguments and result with secrets as [redacted]. " +
        "A name is secret only when its last word (names split on camelCase, _, -, . and /) is " +
        "password, passphrase, passwd, pwd, pw, pass, passcode, secret, token, key, apikey, " +
        "credential(s), psk, pin, pincode, otp, cookie, bearer, signature, sig, authorization, " +
        "auth or jsessionid, or its last two words are community+name or " +
        "activation/access/host/pairing/verification/auth+code. " +
        "Under a secret key, string and number leaves are redacted (booleans " +
        "and null kept); in {Key/Name/Header/Field, Value/Val/Data} pairs and " +
        "[name, value] tuples only the value is redacted. Strings are scrubbed " +
        "for JSON and XML secrets, Name: value header text, URL userinfo, secret " +
        "parameters (plus code, sid and p in URLs and form bodies), credential-" +
        "looking Basic (base64) and Bearer (16+ chars with a digit or dot) " +
        "tokens, PEM private keys, quoted values, embedded JSON spans, XML " +
        "elements and attributes, userinfo (sip and dotless hosts too), CLI " +
        "flags and well-known token formats (GitHub, Slack, sk-, AKIA, JWT). " +
        "Secret words may carry trailing digits or a plural s, or be followed by " +
        "value/hash/data/string/text. String scrubbing " +
        "is best-effort; treat command-result data as sensitive. For" +
        " macro-specific commands, prefer the @dougschaefer/cisco-" +
        "collaboration-endpoints-macro model methods.",
      arguments: z.object({
        deviceId: z.string().describe("Webex device ID"),
        command: z.string().describe(
          "xAPI command name (e.g., 'Audio.Volume.Set', 'Standby.Activate', 'SystemUnit.Boot')",
        ),
        commandArgs: z.string().optional().describe(
          "Command arguments as JSON string (e.g., '{\"Level\": 50}')",
        ),
        body: z.string().optional().describe(
          "Command body content (used by commands like Macros.Macro.Save)",
        ),
        confirm: z.boolean().optional().describe(
          "Required (true) to run a destructive command such as SystemUnit.FactoryReset or SystemUnit.Boot. Ignored for other commands.",
        ),
      }),
      execute: async (
        args: {
          deviceId: string;
          command: string;
          commandArgs?: string;
          body?: string;
          confirm?: boolean;
        },
        context: Ctx,
      ) => {
        context.logger.info("Executing {cmd} on device {id}", {
          cmd: args.command,
          id: args.deviceId,
        });
        // One canonical name drives both the gate and the request URL.
        const command = canonicalCommand(args.command);
        const destructive = isDestructiveCommand(command);
        if (destructive && args.confirm !== true) {
          throw new Error(
            `executeCommand: ${command} wipes, reboots, reflashes or deletes on the device and is refused without confirm=true.`,
          );
        }
        let cmdArgs: Record<string, unknown> | undefined;
        if (args.commandArgs) {
          try {
            cmdArgs = JSON.parse(args.commandArgs);
          } catch {
            throw new Error(
              'executeCommand: commandArgs is not valid JSON (expected an object such as {"Level": 50})',
            );
          }
        }
        const result = await xapiCommand(
          command,
          args.deviceId,
          context.globalArgs,
          cmdArgs,
          args.body,
        );

        context.logger.info("Executed {cmd} on device {id}", {
          cmd: command,
          id: args.deviceId,
        });

        const handle = await context.writeResource(
          "command-result",
          `cmd-${sanitizeId(command)}-${idTail(args.deviceId)}`,
          {
            deviceId: args.deviceId,
            command,
            // Argument values under secret-looking keys are never stored.
            arguments: cmdArgs === undefined
              ? undefined
              : redactSecrets(cmdArgs),
            confirmed: destructive,
            // A command's response can echo credentials too.
            result: redactSecrets(result),
            executedAt: new Date().toISOString(),
          },
        );

        return { dataHandles: [handle] };
      },
    },

    listExtensions: {
      description:
        "Pull the UI Extensions (in-room controls — custom panels, action/home-screen buttons, and web-app launchers) configured on a device, via the 'UserInterface Extensions List' xAPI command. The extraction analog of macro retrieval (Macros.Macro.Get): captures the device's configured extension set so panels can be backed up, audited, or redeployed to other endpoints.",
      arguments: z.object({
        deviceId: z.string().describe("Webex device ID"),
      }),
      execute: async (
        args: { deviceId: string },
        context: {
          globalArgs: z.infer<typeof WebexGlobalArgsSchema>;
          logger: {
            info: (msg: string, vars?: Record<string, unknown>) => void;
          };
          writeResource: (
            type: string,
            name: string,
            data: unknown,
          ) => Promise<unknown>;
        },
      ) => {
        context.logger.info("Listing UI extensions on device {id}", {
          id: args.deviceId,
        });
        const result = (await xapiCommand(
          "UserInterface.Extensions.List",
          args.deviceId,
          context.globalArgs,
          {},
        )) as Record<string, unknown>;

        // The xAPI response nests the configured set under result.Extensions
        // (Panel[], plus Version/ConfigId); fall back to result itself.
        const inner = (result.result as Record<string, unknown>) || {};
        const extensions = (inner.Extensions as Record<string, unknown>) ||
          inner;
        const panelsRaw = (extensions as Record<string, unknown>)?.Panel;
        const panelCount = Array.isArray(panelsRaw) ? panelsRaw.length : 0;

        context.logger.info(
          "Pulled UI extensions from device {id}: {count} panel(s)",
          { id: args.deviceId, count: panelCount },
        );

        const handle = await context.writeResource(
          "ui-extensions",
          `ui-ext-${idTail(args.deviceId)}`,
          {
            deviceId: args.deviceId,
            extensions: inner,
            panelCount,
            pulledAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    exportExtensions: {
      description:
        "Export the FULL UI Extensions definition (panel XML) from a device via 'UserInterface Extensions Export' with EmbedData=On — the redeploy-grade backup analog of macro.get (full source). Returns the complete XML (ALL panels/extensions on the device, not a single one) which can be saved to a .xml file and installed on another device. Pair with listExtensions (inventory/metadata) to know what's present first.",
      arguments: z.object({
        deviceId: z.string().describe("Webex device ID"),
      }),
      execute: async (
        args: { deviceId: string },
        context: {
          globalArgs: z.infer<typeof WebexGlobalArgsSchema>;
          logger: {
            info: (msg: string, vars?: Record<string, unknown>) => void;
          };
          writeResource: (
            type: string,
            name: string,
            data: unknown,
          ) => Promise<unknown>;
        },
      ) => {
        context.logger.info("Exporting UI extensions XML from device {id}", {
          id: args.deviceId,
        });
        const result = (await xapiCommand(
          "UserInterface.Extensions.Export",
          args.deviceId,
          context.globalArgs,
          { EmbedData: "On" },
        )) as Record<string, unknown>;

        // EmbedData=On returns the full panel XML as a string in result.Data.
        const inner = (result.result as Record<string, unknown>) || {};
        const xml = (inner.Data as string) ?? (inner.data as string) ?? "";
        const byteLength = xml.length;

        context.logger.info(
          "Exported UI extensions XML from device {id}: {bytes} bytes",
          { id: args.deviceId, bytes: byteLength },
        );

        const handle = await context.writeResource(
          "ui-extensions",
          `ui-ext-export-${idTail(args.deviceId)}`,
          {
            deviceId: args.deviceId,
            xml,
            byteLength,
            exportedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    updateTags: {
      description:
        "Update tags on a device. Tags are used for organizing and filtering devices in Control Hub and can be used to target fleet operations.",
      arguments: z.object({
        deviceId: z.string().describe("Webex device ID"),
        tags: z.array(z.string()).describe(
          "Complete list of tags to set on the device (replaces existing tags)",
        ),
      }),
      execute: async (
        args: { deviceId: string; tags: string[] },
        context: {
          globalArgs: z.infer<typeof WebexGlobalArgsSchema>;
          logger: {
            info: (msg: string, vars?: Record<string, unknown>) => void;
          };
          writeResource: (
            type: string,
            name: string,
            data: unknown,
          ) => Promise<unknown>;
        },
      ) => {
        const id = assertDeviceId(args.deviceId, "updateTags");
        context.logger.info(
          "Replacing tags on device {id} with {count} tag(s)",
          {
            id,
            count: args.tags.length,
          },
        );
        const device = (await webexApi(
          `/devices/${encodeURIComponent(id)}`,
          context.globalArgs,
          {
            method: "PATCH",
            body: { tags: args.tags },
          },
        )) as Record<string, unknown>;

        const handle = await context.writeResource(
          "device",
          deviceInstanceName(device, idTail(id)),
          annotateDevice(device),
        );

        context.logger.info("Updated tags on device {id}: {tags}", {
          id: args.deviceId,
          tags: args.tags.join(", "),
        });

        return { dataHandles: [handle] };
      },
    },

    listWorkspaces: {
      description:
        "List Webex workspaces (rooms/spaces) in the org. Workspaces represent physical locations with assigned devices, calendar integration, and calling configuration.",
      arguments: z.object({
        displayName: z.string().optional().describe(
          "Filter by workspace display name (partial match)",
        ),
        workspaceLocationId: z.string().optional().describe(
          "Filter by workspace location ID",
        ),
        calling: z.string().optional().describe(
          "Filter by calling type: freeCalling, hybridCalling, webexCalling, thirdPartySipCalling",
        ),
      }),
      execute: async (
        args: Record<string, string | undefined>,
        context: {
          globalArgs: z.infer<typeof WebexGlobalArgsSchema>;
          logger: {
            info: (msg: string, vars?: Record<string, unknown>) => void;
          };
          writeResource: (
            type: string,
            name: string,
            data: unknown,
          ) => Promise<unknown>;
        },
      ) => {
        const params: Record<string, string> = {};
        if (args.displayName) params.displayName = args.displayName;
        if (args.workspaceLocationId) {
          params.workspaceLocationId = args.workspaceLocationId;
        }
        if (args.calling) params.calling = args.calling;

        context.logger.info("Listing workspaces (filters: {filters})", {
          filters: JSON.stringify(params),
        });
        const { items: workspaces, truncated } = await webexPaginate(
          "/workspaces",
          context.globalArgs,
          params,
        );

        context.logger.info("Found {count} workspaces", {
          count: workspaces.length,
        });
        if (truncated) {
          context.logger.info(
            "Workspace list truncated at {pages} pages — more workspaces exist than were written; narrow the filters. Rows carry listTruncated=true",
            { pages: MAX_PAGES },
          );
        }

        const handles = [];
        for (const [i, ws] of workspaces.entries()) {
          const handle = await context.writeResource(
            "workspace",
            workspaceInstanceName(ws, `noid-${i}`),
            workspaceRow(ws, truncated),
          );
          handles.push(handle);
        }
        return { dataHandles: handles };
      },
    },

    sync: {
      description:
        "Refresh the device inventory — re-runs list and writes all devices to resources so CEL can reference current state. Use on a schedule to keep inventory fresh.",
      arguments: z.object({
        product: z.string().optional().describe(
          "Filter by product name (e.g., 'Cisco Codec Pro')",
        ),
        connectionStatus: z.string().optional().describe(
          "Filter by connection status: connected, disconnected, connected_with_issues",
        ),
        tag: z.string().optional().describe("Filter by device tag"),
        type: z.string().optional().describe(
          "Filter by device type: roomdesk, phone, accessory, camera",
        ),
      }),
      execute: async (args: Record<string, string | undefined>, context: {
        globalArgs: z.infer<typeof WebexGlobalArgsSchema>;
        logger: { info: (msg: string, vars?: Record<string, unknown>) => void };
        writeResource: (
          type: string,
          name: string,
          data: unknown,
        ) => Promise<unknown>;
      }) => {
        const params: Record<string, string> = {};
        if (args.product) params.product = args.product;
        if (args.connectionStatus) {
          params.connectionStatus = args.connectionStatus;
        }
        if (args.tag) params.tag = args.tag;
        if (args.type) params.type = args.type;

        context.logger.info("Sync: refreshing devices (filters: {filters})", {
          filters: JSON.stringify(params),
        });
        const { items: devices, truncated } = await webexPaginate(
          "/devices",
          context.globalArgs,
          params,
        );

        context.logger.info(
          "Sync: refreshed {count} devices",
          { count: devices.length },
        );

        return {
          dataHandles: await writeDeviceRows(devices, truncated, context),
        };
      },
    },

    getWorkspace: {
      description: "Get detailed information about a specific workspace by ID.",
      arguments: z.object({
        workspaceId: z.string().describe("Webex workspace ID"),
      }),
      execute: async (args: { workspaceId: string }, context: {
        globalArgs: z.infer<typeof WebexGlobalArgsSchema>;
        logger: { info: (msg: string, vars?: Record<string, unknown>) => void };
        writeResource: (
          type: string,
          name: string,
          data: unknown,
        ) => Promise<unknown>;
      }) => {
        context.logger.info("Getting workspace {id}", { id: args.workspaceId });
        const ws = (await webexApi(
          `/workspaces/${encodeURIComponent(args.workspaceId)}`,
          context.globalArgs,
        )) as Record<string, unknown>;

        const handle = await context.writeResource(
          "workspace",
          workspaceInstanceName(ws, args.workspaceId.slice(-8)),
          workspaceRow(ws),
        );

        context.logger.info("Retrieved workspace {name}", {
          name: ws.displayName,
        });

        return { dataHandles: [handle] };
      },
    },
  },

  checks: {
    "webex-api-reachable": {
      description:
        "Verify the Webex API token is valid and the Control Hub is reachable before running mutating commands.",
      labels: ["live"],
      appliesTo: [
        "setConfiguration",
        "executeCommand",
        "enableMacros",
        "updateTags",
      ],
      execute: async (context: {
        globalArgs: z.infer<typeof WebexGlobalArgsSchema>;
      }) => {
        try {
          // A lightweight read of the people/me endpoint validates auth without
          // touching device state.
          await webexApi("/people/me", context.globalArgs);
          return { pass: true };
        } catch (err) {
          return {
            pass: false,
            errors: [
              `Webex API not reachable or token invalid: ${String(err)}`,
            ],
          };
        }
      },
    },
  },
};
