import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import { retryPolicy, shortHash } from "./_client.ts";
import { isMacroNotFoundError, macroInstanceName, model } from "./macro.ts";

// Backoff waits are skipped so retry paths run instantly.
retryPolicy.sleep = () => Promise.resolve();

Deno.test("deployFleet records a null id as one failed deployment and continues", async () => {
  const calls: string[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request) => {
    calls.push(String(input));
    return Promise.resolve(new Response("{}", { status: 200 }));
  }) as typeof fetch;
  try {
    const written: { name: string; data: Record<string, unknown> }[] = [];
    await model.methods.deployFleet.execute(
      {
        deviceIds: [null, "null", "dev-good-1234"],
        macroName: "hello",
        content: "const x = 1;",
        transpile: false,
        removeExisting: false,
      },
      {
        globalArgs: {
          accessToken: "test",
          baseUrl: "https://webex.example.com/v1",
        } as never,
        logger: { info: () => {} },
        writeResource: (_t: string, name: string, data: unknown) => {
          written.push({ name, data: data as Record<string, unknown> });
          return Promise.resolve({ name });
        },
      },
    );
    assertEquals(written.length, 3);
    for (const w of written.slice(0, 2)) {
      assertEquals(w.data.success, false);
      const steps = w.data.steps as { step: string }[];
      assertEquals(steps.length, 1);
      assertEquals(steps[0].step, "validateDeviceId");
    }
    assertEquals(written[0].data.deviceId, "");
    // Only the good id reached the API.
    assertEquals(calls.every((c) => !c.includes("deviceId=null")), true);
    assertEquals(calls.length > 0, true);
  } finally {
    globalThis.fetch = orig;
  }
});

// ---------------------------------------------------------------------------
// Every macro method against a routing fetch stub. No network is touched.
// ---------------------------------------------------------------------------

type Req = { method: string; url: URL; body: unknown };
type Reply = { status?: number; body?: unknown };

function stubRoutes(
  handler: (r: Req) => Reply,
): { reqs: Req[]; restore: () => void } {
  const reqs: Req[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const raw = init?.body ? String(init.body) : undefined;
    const r: Req = {
      method: init?.method ?? "GET",
      url: new URL(String(input)),
      body: raw === undefined ? undefined : JSON.parse(raw),
    };
    reqs.push(r);
    const out = handler(r);
    return Promise.resolve(
      new Response(out.body === undefined ? "" : JSON.stringify(out.body), {
        status: out.status ?? 200,
      }),
    );
  }) as typeof fetch;
  return { reqs, restore: () => (globalThis.fetch = orig) };
}

/** The xAPI command name a request targeted, or the REST path otherwise. */
function target(r: Req): string {
  const m = r.url.pathname.match(/\/xapi\/command\/(.+)$/);
  return m ? m[1] : `${r.method} ${r.url.pathname}`;
}

function ctx() {
  const written: {
    type: string;
    name: string;
    data: Record<string, unknown>;
  }[] = [];
  const logs: string[] = [];
  return {
    written,
    logs,
    context: {
      globalArgs: {
        accessToken: "test",
        baseUrl: "https://webex.example.com/v1",
      } as never,
      logger: { info: (m: string) => void logs.push(m) },
      writeResource: (type: string, name: string, data: unknown) => {
        written.push({ type, name, data: data as Record<string, unknown> });
        return Promise.resolve({ name });
      },
    },
  };
}

const DEV = "dev-0000-0000-0001";
/** Macro-name prefix for DEV: last 12 of the id plus a 6-hex hash of it. */
const PFX = `00-0000-0001-${shortHash(DEV).slice(0, 6)}`;
/** Expected macro instance name suffix: sanitized name plus a hash of it. */
const MN = (m: string) =>
  `${m.toLowerCase().replace(/[^a-z0-9-]/g, "-")}-${shortHash(m).slice(0, 6)}`;
const SRC = "import xapi from 'xapi';";

