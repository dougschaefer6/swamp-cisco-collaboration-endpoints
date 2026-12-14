import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "jsr:@std/assert@1.0.13";
import {
  apiRoot,
  assertDeviceId,
  canonicalCommand,
  commandPath,
  deviceIdProblem,
  isSecretName,
  looksLikeCredential,
  nameWords,
  REDACTED,
  redactPatch,
  redactSecrets,
  redactString,
  retryDelayMs,
  retryPolicy,
  usableDeviceId,
  webexApi,
  webexFetch,
  webexPaginate,
  xapiCommand,
} from "./_client.ts";
import {
  DESTRUCTIVE_COMMANDS,
  deviceInstanceName,
  isDestructiveCommand,
  model,
  ROUTINE_COMMANDS,
  workspaceInstanceName,
} from "./device.ts";

// Backoff waits are recorded, not slept, so retry tests run instantly.
const slept: number[] = [];
retryPolicy.sleep = (ms: number) => {
  slept.push(ms);
  return Promise.resolve();
};

Deno.test("usableDeviceId prefers id, falls back to webexDeviceId", () => {
  assertEquals(usableDeviceId({ id: "A", webexDeviceId: "B" }), "A");
  assertEquals(usableDeviceId({ id: null, webexDeviceId: "B" }), "B");
  assertEquals(usableDeviceId({ id: "", webexDeviceId: "B" }), "B");
  assertEquals(
    usableDeviceId({ id: null, webexDeviceId: null, callingDeviceId: "C" }),
    null,
  );
  assertEquals(usableDeviceId({}), null);
});

Deno.test("deviceIdProblem catches null forms that survive templating", () => {
  assertEquals(deviceIdProblem("Y2lzY29zcGFyazovL3Vz"), null);
  for (const bad of [null, undefined, "", "  ", "null", "undefined"]) {
    assertEquals(typeof deviceIdProblem(bad), "string");
  }
});

Deno.test("assertDeviceId throws a clear message", () => {
  const err = assertThrows(() => assertDeviceId("null", "xAPI status"));
  assertStringIncludes(String(err), "xAPI status");
  assertStringIncludes(String(err), "usableId");
});

type Written = { type: string; name: string; data: Record<string, unknown> };

/** Stub fetch to answer /devices with the given rows. */
function stubDevices(
  items: unknown[],
): { calls: string[]; restore: () => void } {
  const calls: string[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request) => {
    calls.push(String(input));
    return Promise.resolve(
      new Response(JSON.stringify({ items }), { status: 200 }),
    );
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = orig) };
}

function fakeContext() {
  const written: Written[] = [];
  const logs: string[] = [];
  return {
    written,
    logs,
    ctx: {
      globalArgs: {
        accessToken: "test",
        baseUrl: "https://webex.example.com/v1",
      } as never,
      logger: { info: (msg: string) => void logs.push(msg) },
      writeResource: (type: string, name: string, data: unknown) => {
        written.push({ type, name, data: data as Record<string, unknown> });
        return Promise.resolve({ type, name });
      },
    },
  };
}

Deno.test("sync writes null-id devices flagged instead of throwing", async () => {
  const f = stubDevices([
    { id: "dev-aaaaaaaaaaaa", displayName: "Acme Room A", product: "Room Kit" },
    {
      id: null,
      webexDeviceId: "wdev-bbbbbbbbbbbb",
      displayName: "Acme Room B",
      product: "Board Pro",
    },
    {
      id: null,
      webexDeviceId: null,
      callingDeviceId: null,
      serial: "SN-TEST-0001",
      displayName: "Acme Room C",
      product: "Desk Pro",
    },
    { id: null, webexDeviceId: null, displayName: "", product: "Navigator" },
  ]);
  try {
    const { ctx, written, logs } = fakeContext();
    await model.methods.sync.execute({}, ctx);
    assertEquals(written.length, 4);
    assertEquals(written[0].data.usableId, "dev-aaaaaaaaaaaa");
    assertEquals(written[1].data.usableId, "wdev-bbbbbbbbbbbb");
    assertEquals(written[1].data.idMissing, false);
    assertEquals(written[2].data.usableId, null);
    assertEquals(written[2].data.idMissing, true);
    assertEquals(written[2].name, "acme-room-c-sn-test-0001");
    assertEquals(written[3].name, "device-noid-3");
    assertEquals(new Set(written.map((w) => w.name)).size, 4);
    assertEquals(logs.some((l) => l.includes("idMissing")), true);
  } finally {
    f.restore();
  }
});

Deno.test("list accepts a null-id row too", async () => {
  const f = stubDevices([
    { id: null, webexDeviceId: null, displayName: "X", product: "Y" },
  ]);
  try {
    const { ctx, written } = fakeContext();
    await model.methods.list.execute({}, ctx);
    assertEquals(written[0].data.idMissing, true);
  } finally {
    f.restore();
  }
});

Deno.test("getStatus fails fast on a null device id without a request", async () => {
  const f = stubDevices([]);
  try {
    const { ctx } = fakeContext();
    await assertRejects(
      () =>
        model.methods.getStatus.execute(
          { deviceId: "null", statusPaths: ["SystemUnit.Uptime"] },
          ctx as never,
        ),
      Error,
      "usableId",
    );
    assertEquals(f.calls.length, 0);
  } finally {
    f.restore();
  }
});

Deno.test("get fails fast on an empty device id", async () => {
  const f = stubDevices([]);
  try {
    const { ctx } = fakeContext();
    await assertRejects(
      () => model.methods.get.execute({ deviceId: "" }, ctx),
      Error,
      "device id is empty",
    );
    assertEquals(f.calls.length, 0);
  } finally {
    f.restore();
  }
});

// ---------------------------------------------------------------------------
// Request construction, timeouts, and every remaining method, against a
// routing fetch stub. No network is touched.
// ---------------------------------------------------------------------------

type Req = {
  method: string;
  url: URL;
  body: unknown;
  headers: Headers;
};

type Reply = { status?: number; body?: unknown; headers?: HeadersInit };

/** Route every request through `handler` and record it. */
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
      headers: new Headers(init?.headers),
    };
    reqs.push(r);
    const out = handler(r);
    return Promise.resolve(
      new Response(
        out.body === undefined ? "" : JSON.stringify(out.body),
        { status: out.status ?? 200, headers: out.headers },
      ),
    );
  }) as typeof fetch;
  return { reqs, restore: () => (globalThis.fetch = orig) };
}

const DEV = "Y2lzY29zcGFyazovL3VzL0RFVklDRS8wMDAwMDAwMS10ZXN0";

Deno.test("apiRoot accepts baseUrl with or without /v1", () => {
  assertEquals(apiRoot({ accessToken: "t" }), "https://webexapis.com/v1");
  assertEquals(
    apiRoot({ accessToken: "t", baseUrl: "https://webex.example.com/v1/" }),
    "https://webex.example.com/v1",
  );
  assertEquals(
    apiRoot({ accessToken: "t", baseUrl: "https://webex.example.com" }),
    "https://webex.example.com/v1",
  );
});

Deno.test("webexFetch aborts a hung request after the deadline", async () => {
  const orig = globalThis.fetch;
  globalThis.fetch =
    ((_i: unknown, init?: RequestInit) =>
      new Promise((_res, rej) => {
        init?.signal?.addEventListener(
          "abort",
          () => rej(new DOMException("aborted", "AbortError")),
        );
      })) as typeof fetch;
  try {
    await assertRejects(
      () => webexFetch("https://webex.example.com/v1/devices", {}, 10),
      Error,
      "timed out after 10 ms",
    );
  } finally {
    globalThis.fetch = orig;
  }
});

Deno.test("webexFetch passes a non-timeout failure through", async () => {
  const orig = globalThis.fetch;
  globalThis.fetch =
    (() => Promise.reject(new TypeError("connection refused"))) as typeof fetch;
  try {
    await assertRejects(
      () => webexFetch("https://webex.example.com/v1/devices", {}, 1000),
      TypeError,
      "connection refused",
    );
  } finally {
    globalThis.fetch = orig;
  }
});

Deno.test("webexApi sends bearer auth and JSON, and surfaces errors", async () => {
  const f = stubRoutes((r) =>
    r.url.pathname.endsWith("/bad")
      ? { status: 403, body: { message: "forbidden" } }
      : { body: { ok: true } }
  );
  try {
    const g = { accessToken: "tok", baseUrl: "https://webex.example.com/v1" };
    const out = await webexApi("/things", g, {
      method: "POST",
      body: { a: 1 },
      params: { q: "x", empty: "" },
    });
    assertEquals(out, { ok: true });
    assertEquals(f.reqs[0].url.href, "https://webex.example.com/v1/things?q=x");
    assertEquals(f.reqs[0].headers.get("authorization"), "Bearer tok");
    assertEquals(f.reqs[0].headers.get("content-type"), "application/json");
    assertEquals(f.reqs[0].body, { a: 1 });
    await assertRejects(() => webexApi("/bad", g), Error, "Webex API 403");
  } finally {
    f.restore();
  }
});

Deno.test("webexPaginate follows the Link header and stops at maxPages", async () => {
  const f = stubRoutes((r) => {
    const page = Number(r.url.searchParams.get("page") ?? "1");
    return {
      body: { items: [{ id: `d${page}` }] },
      headers: {
        Link: `<https://webex.example.com/v1/devices?page=${
          page + 1
        }>; rel="next"`,
      },
    };
  });
  try {
    const g = { accessToken: "t", baseUrl: "https://webex.example.com/v1" };
    const { items, truncated } = await webexPaginate(
      "/devices",
      g,
      { tag: "a" },
      3,
    );
    assertEquals(items.map((i) => i.id), ["d1", "d2", "d3"]);
    assertEquals(truncated, true);
    assertEquals(f.reqs.length, 3);
    assertEquals(f.reqs[0].url.searchParams.get("max"), "100");
    assertEquals(f.reqs[0].url.searchParams.get("tag"), "a");
  } finally {
    f.restore();
  }
});

