import { z } from "npm:zod@4.3.6";

/**
 * Shared Webex API client for Cisco device management extension models.
 *
 * The access token is passed via globalArguments, resolved from vault:
 *   accessToken:   ${{ vault.get(<client-vault>, webex-access-token) }}
 *
 * The token is used as stored; nothing here refreshes it. Rotate it in the
 * vault before it expires.
 */

export const WebexGlobalArgsSchema = z.object({
  accessToken: z.string().meta({ sensitive: true }).describe(
    "Webex API access token. Use: ${{ vault.get(<client-vault>, webex-access-token) }}",
  ),
  baseUrl: z
    .string()
    .optional()
    .describe("Webex API base URL (defaults to https://webexapis.com/v1)"),
});

export type WebexGlobalArgs = z.infer<typeof WebexGlobalArgsSchema>;

/**
 * Global arguments that earlier versions accepted for a token refresh that
 * was never implemented. The upgrade entries drop them from stored
 * definitions so no one is asked to vault secrets that do nothing.
 */
export const REMOVED_GLOBAL_ARGS = [
  "clientId",
  "clientSecret",
  "refreshToken",
] as const;

/** Drop the retired refresh-credential arguments from a stored definition. */
export function dropRetiredGlobalArgs(
  old: Record<string, unknown>,
): Record<string, unknown> {
  const out = { ...old };
  for (const k of REMOVED_GLOBAL_ARGS) delete out[k];
  return out;
}

/** Default per-request deadline for every Webex API call. */
export const REQUEST_TIMEOUT_MS = 30_000;

/**
 * The versioned API root, e.g. `https://webexapis.com/v1`. `baseUrl` is
 * accepted with or without the trailing `/v1`, so every helper builds the
 * same URL whichever form the definition uses.
 */
export function apiRoot(globalArgs: WebexGlobalArgs): string {
  const base = (globalArgs.baseUrl || "https://webexapis.com/v1")
    .replace(/\/+$/, "")
    .replace(/\/v1$/, "");
  return `${base}/v1`;
}

/**
 * `fetch` with an AbortController deadline, so a hung connection fails the
 * method with a clear message instead of blocking until swamp's own limit.
 */