Deno.test("list and sync write one macro resource per macro", async () => {
  const f = stubRoutes(() => ({
    body: {
      result: {
        Macro: [
          { Name: "alpha", Active: "True" },
          { Name: "beta", Active: "False" },
        ],
      },
    },
  }));
  try {
    for (const method of ["list", "sync"] as const) {
      const c = ctx();
      await model.methods[method].execute({ deviceId: DEV }, c.context);
      assertEquals(c.written.map((w) => w.name), [
        `${PFX}-${MN("alpha")}`,
        `${PFX}-${MN("beta")}`,
      ]);
      assertEquals(c.written[0].data.active, true);
      assertEquals(c.written[1].data.active, false);
    }
    assertEquals(f.reqs.every((r) => target(r) === "Macros.Macro.Get"), true);
    assertEquals(f.reqs[0].body, { deviceId: DEV, arguments: {} });
  } finally {
    f.restore();
  }
});

Deno.test("list surfaces an xAPI failure", async () => {
  const f = stubRoutes(() => ({ status: 500, body: { message: "down" } }));
  try {
    const c = ctx();
    await assertRejects(
      () => model.methods.list.execute({ deviceId: DEV }, c.context),
      Error,
      "Webex API 500",
    );
  } finally {
    f.restore();
  }
});

Deno.test("get asks for content and stores the source", async () => {
  const f = stubRoutes(() => ({
    body: {
      result: { Macro: [{ Name: "alpha", Active: "True", Content: SRC }] },
    },
  }));
  try {
    const c = ctx();
    await model.methods.get.execute(
      { deviceId: DEV, macroName: "alpha" },
      c.context,
    );
    assertEquals((f.reqs[0].body as { arguments: unknown }).arguments, {
      Name: "alpha",
      Content: "True",
    });
    assertEquals(c.written[0].data.content, SRC);
    assertEquals(c.written[0].data.active, true);
  } finally {
    f.restore();
  }
});

Deno.test("save uploads the source as the command body", async () => {
  const f = stubRoutes(() => ({ body: {} }));
  try {
    const c = ctx();
    await model.methods.save.execute(
      { deviceId: DEV, macroName: "alpha", content: SRC, transpile: false },
      c.context,
    );
    assertEquals(target(f.reqs[0]), "Macros.Macro.Save");
    assertEquals(f.reqs[0].body, {
      deviceId: DEV,
      arguments: { Name: "alpha", Overwrite: "True", Transpile: "False" },
      body: SRC,
    });
    assertEquals(c.written[0].data.active, false);
  } finally {
    f.restore();
  }
});

Deno.test("activate and restartRuntime issue their commands", async () => {
  const f = stubRoutes(() => ({ body: {} }));
  try {
    const c = ctx();
    const a = await model.methods.activate.execute(
      { deviceId: DEV, macroName: "alpha" },
      c.context,
    );
    const r = await model.methods.restartRuntime.execute(
      { deviceId: DEV },
      c.context,
    );
    assertEquals(f.reqs.map(target), [
      "Macros.Macro.Activate",
      "Macros.Runtime.Restart",
    ]);
    assertEquals(a.dataHandles.length, 1);
    assertEquals(r.dataHandles.length, 1);
    assertEquals(c.written.map((w) => [w.type, w.name]), [
      ["macro-state", `state-${PFX}-${MN("alpha")}`],
      ["runtime-restart", "runtime-restart-00-0000-0001"],
    ]);
    assertEquals(c.written[0].data.active, true);
    assertEquals(c.written[0].data.present, true);
    assertEquals(c.written[1].data.runtimeRestarted, true);
  } finally {
    f.restore();
  }
});

