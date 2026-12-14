import { z } from "npm:zod@4.3.6";
import {
  apiRoot,
  deviceIdProblem,
  dropRetiredGlobalArgs,
  patchDeviceConfig,
  sanitizeId,
  shortHash,
  webexFetch,
  WebexGlobalArgs,
  WebexGlobalArgsSchema,
  xapiCommand,
} from "./_client.ts";

// --- Shared deploy helper ---
// Used by both `deploy` (single device) and `deployFleet` (multi-device).
// Not exported — internal to this module.
async function deployMacroToDevice(
  rawDeviceId: string | null,
  macroName: string,
  content: string,
  transpile: boolean,
  removeExisting: boolean,
  globalArgs: WebexGlobalArgs,
): Promise<Array<{ step: string; success: boolean; error?: string }>> {
  const steps: Array<{ step: string; success: boolean; error?: string }> = [];

  // Step 0: refuse an unusable id (the Devices API may return null ids since
  // 2026-04-27) before touching the device, so a fleet run records one clear
  // failure for that entry instead of a cascade of opaque API errors.
  const problem = deviceIdProblem(rawDeviceId);
  if (problem) {
    steps.push({
      step: "validateDeviceId",
      success: false,
      error:
        `${problem}. Use the device's usableId (id, else webexDeviceId) from the device model's list/sync.`,
    });
    return steps;
  }
  const deviceId = (rawDeviceId as string).trim();

  // Step 1: Enable macro mode
  try {
    await patchDeviceConfig(deviceId, globalArgs, [
      {
        op: "replace",
        path: "Macros.Mode/sources/configured/value",
        value: "On",
      },
      {
        op: "replace",
        path: "Macros.AutoStart/sources/configured/value",
        value: "On",
      },
    ]);
    steps.push({ step: "enableMacroMode", success: true });
  } catch (e) {
    steps.push({
      step: "enableMacroMode",
      success: false,
      error: (e as Error).message,
    });
  }

  // Step 2: Remove existing (if requested) — idempotent; ignore "not found"
  if (removeExisting) {
    try {
      await xapiCommand("Macros.Macro.Remove", deviceId, globalArgs, {
        Name: macroName,
      });
      steps.push({ step: "removeExisting", success: true });
    } catch (e) {
      if (isMacroNotFoundError(e)) {
        steps.push({ step: "removeExisting", success: true });
      } else {
        steps.push({
          step: "removeExisting",
          success: false,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }
  }

  // Step 3: Save
  try {
    await xapiCommand(
      "Macros.Macro.Save",
      deviceId,
      globalArgs,
      {
        Name: macroName,
        Overwrite: "True",
        Transpile: (transpile !== false) ? "True" : "False",
      },
      content,
    );
    steps.push({ step: "save", success: true });
  } catch (e) {
    steps.push({
      step: "save",
      success: false,
      error: (e as Error).message,
    });
    // Nothing new is on the device: activating and restarting the runtime
    // would only bounce every other macro for no gain. Stop here.
    return steps;
  }

  // Step 4: Activate
  try {
    await xapiCommand("Macros.Macro.Activate", deviceId, globalArgs, {
      Name: macroName,
    });
    steps.push({ step: "activate", success: true });
  } catch (e) {
    steps.push({
      step: "activate",
      success: false,
      error: (e as Error).message,
    });
  }

  // Step 5: Restart runtime
  try {
    await xapiCommand("Macros.Runtime.Restart", deviceId, globalArgs);
    steps.push({ step: "restartRuntime", success: true });
  } catch (e) {
    steps.push({
      step: "restartRuntime",
      success: false,
      error: (e as Error).message,
    });
  }

  return steps;
}

/**
 * Instance name for a macro on a device: the last 12 characters of the device
 * id plus a 6-hex hash of the full id (so two devices whose ids share a tail
 * still get distinct names), then the macro name and a 6-hex hash of the exact
 * name (so `My_Macro` and `my-macro`, which sanitize alike, stay apart).
 */
export function macroInstanceName(deviceId: string, macroName: string): string {
  const id = deviceId.trim();
  const tail = sanitizeId(id).slice(-12);
  return sanitizeId(
    `${tail}-${shortHash(id).slice(0, 6)}-${macroName}-${
      shortHash(macroName).slice(0, 6)
    }`,
  );
}

/**
 * Device-side "no such macro" reasons as relayed by the Webex xAPI proxy.
 * Each is anchored to the whole reason, so text that merely mentions a macro
 * ("Device has no macro runtime enabled", "Macro 'x' could not be removed:
 * device not found") never counts.
 */
const MACRO_NOT_FOUND_REASONS = [
  /^no (such )?macro( with (that|this|the given) name)?( found)?\.?$/i,
  /^unknown macro( name)?\.?$/i,
  /^(the )?macro(\s+('[^']*'|"[^"]*"))?\s+(was )?(not found|does not exist|doesn't exist)\.?$/i,
];

/** Reason strings in a Webex error body: `message` and `errors[].description`. */
function errorReasons(body: string): string[] {
  try {
    const j = JSON.parse(body) as {
      message?: unknown;
      errors?: Array<{ description?: unknown }>;
    };
    const out: string[] = [];
    if (typeof j.message === "string") out.push(j.message);
    for (const e of Array.isArray(j.errors) ? j.errors : []) {
      if (typeof e?.description === "string") out.push(e.description);
    }
    return out;
  } catch {
    return [body];
  }
}

/**
 * true only when the device itself reported that the named macro does not
 * exist: an HTTP 400 or 409 whose `message` or an `errors[].description` is
 * exactly a missing-macro reason. A 404 from Webex means the device id is
 * wrong, and 401, 403, 429, 5xx, timeouts and anything else are not "absent"
 * either; callers rethrow those.
 */
export function isMacroNotFoundError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const m = msg.match(/^Webex API (\d{3})\b[^:]*:\s?/);
  if (!m) return false;
  const status = Number(m[1]);
  if (status !== 400 && status !== 409) return false;
  return errorReasons(msg.slice(m[0].length)).some((r) =>
    MACRO_NOT_FOUND_REASONS.some((re) => re.test(r.trim()))
  );
}

/**
 * Write one `macro` record per row of a Macros.Macro.Get listing. A row with
 * no string Name cannot be named or addressed, so it is skipped and counted
 * in a log line rather than written under a bogus name.
 */
async function writeMacroRows(
  context: {
    logger: { info: (msg: string, vars?: Record<string, unknown>) => void };
    writeResource: (
      type: string,
      name: string,
      data: unknown,
    ) => Promise<unknown>;
  },
  deviceId: string,
  macros: Array<Record<string, unknown>>,
): Promise<unknown[]> {
  const handles = [];
  let skipped = 0;
  for (const macro of macros) {
    if (typeof macro.Name !== "string" || macro.Name.trim() === "") {
      skipped++;
      continue;
    }
    handles.push(
      await context.writeResource(
        "macro",
        macroInstanceName(deviceId, macro.Name),
        {
          deviceId,
          macroName: macro.Name,
          active: macro.Active === "True",
          deployedAt: new Date().toISOString(),
        },
      ),
    );
  }
  if (skipped > 0) {
    context.logger.info(
      "Skipped {n} macro row(s) with no Name on device {id}",
      { n: skipped, id: deviceId },
    );
  }
  return handles;
}

const MacroSchema = z.object({
  deviceId: z.string(),
  macroName: z.string(),
  active: z.boolean(),
  content: z.string().optional(),
  deployedAt: z.string(),
});

const MacroStateSchema = z.object({
  deviceId: z.string(),
  macroName: z.string(),
  active: z.boolean(),
  /** false once the macro is known to be absent from the device. */
  present: z.boolean(),
  /** true when this record is the tombstone written by remove. */
  removed: z.boolean(),
  /** true when deactivate or remove found no such macro on the device. */
  notPresent: z.boolean().optional(),
  changedAt: z.string(),
});

const RuntimeRestartSchema = z.object({
  deviceId: z.string(),
  runtimeRestarted: z.boolean(),
  restartedAt: z.string(),
});

const DeploymentResultSchema = z.object({
  deviceId: z.string(),
  macroName: z.string(),
  steps: z.array(z.object({
    step: z.string(),
    success: z.boolean(),
    error: z.string().optional(),
  })),
  success: z.boolean(),
  deployedAt: z.string(),
});

/** The method context every macro method receives. */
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
 * `@dougschaefer/cisco-collaboration-endpoints-macro` model — RoomOS
 * macro lifecycle management against a Cisco endpoint via Webex
 * Control Hub xAPI. List enumerates macros installed on a device.
 * Get returns a single macro's source. Save uploads or replaces a
 * macro (Macros.Macro.Save) and records the device's response; it does not
 * report per-line compile results. Activate toggles a
 * macro's running state. Note: device.enableMacros must succeed
 * first or the macro runtime won't execute regardless of activation
 * state.
 */
export const model = {
  type: "@dougschaefer/cisco-collaboration-endpoints-macro",
  version: "2026.12.14.2",
  globalArguments: WebexGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "deployFleet accepts null entries and records them as failed deployments. " +
        "Removes the unused clientId, clientSecret and refreshToken global arguments " +
        "(no token refresh was ever implemented). activate, deactivate, remove and " +
        "restartRuntime now persist macro-state and runtime-restart records; remove " +
        "writes a macro-state tombstone (present=false, removed=true), and macro-state " +
        "is the source of truth for whether a macro is present and active. " +
        "deactivate, remove and deploy's removeExisting treat only the device's own " +
        "macro-not-found reason as absent; a Webex 404 (wrong device) and every other " +
        "error now propagate. Macro record names change from <last 8 of deviceId>-<macro> " +
        "to <last 12>-<6-hex hash of deviceId>-<macro>-<6-hex hash of macro name>; " +
        "deployFleet deployment names include the entry index. Only an HTTP 400/409 " +
        "whose message or errors[].description is exactly a missing-macro reason " +
        "counts as absent. get fails without writing when the device returns no " +
        "macro with that name; list and sync skip rows with no Name. " +
        "deploy stops after a failed save " +
        "instead of activating and restarting the runtime. Records have bounded lifetimes.",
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
    macro: {
      description:
        "Cisco RoomOS macro as last listed, fetched, saved or deployed — source code, the activation state observed at that moment, and deployment metadata. Its active flag is not updated by activate, deactivate or remove; read macro-state for the current state. Expires after 30 days; re-run sync to refresh.",
      schema: MacroSchema,
      lifetime: "30d" as const,
      garbageCollection: 10,
    },
    "macro-state": {
      description:
        "Source of truth for a macro's presence and activation on a device: written by activate, deactivate and remove (remove writes a tombstone with present=false, removed=true).",
      schema: MacroStateSchema,
      lifetime: "30d" as const,
      garbageCollection: 10,
    },
    "runtime-restart": {
      description:
        "Record of a macro runtime restart issued by restartRuntime.",
      schema: RuntimeRestartSchema,
      lifetime: "30d" as const,
      garbageCollection: 10,
    },
    deployment: {
      description:
        "Macro deployment result — step-by-step record of a push operation to one or more devices. Kept 90 days as an audit trail.",
      schema: DeploymentResultSchema,
      lifetime: "90d" as const,
      garbageCollection: 50,
    },
  },
  methods: {
    list: {
      description:
        "List all macros on a device. Returns macro names and activation state.",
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
        context.logger.info("Listing macros on device {id}", {
          id: args.deviceId,
        });
        const result = (await xapiCommand(
          "Macros.Macro.Get",
          args.deviceId,
          context.globalArgs,
          {},
        )) as Record<string, unknown>;

        const inner = result.result as Record<string, unknown> || {};
        const macros = (inner.Macro as Array<Record<string, unknown>>) || [];

        context.logger.info("Found {count} macros on device {id}", {
          count: macros.length,
          id: args.deviceId,
        });

        return {
          dataHandles: await writeMacroRows(context, args.deviceId, macros),
        };
      },
    },

    get: {
      description: "Get a specific macro's source code from a device.",
      arguments: z.object({
        deviceId: z.string().describe("Webex device ID"),
        macroName: z.string().describe("Macro name on the device"),
      }),
      execute: async (
        args: { deviceId: string; macroName: string },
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
        context.logger.info("Getting macro {macro} from device {id}", {
          macro: args.macroName,
          id: args.deviceId,
        });
        const result = (await xapiCommand(
          "Macros.Macro.Get",
          args.deviceId,
          context.globalArgs,
          { Name: args.macroName, Content: "True" },
        )) as Record<string, unknown>;

        const inner = result.result as Record<string, unknown> || {};
        const macros = (inner.Macro as Array<Record<string, unknown>>) || [];
        const macro = macros.find((m) => m.Name === args.macroName) ??
          (macros.length === 1 && macros[0].Name === undefined
            ? macros[0]
            : undefined);
        if (!macro || typeof macro.Content !== "string") {
          throw new Error(
            `Macro ${args.macroName} was not returned by device ${args.deviceId}; nothing written`,
          );
        }

        const name = macroInstanceName(args.deviceId, args.macroName);
        const handle = await context.writeResource("macro", name, {
          deviceId: args.deviceId,
          macroName: args.macroName,
          active: macro.Active === "True",
          content: macro.Content,
          deployedAt: new Date().toISOString(),
        });

        context.logger.info("Retrieved macro {macro} from device", {
          macro: args.macroName,
        });

        return { dataHandles: [handle] };
      },
    },

    save: {
      description:
        "Save (upload) a macro to a device. Overwrites any existing macro with the same name. Does not activate — call activate separately or use deploy for the full lifecycle.",
      arguments: z.object({
        deviceId: z.string().describe("Webex device ID"),
        macroName: z.string().describe(
          "Macro name (alphanumeric and underscores)",
        ),
        content: z.string().describe("JavaScript macro source code"),
        transpile: z.boolean().optional().describe(
          "Whether to transpile ES6+ to ES5 for the macro engine (defaults to true)",
        ),
      }),
      execute: async (
        args: {
          deviceId: string;
          macroName: string;
          content: string;
          transpile: boolean;
        },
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
        context.logger.info("Saving macro {macro} to device {id}", {
          macro: args.macroName,
          id: args.deviceId,
        });
        await xapiCommand(
          "Macros.Macro.Save",
          args.deviceId,
          context.globalArgs,
          {
            Name: args.macroName,
            Overwrite: "True",
            Transpile: (args.transpile !== false) ? "True" : "False",
          },
          args.content,
        );

        const name = macroInstanceName(args.deviceId, args.macroName);
        const handle = await context.writeResource("macro", name, {
          deviceId: args.deviceId,
          macroName: args.macroName,
          active: false,
          content: args.content,
          deployedAt: new Date().toISOString(),
        });

        context.logger.info("Saved macro {macro} to device {id}", {
          macro: args.macroName,
          id: args.deviceId,
        });

        return { dataHandles: [handle] };
      },
    },

    activate: {
      description: "Activate a macro on a device by name.",
      arguments: z.object({
        deviceId: z.string().describe("Webex device ID"),
        macroName: z.string().describe("Macro name to activate"),
      }),
      execute: async (
        args: { deviceId: string; macroName: string },
        context: Ctx,
      ) => {
        context.logger.info("Activating macro {macro} on device {id}", {
          macro: args.macroName,
          id: args.deviceId,
        });
        await xapiCommand(
          "Macros.Macro.Activate",
          args.deviceId,
          context.globalArgs,
          { Name: args.macroName },
        );

        context.logger.info("Activated macro {macro} on device {id}", {
          macro: args.macroName,
          id: args.deviceId,
        });

        const handle = await context.writeResource(
          "macro-state",
          `state-${macroInstanceName(args.deviceId, args.macroName)}`,
          {
            deviceId: args.deviceId,
            macroName: args.macroName,
            active: true,
            present: true,
            removed: false,
            changedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    deactivate: {
      description:
        "Deactivate a macro on a device by name. Idempotent: when the device reports the macro does not exist it logs, records present=false, and succeeds; a Webex 404 (wrong device) or any other error propagates.",
      arguments: z.object({
        deviceId: z.string().describe("Webex device ID"),
        macroName: z.string().describe("Macro name to deactivate"),
      }),
      execute: async (
        args: { deviceId: string; macroName: string },
        context: Ctx,
      ) => {
        context.logger.info("Deactivating macro {macro} on device {id}", {
          macro: args.macroName,
          id: args.deviceId,
        });
        let notPresent = false;
        try {
          await xapiCommand(
            "Macros.Macro.Deactivate",
            args.deviceId,
            context.globalArgs,
            { Name: args.macroName },
          );
          context.logger.info("Deactivated macro {macro} on device {id}", {
            macro: args.macroName,
            id: args.deviceId,
          });
        } catch (err) {
          if (isMacroNotFoundError(err)) {
            notPresent = true;
            context.logger.info(
              "Macro {macro} not present on device {id} — already deactivated",
              { macro: args.macroName, id: args.deviceId },
            );
          } else {
            throw err;
          }
        }

        const handle = await context.writeResource(
          "macro-state",
          `state-${macroInstanceName(args.deviceId, args.macroName)}`,
          {
            deviceId: args.deviceId,
            macroName: args.macroName,
            active: false,
            present: !notPresent,
            removed: false,
            notPresent,
            changedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    remove: {
      description:
        "Remove a macro from a device by name and write a macro-state tombstone (present=false, removed=true). Idempotent: when the device reports the macro does not exist it logs and succeeds; a Webex 404 (wrong device) or any other error propagates.",
      arguments: z.object({
        deviceId: z.string().describe("Webex device ID"),
        macroName: z.string().describe("Macro name to remove"),
      }),
      execute: async (
        args: { deviceId: string; macroName: string },
        context: Ctx,
      ) => {
        context.logger.info("Removing macro {macro} from device {id}", {
          macro: args.macroName,
          id: args.deviceId,
        });
        let notPresent = false;
        try {
          await xapiCommand(
            "Macros.Macro.Remove",
            args.deviceId,
            context.globalArgs,
            { Name: args.macroName },
          );
          context.logger.info("Removed macro {macro} from device {id}", {
            macro: args.macroName,
            id: args.deviceId,
          });
        } catch (err) {
          if (isMacroNotFoundError(err)) {
            notPresent = true;
            context.logger.info(
              "Macro {macro} not present on device {id} — nothing to remove",
              { macro: args.macroName, id: args.deviceId },
            );
          } else {
            throw err;
          }
        }

        // Tombstone: macro-state is the source of truth for whether a macro
        // is on the device and running, so a removal must be recorded there.
        const handle = await context.writeResource(
          "macro-state",
          `state-${macroInstanceName(args.deviceId, args.macroName)}`,
          {
            deviceId: args.deviceId,
            macroName: args.macroName,
            active: false,
            present: false,
            removed: true,
            notPresent,
            changedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    restartRuntime: {
      description:
        "Restart the macro runtime on a device. Required after saving or activating macros.",
      arguments: z.object({
        deviceId: z.string().describe("Webex device ID"),
      }),
      execute: async (args: { deviceId: string }, context: Ctx) => {
        context.logger.info("Restarting macro runtime on device {id}", {
          id: args.deviceId,
        });
        await xapiCommand(
          "Macros.Runtime.Restart",
          args.deviceId,
          context.globalArgs,
        );

        context.logger.info("Restarted macro runtime on device {id}", {
          id: args.deviceId,
        });

        const handle = await context.writeResource(
          "runtime-restart",
          `runtime-restart-${sanitizeId(args.deviceId.trim()).slice(-12)}`,
          {
            deviceId: args.deviceId,
            runtimeRestarted: true,
            restartedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    deploy: {
      description:
        "Full macro deployment lifecycle: ensure Macros.Mode is on, save the macro, activate it, and restart the runtime. Records each step for audit. Stops after a failed save, so activate and the runtime restart run only when the new source is on the device.",
      arguments: z.object({
        deviceId: z.string().describe("Webex device ID"),
        macroName: z.string().describe(
          "Macro name (alphanumeric and underscores)",
        ),
        content: z.string().describe("JavaScript macro source code"),
        transpile: z.boolean().optional().describe(
          "Whether to transpile ES6+ to ES5 (defaults to true)",
        ),
        removeExisting: z.boolean().optional().describe(
          "Remove existing macro with same name before saving (clean deploy, defaults to false)",
        ),
      }),
      execute: async (
        args: {
          deviceId: string;
          macroName: string;
          content: string;
          transpile: boolean;
          removeExisting: boolean;
        },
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
        context.logger.info("Deploying macro {macro} to device {id}", {
          macro: args.macroName,
          id: args.deviceId,
        });
        const steps = await deployMacroToDevice(
          args.deviceId,
          args.macroName,
          args.content,
          args.transpile,
          args.removeExisting,
          context.globalArgs,
        );

        const allSuccess = steps.every((s) => s.success);
        const deploymentRecord = {
          deviceId: args.deviceId,
          macroName: args.macroName,
          steps,
          success: allSuccess,
          deployedAt: new Date().toISOString(),
        };

        const deployName = sanitizeId(
          `${args.deviceId.slice(-8)}-${args.macroName}-${Date.now()}`,
        );
        const deployHandle = await context.writeResource(
          "deployment",
          deployName,
          deploymentRecord,
        );

        // Also write the macro resource if save succeeded
        const handles = [deployHandle];
        if (steps.find((s) => s.step === "save")?.success) {
          const macroName = macroInstanceName(args.deviceId, args.macroName);
          const macroHandle = await context.writeResource("macro", macroName, {
            deviceId: args.deviceId,
            macroName: args.macroName,
            active: steps.find((s) => s.step === "activate")?.success ?? false,
            content: args.content,
            deployedAt: deploymentRecord.deployedAt,
          });
          handles.push(macroHandle);
        }

        context.logger.info(
          "Deployed macro {macro} to device {id}: {result}",
          {
            macro: args.macroName,
            id: args.deviceId,
            result: allSuccess ? "all steps succeeded" : "some steps failed",
          },
        );

        return { dataHandles: handles };
      },
    },

    deployFleet: {
      description:
        "Deploy a macro to multiple devices. Runs the full deploy lifecycle on each device sequentially with error isolation — a failure on one device does not stop deployment to remaining devices.",
      arguments: z.object({
        deviceIds: z.array(z.string().nullable()).min(1).describe(
          "Array of Webex device IDs to deploy to. Pass each device's usableId. A null or empty entry is recorded as a failed deployment for that entry, not a run failure.",
        ),
        macroName: z.string().describe(
          "Macro name (alphanumeric and underscores)",
        ),
        content: z.string().describe("JavaScript macro source code"),
        transpile: z.boolean().optional().describe(
          "Whether to transpile ES6+ to ES5 (defaults to true)",
        ),
        removeExisting: z.boolean().optional().describe(
          "Remove existing macro before saving on each device (defaults to false)",
        ),
      }),
      execute: async (
        args: {
          deviceIds: (string | null)[];
          macroName: string;
          content: string;
          transpile: boolean;
          removeExisting: boolean;
        },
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
        const handles = [];
        let successCount = 0;
        let failCount = 0;
        const total = args.deviceIds.length;

        context.logger.info(
          "Fleet deploy of {macro} to {total} device(s) starting",
          { macro: args.macroName, total },
        );

        for (const [i, deviceId] of args.deviceIds.entries()) {
          context.logger.info(
            "Fleet deploy {n}/{total}: deploying {macro} to device {id}",
            {
              n: i + 1,
              total,
              macro: args.macroName,
              id: deviceId ?? "(null)",
            },
          );
          const steps = await deployMacroToDevice(
            deviceId,
            args.macroName,
            args.content,
            args.transpile,
            args.removeExisting,
            context.globalArgs,
          );

          const allSuccess = steps.every((s) => s.success);
          if (allSuccess) successCount++;
          else failCount++;
          const failed = steps.find((s) => !s.success);
          context.logger.info(
            "Fleet deploy {n}/{total}: device {id} {result}",
            {
              n: i + 1,
              total,
              id: deviceId ?? "(null)",
              result: allSuccess
                ? "succeeded"
                : `failed at ${failed?.step}: ${failed?.error ?? ""}`,
            },
          );

          const deployName = sanitizeId(
            `${
              String(deviceId || "noid").slice(-8)
            }-${args.macroName}-${Date.now()}-${i}`,
          );
          const handle = await context.writeResource(
            "deployment",
            deployName,
            {
              deviceId: deviceId ?? "",
              macroName: args.macroName,
              steps,
              success: allSuccess,
              deployedAt: new Date().toISOString(),
            },
          );
          handles.push(handle);
        }

        context.logger.info(
          "Fleet deploy of {macro}: {success} succeeded, {fail} failed across {total} devices",
          {
            macro: args.macroName,
            success: successCount,
            fail: failCount,
            total: args.deviceIds.length,
          },
        );

        return { dataHandles: handles };
      },
    },

    sync: {
      description:
        "Refresh the macro inventory for a device — re-runs list and writes all macros as resources so CEL can reference current state. Use on a schedule to keep inventory fresh.",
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
        context.logger.info("Sync: refreshing macros on device {id}", {
          id: args.deviceId,
        });
        const result = (await xapiCommand(
          "Macros.Macro.Get",
          args.deviceId,
          context.globalArgs,
          {},
        )) as Record<string, unknown>;

        const inner = result.result as Record<string, unknown> || {};
        const macros = (inner.Macro as Array<Record<string, unknown>>) || [];

        context.logger.info(
          "Sync: refreshed {count} macros on device {id}",
          { count: macros.length, id: args.deviceId },
        );

        return {
          dataHandles: await writeMacroRows(context, args.deviceId, macros),
        };
      },
    },
  },

  checks: {
    "webex-api-reachable": {
      description:
        "Verify the Webex API is reachable and the token is valid before pushing macro changes to devices.",
      labels: ["live"],
      appliesTo: [
        "save",
        "activate",
        "deactivate",
        "deploy",
        "deployFleet",
        "remove",
        "restartRuntime",
      ],
      execute: async (context: {
        globalArgs: z.infer<typeof WebexGlobalArgsSchema>;
      }) => {
        try {
          const resp = await webexFetch(
            `${apiRoot(context.globalArgs)}/people/me`,
            {
              headers: {
                "Authorization": `Bearer ${context.globalArgs.accessToken}`,
                "Accept": "application/json",
              },
            },
          );
          if (!resp.ok) {
            const body = await resp.text();
            return {
              pass: false,
              errors: [
                `Webex API returned ${resp.status}: ${body.slice(0, 2000)}`,
              ],
            };
          }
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