export async function webexFetch(
  url: string,
  init: RequestInit,
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } catch (err) {
    if (ctrl.signal.aborted) {
      throw new Error(
        `Webex request ${init.method ?? "GET"} ${
          new URL(url).pathname
        } timed out after ${timeoutMs} ms`,
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Retry policy for throttled and transiently failing requests. Mutable so
 * tests can replace `sleep` and keep runs fast; production code never
 * changes it.
 */
export const retryPolicy = {
  /** Retries after the first attempt. */
  maxRetries: 3,
  /** First backoff when the server sends no Retry-After. Doubles per retry. */
  baseDelayMs: 1_000,
  /** Upper bound on any single wait, including a server Retry-After. */
  maxDelayMs: 30_000,
  sleep: (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms)),
};

/** Methods that are safe to resend after a 5xx: the request may have run. */
const IDEMPOTENT = new Set(["GET", "HEAD", "PUT", "DELETE", "PATCH"]);

/**
 * Milliseconds to wait before retrying, from Retry-After (delta-seconds or
 * an HTTP date) when present, else exponential backoff. Capped.
 */
export function retryDelayMs(resp: Response, attempt: number): number {
  const header = resp.headers.get("Retry-After");
  let ms = retryPolicy.baseDelayMs * 2 ** attempt;
  if (header) {
    const secs = Number(header);
    if (Number.isFinite(secs) && secs >= 0) {
      ms = secs * 1000;
    } else {
      const at = Date.parse(header);
      if (!Number.isNaN(at)) ms = Math.max(0, at - Date.now());
    }
  }
  return Math.min(ms, retryPolicy.maxDelayMs);
}

/**
 * `webexFetch` with bounded retries. A 429 is retried for every method:
 * Webex refused the request without running it, and it says when to come
 * back. A 5xx is retried only for idempotent methods (GET, PATCH of
 * configuration values, and so on), never for an xAPI command POST, which
 * may already have run on the device.
 */
export async function webexFetchRetry(
  url: string,
  init: RequestInit,
): Promise<Response> {
  const method = (init.method ?? "GET").toUpperCase();
  for (let attempt = 0;; attempt++) {
    const resp = await webexFetch(url, init);
    const retryable = resp.status === 429 ||
      (resp.status >= 500 && IDEMPOTENT.has(method));
    if (!retryable || attempt >= retryPolicy.maxRetries) return resp;
    const wait = retryDelayMs(resp, attempt);
    await resp.body?.cancel();
    await retryPolicy.sleep(wait);
  }
}

/** Read an error body, capped so a large HTML error page cannot flood logs. */
async function errorBody(resp: Response): Promise<string> {
  return (await resp.text()).slice(0, 2000);
}

export async function webexApi(
  path: string,
  globalArgs: WebexGlobalArgs,
  options?: {
    method?: string;
    body?: unknown;
    params?: Record<string, string>;
  },
): Promise<unknown> {
  const url = new URL(`${apiRoot(globalArgs)}${path}`);
  if (options?.params) {
    for (const [k, v] of Object.entries(options.params)) {
      if (v !== undefined && v !== "") url.searchParams.set(k, v);
    }
  }

  const headers: Record<string, string> = {
    "Authorization": `Bearer ${globalArgs.accessToken}`,
    "Accept": "application/json",
  };

  const fetchOptions: RequestInit = {
    method: options?.method || "GET",
    headers,
  };

  if (options?.body) {
    headers["Content-Type"] = "application/json";
    fetchOptions.body = JSON.stringify(options.body);
  }

  const resp = await webexFetchRetry(url.toString(), fetchOptions);

  if (!resp.ok) {
    const body = await errorBody(resp);
    throw new Error(`Webex API ${resp.status} ${resp.statusText}: ${body}`);
  }

  const text = await resp.text();
  return text ? JSON.parse(text) : {};
}

/**
 * Why a device id cannot be used for an API call, or null when it can.
 * Since April 27, 2026 the Devices API may return null for `id`,
 * `webexDeviceId`, and `callingDeviceId`; a null that passes through a CEL
 * expression or a template arrives here as "", "null", or "undefined".
 */
export function deviceIdProblem(deviceId: unknown): string | null {
  if (typeof deviceId !== "string") return "device id is not a string";
  const t = deviceId.trim();
  if (t === "") return "device id is empty";
  if (t === "null" || t === "undefined") {
    return `device id is the literal "${t}" — the Devices API returned no usable id for this device`;
  }
  return null;
}

/**
 * Throw a clear error before any request when a device id is unusable,
 * rather than letting Webex answer an opaque 400/404.
 */
export function assertDeviceId(deviceId: unknown, action: string): string {
  const problem = deviceIdProblem(deviceId);
  if (problem) {
    throw new Error(
      `${action}: ${problem}. Use the device's usableId (id, else webexDeviceId) from list/sync.`,
    );
  }
  return (deviceId as string).trim();
}

/**
 * The id to address a device by: `id`, else `webexDeviceId` (the id the
 * Devices API documents for `/v1/deviceConfigurations` and xAPI), else null.
 * `callingDeviceId` is deliberately not a fallback — it addresses Webex
 * Calling APIs, not RoomOS xAPI.
 */
export function usableDeviceId(device: Record<string, unknown>): string | null {
  for (const k of ["id", "webexDeviceId"]) {
    const v = device[k];
    if (deviceIdProblem(v) === null) return (v as string).trim();
  }
  return null;
}

/**
 * The one canonical form of an xAPI command name, used for both the
 * destructive-command gate and the request URL so the two can never disagree.
 * The name is trimmed and split on any run of whitespace or dots; each segment
 * must be plain ASCII letters and digits, and an empty segment (a leading,
 * trailing or doubled dot) is refused. `SystemUnit .Boot`, `SystemUnit\tBoot`
 * and `SystemUnit Boot` all become `SystemUnit.Boot`; `SystemUnit/Boot`,
 * `SystemUnit%2EBoot`, `../devices` and names with look-alike or invisible
 * characters are refused.
 */
export function canonicalCommand(commandName: string): string {
  const trimmed = commandName.trim();
  const invalid = () =>
    new Error(`Invalid xAPI command name: ${JSON.stringify(commandName)}`);
  if (!trimmed || /^\.|\.$|\.\s*\./.test(trimmed)) throw invalid();
  const segs = trimmed.split(/[\s.]+/);
  if (segs.some((seg) => !/^[A-Za-z0-9]+$/.test(seg))) throw invalid();
  return segs.join(".");
}

/**
 * URL path segment for an xAPI command name: {@link canonicalCommand}, with
 * each segment URL-encoded as a second guard.
 */
export function commandPath(commandName: string): string {
  return canonicalCommand(commandName).split(".").map(encodeURIComponent).join(
    ".",
  );
}

/**
 * Execute an xAPI command on a device via the Webex cloud API.
 */
export async function xapiCommand(
  commandName: string,
  deviceId: string,
  globalArgs: WebexGlobalArgs,
  args?: Record<string, unknown>,
  body?: string,
): Promise<unknown> {
  const payload: Record<string, unknown> = {
    deviceId: assertDeviceId(deviceId, `xAPI ${commandName}`),
    arguments: args || {},
  };
  if (body !== undefined) {
    payload.body = body;
  }

  return await webexApi(
    `/xapi/command/${commandPath(commandName)}`,
    globalArgs,
    {
      method: "POST",
      body: payload,
    },
  );
}

/**
 * Query xAPI status on a device via the Webex cloud API.
 * Accepts up to 10 status names per the API limit.
 */
export async function xapiStatus(
  deviceId: string,
  globalArgs: WebexGlobalArgs,
  ...names: string[]
): Promise<Record<string, unknown>> {
  const url = new URL(`${apiRoot(globalArgs)}/xapi/status`);
  url.searchParams.set("deviceId", assertDeviceId(deviceId, "xAPI status"));
  for (const name of names.slice(0, 10)) {
    url.searchParams.append("name", name);
  }

  const resp = await webexFetchRetry(url.toString(), {
    headers: {
      "Authorization": `Bearer ${globalArgs.accessToken}`,
      "Accept": "application/json",
    },
  });

  if (!resp.ok) {
    const body = await errorBody(resp);
    throw new Error(`Webex xAPI Status ${resp.status}: ${body}`);
  }

  return resp.json() as Promise<Record<string, unknown>>;
}

/**
 * Patch device configurations via the Device Configurations API.
 * Accepts an array of JSON Patch operations.
 */
export async function patchDeviceConfig(
  deviceId: string,
  globalArgs: WebexGlobalArgs,
  patches: Array<{ op: string; path: string; value: string }>,
): Promise<unknown> {
  const url = new URL(`${apiRoot(globalArgs)}/deviceConfigurations`);
  url.searchParams.set(
    "deviceId",
    assertDeviceId(deviceId, "deviceConfigurations PATCH"),
  );

  const resp = await webexFetchRetry(url.toString(), {
    method: "PATCH",
    headers: {
      "Authorization": `Bearer ${globalArgs.accessToken}`,
      "Content-Type": "application/json-patch+json",
      "Accept": "application/json",
    },
    body: JSON.stringify(patches),
  });

  if (!resp.ok) {
    const body = await errorBody(resp);
    throw new Error(`Webex DeviceConfig PATCH ${resp.status}: ${body}`);
  }

  const text = await resp.text();
  return text ? JSON.parse(text) : {};
}

/** Default page cap for list calls: 20 pages of 100 rows. */
export const MAX_PAGES = 20;

/** One list call's rows, and whether the page cap cut it short. */
export interface PageResult {
  items: Array<Record<string, unknown>>;
  /** true when a next page existed but `maxPages` was reached. */
  truncated: boolean;
}

/**
 * Paginate through a Webex list API endpoint, following the Link header up
 * to `maxPages`. `truncated` reports whether rows were left behind.
 *
 * A `next` link is followed only when its origin matches the configured API
 * root, so the bearer token is never sent to another host. A foreign link
 * ends paging and the result is marked truncated.
 */
export async function webexPaginate(
  path: string,
  globalArgs: WebexGlobalArgs,
  params?: Record<string, string>,
  maxPages = MAX_PAGES,
): Promise<PageResult> {
  const allItems: Array<Record<string, unknown>> = [];
  let currentUrl: string | null = null;

  const url = new URL(`${apiRoot(globalArgs)}${path}`);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== "") url.searchParams.set(k, v);
    }
  }
  if (!url.searchParams.has("max")) {
    url.searchParams.set("max", "100");
  }
  currentUrl = url.toString();
  const origin = url.origin;

  for (let page = 0; page < maxPages && currentUrl; page++) {
    const resp: Response = await webexFetchRetry(currentUrl, {
      headers: {
        "Authorization": `Bearer ${globalArgs.accessToken}`,
        "Accept": "application/json",
      },
    });

    if (!resp.ok) {
      const body = await errorBody(resp);
      throw new Error(`Webex API ${resp.status}: ${body}`);
    }

    const data = await resp.json() as {
      items?: Array<Record<string, unknown>>;
    };
    if (data.items) {
      allItems.push(...data.items);
    }

    // Check Link header for next page
    const linkHeader: string | null = resp.headers.get("Link");
    if (linkHeader) {
      const nextMatch: RegExpMatchArray | null = linkHeader.match(
        /<([^>]+)>;\s*rel="next"/,
      );
      currentUrl = nextMatch ? nextMatch[1] : null;
      if (currentUrl !== null && !sameOrigin(currentUrl, origin)) {
        return { items: allItems, truncated: true };
      }
    } else {
      currentUrl = null;
    }
  }

  return { items: allItems, truncated: currentUrl !== null };
}