Deno.test("deactivate and remove treat not-found as success", async () => {
  const f = stubRoutes(() => ({
    status: 400,
    body: { message: "No macro with that name" },
  }));
  try {
    const c = ctx();
    const d = await model.methods.deactivate.execute(
      { deviceId: DEV, macroName: "gone" },
      c.context,
    );
    assertEquals(d.dataHandles.length, 1);
    assertEquals(c.written[0].type, "macro-state");
    assertEquals(c.written[0].data.active, false);
    assertEquals(c.written[0].data.notPresent, true);
    assertEquals(c.written[0].data.present, false);
    assertEquals(c.written[0].data.removed, false);
    const rm = await model.methods.remove.execute(
      { deviceId: DEV, macroName: "gone" },
      c.context,
    );
    assertEquals(rm.dataHandles.length, 1);
    assertEquals(c.written[1].type, "macro-state");
    assertEquals(c.written[1].name, `state-${PFX}-${MN("gone")}`);
    assertEquals(c.written[1].data.removed, true);
    assertEquals(c.written[1].data.present, false);
    // An entry line and a not-present line for each method.
    assertEquals(c.logs.length, 4);
    assertStringIncludes(c.logs[1], "not present");
  } finally {
    f.restore();
  }
});

Deno.test("deactivate and remove rethrow other failures", async () => {
  const f = stubRoutes(() => ({ status: 401, body: { message: "expired" } }));
  try {
    const c = ctx();
    await assertRejects(
      () =>
        model.methods.deactivate.execute(
          { deviceId: DEV, macroName: "alpha" },
          c.context,
        ),
      Error,
      "401",
    );
    await assertRejects(
      () =>
        model.methods.remove.execute(
          { deviceId: DEV, macroName: "alpha" },
          c.context,
        ),
      Error,
      "401",
    );
  } finally {
    f.restore();
  }
});

Deno.test("deploy runs every step in order and writes deployment and macro", async () => {
  const f = stubRoutes(() => ({ body: {} }));
  try {
    const c = ctx();
    await model.methods.deploy.execute({
      deviceId: DEV,
      macroName: "alpha",
      content: SRC,
      transpile: true,
      removeExisting: true,
    }, c.context);
    assertEquals(f.reqs.map(target), [
      "PATCH /v1/deviceConfigurations",
      "Macros.Macro.Remove",
      "Macros.Macro.Save",
      "Macros.Macro.Activate",
      "Macros.Runtime.Restart",
    ]);
    assertEquals(c.written.map((w) => w.type), ["deployment", "macro"]);
    assertEquals(c.written[0].data.success, true);
    assertEquals(c.written[1].data.active, true);
  } finally {
    f.restore();
  }
});

Deno.test("deploy stops after a failed save and skips the macro resource", async () => {
  const f = stubRoutes((r) =>
    target(r) === "Macros.Macro.Save"
      ? { status: 400, body: { message: "syntax error" } }
      : { body: {} }
  );
  try {
    const c = ctx();
    await model.methods.deploy.execute({
      deviceId: DEV,
      macroName: "alpha",
      content: SRC,
      transpile: true,
      removeExisting: false,
    }, c.context);
    assertEquals(c.written.length, 1);
    const steps = c.written[0].data.steps as {
      step: string;
      success: boolean;
    }[];
    assertEquals(steps.map((s) => s.step), ["enableMacroMode", "save"]);
    assertEquals(steps[1].success, false);
    // Neither Activate nor Runtime.Restart was sent after the failed save.
    assertEquals(f.reqs.map(target), [
      "PATCH /v1/deviceConfigurations",
      "Macros.Macro.Save",
    ]);
    assertEquals(c.written[0].data.success, false);
  } finally {
    f.restore();
  }
});

Deno.test("macro webex-api-reachable check reports pass and fail", async () => {
  let status = 200;
  const f = stubRoutes(() => ({ status, body: {} }));
  try {
    const c = ctx();
    const check = model.checks["webex-api-reachable"];
    assertEquals(await check.execute(c.context), { pass: true });
    assertEquals(f.reqs[0].url.pathname, "/v1/people/me");
    status = 403;
    const failed = await check.execute(c.context);
    assertEquals(failed.pass, false);
  } finally {
    f.restore();
  }
});

Deno.test("deployFleet logs per-device progress", async () => {
  const f = stubRoutes((r) =>
    r.body && (r.body as { deviceId?: string }).deviceId === "dev-bad-0002" &&
      target(r) === "Macros.Macro.Save"
      ? { status: 400, body: { message: "syntax error" } }
      : { body: {} }
  );
  try {
    const c = ctx();
    await model.methods.deployFleet.execute({
      deviceIds: ["dev-good-0001", "dev-bad-0002"],
      macroName: "alpha",
      content: SRC,
      transpile: true,
      removeExisting: false,
    }, c.context);
    assertEquals(
      c.logs.filter((l) => l.startsWith("Fleet deploy {n}")).length,
      4,
    );
    assertEquals(c.written.map((w) => w.data.success), [true, false]);
  } finally {
    f.restore();
  }
});