Deno.test("list passes filters as query params", async () => {
  const f = stubRoutes(() => ({ body: { items: [] } }));
  try {
    const { ctx } = fakeContext();
    await model.methods.list.execute({
      product: "Room Kit",
      connectionStatus: "connected",
      tag: "lobby",
      type: "roomdesk",
    }, ctx);
    const q = f.reqs[0].url.searchParams;
    assertEquals(f.reqs[0].url.pathname, "/v1/devices");
    assertEquals(q.get("product"), "Room Kit");
    assertEquals(q.get("connectionStatus"), "connected");
    assertEquals(q.get("tag"), "lobby");
    assertEquals(q.get("type"), "roomdesk");
  } finally {
    f.restore();
  }
});

Deno.test("get writes the annotated device", async () => {
  const f = stubRoutes(() => ({
    body: {
      id: DEV,
      displayName: "Acme Room A",
      product: "Room Kit",
      serial: "SN-TEST-0002",
    },
  }));
  try {
    const { ctx, written } = fakeContext();
    await model.methods.get.execute({ deviceId: DEV }, ctx);
    assertEquals(f.reqs[0].url.pathname, `/v1/devices/${DEV}`);
    assertEquals(written[0].name, "acme-room-a-mdawms10zxn0");
    assertEquals(written[0].data.usableId, DEV);
    assertEquals(written[0].data.idMissing, false);
  } finally {
    f.restore();
  }
});

Deno.test("getStatus sends each path as a name param and writes the result", async () => {
  const f = stubRoutes(() => ({
    body: { result: { SystemUnit: { Uptime: 42 } } },
  }));
  try {
    const { ctx, written } = fakeContext();
    await model.methods.getStatus.execute(
      { deviceId: DEV, statusPaths: ["SystemUnit.Uptime", "Standby.State"] },
      ctx as never,
    );
    const r = f.reqs[0];
    assertEquals(r.url.pathname, "/v1/xapi/status");
    assertEquals(r.url.searchParams.get("deviceId"), DEV);
    assertEquals(r.url.searchParams.getAll("name"), [
      "SystemUnit.Uptime",
      "Standby.State",
    ]);
    assertEquals(written[0].type, "device-status");
    assertEquals(written[0].data.result, { SystemUnit: { Uptime: 42 } });
  } finally {
    f.restore();
  }
});

Deno.test("getStatus surfaces an xAPI error", async () => {
  const f = stubRoutes(() => ({ status: 502, body: { message: "offline" } }));
  try {
    const { ctx } = fakeContext();
    await assertRejects(
      () =>
        model.methods.getStatus.execute(
          { deviceId: DEV, statusPaths: ["SystemUnit.Uptime"] },
          ctx as never,
        ),
      Error,
      "Webex xAPI Status 502",
    );
  } finally {
    f.restore();
  }
});