/** true when `link` parses and has exactly the given origin. */
function sameOrigin(link: string, origin: string): boolean {
  try {
    return new URL(link).origin === origin;
  } catch {
    return false;
  }
}

/** Placeholder stored instead of a redacted value. */
export const REDACTED = "[redacted]";

/**
 * Words that make a name secret when they are its LAST word (see
 * {@link nameWords}). Matching the last word, not any substring, is what
 * keeps `Keyboard`, `KeyTones`, `PassphraseChangeRequired`, `Bypass`,
 * `Author` and `Authentication` out of the redaction.
 */
const SECRET_LAST_WORDS = new Set([
  "password",
  "passphrase",
  "passwd",
  "pwd",
  "pw",
  "pass",
  "passcode",
  "secret",
  "token",
  "key",
  "apikey",
  "credential",
  "credentials",
  "psk",
  "pin",
  "pincode",
  "otp",
  "cookie",
  "bearer",
  "signature",
  "sig",
  "authorization",
  "auth",
  "jsessionid",
]);

/** First words that make `<word> code` secret (`HostCode`, `AccessCode`, ...). */
const SECRET_CODE_PREFIXES = new Set([
  "activation",
  "access",
  "host",
  "pairing",
  "verification",
  "auth",
]);

/**
 * Lowercase words of a name: URL-decoded (`+` read as a space), then split on
 * camelCase boundaries, `_`, `-`, `.`, `/` and whitespace.
 * `X-Auth-Token` → [x, auth, token]; `ApiKey` → [api, key];
 * `PassphraseChangeRequired` → [passphrase, change, required].
 */