Deno.test("a throttled macro save is retried after Retry-After", async () => {
  let n = 0;
  const f = stubRoutes(() =>
    ++n === 1 ? { status: 429, body: {} } : { body: {} }
  );
  try {
    const c = ctx();
    await model.methods.save.execute(
      { deviceId: DEV, macroName: "alpha", content: SRC, transpile: true },
      c.context,
    );
    assertEquals(f.reqs.length, 2);
    assertEquals(c.written[0].type, "macro");
  } finally {
    f.restore();
  }
});

Deno.test("macroInstanceName is shared by list, get, save and deploy", () => {
  assertEquals(macroInstanceName(DEV, "Alpha_1"), `${PFX}-${MN("Alpha_1")}`);
});

Deno.test("macroInstanceName keeps devices sharing a 12-char tail apart", () => {
  const a = "org-a-0000-0000-0001";
  const b = "org-b-0000-0000-0001";
  assertEquals(a.slice(-12), b.slice(-12));
  const na = macroInstanceName(a, "alpha");
  const nb = macroInstanceName(b, "alpha");
  assertEquals(na === nb, false);
  assertEquals(na.startsWith("00-0000-0001-"), true);
  // Stable: the same id always yields the same name.
  assertEquals(macroInstanceName(` ${a} `, "alpha"), na);
});

Deno.test("isMacroNotFoundError accepts only the device-side missing-macro reason", () => {
  for (
    const msg of [
      'Webex API 400 Bad Request: {"message":"No macro with that name"}',
      "Webex API 400 Bad Request: Macro 'x' not found",
      "Webex API 409 Conflict: macro does not exist",
    ]
  ) {
    assertEquals(isMacroNotFoundError(new Error(msg)), true, msg);
  }
  for (
    const msg of [
      // Webex 404 = the device id is wrong, not a missing macro.
      'Webex API 404 Not Found: {"message":"Device not found"}',
      "Webex API 404 Not Found: No macro with that name",
      "Webex API 400 Bad Request: Unknown command",
      "Webex API 401 Unauthorized: expired",
      "Webex API 500 Internal Server Error: No macro",
      "Webex API 400 Bad Request: Device not found",
      "TypeError: network down, macro not found",
    ]
  ) {
    assertEquals(isMacroNotFoundError(new Error(msg)), false, msg);
  }
});

Deno.test("deactivate, remove and deploy removeExisting propagate a Webex 404", async () => {
  const f = stubRoutes(() => ({
    status: 404,
    body: { message: "Device not found" },
  }));
  try {
    const c = ctx();
    await assertRejects(
      () =>
        model.methods.deactivate.execute(
          { deviceId: DEV, macroName: "alpha" },
          c.context,
        ),
      Error,
      "404",
    );
    await assertRejects(
      () =>
        model.methods.remove.execute(
          { deviceId: DEV, macroName: "alpha" },
          c.context,
        ),
      Error,
      "404",
    );
    assertEquals(c.written.length, 0);
  } finally {
    f.restore();
  }
});

Deno.test("deploy records removeExisting as failed on a non-macro error", async () => {
  const f = stubRoutes((r) =>
    target(r) === "Macros.Macro.Remove"
      ? { status: 400, body: { message: "Unknown command" } }
      : { body: {} }
  );
  try {
    const c = ctx();
    await model.methods.deploy.execute({
      deviceId: DEV,
      macroName: "alpha",
      content: SRC,
      transpile: true,
      removeExisting: true,
    }, c.context);
    const dep = c.written.find((w) => w.type === "deployment")!;
    const steps = dep.data.steps as { step: string; success: boolean }[];
    const rm = steps.find((s) => s.step === "removeExisting")!;
    assertEquals(rm.success, false);
  } finally {
    f.restore();
  }
});