Deno.test("enableMacros sends a JSON Patch for Mode and AutoStart", async () => {
  const f = stubRoutes(() => ({ body: {} }));
  try {
    const { ctx, written } = fakeContext();
    const out = await model.methods.enableMacros.execute(
      { deviceId: DEV },
      ctx,
    );
    const r = f.reqs[0];
    assertEquals(r.method, "PATCH");
    assertEquals(r.url.pathname, "/v1/deviceConfigurations");
    assertEquals(r.url.searchParams.get("deviceId"), DEV);
    assertEquals(
      r.headers.get("content-type"),
      "application/json-patch+json",
    );
    assertEquals(r.body, [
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
    assertEquals(out.dataHandles.length, 1);
    assertEquals(written.length, 1);
    assertEquals(written[0].type, "config-change");
    assertEquals(written[0].name, "macros-enabled-mdawms10zxn0");
    assertEquals(written[0].data.patchesApplied, 2);
    assertEquals(written[0].data.deviceId, DEV);
  } finally {
    f.restore();
  }
});

Deno.test("enableMacros surfaces a PATCH failure", async () => {
  const f = stubRoutes(() => ({ status: 400, body: { message: "bad" } }));
  try {
    const { ctx } = fakeContext();
    await assertRejects(
      () => model.methods.enableMacros.execute({ deviceId: DEV }, ctx),
      Error,
      "Webex DeviceConfig PATCH 400",
    );
  } finally {
    f.restore();
  }
});

Deno.test("healthCheck combines device metadata with xAPI status", async () => {
  const f = stubRoutes((r) =>
    r.url.pathname.endsWith("/xapi/status")
      ? { body: { result: { Standby: { State: "Off" } } } }
      : {
        body: {
          id: DEV,
          displayName: "Acme Room A",
          product: "Room Bar",
          devicePlatform: "MTR",
          connectionStatus: "connected",
        },
      }
  );
  try {
    const { ctx, written } = fakeContext();
    const out = await model.methods.healthCheck.execute({ deviceId: DEV }, ctx);
    assertEquals(out.dataHandles.length, 1);
    assertEquals(written[0].type, "health");
    assertEquals(written[0].name, "health-mdawms10zxn0");
    const a = written[0].data;
    assertEquals(a.isMtr, true);
    assertEquals(typeof a.checkedAt, "string");
    assertEquals(a.connectionStatus, "connected");
    assertEquals(a.xapiStatus, { result: { Standby: { State: "Off" } } });
    assertEquals(f.reqs[1].url.searchParams.getAll("name").length, 5);
  } finally {
    f.restore();
  }
});

Deno.test("healthCheck records an xAPI failure instead of throwing", async () => {
  const f = stubRoutes((r) =>
    r.url.pathname.endsWith("/xapi/status")
      ? { status: 504, body: { message: "timeout" } }
      : { body: { id: DEV, displayName: "D", product: "P" } }
  );
  try {
    const { ctx, written } = fakeContext();
    await model.methods.healthCheck.execute({ deviceId: DEV }, ctx);
    assertStringIncludes(
      String((written[0].data.xapiStatus as { error: string }).error),
      "504",
    );
    assertEquals(written[0].data.isMtr, false);
    // The status GET was retried (idempotent) before giving up.
    assertEquals(
      f.reqs.filter((r) => r.url.pathname.endsWith("/xapi/status")).length,
      retryPolicy.maxRetries + 1,
    );
  } finally {
    f.restore();
  }
});

Deno.test("setConfiguration maps patches to replace operations", async () => {
  const f = stubRoutes(() => ({ body: {} }));
  try {
    const { ctx, written } = fakeContext();
    const out = await model.methods.setConfiguration.execute({
      deviceId: DEV,
      patches: [{
        path: "Audio.DefaultVolume/sources/configured/value",
        value: "50",
      }],
    }, ctx);
    assertEquals(f.reqs[0].body, [{
      op: "replace",
      path: "Audio.DefaultVolume/sources/configured/value",
      value: "50",
    }]);
    assertEquals(out.dataHandles.length, 1);
    assertEquals(written[0].type, "config-change");
    assertEquals(written[0].name, "config-mdawms10zxn0");
    assertEquals(written[0].data.patchesApplied, 1);
    assertEquals(written[0].data.patches, [{
      path: "Audio.DefaultVolume/sources/configured/value",
      value: "50",
    }]);
  } finally {
    f.restore();
  }
});

Deno.test("setConfiguration refuses a null device id without a request", async () => {
  const f = stubRoutes(() => ({ body: {} }));
  try {
    const { ctx } = fakeContext();
    await assertRejects(
      () =>
        model.methods.setConfiguration.execute({
          deviceId: "undefined",
          patches: [{ path: "A/sources/configured/value", value: "1" }],
        }, ctx),
      Error,
      "usableId",
    );
    assertEquals(f.reqs.length, 0);
  } finally {
    f.restore();
  }
});

Deno.test("executeCommand posts arguments and body to the command path", async () => {
  const f = stubRoutes(() => ({ body: { result: { status: "OK" } } }));
  try {
    const { ctx, written } = fakeContext();
    const out = await model.methods.executeCommand.execute({
      deviceId: DEV,
      command: "Audio.Volume.Set",
      commandArgs: '{"Level": 50}',
      body: "payload",
    }, ctx);
    const r = f.reqs[0];
    assertEquals(r.method, "POST");
    assertEquals(r.url.pathname, "/v1/xapi/command/Audio.Volume.Set");
    assertEquals(r.body, {
      deviceId: DEV,
      arguments: { Level: 50 },
      body: "payload",
    });
    assertEquals(out.dataHandles.length, 1);
    assertEquals(written[0].type, "command-result");
    assertEquals(written[0].name, "cmd-audio-volume-set-mdawms10zxn0");
    assertEquals(written[0].data.result, { result: { status: "OK" } });
    assertEquals(written[0].data.arguments, { Level: 50 });
    assertEquals(written[0].data.confirmed, false);
  } finally {
    f.restore();
  }
});

Deno.test("executeCommand rejects malformed commandArgs before any request", async () => {
  const f = stubRoutes(() => ({ body: {} }));
  try {
    const { ctx } = fakeContext();
    await assertRejects(
      () =>
        model.methods.executeCommand.execute({
          deviceId: DEV,
          command: "Standby.Activate",
          commandArgs: "{not json",
        }, ctx),
      Error,
      "commandArgs is not valid JSON",
    );
    assertEquals(f.reqs.length, 0);
  } finally {
    f.restore();
  }
});

Deno.test("listExtensions counts panels from the List command", async () => {
  const f = stubRoutes(() => ({
    body: {
      result: { Extensions: { Panel: [{ PanelId: "a" }, { PanelId: "b" }] } },
    },
  }));
  try {
    const { ctx, written } = fakeContext();
    await model.methods.listExtensions.execute({ deviceId: DEV }, ctx);
    assertEquals(
      f.reqs[0].url.pathname,
      "/v1/xapi/command/UserInterface.Extensions.List",
    );
    assertEquals(written[0].type, "ui-extensions");
    assertEquals(written[0].data.panelCount, 2);
  } finally {
    f.restore();
  }
});

Deno.test("exportExtensions requests EmbedData and stores the XML", async () => {
  const f = stubRoutes(() => ({
    body: { result: { Data: "<Extensions></Extensions>" } },
  }));
  try {
    const { ctx, written } = fakeContext();
    await model.methods.exportExtensions.execute({ deviceId: DEV }, ctx);
    assertEquals((f.reqs[0].body as { arguments: unknown }).arguments, {
      EmbedData: "On",
    });
    assertEquals(written[0].data.xml, "<Extensions></Extensions>");
    assertEquals(written[0].data.byteLength, 25);
  } finally {
    f.restore();
  }
});

Deno.test("updateTags PATCHes the device and writes the returned record", async () => {
  const f = stubRoutes(() => ({
    body: { id: DEV, displayName: "Acme Room A", product: "P", tags: ["x"] },
  }));
  try {
    const { ctx, written } = fakeContext();
    await model.methods.updateTags.execute({ deviceId: DEV, tags: ["x"] }, ctx);
    assertEquals(f.reqs[0].method, "PATCH");
    assertEquals(f.reqs[0].url.pathname, `/v1/devices/${DEV}`);
    assertEquals(f.reqs[0].body, { tags: ["x"] });
    assertEquals(written[0].data.tags, ["x"]);
  } finally {
    f.restore();
  }
});

Deno.test("listWorkspaces filters and writes one workspace per row", async () => {
  const f = stubRoutes(() => ({
    body: {
      items: [
        { id: "ws-00000001", displayName: "Acme Lobby" },
        { id: "ws-00000002", displayName: "" },
      ],
    },
  }));
  try {
    const { ctx, written } = fakeContext();
    await model.methods.listWorkspaces.execute(
      { displayName: "Acme", calling: "freeCalling" },
      ctx,
    );
    assertEquals(f.reqs[0].url.pathname, "/v1/workspaces");
    assertEquals(f.reqs[0].url.searchParams.get("displayName"), "Acme");
    assertEquals(f.reqs[0].url.searchParams.get("calling"), "freeCalling");
    assertEquals(written.map((w) => w.name), [
      "acme-lobby-00000001",
      "workspace-00000002",
    ]);
  } finally {
    f.restore();
  }
});

Deno.test("getWorkspace writes the workspace and surfaces 404", async () => {
  const f = stubRoutes((r) =>
    r.url.pathname.endsWith("/missing")
      ? { status: 404, body: { message: "nope" } }
      : { body: { id: "ws-00000001", displayName: "Acme Lobby" } }
  );
  try {
    const { ctx, written } = fakeContext();
    await model.methods.getWorkspace.execute(
      { workspaceId: "ws-00000001" },
      ctx,
    );
    assertEquals(written[0].type, "workspace");
    assertEquals(written[0].name, "acme-lobby-00000001");
    await assertRejects(
      () => model.methods.getWorkspace.execute({ workspaceId: "missing" }, ctx),
      Error,
      "Webex API 404",
    );
  } finally {
    f.restore();
  }
});

Deno.test("webex-api-reachable check passes on 200 and fails on 401", async () => {
  let status = 200;
  const f = stubRoutes(() => ({ status, body: { id: "me" } }));
  try {
    const { ctx } = fakeContext();
    const check = model.checks["webex-api-reachable"];
    assertEquals(await check.execute(ctx), { pass: true });
    assertEquals(f.reqs[0].url.pathname, "/v1/people/me");
    status = 401;
    const failed = await check.execute(ctx);
    assertEquals(failed.pass, false);
    assertStringIncludes(String(failed.errors?.[0]), "401");
  } finally {
    f.restore();
  }
});

// ---------------------------------------------------------------------------
// Gate-fix coverage: destructive-command guard, retries, truncation, naming,
// upgrades and pre-flight scope.
// ---------------------------------------------------------------------------

Deno.test("isDestructiveCommand matches reset/boot class commands in any spelling", () => {
  for (
    const c of [
      "SystemUnit.FactoryReset",
      "systemunit.boot",
      "SystemUnit Boot",
      "SystemUnit.SoftwareUpgrade",
      "Macros.Macro.RemoveAll",
    ]
  ) {
    assertEquals(isDestructiveCommand(c), true, c);
  }
  for (
    const c of ["Audio.Volume.Set", "SystemUnit.BootX", "Standby.Activate"]
  ) {
    assertEquals(isDestructiveCommand(c), false, c);
  }
});

Deno.test("executeCommand refuses a destructive command without confirm and sends nothing", async () => {
  const f = stubRoutes(() => ({ body: {} }));
  try {
    const { ctx, written } = fakeContext();
    await assertRejects(
      () =>
        model.methods.executeCommand.execute({
          deviceId: DEV,
          command: "SystemUnit.FactoryReset",
          commandArgs: '{"Confirm": "Yes"}',
        }, ctx),
      Error,
      "confirm=true",
    );
    assertEquals(f.reqs.length, 0);
    assertEquals(written.length, 0);
  } finally {
    f.restore();
  }
});

Deno.test("executeCommand runs a destructive command when confirm=true and records it", async () => {
  const f = stubRoutes(() => ({ body: { result: {} } }));
  try {
    const { ctx, written } = fakeContext();
    await model.methods.executeCommand.execute({
      deviceId: DEV,
      command: "SystemUnit.Boot",
      confirm: true,
    }, ctx);
    assertEquals(f.reqs[0].url.pathname, "/v1/xapi/command/SystemUnit.Boot");
    assertEquals(written[0].data.confirmed, true);
  } finally {
    f.restore();
  }
});

Deno.test("a 429 is retried after Retry-After, even for an xAPI POST", async () => {
  slept.length = 0;
  let n = 0;
  const f = stubRoutes(() =>
    ++n === 1
      ? { status: 429, body: {}, headers: { "Retry-After": "2" } }
      : { body: { result: { ok: true } } }
  );
  try {
    const g = { accessToken: "t", baseUrl: "https://webex.example.com/v1" };
    const out = await xapiCommand("Standby.Activate", DEV, g);
    assertEquals(out, { result: { ok: true } });
    assertEquals(f.reqs.length, 2);
    assertEquals(slept, [2000]);
  } finally {
    f.restore();
  }
});

Deno.test("a 5xx on an xAPI command POST is not retried", async () => {
  const f = stubRoutes(() => ({ status: 503, body: { message: "busy" } }));
  try {
    const g = { accessToken: "t", baseUrl: "https://webex.example.com/v1" };
    await assertRejects(
      () => xapiCommand("Standby.Activate", DEV, g),
      Error,
      "Webex API 503",
    );
    assertEquals(f.reqs.length, 1);
  } finally {
    f.restore();
  }
});

Deno.test("a 5xx on a GET is retried with backoff and can recover", async () => {
  slept.length = 0;
  let n = 0;
  const f = stubRoutes(() =>
    ++n <= 2 ? { status: 502, body: {} } : { body: { items: [{ id: "a" }] } }
  );
  try {
    const g = { accessToken: "t", baseUrl: "https://webex.example.com/v1" };
    const { items, truncated } = await webexPaginate("/devices", g);
    assertEquals(items.length, 1);
    assertEquals(truncated, false);
    assertEquals(f.reqs.length, 3);
    assertEquals(slept, [1000, 2000]);
  } finally {
    f.restore();
  }
});

Deno.test("retries stop after maxRetries and surface the 429", async () => {
  const f = stubRoutes(() => ({ status: 429, body: { message: "slow" } }));
  try {
    const g = { accessToken: "t", baseUrl: "https://webex.example.com/v1" };
    await assertRejects(() => webexApi("/devices", g), Error, "Webex API 429");
    assertEquals(f.reqs.length, retryPolicy.maxRetries + 1);
  } finally {
    f.restore();
  }
});

Deno.test("retryDelayMs caps a large Retry-After", () => {
  const r = new Response("", {
    status: 429,
    headers: { "Retry-After": "600" },
  });
  assertEquals(retryDelayMs(r, 0), retryPolicy.maxDelayMs);
});

Deno.test("sync flags rows listTruncated when the page cap is hit", async () => {
  const f = stubRoutes((r) => {
    const page = Number(r.url.searchParams.get("page") ?? "1");
    return {
      body: {
        items: [{ id: `dev-${page}`, displayName: "Acme", product: "P" }],
      },
      headers: {
        Link: `<https://webex.example.com/v1/devices?page=${
          page + 1
        }>; rel="next"`,
      },
    };
  });
  try {
    const { ctx, written, logs } = fakeContext();
    await model.methods.sync.execute({}, ctx);
    assertEquals(written.length, 20);
    assertEquals(written.every((w) => w.data.listTruncated === true), true);
    assertEquals(logs.some((l) => l.includes("truncated")), true);
  } finally {
    f.restore();
  }
});

Deno.test("device rows keep declared fields only", async () => {
  const f = stubRoutes(() => ({
    body: {
      items: [{
        id: "dev-1",
        displayName: "Acme",
        product: "P",
        connectionStatus: "connected",
        undocumentedField: "x",
      }],
    },
  }));
  try {
    const { ctx, written } = fakeContext();
    await model.methods.list.execute({}, ctx);
    assertEquals(written[0].data.connectionStatus, "connected");
    assertEquals("undocumentedField" in written[0].data, false);
    assertEquals(written[0].data.listTruncated, false);
  } finally {
    f.restore();
  }
});

Deno.test("list, get and updateTags give one device one instance name", async () => {
  const device = {
    id: DEV,
    displayName: "Acme Room A",
    product: "P",
    serial: "SN-TEST-0003",
  };
  const f = stubRoutes((r) =>
    r.url.pathname === "/v1/devices"
      ? { body: { items: [device] } }
      : { body: device }
  );
  try {
    const { ctx, written } = fakeContext();
    await model.methods.list.execute({}, ctx);
    await model.methods.get.execute({ deviceId: DEV }, ctx);
    await model.methods.updateTags.execute({ deviceId: DEV, tags: [] }, ctx);
    assertEquals(new Set(written.map((w) => w.name)).size, 1);
    assertEquals(written[0].name, deviceInstanceName(device, "x"));
  } finally {
    f.restore();
  }
});

Deno.test("listWorkspaces writes a null-id workspace instead of crashing", async () => {
  const f = stubRoutes(() => ({
    body: { items: [{ id: null, displayName: "Acme Lobby" }] },
  }));
  try {
    const { ctx, written } = fakeContext();
    await model.methods.listWorkspaces.execute({}, ctx);
    assertEquals(written[0].name, "acme-lobby-noid-0");
    assertEquals(
      workspaceInstanceName({ id: "ws-12345678", displayName: "A" }, "x"),
      "a-12345678",
    );
  } finally {
    f.restore();
  }
});

Deno.test("every method logs on entry", async () => {
  const f = stubRoutes(() => ({ body: { items: [] } }));
  try {
    const { ctx, logs } = fakeContext();
    await model.methods.listWorkspaces.execute({}, ctx);
    assertStringIncludes(logs[0], "Listing workspaces");
  } finally {
    f.restore();
  }
});

Deno.test("upgrade drops the retired refresh-credential arguments", () => {
  const up = model.upgrades[0].upgradeAttributes({
    accessToken: "t",
    clientId: "c",
    clientSecret: "s",
    refreshToken: "r",
    baseUrl: "https://webex.example.com",
  });
  assertEquals(up, {
    accessToken: "t",
    baseUrl: "https://webex.example.com",
  });
});

Deno.test("pre-flight check covers every mutating device method", () => {
  const applies = model.checks["webex-api-reachable"].appliesTo;
  for (
    const m of [
      "setConfiguration",
      "executeCommand",
      "enableMacros",
      "updateTags",
    ]
  ) {
    assertEquals(applies.includes(m), true, m);
  }
});

Deno.test("specs carry bounded lifetimes", () => {
  for (const [name, spec] of Object.entries(model.resources)) {
    assertEquals((spec.lifetime as string) === "infinite", false, name);
  }
});

// ---------------------------------------------------------------------------
// Round 2: secret redaction, delete/remove/clear gate, Link origin check.
// ---------------------------------------------------------------------------

Deno.test("redactSecrets masks secret-looking keys at any depth", () => {
  assertEquals(
    redactSecrets({
      Level: 50,
      Password: "hunter2",
      nested: { PassPhrase: "x", apiKey: "k", Name: "ok" },
      list: [{ PSK: "p" }, { Token: "t" }, { Credential: "c" }],
      clientSecret: "s",
    }),
    {
      Level: 50,
      Password: REDACTED,
      nested: { PassPhrase: REDACTED, apiKey: REDACTED, Name: "ok" },
      list: [{ PSK: REDACTED }, { Token: REDACTED }, { Credential: REDACTED }],
      clientSecret: REDACTED,
    },
  );
});

Deno.test("executeCommand sends secret arguments but stores them redacted", async () => {
  const f = stubRoutes(() => ({ body: { result: { status: "OK" } } }));
  try {
    const { ctx, written } = fakeContext();
    await model.methods.executeCommand.execute({
      deviceId: DEV,
      command: "UserManagement.User.Passphrase.Set",
      commandArgs:
        '{"Username": "admin", "NewPassphrase": "s3cret", "Opts": {"psk": "abc"}}',
    }, ctx);
    // The device gets the real values.
    assertEquals(f.reqs[0].body, {
      deviceId: DEV,
      arguments: {
        Username: "admin",
        NewPassphrase: "s3cret",
        Opts: { psk: "abc" },
      },
    });
    // The record never holds them.
    assertEquals(written[0].data.arguments, {
      Username: "admin",
      NewPassphrase: REDACTED,
      Opts: { psk: REDACTED },
    });
    assertEquals(JSON.stringify(written[0].data).includes("s3cret"), false);
  } finally {
    f.restore();
  }
});

Deno.test("setConfiguration stores values on secret paths redacted", async () => {
  const f = stubRoutes(() => ({ body: {} }));
  try {
    const { ctx, written } = fakeContext();
    await model.methods.setConfiguration.execute({
      deviceId: DEV,
      patches: [
        {
          path: "NetworkServices.Wifi.PSK/sources/configured/value",
          value: "wifi-pass",
        },
        {
          path: "SIP.Authentication.Password/sources/configured/value",
          value: "sip-pass",
        },
        {
          path: "Audio.DefaultVolume/sources/configured/value",
          value: "50",
        },
      ],
    }, ctx);
    assertEquals((f.reqs[0].body as { value: string }[]).map((p) => p.value), [
      "wifi-pass",
      "sip-pass",
      "50",
    ]);
    const stored = written[0].data.patches as { value: string }[];
    assertEquals(stored.map((p) => p.value), [REDACTED, REDACTED, "50"]);
  } finally {
    f.restore();
  }
});

Deno.test("enableMacros records its patches through the same redaction", async () => {
  const f = stubRoutes(() => ({ body: {} }));
  try {
    const { ctx, written } = fakeContext();
    await model.methods.enableMacros.execute({ deviceId: DEV }, ctx);
    const stored = written[0].data.patches as { path: string; value: string }[];
    assertEquals(stored.map((p) => p.value), ["On", "On"]);
  } finally {
    f.restore();
  }
});

Deno.test("isDestructiveCommand gates *.Delete, *.Remove* and *.Clear", () => {
  for (
    const c of [
      "Bookings.Delete",
      "Phonebook.Contact.Delete",
      "Macros.Macro.Remove",
      "UserInterface.Extensions.Panel.Remove",
      "Security.Certificates.Services.RemoveAll",
      "Logging.Clear",
      "phonebook contact delete",
    ]
  ) {
    assertEquals(isDestructiveCommand(c), true, c);
  }
  for (
    const c of [
      "Phonebook.Contact.Add",
      "Bookings.List",
      "Audio.Volume.Set",
      "Clear.Something.Set",
    ]
  ) {
    assertEquals(isDestructiveCommand(c), false, c);
  }
});

Deno.test("executeCommand refuses a .Delete command without confirm", async () => {
  const f = stubRoutes(() => ({ body: {} }));
  try {
    const { ctx, written } = fakeContext();
    await assertRejects(
      () =>
        model.methods.executeCommand.execute({
          deviceId: DEV,
          command: "Phonebook.Contact.Delete",
          commandArgs: '{"ContactId": "c1"}',
        }, ctx),
      Error,
      "confirm=true",
    );
    assertEquals(f.reqs.length, 0);
    assertEquals(written.length, 0);
  } finally {
    f.restore();
  }
});

Deno.test("webexPaginate refuses a Link to another origin and marks truncated", async () => {
  const f = stubRoutes(() => ({
    body: { items: [{ id: "d1" }] },
    headers: {
      Link: `<https://attacker.example.net/v1/devices?page=2>; rel="next"`,
    },
  }));
  try {
    const g = { accessToken: "t", baseUrl: "https://webex.example.com/v1" };
    const { items, truncated } = await webexPaginate("/devices", g);
    assertEquals(items.map((i) => i.id), ["d1"]);
    assertEquals(truncated, true);
    // The token never went to the foreign host.
    assertEquals(f.reqs.length, 1);
    assertEquals(f.reqs[0].url.host, "webex.example.com");
  } finally {
    f.restore();
  }
});

Deno.test("webexPaginate refuses a same-host Link on another scheme or port", async () => {
  for (
    const link of [
      "http://webex.example.com/v1/devices?page=2",
      "https://webex.example.com:8443/v1/devices?page=2",
      "not a url",
    ]
  ) {
    const f = stubRoutes(() => ({
      body: { items: [] },
      headers: { Link: `<${link}>; rel="next"` },
    }));
    try {
      const g = { accessToken: "t", baseUrl: "https://webex.example.com/v1" };
      const r = await webexPaginate("/devices", g);
      assertEquals(r.truncated, true, link);
      assertEquals(f.reqs.length, 1, link);
    } finally {
      f.restore();
    }
  }
});

// ---------------------------------------------------------------------------
// Round 3: string-level redaction, Delete*/Clear* gate, command path encoding.
// ---------------------------------------------------------------------------

Deno.test("redactString scrubs credential header lines", () => {
  assertEquals(
    redactString("Authorization: Bearer abc.def"),
    `Authorization: ${REDACTED}`,
  );
  assertEquals(
    redactString("  proxy-authorization:Basic dXNlcjpwdw=="),
    `  proxy-authorization: ${REDACTED}`,
  );
  assertEquals(redactString("Cookie: sid=1"), `Cookie: ${REDACTED}`);
  assertEquals(redactString("X-Api-Key: k1"), `X-Api-Key: ${REDACTED}`);
  assertEquals(
    redactString("Content-Type: application/json"),
    "Content-Type: application/json",
  );
});

Deno.test("redactString strips URL userinfo and secret query params", () => {
  assertEquals(
    redactString("https://alice:pw@hooks.example.com/x?a=1"),
    `https://${REDACTED}@hooks.example.com/x?a=1`,
  );
  assertEquals(
    redactString(
      "https://hooks.example.com/x?access_token=t0k&room=1&api_key=k&sig=s",
    ),
    `https://hooks.example.com/x?access_token=${REDACTED}&room=1&api_key=${REDACTED}&sig=${REDACTED}`,
  );
  assertEquals(
    redactString("https://hooks.example.com/x?room=1"),
    "https://hooks.example.com/x?room=1",
  );
  // Parameters are redacted with or without a scheme.
  assertEquals(redactString("a=1&token=2"), `a=1&token=${REDACTED}`);
});

Deno.test("redactSecrets covers ActivationCode, Pin and SNMP CommunityName", () => {
  assertEquals(
    redactSecrets({
      ActivationCode: "1234-5678",
      Pin: "0000",
      AdminPinCode: "1111",
      CommunityName: "public",
      Ping: "ok",
    }),
    {
      ActivationCode: REDACTED,
      Pin: REDACTED,
      AdminPinCode: REDACTED,
      CommunityName: REDACTED,
      Ping: "ok",
    },
  );
});

Deno.test("executeCommand stores HttpClient.Post headers and URL redacted", async () => {
  const f = stubRoutes(() => ({ body: { result: { status: "OK" } } }));
  try {
    const { ctx, written } = fakeContext();
    await model.methods.executeCommand.execute({
      deviceId: DEV,
      command: "HttpClient.Post",
      commandArgs: JSON.stringify({
        Url: "https://bob:pw@hooks.example.com/in?access_token=t0k",
        Header: ["Authorization: Bearer abc", "Content-Type: text/plain"],
      }),
    }, ctx);
    // The device gets the real values.
    const sent = (f.reqs[0].body as { arguments: Record<string, unknown> })
      .arguments;
    assertEquals(sent.Header, [
      "Authorization: Bearer abc",
      "Content-Type: text/plain",
    ]);
    const stored = written[0].data.arguments as Record<string, unknown>;
    assertEquals(stored.Header, [
      `Authorization: ${REDACTED}`,
      "Content-Type: text/plain",
    ]);
    assertEquals(
      stored.Url,
      `https://${REDACTED}@hooks.example.com/in?access_token=${REDACTED}`,
    );
    const json = JSON.stringify(written[0].data);
    assertEquals(json.includes("Bearer abc"), false);
    assertEquals(json.includes("t0k"), false);
    assertEquals(json.includes("bob:pw"), false);
  } finally {
    f.restore();
  }
});

Deno.test("setConfiguration redacts SNMP CommunityName and URL credentials", async () => {
  const f = stubRoutes(() => ({ body: {} }));
  try {
    const { ctx, written } = fakeContext();
    await model.methods.setConfiguration.execute({
      deviceId: DEV,
      patches: [
        {
          path: "NetworkServices.SNMP.CommunityName/sources/configured/value",
          value: "community1",
        },
        {
          path: "HttpFeedback.Url/sources/configured/value",
          value: "https://u:p@feedback.example.com/x",
        },
      ],
    }, ctx);
    const stored = written[0].data.patches as { value: string }[];
    assertEquals(stored.map((p) => p.value), [
      REDACTED,
      `https://${REDACTED}@feedback.example.com/x`,
    ]);
  } finally {
    f.restore();
  }
});

Deno.test("isDestructiveCommand gates Delete*/Clear* and the new denylist entries", () => {
  for (
    const c of [
      "CallHistory.DeleteAll",
      "CallHistory.DeleteEntry",
      "Logging.ClearAll",
      "Security.Persistency",
      "Webex.Registration.Start",
    ]
  ) {
    assertEquals(isDestructiveCommand(c), true, c);
  }
  assertEquals(isDestructiveCommand("CallHistory.Get"), false);
});

Deno.test("executeCommand refuses CallHistory.DeleteAll without confirm", async () => {
  const f = stubRoutes(() => ({ body: {} }));
  try {
    const { ctx } = fakeContext();
    await assertRejects(
      () =>
        model.methods.executeCommand.execute({
          deviceId: DEV,
          command: "CallHistory.DeleteAll",
        }, ctx),
      Error,
      "confirm=true",
    );
    assertEquals(f.reqs.length, 0);
  } finally {
    f.restore();
  }
});

Deno.test("command names are URL-encoded per segment and traversal is refused", async () => {
  assertEquals(commandPath("Audio.Volume.Set"), "Audio.Volume.Set");
  assertThrows(() => commandPath("A/b.C?d"), Error, "Invalid xAPI");
  assertThrows(() => commandPath("../devices/x"), Error, "Invalid xAPI");
  assertThrows(() => commandPath("Audio..Set"), Error, "Invalid xAPI");
  assertThrows(() => commandPath(""), Error, "Invalid xAPI");
  const f = stubRoutes(() => ({ body: {} }));
  try {
    await assertRejects(
      () => xapiCommand("Foo/../../devices.Bar", DEV, { accessToken: "t" }),
      Error,
      "Invalid xAPI",
    );
    await assertRejects(
      () => xapiCommand("Foo/devices.Bar", DEV, { accessToken: "t" }),
      Error,
      "Invalid xAPI",
    );
    await xapiCommand(" Audio .Volume\tSet ", DEV, { accessToken: "t" });
    assertEquals(f.reqs[0].url.pathname, "/v1/xapi/command/Audio.Volume.Set");
    const { ctx } = fakeContext();
    await assertRejects(
      () =>
        model.methods.executeCommand.execute({
          deviceId: DEV,
          command: "..",
        }, ctx),
      Error,
      "Invalid xAPI",
    );
    assertEquals(f.reqs.length, 1);
  } finally {
    f.restore();
  }
});

// ---------------------------------------------------------------------------
// Round 4: regression tests for every gate-review probe case.
// ---------------------------------------------------------------------------

const SEK = "SEKRET123";

Deno.test("redactSecrets: every probed secret shape is redacted", () => {
  const cases: Record<string, unknown> = {
    headerArrStr: {
      Header: [
        "Content-Type: application/json",
        `Authorization: Bearer ${SEK}`,
      ],
    },
    headerArrNested: { Header: [["AUTHORIZATION", `Bearer ${SEK}`]] },
    headerObjKV: {
      Header: [{ name: "Authorization", value: `Bearer ${SEK}` }],
    },
    headerObjKey: { headers: { Authorization: `Bearer ${SEK}` } },
    headerObjKeyCookie: { headers: { Cookie: `sid=${SEK}` } },
    headerMixedCase: { Header: [`aUtHoRiZaTiOn: Basic ${SEK}`] },
    headerXAuthToken: { Header: [`X-Auth-Token: ${SEK}`] },
    headerApiKeyOther: { Header: [`Api-Key: ${SEK}`] },
    headerXAccessTok: { Header: [`X-Access-Token: ${SEK}`] },
    headerOcpApim: { Header: [`Ocp-Apim-Subscription-Key: ${SEK}`] },
    headerMultiLine: {
      Header: `Content-Type: a\r\nAuthorization: Bearer ${SEK}`,
    },
    headerMultiLine2: { Header: `Authorization: Bearer ${SEK}\nAccept: x` },
    headerInline: {
      Cmd: `curl -H "Authorization: Bearer ${SEK}" https://x.example`,
    },
    urlNested: { a: { b: [{ Url: `https://user:${SEK}@h.example/p` }] } },
    urlEncodedUser: { Url: `https://us%40er:${SEK}%3A@h.example/` },
    urlAtInPw: { Url: `https://u:p@${SEK}@h.example/` },
    urlQInPw: { Url: `https://u:${SEK}?x@h.example/` },
    urlHashInPw: { Url: `https://u:a#${SEK}@h.example/` },
    qpOddCase: { Url: `https://h.example/?ACCESS_TOKEN=${SEK}&Api_Key=${SEK}` },
    qpAmzSig: { Url: `https://h.example/?X-Amz-Signature=${SEK}` },
    qpAmzFull: {
      Url:
        `https://h.example/u.pkg?X-Amz-Algorithm=a&X-Amz-Credential=${SEK}&X-Amz-Signature=${SEK}`,
    },
    qpGoogSig: { Url: `https://h.example/?X-Goog-Signature=${SEK}` },
    qpSAS: { Url: `https://h.example/?sv=1&SIG=${SEK}` },
    qpFragment: { Url: `https://h.example/cb#access_token=${SEK}` },
    qpEncodedName: { Url: `https://h.example/?access%5Ftoken=${SEK}` },
    qpEncName2: { Url: `https://h.example/?%74oken=${SEK}` },
    qpNoScheme: { Url: `/path?access_token=${SEK}` },
    qpSchemeless: { Url: `h.example/path?token=${SEK}` },
    qpPassParam: { Url: `https://h.example/?pwd=${SEK}` },
    qpPw: { Url: `https://h.example/?pw=${SEK}&p=${SEK}` },
    qpAuthz: { Url: `https://h.example/?Authorization=${SEK}` },
    qpHtmlAmp: { Url: `https://h.example/?a=1&amp;token=${SEK}` },
    wsUrl: { Url: `wss://u:${SEK}@h.example/` },
    keyAuthz: { Authorization: SEK },
    keyActivation: { ActivationCode: SEK },
    keyPin: { Pin: SEK, PIN: SEK, AdminPin: SEK },
    keyCommunity: { CommunityName: SEK },
    keyPassphrase: { Passphrase: SEK },
    keyBearer: { bearer: SEK },
    keyCookie: { cookie: SEK },
    keySig: { signature: SEK },
    keyAuth: { auth: SEK },
    keyOtp: { otp: SEK },
    keyPwd: { pwd: SEK },
    basicInValue: { Value: `Basic ${SEK}` },
    bearerInValue: { Value: `Bearer eyJhbGciOi.${SEK}.c2ln` },
  };
  for (const [k, v] of Object.entries(cases)) {
    const out = JSON.stringify(redactSecrets(v));
    assertEquals(out.includes(SEK), false, `${k} leaked: ${out}`);
  }
});

Deno.test("redactSecrets keeps non-secret neighbours intact", () => {
  assertEquals(
    redactSecrets({
      Header: [
        "Content-Type: application/json",
        ["Accept", "text/plain"],
        { name: "X-Trace", value: "t-1" },
      ],
      Url: "https://h.example/path?room=1#top",
      Level: 50,
    }),
    {
      Header: [
        "Content-Type: application/json",
        ["Accept", "text/plain"],
        { name: "X-Trace", value: "t-1" },
      ],
      Url: "https://h.example/path?room=1#top",
      Level: 50,
    },
  );
  assertEquals(
    redactSecrets({ Header: [{ name: "Authorization", value: "Bearer x" }] }),
    { Header: [{ name: "Authorization", value: REDACTED }] },
  );
  assertEquals(
    redactSecrets([["AUTHORIZATION", "Bearer x"]]),
    [["AUTHORIZATION", REDACTED]],
  );
});

Deno.test("redactPatch: every probed configuration path is redacted", () => {
  for (
    const p of [
      {
        path: "NetworkServices.SNMP.CommunityName/sources/configured/value",
        value: SEK,
      },
      { path: "Provisioning.Password/sources/configured/value", value: SEK },
      {
        path: "SIP.Authentication.Password/sources/configured/value",
        value: SEK,
      },
      {
        path: "NetworkServices.HTTP.Proxy.Url/sources/configured/value",
        value: `http://u:${SEK}@p.example`,
      },
      {
        path: "Network.1.IEEE8021X.Password/sources/configured/value",
        value: SEK,
      },
      {
        path: "Provisioning.ExternalManager.Path/sources/configured/value",
        value: `/x?token=${SEK}`,
      },
      { path: "NetworkServices.Wifi.Profile.Passphrase/x", value: SEK },
    ]
  ) {
    const out = JSON.stringify(redactPatch(p));
    assertEquals(out.includes(SEK), false, out);
  }
  assertEquals(
    redactPatch({ path: "UserInterface.Security.Mode/x", value: "Strong" })
      .value,
    "Strong",
  );
});

Deno.test("canonicalCommand: one form for gate and URL; malformed names refused", () => {
  for (
    const [raw, canon] of [
      ["SystemUnit .Boot", "SystemUnit.Boot"],
      ["SystemUnit. FactoryReset", "SystemUnit.FactoryReset"],
      ["SystemUnit . SoftwareUpgrade", "SystemUnit.SoftwareUpgrade"],
      ["Security .Persistency", "Security.Persistency"],
      ["Webex. Registration .Start", "Webex.Registration.Start"],
      ["SystemUnit.ProductPlatform .Set", "SystemUnit.ProductPlatform.Set"],
      ["SystemUnit\t.Boot", "SystemUnit.Boot"],
      ["SystemUnit\tBoot", "SystemUnit.Boot"],
      ["SYSTEMUNIT BOOT", "SYSTEMUNIT.BOOT"],
      [" SystemUnit.Boot ", "SystemUnit.Boot"],
      ["SystemUnit.Boot\n", "SystemUnit.Boot"],
      ["Systemunit . Boot", "Systemunit.Boot"],
    ]
  ) {
    assertEquals(canonicalCommand(raw), canon, JSON.stringify(raw));
    assertEquals(commandPath(raw), canon, JSON.stringify(raw));
    assertEquals(isDestructiveCommand(raw), true, JSON.stringify(raw));
  }
  for (
    const raw of [
      "SystemUnit/Boot",
      "SystemUnit%2EBoot",
      "SystemUnit%2eBoot",
      "SystemUnit．Boot",
      "SystemUnit​.Boot",
      "SystemUnit.Boot​",
      "SystemUnit_Boot",
      "SystemUnit-Boot",
      "SystemUnit:Boot",
      "SystemUnit,Boot",
      "SystemUnit..Boot",
      ".SystemUnit.Boot",
      "SystemUnit.Boot.",
      "../devices/x",
      "",
    ]
  ) {
    assertThrows(() => canonicalCommand(raw), Error, "Invalid xAPI");
    // An uncanonicalisable name is gated (fail closed) and never sent.
    assertEquals(isDestructiveCommand(raw), true, JSON.stringify(raw));
  }
});

Deno.test("isDestructiveCommand: probed gate cases", () => {
  for (
    const c of [
      "Phonebook.Contact.DELETE",
      "Phonebook.Contact.Delete ",
      "Security.FIPSMode.Activate",
      "Peripherals.Purge",
      "SystemUnit.FactoryReset.Extra",
      "Security.Persistency",
      "Webex.Registration.Start",
      "Network.Wifi.Delete",
    ]
  ) {
    assertEquals(isDestructiveCommand(c), true, c);
  }
  for (
    const c of [
      "UserManagement.RemoteSupportUser.Create",
      "Macros.Macro.Save",
      "UserInterface.Extensions.Set",
      "Provisioning.Service.Fetch",
      "Security.Certificates.Services.Activate",
    ]
  ) {
    assertEquals(isDestructiveCommand(c), false, c);
  }
});

Deno.test("executeCommand cannot bypass the gate with spaced segments", async () => {
  const f = stubRoutes(() => ({ body: { result: { status: "OK" } } }));
  try {
    const { ctx, written } = fakeContext();
    for (
      const command of [
        "SystemUnit .Boot",
        "SystemUnit. FactoryReset",
        "Security .Persistency",
        "SystemUnit\t.Boot",
        "Security.FIPSMode.Activate",
        "Peripherals.Purge",
      ]
    ) {
      await assertRejects(
        () =>
          model.methods.executeCommand.execute({ deviceId: DEV, command }, ctx),
        Error,
        "confirm=true",
      );
    }
    assertEquals(f.reqs.length, 0);
    // With confirm, the canonical name is what is sent and recorded.
    await model.methods.executeCommand.execute({
      deviceId: DEV,
      command: "SystemUnit .Boot",
      confirm: true,
    }, ctx);
    assertEquals(f.reqs[0].url.pathname, "/v1/xapi/command/SystemUnit.Boot");
    assertEquals(written[0].data.command, "SystemUnit.Boot");
    assertEquals(written[0].data.confirmed, true);
  } finally {
    f.restore();
  }
});

Deno.test("executeCommand redacts secrets echoed in the command result", async () => {
  const f = stubRoutes(() => ({
    body: {
      result: {
        status: "OK",
        Token: SEK,
        Headers: [`Authorization: Bearer ${SEK}`],
        Url: `https://u:${SEK}@h.example/?sig=${SEK}`,
      },
    },
  }));
  try {
    const { ctx, written } = fakeContext();
    await model.methods.executeCommand.execute({
      deviceId: DEV,
      command: "HttpClient.Get",
    }, ctx);
    const stored = JSON.stringify(written[0].data.result);
    assertEquals(stored.includes(SEK), false, stored);
    assertStringIncludes(stored, '"status":"OK"');
  } finally {
    f.restore();
  }
});

// ---------------------------------------------------------------------------
// Round 5: last-word name rule, leaf-only redaction, more string shapes.
// ---------------------------------------------------------------------------

Deno.test("nameWords splits camelCase, acronyms, separators and encodings", () => {
  assertEquals(nameWords("X-Auth-Token"), ["x", "auth", "token"]);
  assertEquals(nameWords("ApiKey"), ["api", "key"]);
  assertEquals(nameWords("HAuthorization"), ["h", "authorization"]);
  assertEquals(nameWords("access%5Ftoken"), ["access", "token"]);
  assertEquals(nameWords("access+token"), ["access", "token"]);
  assertEquals(nameWords("PassphraseChangeRequired"), [
    "passphrase",
    "change",
    "required",
  ]);
});

Deno.test("isSecretName: the last-word rule", () => {
  for (
    const n of [
      "Password",
      "ApiKey",
      "apikey",
      "X-Auth-Token",
      "CommunityName",
      "HostCode",
      "AccessCode",
      "ActivationCode",
      "PairingCode",
      "VerificationCode",
      "MeetingPasscode",
      "PassPhrase",
      "PinCode",
      "AdminPin",
      "client_secret",
      "X-Amz-Signature",
      "Set-Cookie",
      "jsessionid",
      "Authorization",
      "Ocp-Apim-Subscription-Key",
    ]
  ) {
    assertEquals(isSecretName(n), true, n);
  }
  for (
    const n of [
      "Keyboard",
      "KeyTones",
      "OptionKeys",
      "InactivityTimeout",
      "Authentication",
      "PassphraseChangeRequired",
      "Bypass",
      "Author",
      "code",
      "Code",
      "sid",
      "p",
      "session",
      "KeyUsage",
      "PublicKeyAlgorithm",
      "PassThrough",
    ]
  ) {
    assertEquals(isSecretName(n), false, n);
  }
});

Deno.test("redactSecrets: realistic RoomOS shapes survive", () => {
  const shapes: unknown[] = [
    {
      UserInterface: {
        KeyTones: { Mode: "On" },
        Keyboard: { Layout: "English" },
      },
    },
    { SystemUnit: { Software: { OptionKeys: { Encryption: "True" } } } },
    { Security: { Session: { InactivityTimeout: 0, MaxSessionsPerUser: 20 } } },
    {
      SIP: {
        Authentication: "Digest",
        Registration: [{ Authentication: "Off" }],
      },
    },
    { User: [{ Username: "admin", PassphraseChangeRequired: "False" }] },
    { Audio: { Input: { Bypass: "Off" }, Passive: "On", PassThrough: "On" } },
    { Booking: [{ Author: "x", Organizer: "y" }] },
    { Headers: [{ id: 1, Key: "content-type", Value: "application/json" }] },
    { code: 200, message: "OK", Code: "E1234", sid: "abc", p: 1, session: "s" },
    { Details: [{ PublicKeyAlgorithm: "RSA", KeyUsage: "digitalSignature" }] },
  ];
  for (const v of shapes) assertEquals(redactSecrets(v), v);
});

Deno.test("redactSecrets: a pair's name survives, only its value is redacted", () => {
  assertEquals(
    redactSecrets({
      Headers: [
        { id: 2, Key: "Set-Cookie", Value: `a=${SEK}` },
        { Key: "X-Api-Key", Val: SEK },
        { field: "Authorization", data: `Bearer ${SEK}` },
      ],
    }),
    {
      Headers: [
        { id: 2, Key: "Set-Cookie", Value: REDACTED },
        { Key: "X-Api-Key", Val: REDACTED },
        { field: "Authorization", data: REDACTED },
      ],
    },
  );
});

Deno.test("redactSecrets: under a secret key only string/number leaves go", () => {
  assertEquals(
    redactSecrets<unknown>({
      Token: { value: SEK, ttl: 3600, enabled: true, scope: null },
      Pin: 123456,
      Password: false,
    }),
    {
      Token: { value: REDACTED, ttl: REDACTED, enabled: true, scope: null },
      Pin: REDACTED,
      Password: false,
    },
  );
  assertEquals(
    redactSecrets([["Authorization", `Bearer ${SEK}`, "x"]]),
    [["Authorization", REDACTED, REDACTED]],
  );
});

/** A PEM private-key block around SEK, assembled so scanners don't flag it. */
function pem(kind: string): string {
  const label = `${kind}PRIVATE` + " KEY";
  return `-----BEGIN ${label}-----\n${SEK}\n-----END ${label}-----`;
}

Deno.test("redactString: probe-3 leak shapes are redacted", () => {
  const leak: Record<string, string> = {
    jsonInString: `{"access_token":"${SEK}","token_type":"Bearer"}`,
    jsonInString2: `{"Authorization": "Bearer ${SEK}"}`,
    jsonFragment: `body was "access_token": "${SEK}", ok`,
    quotedHdrVal: `Authorization: "Bearer ${SEK}"`,
    quotedHdrVal2: `Authorization:'${SEK}'`,
    formBodyFirst: `password=${SEK}&user=a`,
    formBodyFirst2: `client_secret=${SEK}`,
    xmlInString: `<Password>${SEK}</Password>`,
    protoRelUser: `//u:${SEK}@h.example/`,
    schemelessUser: `u:${SEK}@h.example`,
    bearerMid: `sent Bearer ${SEK}-opaque-token to host`,
    basicMid: `auth header was Basic ${SEK}`,
    hdrNoPre: `-HAuthorization: Bearer ${SEK}`,
    hdrAfterEq: `x=Authorization: Bearer ${SEK}`,
    hdrDotted: `.token: ${SEK}`,
    spaceEq: `https://h.example/?token =${SEK}`,
    privKeyPem: pem(""),
    rsaPem: pem("RSA "),
    hdrNameTab: `Authorization\t:\t${SEK}`,
    hdrUnicodeColon: `Authorization\uff1a ${SEK}`,
    hdrCRLFonly: `A: b\rAuthorization: ${SEK}`,
    urlEncodedEq: `https://h.example/?token%3D${SEK}`,
    plusEncodedName: `https://h.example/?access+token=${SEK}`,
    userinfoAfterSpace: `see https://u:${SEK} @h.example`,
    matrixParam: `https://h.example/p;jsessionid=${SEK}`,
    ampEnc: `https://h.example/?a=1%26token=${SEK}`,
    codeParam: `https://h.example/cb?code=${SEK}&state=1`,
  };
  for (const [k, v] of Object.entries(leak)) {
    const out = redactString(v);
    assertEquals(out.includes(SEK), false, `${k} leaked: ${out}`);
  }
  // Text that only looks similar survives.
  assertEquals(
    redactString("https://h.example/?room=1&state=ok"),
    "https://h.example/?room=1&state=ok",
  );
  assertEquals(redactString("Mode: On"), "Mode: On");
  assertEquals(redactString("DTMF 123456#"), "DTMF 123456#");
});

Deno.test("redactPatch tests the last dotted segment before /sources", () => {
  assertEquals(
    redactPatch({
      path: "NetworkServices.SNMP.CommunityName/sources/configured/value",
      value: SEK,
    }).value,
    REDACTED,
  );
  assertEquals(
    redactPatch({
      path: "Security.Session.InactivityTimeout/sources/configured/value",
      value: "0",
    }).value,
    "0",
  );
  assertEquals(
    redactPatch({
      path: "UserInterface.KeyTones.Mode/sources/configured/value",
      value: "On",
    }).value,
    "On",
  );
});

Deno.test("isDestructiveCommand: Reset*, RoomType.Activate, Deregister and prefixed names", () => {
  for (
    const c of [
      "Audio.Setup.Reset",
      "Provisioning.RoomType.Activate",
      "Webex.Deregister",
      "xCommand.SystemUnit.Boot",
      "Command.SystemUnit.Boot",
      "SystemUnit\u00a0Boot",
      "\ufeffSystemUnit.Boot",
    ]
  ) {
    assertEquals(isDestructiveCommand(c), true, JSON.stringify(c));
  }
  assertEquals(isDestructiveCommand("Macros.Macro.Save"), false);
});

// ---------------------------------------------------------------------------
// Round 6: Basic/Bearer only when the token looks like a credential.
// ---------------------------------------------------------------------------

Deno.test("Basic/Bearer prose survives; real credentials are redacted", () => {
  for (
    const text of [
      "Basic settings",
      "Bearer arms",
      "Restore Basic configuration defaults",
      "Bearer channels established",
      "the Bearer approach",
    ]
  ) {
    assertEquals(redactString(text), text);
  }
  // Assembled at runtime (base64url header.payload.sig) so scanners don't flag it.
  const b64u = (x: string) => btoa(x).replace(/=+$/, "");
  const jwt = [b64u('{"alg":"HS256"}'), b64u('{"sub":"alice"}'), "c2lnLXRlc3Q"]
    .join(".");
  const opaque = "ZDE2NGQ1YzAtMDAwMC0wMDAwLTAwMDAtdGVzdA";
  const basicCred = btoa("alice:hunter2"); // YWxpY2U6aHVudGVyMg==
  for (
    const [text, cred] of [
      [`sent Bearer ${jwt} upstream`, jwt],
      [`token is Bearer ${opaque}`, opaque],
      [`login with Basic ${basicCred}`, basicCred],
      // A Basic credential with no digit or padding is still caught by its
      // decoded user:password form.
      [`Basic ${btoa("bob:secretpw")}`, btoa("bob:secretpw")],
    ]
  ) {
    const out = redactString(text);
    assertEquals(out.includes(cred), false, `${text} -> ${out}`);
    assertStringIncludes(out, REDACTED);
  }
});

Deno.test("looksLikeCredential applies the Basic and Bearer thresholds", () => {
  assertEquals(looksLikeCredential("Basic", "settings"), false);
  assertEquals(looksLikeCredential("Basic", "YWxpY2U6aHVudGVyMg=="), true);
  assertEquals(looksLikeCredential("basic", "abcdefgh"), false);
  assertEquals(looksLikeCredential("Bearer", "arms"), false);
  assertEquals(looksLikeCredential("Bearer", "abcdefghijklmnop"), false);
  assertEquals(looksLikeCredential("Bearer", "abcdefghijklmno1"), true);
  assertEquals(looksLikeCredential("Bearer", "aaaaaaa.bbbbbbbbb"), true);
  assertEquals(looksLikeCredential("Bearer", "short.1"), false);
});

Deno.test("header-line redaction stays unconditional", () => {
  assertEquals(
    redactString("Authorization: Bearer arms"),
    `Authorization: ${REDACTED}`,
  );
  assertEquals(
    redactString("Authorization: Basic settings"),
    `Authorization: ${REDACTED}`,
  );
});

// ---------------------------------------------------------------------------
// Round 7: quoted values, embedded JSON spans, XML forms, SIP userinfo, CLI
// flags, unterminated PEM, routine-command allow-set.
// ---------------------------------------------------------------------------

/** redactString must drop SEK from `text`; returns the output for spot checks. */
function scrubbed(text: string): string {
  const out = redactString(text);
  assertEquals(out.includes(SEK), false, `${JSON.stringify(text)} -> ${out}`);
  assertStringIncludes(out, REDACTED);
  return out;
}

Deno.test("quoted parameter values are redacted through the closing quote", () => {
  assertEquals(scrubbed(`password="${SEK}"`), `password="${REDACTED}"`);
  assertEquals(scrubbed(`token='${SEK}'`), `token='${REDACTED}'`);
  assertEquals(scrubbed(`password = "${SEK}"`), `password = "${REDACTED}"`);
  assertEquals(
    scrubbed(`Authorization=Bearer ${SEK}abcdef`),
    `Authorization=${REDACTED}`,
  );
});

Deno.test("XML attributes with secret names are redacted", () => {
  assertEquals(
    scrubbed(`<Cred user="a" password="${SEK}"/>`),
    `<Cred user="a" password="${REDACTED}"/>`,
  );
  scrubbed(`<Cred token='${SEK}'/>`);
});

Deno.test("balanced JSON spans inside prose are parsed and redacted", () => {
  assertEquals(
    scrubbed(`error: {"token":["${SEK}"]} at step 2`),
    `error: {"token":["${REDACTED}"]} at step 2`,
  );
  scrubbed(`error: {"credentials":{"user":"a","pw2":"${SEK}"}}`);
  scrubbed(`cfg {"secret":{"v":"${SEK}"}} and [1, {"apiKey":"${SEK}"}]`);
  // Non-JSON braces are left to the text rules.
  assertEquals(redactString("set {volume} to [5]"), "set {volume} to [5]");
  // Python-style reprs are caught by the quoted-fragment rule.
  scrubbed(`got {'access_token': '${SEK}', 'x': 1}`);
  scrubbed(`"password" => "${SEK}"`);
});

Deno.test("XML: prefixed names, CDATA and nested children", () => {
  assertEquals(
    scrubbed(`<ns:Password>${SEK}</ns:Password>`),
    `<ns:Password>${REDACTED}</ns:Password>`,
  );
  scrubbed(`<Password><![CDATA[${SEK}]]></Password>`);
  scrubbed(`<Password><Value>${SEK}</Value></Password>`);
  // A secret child inside an ordinary parent is still found.
  assertEquals(
    scrubbed(`<Cred><User>a</User><Token>${SEK}</Token></Cred>`),
    `<Cred><User>a</User><Token>${REDACTED}</Token></Cred>`,
  );
});

Deno.test("sip and sips userinfo passwords are redacted", () => {
  assertEquals(
    scrubbed(`sip:alice:${SEK}@h.example`),
    `sip:alice:${REDACTED}@h.example`,
  );
  scrubbed(`dial sips:bob:${SEK}@h.example now`);
  assertEquals(redactString("sip:alice@h.example"), "sip:alice@h.example");
  assertEquals(
    redactString("call mailto:bob@h.example or h323:room@h.example"),
    "call mailto:bob@h.example or h323:room@h.example",
  );
});

Deno.test("CLI flags and an unterminated PEM block are redacted", () => {
  assertEquals(scrubbed(`cmd --password ${SEK}`), `cmd --password ${REDACTED}`);
  assertEquals(
    scrubbed(`cmd --token=${SEK} --x`),
    `cmd --token=${REDACTED} --x`,
  );
  assertEquals(redactString("cmd --verbose on"), "cmd --verbose on");
  const begin = `-----BEGIN RSA PRIVATE` + " KEY-----";
  assertEquals(scrubbed(`${begin}\nMIIE${SEK}`), `${begin}\n${REDACTED}`);
});

Deno.test("a folded Authorization header is redacted across its continuation", () => {
  const out = redactString("Authorization:\n  Bearer short1\nAccept: x");
  assertEquals(out.includes("short1"), false, out);
  assertStringIncludes(out, "Accept: x");
});

Deno.test("routine UI and timer commands are not gated; Unpair is", () => {
  for (const c of ROUTINE_COMMANDS) {
    assertEquals(isDestructiveCommand(c), false, c);
    assertEquals(isDestructiveCommand(c.toLowerCase()), false, c);
  }
  assertEquals(ROUTINE_COMMANDS.includes("Standby.ResetTimer"), true);
  assertEquals(
    ROUTINE_COMMANDS.includes("UserInterface.Message.Rating.Clear"),
    true,
  );
  for (
    const c of [
      "Peripherals.Pairing.Unpair",
      "Cameras.SpeakerTrack.ResetCalibration",
      "Camera.Preset.Remove",
      "UserInterface.Extensions.Clear",
      // The allow-set is exact, not a prefix.
      "xCommand.Standby.ResetTimer",
    ]
  ) {
    assertEquals(isDestructiveCommand(c), true, c);
  }
  // No command is on both lists.
  const destructive = new Set(DESTRUCTIVE_COMMANDS.map((c) => c.toLowerCase()));
  assertEquals(
    ROUTINE_COMMANDS.some((c) => destructive.has(c.toLowerCase())),
    false,
  );
});

Deno.test("executeCommand runs a routine Clear without confirm", async () => {
  const f = stubRoutes(() => ({ body: { result: { status: "OK" } } }));
  try {
    const { ctx, written } = fakeContext();
    await model.methods.executeCommand.execute({
      deviceId: DEV,
      command: "UserInterface.Message.Prompt.Clear",
    }, ctx);
    assertEquals(f.reqs.length, 1);
    assertEquals(written[0].data.confirmed, false);
  } finally {
    f.restore();
  }
});

// ---------------------------------------------------------------------------
// Round 8: plural/digit/value-suffix names, wider userinfo, well-known tokens.
// ---------------------------------------------------------------------------

Deno.test("isSecretName: plurals, trailing digits and <secret>+value suffixes", () => {
  for (
    const n of [
      "Secrets",
      "Passwords",
      "Tokens",
      "password1",
      "Password2",
      "Passphrase2",
      "key2",
      "token_v2",
      "tokenValue",
      "SecretValue",
      "PasswordHash",
      "secretData",
      "ApiKeyString",
      "TokenText",
    ]
  ) {
    assertEquals(isSecretName(n), true, n);
  }
  for (
    const n of [
      "Keyboard",
      "KeyTones",
      "OptionKeys",
      "Keys",
      "Pin1",
      "Pin2",
      "Pins",
      "Bypass",
      "Address",
      "Status",
      "Access",
      "PassphraseChangeRequired",
      "InactivityTimeout",
      "DisplayValue",
      "RawData",
      "StatusText",
    ]
  ) {
    assertEquals(isSecretName(n), false, n);
  }
  assertEquals(
    redactSecrets({ GPIO: { Pin1: "High", Pin2: "Low" } }),
    { GPIO: { Pin1: "High", Pin2: "Low" } },
  );
  assertEquals(
    redactSecrets<unknown>({ Tokens: [SEK], PasswordHash: SEK }),
    { Tokens: [REDACTED], PasswordHash: REDACTED },
  );
});

Deno.test("userinfo: slashes in the password and dotless hosts", () => {
  assertEquals(
    scrubbed(`https://u:ab/${SEK}@h.example/`),
    `https://${REDACTED}@h.example/`,
  );
  assertEquals(
    scrubbed(`connect admin:${SEK}@localhost`),
    `connect admin:${REDACTED}@localhost`,
  );
  assertEquals(
    scrubbed(`ftp://admin:a#b:${SEK}@files/x`),
    `ftp://${REDACTED}@files/x`,
  );
  for (
    const keep of [
      "https://h.example/a@b",
      "sip:alice@h.example",
      "mailto:bob@h.example",
      "contact admin@example.com",
      "at 12:30 today",
    ]
  ) {
    assertEquals(redactString(keep), keep);
  }
});

Deno.test("well-known token formats are redacted anywhere", () => {
  const body = "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
  const tokens = [
    "gh" + "p_" + body,
    "gh" + "o_" + body,
    "gh" + "s_" + body,
    "github" + "_pat_" + body,
    "xo" + "xb-1234567890-" + body,
    "xo" + "xp-1234567890-" + body,
    "s" + "k-" + body,
    "AK" + "IA" + "ABCDEFGHIJ012345",
    ["eyJ" + "hbGciOiJub25lIn0", "eyJ" + "zdWIiOiJ4In0", "c2lnbmF0dXJl"].join(
      ".",
    ),
  ];
  for (const t of tokens) {
    const out = redactString(`use ${t} for the call`);
    assertEquals(out, `use ${REDACTED} for the call`, t);
  }
  // Look-alikes survive.
  for (
    const keep of [
      "sk-learn is a library",
      "ghp_short",
      "AKIA-not-a-key",
      "eyJ.only",
    ]
  ) {
    assertEquals(redactString(keep), keep);
  }
});

// ---------------------------------------------------------------------------
// Round 9: redacted status records, tighter flag/userinfo/sk- rules, bounded
// JSON span scan, more routine commands.
// ---------------------------------------------------------------------------

/** An xAPI status body whose values carry credentials. */
function leakyStatus() {
  return {
    result: {
      HttpFeedback: [{
        id: "1",
        URL: `https://feed:${SEK}@collector.example.com/in?token=${SEK}&site=a`,
        Format: "JSON",
      }],
      UserInterface: {
        WebView: [{
          id: "1",
          URL: `https://signage.example.com/app?access_token=${SEK}`,
          Status: "Visible",
        }],
      },
      Standby: { State: "Off" },
    },
  };
}

Deno.test("getStatus stores HttpFeedback and WebView URLs redacted", async () => {
  const f = stubRoutes(() => ({ body: leakyStatus() }));
  try {
    const { ctx, written } = fakeContext();
    await model.methods.getStatus.execute({
      deviceId: DEV,
      statusPaths: ["HttpFeedback", "UserInterface.WebView", "Standby.State"],
    }, ctx);
    const stored = JSON.stringify(written[0].data.result);
    assertEquals(stored.includes(SEK), false, stored);
    const r = written[0].data.result as ReturnType<typeof leakyStatus>[
      "result"
    ];
    assertEquals(
      r.HttpFeedback[0].URL,
      `https://${REDACTED}@collector.example.com/in?token=${REDACTED}&site=a`,
    );
    assertEquals(
      r.UserInterface.WebView[0].URL,
      `https://signage.example.com/app?access_token=${REDACTED}`,
    );
    assertEquals(r.Standby.State, "Off");
    assertEquals(r.HttpFeedback[0].Format, "JSON");
  } finally {
    f.restore();
  }
});

Deno.test("healthCheck stores its xAPI status redacted", async () => {
  const f = stubRoutes((r) =>
    r.url.pathname.endsWith("/xapi/status")
      ? { body: leakyStatus() }
      : { body: { id: DEV, displayName: "Acme Room A", product: "Room Bar" } }
  );
  try {
    const { ctx, written } = fakeContext();
    await model.methods.healthCheck.execute({ deviceId: DEV }, ctx);
    const stored = JSON.stringify(written[0].data.xapiStatus);
    assertEquals(stored.includes(SEK), false, stored);
    assertStringIncludes(stored, '"State":"Off"');
  } finally {
    f.restore();
  }
});

Deno.test("sk- tokens are matched only at a token boundary", () => {
  const key = "s" + "k-" + "A1b2C3d4E5f6G7h8I9j0K1l2";
  assertEquals(redactString(`key ${key} end`), `key ${REDACTED} end`);
  for (
    const keep of [
      "mtr-sk-bratislava-room-01",
      "room_sk-bratislava-room-0001-east",
      "desk-sk-0123456789abcdefgh",
    ]
  ) {
    assertEquals(redactString(keep), keep);
  }
});

Deno.test("CLI flags: two dashes always, one dash only with = or a quoted value", () => {
  assertEquals(scrubbed(`cmd --password ${SEK}`), `cmd --password ${REDACTED}`);
  assertEquals(scrubbed(`cmd -pwd=${SEK}`), `cmd -pwd=${REDACTED}`);
  assertEquals(scrubbed(`cmd -token "${SEK}"`), `cmd -token "${REDACTED}"`);
  for (
    const keep of [
      "Audio -Pass through enabled",
      "Use -Token handling for retries",
      "cmd --verbose on",
    ]
  ) {
    assertEquals(redactString(keep), keep);
  }
});

Deno.test("bare user:pass@host needs a hostname, localhost or an IP", () => {
  assertEquals(
    scrubbed(`admin:${SEK}@localhost`),
    `admin:${REDACTED}@localhost`,
  );
  assertEquals(
    scrubbed(`admin:${SEK}@192.0.2.10`),
    `admin:${REDACTED}@192.0.2.10`,
  );
  assertEquals(
    scrubbed(`admin:${SEK}@[2001:db8::1]`),
    `admin:${REDACTED}@[2001:db8::1]`,
  );
  assertEquals(
    scrubbed(`admin:${SEK}@codec.example.com`),
    `admin:${REDACTED}@codec.example.com`,
  );
  for (const keep of ["Ops:Daily@HQ", "Team:Standup@Room4", "Note:see@desk"]) {
    assertEquals(redactString(keep), keep);
  }
});

Deno.test("a pathological string of brackets is scanned in bounded time", () => {
  for (const ch of ["{", "[", "{[", '{"']) {
    const big = ch.repeat(Math.ceil(100_000 / ch.length));
    const t0 = performance.now();
    const out = redactString(big);
    const ms = performance.now() - t0;
    assertEquals(out.length >= big.length - 2, true);
    assertEquals(ms < 2000, true, `${JSON.stringify(ch)} took ${ms} ms`);
  }
  // JSON after many stray brackets is still found while within the cap.
  assertEquals(
    redactString(`{{{ x {"token":"${SEK}"}`).includes(SEK),
    false,
  );
});

Deno.test("Matrix reset, external-source removal and notification clear are routine", () => {
  for (
    const c of [
      "Video.Matrix.Reset",
      "UserInterface.Presentation.ExternalSource.Remove",
      "UserInterface.Presentation.ExternalSource.RemoveAll",
      "SystemUnit.Notifications.RemoveAll",
    ]
  ) {
    assertEquals(ROUTINE_COMMANDS.includes(c), true, c);
    assertEquals(isDestructiveCommand(c), false, c);
  }
  assertEquals(isDestructiveCommand("Peripherals.Pairing.Unpair"), true);
});