export function nameWords(name: string): string[] {
  let n = name.replace(/\+/g, " ");
  try {
    n = decodeURIComponent(n);
  } catch {
    // keep the raw name
  }
  return n
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[\s_\-./]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
}

/**
 * The secret-name rule. A name is secret only when its last word is in
 * {@link SECRET_LAST_WORDS}, when its last two words joined are
 * (`pass`+`word`, `api`+`key`, `pin`+`code`, ...), or when its last two words
 * are `community name` or one of `activation|access|host|pairing|verification|
 * auth` followed by `code`. Used for object keys, header names, pair names and
 * URL parameter names; configuration paths go through {@link redactPatch}.
 */
export function isSecretName(name: string): boolean {
  const w = nameWords(name);
  // A trailing version word (`token_v2`) does not change what the name is.
  if (w.length > 1 && /^v\d+$/.test(w[w.length - 1])) w.pop();
  if (w.length === 0) return false;
  const last = w[w.length - 1];
  if (isSecretWord(last)) return true;
  if (w.length < 2) return false;
  const prev = w[w.length - 2];
  if (SECRET_LAST_WORDS.has(prev + last)) return true;
  if (prev === "community" && last === "name") return true;
  if (SECRET_VALUE_SUFFIXES.has(last) && isSecretWord(prev)) return true;
  return last === "code" && SECRET_CODE_PREFIXES.has(prev);
}