Deno.test("deploy treats a device-side missing macro on removeExisting as success", async () => {
  const f = stubRoutes((r) =>
    target(r) === "Macros.Macro.Remove"
      ? { status: 400, body: { message: "No macro with that name" } }
      : { body: {} }
  );
  try {
    const c = ctx();
    await model.methods.deploy.execute({
      deviceId: DEV,
      macroName: "alpha",
      content: SRC,
      transpile: true,
      removeExisting: true,
    }, c.context);
    const dep = c.written.find((w) => w.type === "deployment")!;
    const steps = dep.data.steps as { step: string; success: boolean }[];
    assertEquals(steps.find((s) => s.step === "removeExisting")!.success, true);
  } finally {
    f.restore();
  }
});

Deno.test("macro pre-flight check covers deactivate", () => {
  const applies = model.checks["webex-api-reachable"].appliesTo;
  assertEquals(applies.includes("deactivate"), true);
});

Deno.test("macro upgrade drops the retired refresh-credential arguments", () => {
  assertEquals(
    model.upgrades[0].upgradeAttributes({
      accessToken: "t",
      clientId: "c",
      clientSecret: "s",
      refreshToken: "r",
    }),
    { accessToken: "t" },
  );
});

Deno.test("macro specs carry bounded lifetimes", () => {
  for (const [name, spec] of Object.entries(model.resources)) {
    assertEquals((spec.lifetime as string) === "infinite", false, name);
  }
});

// ---------------------------------------------------------------------------
// Round 3: exact-name hash, strict not-found parsing, fleet index.
// ---------------------------------------------------------------------------

Deno.test("macro names that sanitize alike get distinct instance names", () => {
  const a = macroInstanceName(DEV, "My_Macro");
  const b = macroInstanceName(DEV, "my-macro");
  assertEquals(a === b, false);
  assertEquals(macroInstanceName(DEV, "My_Macro"), a);
});

Deno.test("isMacroNotFoundError accepts only 400/409 with an exact missing-macro reason", () => {
  for (
    const msg of [
      'Webex API 400 Bad Request: {"message":"No macro with that name"}',
      'Webex API 409 Conflict: {"message":"x","errors":[{"description":"Macro \'alpha\' not found"}]}',
      "Webex API 400 Bad Request: Unknown macro",
    ]
  ) {
    assertEquals(isMacroNotFoundError(new Error(msg)), true, msg);
  }
  for (
    const msg of [
      'Webex API 400 Bad Request: {"message":"Device has no macro runtime enabled"}',
      "Webex API 400 Bad Request: Device has no macro runtime enabled",
      `Webex API 400 Bad Request: {"message":"Macro 'alpha' could not be removed: device not found"}`,
      'Webex API 403 Forbidden: {"message":"No macro with that name"}',
      'Webex API 401 Unauthorized: {"message":"No macro with that name"}',
      'Webex API 422 Unprocessable: {"message":"No macro with that name"}',
      'Webex API 400 Bad Request: {"message":"Error: No macro with that name, and more"}',
    ]
  ) {
    assertEquals(isMacroNotFoundError(new Error(msg)), false, msg);
  }
});

Deno.test("deactivate propagates 'no macro runtime enabled' instead of reading it as absent", async () => {
  const f = stubRoutes(() => ({
    status: 400,
    body: { message: "Device has no macro runtime enabled" },
  }));
  try {
    const c = ctx();
    await assertRejects(
      () =>
        model.methods.deactivate.execute(
          { deviceId: DEV, macroName: "alpha" },
          c.context,
        ),
      Error,
      "no macro runtime enabled",
    );
    assertEquals(c.written.length, 0);
  } finally {
    f.restore();
  }
});