/** `<secret word>` + one of these as the last two words is secret (`PasswordHash`). */
const SECRET_VALUE_SUFFIXES = new Set([
  "value",
  "hash",
  "data",
  "string",
  "text",
]);

/**
 * true when one word is a secret word, allowing trailing digits
 * (`password1`) and a plural `s` (`Secrets`, `Tokens`). `pin` takes neither
 * (`Pin1` and `Pins` are GPIO pins) and `key` takes no plural (`OptionKeys`
 * names licence options), so those keep their exact form only.
 */
function isSecretWord(word: string): boolean {
  if (SECRET_LAST_WORDS.has(word)) return true;
  const noDigits = word.replace(/\d+$/, "");
  if (
    noDigits !== word && !noDigits.startsWith("pin") &&
    SECRET_LAST_WORDS.has(noDigits)
  ) return true;
  if (/[^s]s$/.test(noDigits)) {
    const singular = noDigits.slice(0, -1);
    if (
      singular !== "key" && !singular.startsWith("pin") &&
      SECRET_LAST_WORDS.has(singular)
    ) return true;
  }
  return false;
}

/** Query/fragment parameter names that are secret only in that position. */
const SECRET_PARAM_ONLY = /^(code|sid|p)$/i;

/** true when a URL or form parameter name is secret. */
function isSecretParam(name: string): boolean {
  return isSecretName(name) || SECRET_PARAM_ONLY.test(name.trim());
}

/** A run of URL parameter-name characters, allowing %XX except %3D/%26. */
const PARAM_NAME = String.raw`(?:[^=&#;?\s"'%<>]|%(?!3[dD]|26)[0-9A-Fa-f]{2})+`;
/** A parameter value, stopping at a separator or an encoded `&`. */
const PARAM_VALUE = String
  .raw`(?:[^&#;\s"'%<>]|%(?!26)[0-9A-Fa-f]{2}|%(?![0-9A-Fa-f]{2}))*`;
/** A quoted parameter or attribute value, redacted through its closing quote. */
const PARAM_QUOTED = String
  .raw`"[^"\r\n]*"?|'[^'\r\n]*'?|(?:[Bb]earer|[Bb]asic)[ \t]+[^\s&#;"']+`;
const PARAM_RE = new RegExp(
  String
    .raw`(^|[?&#;\s]|%26|%3[fF])(${PARAM_NAME})([ \t]*(?:=|%3[dD])[ \t]*)(${PARAM_QUOTED}|${PARAM_VALUE})`,
  "g",
);

/**
 * Well-known self-identifying token formats, redacted wherever they appear:
 * GitHub (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`), Slack
 * (`xoxb-`, `xoxp-`, `xoxa-`, `xoxs-`), `sk-` API keys, AWS access key ids
 * (`AKIA…`), and JWTs (`eyJ…` with two dots).
 */
const WELL_KNOWN_TOKEN_RE = new RegExp(
  [
    String.raw`\bgh[pousr]_[A-Za-z0-9]{16,}`,
    String.raw`\bgithub_pat_[A-Za-z0-9_]{16,}`,
    String.raw`\bxox[bpas]-[A-Za-z0-9-]{10,}`,
    String.raw`(?<![\w-])sk-[A-Za-z0-9_-]{16,}`,
    String.raw`\bAKIA[0-9A-Z]{16}\b`,
    String.raw`\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}`,
  ].join("|"),
  "g",
);

/** Most JSON spans inside one string that are parsed and redacted. */
const MAX_JSON_SPANS = 20;
/**
 * Most `{`/`[` positions tried per string, successful or not, so a string of
 * thousands of unbalanced brackets cannot make the scan quadratic.
 */
const MAX_JSON_OPEN_ATTEMPTS = 64;
/** Longest JSON span inside a string that is parsed (characters). */
const MAX_JSON_SPAN_LENGTH = 65_536;