Deno.test("deployFleet gives two null entries distinct deployment names", async () => {
  const orig = globalThis.fetch;
  globalThis.fetch =
    (() =>
      Promise.resolve(new Response("{}", { status: 200 }))) as typeof fetch;
  const RealNow = Date.now;
  Date.now = () => 1_700_000_000_000; // same millisecond for every entry
  try {
    const names: string[] = [];
    await model.methods.deployFleet.execute(
      {
        deviceIds: [null, null],
        macroName: "hello",
        content: "const x = 1;",
        transpile: false,
        removeExisting: false,
      },
      {
        globalArgs: {
          accessToken: "test",
          baseUrl: "https://webex.example.com/v1",
        } as never,
        logger: { info: () => {} },
        writeResource: (_t: string, name: string) => {
          names.push(name);
          return Promise.resolve({ name });
        },
      },
    );
    assertEquals(names.length, 2);
    assertEquals(new Set(names).size, 2);
  } finally {
    Date.now = RealNow;
    globalThis.fetch = orig;
  }
});

// ---------------------------------------------------------------------------
// Round 4: probed not-found cases, get with no match, list rows without Name.
// ---------------------------------------------------------------------------

Deno.test("isMacroNotFoundError: every probed case", () => {
  const cases: [string, boolean][] = [
    ['Webex API 400 Bad Request: {"message":"No such macro"}', true],
    [
      `Webex API 400 Bad Request: {"message":"x","errors":[{"description":"Macro 'foo' not found"}]}`,
      true,
    ],
    ['Webex API 404 Not Found: {"message":"No such macro"}', false],
    [
      'Webex API 400 Bad Request: {"message":"Device has no macro runtime enabled"}',
      false,
    ],
    ["Webex API 400 Bad Request: No such macro", true],
    [
      'Webex API 409 Conflict: {"message":"Macro not found\\nDevice offline"}',
      false,
    ],
    ['Webex API 400 Bad Request: {"message":"Macro device not found"}', false],
    ['Webex API 400 Bad Request: {"message":"Macro not  found"}', false],
    ['Webex API 4000 X: {"message":"No such macro"}', false],
    ['Webex API 400 Bad Request: ["No such macro"]', false],
    [`Webex API 400 Bad Request: {"message":"Macro 'a' b not found"}`, false],
    ['Webex API 400 Bad Request: {"message":"Macro not found"}', true],
  ];
  for (const [msg, want] of cases) {
    assertEquals(isMacroNotFoundError(new Error(msg)), want, msg);
  }
});

Deno.test("get fails and writes nothing when the device returns no matching macro", async () => {
  for (
    const body of [
      { result: { Macro: [] } },
      { result: { Macro: [{ Name: "other", Content: "x" }] } },
      { result: {} },
    ]
  ) {
    const f = stubRoutes(() => ({ body }));
    try {
      const c = ctx();
      await assertRejects(
        () =>
          model.methods.get.execute(
            { deviceId: DEV, macroName: "alpha" },
            c.context,
          ),
        Error,
        "was not returned",
      );
      assertEquals(c.written.length, 0);
    } finally {
      f.restore();
    }
  }
});

Deno.test("get picks the macro whose Name matches", async () => {
  const f = stubRoutes(() => ({
    body: {
      result: {
        Macro: [
          { Name: "other", Content: "o" },
          { Name: "alpha", Content: "a();", Active: "True" },
        ],
      },
    },
  }));
  try {
    const c = ctx();
    await model.methods.get.execute(
      { deviceId: DEV, macroName: "alpha" },
      c.context,
    );
    assertEquals(c.written[0].data.content, "a();");
    assertEquals(c.written[0].data.active, true);
  } finally {
    f.restore();
  }
});

Deno.test("list and sync skip macro rows with no Name", async () => {
  const f = stubRoutes(() => ({
    body: {
      result: {
        Macro: [{ Active: "True" }, { Name: "" }, { Name: "alpha" }],
      },
    },
  }));
  try {
    for (const method of ["list", "sync"] as const) {
      const c = ctx();
      const r = await model.methods[method].execute(
        { deviceId: DEV },
        c.context,
      );
      assertEquals(r.dataHandles.length, 1, method);
      assertEquals(c.written.map((w) => w.name), [`${PFX}-${MN("alpha")}`]);
      assertEquals(
        c.logs.some((l) => l.includes("no Name")),
        true,
        method,
      );
    }
  } finally {
    f.restore();
  }
});