/**
 * End index (exclusive) of the balanced `{…}`/`[…]` span starting at
 * `start`, honouring double-quoted JSON strings; -1 when unbalanced or too
 * long.
 */
function balancedEnd(s: string, start: number): number {
  const stack: string[] = [];
  let inStr = false;
  const limit = Math.min(s.length, start + MAX_JSON_SPAN_LENGTH);
  for (let i = start; i < limit; i++) {
    const c = s[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "{" || c === "[") stack.push(c === "{" ? "}" : "]");
    else if (c === "}" || c === "]") {
      if (stack.pop() !== c) return -1;
      if (stack.length === 0) return i + 1;
    }
  }
  return -1;
}

/**
 * Parse each balanced `{…}`/`[…]` span inside a string as JSON and replace it
 * with its redacted re-serialisation (at most {@link MAX_JSON_SPANS} spans of
 * at most {@link MAX_JSON_SPAN_LENGTH} characters, and at most
 * {@link MAX_JSON_OPEN_ATTEMPTS} opening brackets tried in all). Spans that are not JSON
 * are left for the text rules.
 */
function redactJsonSpans(s: string): string {
  let out = "";
  let i = 0;
  let spans = 0;
  let attempts = 0;
  const opener = /[{[]/g;
  while (
    i < s.length && spans < MAX_JSON_SPANS &&
    attempts < MAX_JSON_OPEN_ATTEMPTS
  ) {
    opener.lastIndex = i;
    const hit = opener.exec(s);
    if (!hit) break;
    attempts++;
    const start = hit.index;
    const end = balancedEnd(s, start);
    if (end < 0) {
      out += s.slice(i, start + 1);
      i = start + 1;
      continue;
    }
    spans++;
    const span = s.slice(start, end);
    let replaced = span;
    try {
      replaced = JSON.stringify(redactSecrets(JSON.parse(span)));
    } catch {
      // not JSON
    }
    out += s.slice(i, start) + (replaced === span ? span : replaced);
    i = end;
  }
  return out + s.slice(i);
}

/**
 * Redact XML elements whose local name (after an optional `prefix:`) is
 * secret: the whole content goes, including CDATA and nested children. A
 * non-secret element is kept and its content searched in turn (bounded
 * depth), so a secret child inside an ordinary parent is still found.
 */
function redactXml(s: string, depth = 0): string {
  if (depth > 8) return s;
  return s.replace(
    /<((?:[A-Za-z][\w.-]*:)?([A-Za-z][\w.-]*))(\s[^>]*)?>([\s\S]*?)<\/\1>/g,
    (_m, tag, local, attrs, content) =>
      isSecretName(local)
        ? `<${tag}${attrs ?? ""}>${REDACTED}</${tag}>`
        : `<${tag}${attrs ?? ""}>${redactXml(content, depth + 1)}</${tag}>`,
  );
}

/**
 * true when the word after `Basic` or `Bearer` looks like a credential rather
 * than prose ("Basic settings", "Bearer arms"):
 * - Basic: 8+ base64 characters that contain a digit, `+`, `/` or `=`, or that
 *   decode to text containing `:` (user:password);
 * - Bearer: 16+ token characters containing a digit or a dot (JWTs and
 *   opaque tokens).
 */
export function looksLikeCredential(scheme: string, cred: string): boolean {
  if (scheme.toLowerCase() === "basic") {
    if (!/^[A-Za-z0-9+/=]{8,}$/.test(cred)) return false;
    if (/[0-9+/=]/.test(cred)) return true;
    try {
      return atob(cred.padEnd(Math.ceil(cred.length / 4) * 4, "=")).includes(
        ":",
      );
    } catch {
      return false;
    }
  }
  return cred.length >= 16 && /[0-9.]/.test(cred);
}

/**
 * Redact credentials embedded in a string value. In order:
 * - a string that is JSON (starts with `{` or `[`) is parsed, redacted with
 *   {@link redactSecrets} and re-serialised;
 * - PEM `PRIVATE KEY` blocks;
 * - `Basic`/`Bearer` followed by a credential-looking token, anywhere (see
 *   {@link looksLikeCredential});
 * - `"name": value` JSON fragments and `<Name>value</Name>` XML elements whose
 *   name is secret;
 * - `Name: value` / `Name：value` header-style text anywhere (own line or
 *   inline, value optionally quoted and redacted through the closing quote);
 * - URL userinfo (`scheme://`, `//` or bare `user:pass@host`), up to the last
 *   `@` before the path;
 * - `name=value` parameters after start, `?`, `&`, `#`, `;`, whitespace or an
 *   encoded `&`/`?`, when the name is secret or is `code`, `sid` or `p`.
 */
export function redactString(s: string): string {
  const t = s.trim();
  if (t.startsWith("{") || t.startsWith("[")) {
    try {
      return JSON.stringify(redactSecrets(JSON.parse(t)));
    } catch {
      // not JSON; fall through to text rules
    }
  }
  return redactXml(redactJsonSpans(s))
    .replace(
      // A block missing its END line is redacted to the end of the string.
      /(-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY-----)[\s\S]*?(-----END \2PRIVATE KEY-----|$)/g,
      (_m, begin, _k, end) => `${begin}\n${REDACTED}${end ? `\n${end}` : ""}`,
    )
    .replace(
      /\b(bearer|basic)(\s+)([A-Za-z0-9._~+/=-]{8,})/gi,
      (m, scheme, sp, cred) =>
        looksLikeCredential(scheme, cred) ? `${scheme}${sp}${REDACTED}` : m,
    )
    .replace(
      // "name": value / 'name': value / "name" => value fragments.
      /(["'])([^"'\\\r\n]+)\1\s*(?::|=>)\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|-?\d[\d.eE+-]*)/g,
      (m, q, name, value: string) => {
        if (!isSecretName(name)) return m;
        const vq = value[0] === "'" || value[0] === '"' ? value[0] : q;
        return `${q}${name}${q}: ${vq}${REDACTED}${vq}`;
      },
    )
    .replace(
      // --password x, --token=x; a single-dash flag only as -pwd=x or
      // -pwd "x", so prose such as "-Pass through" is left alone.
      /(^|\s)(--[A-Za-z][\w-]*(?:=|[ \t]+)|-[A-Za-z][\w-]*(?:=|[ \t]+(?=["'])))("[^"]*"|'[^']*'|[^\s"'-][^\s"']*)/g,
      (m, pre, flagSep: string, value: string) => {
        if (!isSecretName(flagSep.replace(/^-+/, "").replace(/[=\s]+$/, ""))) {
          return m;
        }
        const q = value[0] === '"' || value[0] === "'" ? value[0] : "";
        return `${pre}${flagSep}${q}${REDACTED}${q}`;
      },
    )
    .replace(
      // sip:user:pass@host, sips:user:pass@host
      /\b(sips?:)([^\s:@/"']+):([^\s@"']+)@/gi,
      (_m, scheme, user) => `${scheme}${user}:${REDACTED}@`,
    )
    .replace(
      /(^|[^A-Za-z0-9_])([A-Za-z][A-Za-z0-9_-]*)[ \t]*[:\uff1a](?!\/\/)[ \t]*("[^"\r\n]*"?|'[^'\r\n]*'?|[^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*)/gm,
      (m, pre, name) => isSecretName(name) ? `${pre}${name}: ${REDACTED}` : m,
    )
    .replace(
      // scheme://user:pass@host, where pass may hold `/`, `:` or `#`.
      /((?:[a-z][a-z0-9+.-]*:)?\/\/)([^\s/@:"']+):[^\s@"']*\s?@/gi,
      (_m, scheme) => `${scheme}${REDACTED}@`,
    )
    .replace(
      /((?:[a-z][a-z0-9+.-]*:)?\/\/)[^/\s"']*\s?@/gi,
      (_m, scheme) => `${scheme}${REDACTED}@`,
    )
    .replace(
      // Bare user:pass@host when the host looks like a hostname (has a dot),
      // localhost, or an IP address; "Ops:Daily@HQ" is left alone.
      /(^|[\s"'(<])([A-Za-z0-9._~%-]+):([^\s@"'/][^\s@"']*)@(?=[A-Za-z0-9-]+\.[A-Za-z0-9]|localhost\b|\d{1,3}(?:\.\d{1,3}){3}\b|\[[0-9A-Fa-f:.]+\])/g,
      // A URI scheme before the colon (sip:alice@host) is not userinfo.
      (m, pre, user) =>
        /^(sips?|tel|mailto|h323|spark|im|xmpp|webex)$/i.test(user)
          ? m
          : `${pre}${user}:${REDACTED}@`,
    )
    .replace(WELL_KNOWN_TOKEN_RE, REDACTED)
    .replace(
      PARAM_RE,
      (m, sep, name, eq, value: string) => {
        if (!isSecretParam(name)) return m;
        const q = value[0] === '"' || value[0] === "'" ? value[0] : "";
        return `${sep}${name}${eq}${q}${REDACTED}${q}`;
      },
    );
}

/** Name and value fields recognised in `{name, value}`-style pair objects. */
const PAIR_NAME_FIELDS = ["name", "key", "header", "field"];
const PAIR_VALUE_FIELDS = ["value", "val", "data"];

/** Redact the string and number leaves under a secret; keep booleans and null. */
function redactLeaves(v: unknown): unknown {
  if (typeof v === "string" || typeof v === "number") return REDACTED;
  if (Array.isArray(v)) return v.map(redactLeaves);
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map((
        [k, x],
      ) => [k, redactLeaves(x)]),
    );
  }
  return v;
}

/**
 * Deep copy of `value` with secrets replaced by {@link REDACTED}:
 * - under an object key that {@link isSecretName} accepts, every string and
 *   number leaf (booleans and null are kept);
 * - in a pair object (`{Key|Name|Header|Field, Value|Val|Data}`, any case) whose
 *   name is secret, the sibling value; the name field itself is never redacted;
 * - in a tuple (`["Authorization", …]`) whose first element is a secret name,
 *   every following element;
 * - every other string, through {@link redactString}.
 * Used before arguments or results are written to a record.
 */
export function redactSecrets<T>(value: T): T {
  if (typeof value === "string") return redactString(value) as T;
  if (Array.isArray(value)) {
    if (
      value.length >= 2 && typeof value[0] === "string" &&
      /^[A-Za-z][A-Za-z0-9_-]*$/.test(value[0]) && isSecretName(value[0])
    ) {
      return [value[0], ...value.slice(1).map(redactLeaves)] as T;
    }
    return value.map((v) => redactSecrets(v)) as T;
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj);
    const nameKey = keys.find((k) =>
      PAIR_NAME_FIELDS.includes(k.toLowerCase()) && typeof obj[k] === "string"
    );
    const hasValue = keys.some((k) =>
      PAIR_VALUE_FIELDS.includes(k.toLowerCase())
    );
    const isPair = nameKey !== undefined && hasValue;
    const secretPair = isPair && isSecretName(obj[nameKey] as string);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (isPair && k === nameKey) {
        out[k] = v; // a pair's name is never redacted
      } else if (
        (secretPair && PAIR_VALUE_FIELDS.includes(k.toLowerCase())) ||
        (!(isPair && PAIR_VALUE_FIELDS.includes(k.toLowerCase())) &&
          isSecretName(k))
      ) {
        out[k] = redactLeaves(v);
      } else {
        out[k] = redactSecrets(v);
      }
    }
    return out as T;
  }
  return value;
}

/**
 * A configuration patch with its value redacted when the setting is secret:
 * the rule is applied to the last dotted segment of the path before
 * `/sources` (`NetworkServices.SNMP.CommunityName/sources/configured/value`
 * → `CommunityName`). Other values still go through {@link redactString}.
 */
export function redactPatch(
  p: { path: string; value: string },
): { path: string; value: string } {
  const setting = p.path.split("/")[0].split(".").pop() ?? "";
  return {
    path: p.path,
    value: isSecretName(setting) ? REDACTED : redactString(p.value),
  };
}

/**
 * FNV-1a 32-bit hash of `s` as 8 hex characters. Used only to disambiguate
 * instance names; not a security primitive.
 */
export function shortHash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** Lowercase an id or name into a safe swamp instance name. */
export function sanitizeId(id: string): string {
  return id.toLowerCase().replace(/[^a-z0-9-]/g, "-");
}
