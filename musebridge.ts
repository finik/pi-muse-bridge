// Muse Bridge: your Muse personal agent, from Pi.
//
// This computer is paired with the user's Muse as a gadget (Muse Gadget SDK protocol, see muse/), and talks to
// the agent over the gadget's encrypted channel. Two models:
// - muse/muse-chat: a conversation with Muse. Messages go to a Muse side chat as they are; replies come back as text.
// - muse/muse-coding: Muse as the model behind Pi's coding loop. Pi runs every tool locally; for each turn Muse Bridge
//   sends the new part of the conversation and gets back one JSON object, either a tool call or a final answer.
// See README.md.
import { createAssistantMessageEventStream, createProvider, getCurrentSystemPrompt, getCurrentTools, validateToolCall } from "@earendil-works/pi-ai";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve, sep } from "node:path";
import { DEFAULT_API, DEFAULT_NOISE_HOST, eventName, eventText, fetchVms, MuseHttpError, MuseLink, refreshDeviceToken, wakeVm, type Vm } from "./muse/link.ts";
import { identityFrom, loadOrCreateIdentity, pairOverBluetooth, SDK_TOKEN_RE } from "./muse/pairing.ts";

// ---------- configuration ----------

const HOME = homedir();
const STATE_DIR = join(HOME, ".pi", "agent", "musebridge");
const STATE_FILE = join(STATE_DIR, "state.json");
const LOG_FILE = join(STATE_DIR, "debug.log");
const DEVICE_FILE = join(STATE_DIR, "device.json"); // this computer's gadget identity and Muse endpoints (no secrets)
const CONFIG_FILE = join(STATE_DIR, "config.json"); // optional bridge settings, e.g. {"debug": true}
const BIN_DIR = join(STATE_DIR, "bin");
const VERSION = "0.2.0";

// Every bridge setting is declared once here. The key is its config.json name; its environment variable is
// MUSEBRIDGE_ plus the key in SCREAMING_SNAKE (idleCloseMs -> MUSEBRIDGE_IDLE_CLOSE_MS). To add a setting, add
// one entry, use CONFIG.<key>, and document it in README's Configuration table (a test checks both). Secrets
// are not settings: MUSE_SDK_TOKEN stays out of config.json. Precedence: environment, then config.json, then
// the default. Fail fast: a value that is set but invalid in either source (even one the other source
// overrides), an unknown config.json key, or a malformed config.json stops the extension from loading, with
// every problem listed. Booleans are true/false in config.json and accept 1/0 and true/false in the environment;
// numbers are JSON numbers in config.json and decimal text in the environment; a list is a JSON array of
// strings in config.json and colon-separated text in the environment. Config is read once at load, so changing
// it needs /reload in running Pi processes.
type Option =
  | { kind: "boolean"; default: boolean }
  | { kind: "number"; default: number; min?: number; max?: number } // inclusive bounds, when the setting has them
  | { kind: "list"; default: string[] };
const OPTIONS = {
  debug: { kind: "boolean", default: false },
  debugPayloads: { kind: "boolean", default: false },
  waitSeconds: { kind: "number", default: 0, min: 0 }, // 0: the per-mode defaults in WAIT_MS
  retrySeconds: { kind: "number", default: 120, min: 0 }, // 0: a single connect attempt, no retry window
  idleCloseMs: { kind: "number", default: 120_000, min: 0, max: 2_147_483_647 }, // max: setTimeout's largest delay
  pollMs: { kind: "number", default: 1_000, min: 1, max: 2_147_483_647 },
  settleMs: { kind: "number", default: 6_000, min: 0 },
  denyDirs: { kind: "list", default: [] },
} as const satisfies Record<string, Option>;
type Config = { [K in keyof typeof OPTIONS]: (typeof OPTIONS)[K]["kind"] extends "boolean" ? boolean : (typeof OPTIONS)[K]["kind"] extends "number" ? number : string[] };
const envName = (key: string) => "MUSEBRIDGE_" + key.replace(/[A-Z]/g, (c) => "_" + c).toUpperCase();
const CONFIG: Config = (() => {
  const errors: string[] = [];
  let file: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) file = parsed;
    else errors.push("config.json is not a JSON object");
  } catch (e: any) {
    if (e?.code !== "ENOENT") errors.push("config.json could not be read as JSON");
  }
  for (const key of Object.keys(file)) if (!(key in OPTIONS)) errors.push(`unknown config.json key ${JSON.stringify(key)}`);
  const parse = (option: Option, value: unknown, fromEnv: boolean): unknown => {
    if (option.kind === "boolean") {
      if (!fromEnv) return typeof value === "boolean" ? value : undefined;
      if (value === "1" || value === "true") return true;
      if (value === "0" || value === "false") return false;
      return undefined;
    }
    if (option.kind === "number") {
      const n = fromEnv ? (/^-?\d+(\.\d+)?$/.test(String(value).trim()) ? Number(value) : NaN) : typeof value === "number" ? value : NaN;
      if (!Number.isFinite(n) || (option.min !== undefined && n < option.min) || (option.max !== undefined && n > option.max)) return undefined;
      return n;
    }
    if (fromEnv) return String(value).split(":").filter(Boolean);
    return Array.isArray(value) && value.every((v) => typeof v === "string") ? value.filter(Boolean) : undefined;
  };
  const out: Record<string, unknown> = {};
  for (const [key, option] of Object.entries(OPTIONS)) {
    const env = envName(key);
    const range = option.kind === "number" && (option.min !== undefined || option.max !== undefined)
      ? ` between ${option.min ?? "-inf"} and ${option.max ?? "inf"}` : "";
    const fromSource = (value: unknown, fromEnv: boolean, source: string) => {
      if (value === undefined) return undefined;
      const parsed = parse(option, value, fromEnv);
      if (parsed === undefined) errors.push(`${source} is not a valid ${option.kind}${range}`);
      return parsed;
    };
    const envValue = fromSource(process.env[env], true, env);
    const fileValue = key in file ? fromSource(file[key], false, `${key} in config.json`) : undefined;
    out[key] = envValue ?? fileValue ?? (Array.isArray(option.default) ? [...option.default] : option.default);
  }
  if (errors.length) throw new Error(`Muse Bridge configuration error:\n- ${errors.join("\n- ")}`);
  return out as Config;
})();
// Debug logging holds metadata (sizes, states, timings) and safe error messages unless payload logging is
// explicitly on: debugPayloads also logs sent/reply text (truncated, as the log always truncates) and implies
// debug logging. Payload logging only ever adds content on top of the metadata, never replaces it. Off by
// default; meant for short diagnostic runs.
const DEBUG_PAYLOADS = CONFIG.debugPayloads;
const DEBUG = CONFIG.debug || DEBUG_PAYLOADS;
const WAIT_MS = { coding: (CONFIG.waitSeconds || 300) * 1000, chat: (CONFIG.waitSeconds || 900) * 1000 }; // Muse's own tasks can take a while
const POLL_MS = CONFIG.pollMs; // how often a waiting turn rechecks (events also wake it)
const SETTLE_MS = CONFIG.settleMs;
const IDLE_CLOSE_MS = CONFIG.idleCloseMs;
const RETRY_MS = CONFIG.retrySeconds * 1000; // how long to keep retrying an unavailable Muse
const RETRY_POLL_MS = 3_000;
const TOKEN_LIFETIME_MS = 3 * 3600_000; // the SDK rotates device tokens once they are 3 hours old

// Muse accepts up to 256 KB per message from a device; sizes are measured as the UTF-8 JSON request body.
const FRAME_LIMIT = 240_000;
const MSG_CAP = 200_000; // any single message
const RESULT_CAP = 100_000; // one tool result
const ITEM_CAP = 3_000; // one older item inside a context resync
const TEXT_CHUNK = 160; // a final answer is replayed to Pi in chunks of this size

const REMINDER = "[Pi protocol: reply with exactly one JSON object, no prose, no code fences]";

const realPath = (p: string): string => {
  try { return realpathSync(resolve(p)); } catch { return resolve(p); }
};
const HOME_REAL = realPath(HOME);
const DENY_DIRS = [HOME, join(HOME, ".ssh"), join(HOME, ".aws"), join(HOME, ".gnupg"), join(HOME, ".pi"),
  ...CONFIG.denyDirs].map((d) => realPath(d.replace(/^~/, HOME)));

type Mode = "chat" | "coding";
const modeOf = (model: any): Mode => (model?.id === "muse-chat" ? "chat" : "coding");

type ErrorKind = "auth" | "muse" | "timeout" | "invalid" | "denied";
class BridgeError extends Error {
  kind: ErrorKind;
  // What the debug log may hold without payload logging. Defaults to the user-facing message; throw sites whose
  // message embeds content (a reply excerpt, an approval title, a path, a server response) pass a safe variant
  // instead, so the choice is made where the content is known rather than by filtering the string afterwards.
  logMessage: string;
  constructor(kind: ErrorKind, message: string, logMessage = message) {
    super(message);
    this.kind = kind;
    this.logMessage = logMessage;
  }
}

function log(tag: string, data?: unknown) {
  if (!DEBUG) return;
  try {
    mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
    const s = typeof data === "string" ? data : JSON.stringify(data) ?? "";
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${tag} ${s.length > 300 ? s.slice(0, 300) + `…(+${s.length - 300})` : s}\n`);
  } catch {}
}

// ---------- session state (Pi session -> Muse thread) ----------

interface SessionState {
  threadId: string;
  sentCount: number; // Pi messages already reflected in the Muse thread, including our last reply
  lastFp: string; // fingerprint of the last Pi message we sent
  toolsFp: string; // fingerprint of the tool list the agent was last told about
  dirty: boolean; // a failure or abort may have left the thread diverged: the next turn resyncs it
  resync: boolean; // Pi compacted: the next turn resyncs the same thread
  interrupted?: boolean; // chat only: a turn was cut off after its message may have reached Muse; the next message says so
  interruptedText?: string; // that message's words, quoted in the next message in case they never reached Muse
  interruptedBy?: "abort" | "failure"; // user abort vs timeout/drop: whether Muse's earlier answer may be unseen
  updated: string;
}
interface State { sessions: Record<string, SessionState>; summaryThread?: string } // summaryThread: the one chat for compaction summaries

function loadState(): State {
  try { return JSON.parse(readFileSync(STATE_FILE, "utf8")); } catch { return { sessions: {} }; }
}

function mutateState(fn: (all: State) => void) {
  const all = loadState();
  fn(all);
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const tmp = STATE_FILE + ".tmp";
  writeFileSync(tmp, JSON.stringify(all, null, 1), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, STATE_FILE);
}

function updateSession(key: string, fn: (s: SessionState) => void) {
  mutateState((all) => { if (all.sessions[key]) fn(all.sessions[key]); });
}

// Each Pi session has its own Muse side chat per mode, so switching models never mixes the JSON protocol into a
// conversation (or the other way round). Coding keeps the bare session key.
let currentKey: string | undefined;
const sessionKey = () => currentKey ?? `ephemeral:${process.pid}`;
const modeKey = (key: string, mode: Mode) => (mode === "chat" ? key + "#chat" : key);

// ---------- size handling ----------

// Bytes s occupies inside the JSON request body (UTF-8, with JSON escapes).
const encLen = (s: string): number => Buffer.byteLength(JSON.stringify(s), "utf8");

// Shorten `text` (keeping its head and tail) until build(text) encodes to at most `cap` bytes.
function fitMiddle(text: string, cap: number, build: (t: string) => string = (t) => t): string {
  if (encLen(build(text)) <= cap) return text;
  const cut = (n: number) => {
    const head = Math.ceil(n * 0.6);
    return text.slice(0, head) + `\n[... ${text.length - n} characters truncated by Muse Bridge ...]\n` + text.slice(text.length - (n - head));
  };
  let lo = 0, hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (encLen(build(cut(mid))) <= cap) lo = mid; else hi = mid - 1;
  }
  return cut(lo);
}

// ---------- the Muse connection ----------

// This computer as a Muse gadget: identity plus the endpoints Muse handed over at pairing. Written by /login.
interface DeviceInfo { mac: string; apiUrl: string; noiseHost: string; displayName: string }

function loadDevice(): DeviceInfo | undefined {
  try {
    const d = JSON.parse(readFileSync(DEVICE_FILE, "utf8"));
    return typeof d?.mac === "string" ? d : undefined;
  } catch { return undefined; }
}

function saveDevice(d: DeviceInfo) {
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(DEVICE_FILE + ".tmp", JSON.stringify(d, null, 1) + "\n", { mode: 0o600 });
  renameSync(DEVICE_FILE + ".tmp", DEVICE_FILE);
}

// The SDK token is reused when pairing again, so /login asks for it only once: MUSE_SDK_TOKEN, else the one kept
// in SDK_TOKEN_FILE after the last pairing, else the one still in Pi's stored credential.
const SDK_TOKEN_FILE = join(STATE_DIR, "sdk_token");
function savedSdkToken(): string | undefined {
  const candidates = [
    () => process.env.MUSE_SDK_TOKEN,
    () => readFileSync(SDK_TOKEN_FILE, "utf8"),
    () => JSON.parse(readFileSync(join(HOME, ".pi", "agent", "auth.json"), "utf8"))?.muse?.sdkToken,
  ];
  for (const c of candidates) {
    try {
      const t = String(c() ?? "").trim();
      if (SDK_TOKEN_RE.test(t)) return t;
    } catch { /* not there */ }
  }
  return undefined;
}
function saveSdkToken(t: string) {
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(SDK_TOKEN_FILE + ".tmp", t + "\n", { mode: 0o600 });
  renameSync(SDK_TOKEN_FILE + ".tmp", SDK_TOKEN_FILE);
}

const displayName = () => `Muse Bridge (${hostname().split(".")[0] || "computer"})`;

// Current Pi carries the system prompt and tool declarations as role "system" messages in the transcript: the
// leading one is the base prompt, later ones add instructions, replace named sections, and add or remove tools.
// Pi's own replay helpers resolve the current prompt and tools. A context without system messages still carries
// them in context.systemPrompt and context.tools; when both shapes are present, context.tools seed the tool
// replay so removals in system messages still apply to tools declared outside the transcript.
function replaySystem(context: any): { systemPrompt: string; tools: any[]; messages: any[] } {
  const all: any[] = context?.messages ?? [];
  if (!all.some((m) => m?.role === "system")) {
    return { systemPrompt: context?.systemPrompt ?? "", tools: context?.tools ?? [], messages: all };
  }
  const seeded = context?.tools?.length
    ? [{ role: "system", content: "", toolsAdded: context.tools, timestamp: 0 }, ...all]
    : all;
  return {
    systemPrompt: getCurrentSystemPrompt(all),
    tools: getCurrentTools(seeded),
    messages: all.filter((m) => m?.role !== "system"),
  };
}

const AUTH_MESSAGE = "Muse rejected this computer's device token (the pairing was removed or has expired). Run /login and choose Muse Bridge to pair again.";

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((res, rej) => {
    if (signal?.aborted) return rej(new Error("aborted"));
    const onAbort = () => { clearTimeout(timer); rej(new Error("aborted")); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); res(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// One connection per Pi process, opened on demand and closed when idle, so the device is online while Pi works.
let link: MuseLink | undefined, linkToken = "", linkConnecting: Promise<MuseLink> | undefined, idleTimer: NodeJS.Timeout | undefined;

// /fetch_vms can list the VM as SUSPENDED, and connecting can be refused with a 502, 503 or 504 (the SDK: "a
// suspended VM has no route until something wakes it"). Retry for a while before giving up (a suspended VM can
// take over a minute to wake), and ask Muse to wake the VM as the SDK's service does (linux/AGENTS.md, "Talking
// to the Muse"): at most one wake every 30 s; a refused or missing wake (401, 403, 404) holds the next one off
// for 10 minutes; a limited one (429, 503) waits its Retry-After, else twice the last such wait, from 30 s up to
// an hour. Each wait runs up to a quarter longer. The last cause goes in the error message; the per-attempt
// diagnostics go to the debug log only.
const UNAVAILABLE_MESSAGE = "Muse isn't reachable right now";
const WAKE_INTERVAL_MS = 30_000, WAKE_REFUSED_MS = 600_000, WAKE_LIMITED_MAX_MS = 3_600_000;
const wakeHolds = new Map<string, { until: number; limited: number; refusalLogged: boolean }>();
const jitter = (ms: number) => ms + (ms / 4) * Math.random();
let lastWakeAt = -Infinity;

function startWake(accessToken: string, vm: Vm, apiUrl: string) {
  const now = Date.now(), hold = wakeHolds.get(vm.vmId) ?? { until: -Infinity, limited: 0, refusalLogged: false };
  if (!vm.vmId || now < hold.until || now - lastWakeAt < WAKE_INTERVAL_MS) return;
  lastWakeAt = now;
  wakeHolds.set(vm.vmId, hold);
  void wakeVm(accessToken, vm.vmId, apiUrl).then(({ status, retryAfter }) => {
    log("vm-wake", status);
    if (status === 401 || status === 403 || status === 404) {
      if (!hold.refusalLogged) log("vm-wake-refused", status);
      hold.refusalLogged = true;
      hold.until = Date.now() + jitter(WAKE_REFUSED_MS);
      hold.limited = 0;
    } else if (status === 429 || (status === 503 && retryAfter !== undefined)) {
      const wait = retryAfter !== undefined ? retryAfter * 1000 : hold.limited ? hold.limited * 2 : WAKE_INTERVAL_MS * 2;
      hold.limited = Math.min(Math.max(wait, WAKE_INTERVAL_MS), WAKE_LIMITED_MAX_MS);
      hold.until = Date.now() + jitter(hold.limited);
    } else if (status >= 200 && status < 300) {
      hold.limited = 0;
      hold.refusalLogged = false;
    }
  });
}

// The Pi UI context from session_start, so a long connect retry can say so in the footer instead of looking like
// a hung turn. Stream turns get no context of their own.
let uiCtx: any;
function showConnectStatus(text?: string) {
  try { uiCtx?.ui?.setStatus?.("muse-connect", text); } catch {}
}

// The transport cause behind a fetch failure ("fetch failed" alone says nothing): undici hides it in `cause`.
// The user-facing error keeps the full cause; the log and footer get the safe form (status / error code only,
// no host names or server text).
const causeOf = (e: any): string => {
  const c = e?.cause;
  const s = c?.message ?? c?.code ?? (typeof c === "string" ? c : "");
  return s && s !== e?.message ? ` (${s})` : "";
};
const safeCause = (e: any): string => {
  if (typeof e?.status === "number") return `HTTP ${e.status}`;
  const code = e?.cause?.code ?? e?.code;
  return code ? `${e?.name ?? "Error"} (${code})` : (e?.name ?? "Error");
};
// A transient /fetch_vms failure (network, 408, 429, 5xx) usually clears inside the same window as a suspended
// VM. Other 4xx will not fix themselves, so they fail at once instead of being retried for the whole window.
const retryableFetch = (e: any): boolean =>
  !(e instanceof MuseHttpError) || e.status === 408 || e.status === 429 || e.status >= 500;

async function connectDevice(accessToken: string, signal?: AbortSignal): Promise<MuseLink> {
  const dev = loadDevice();
  if (!dev) throw new BridgeError("auth", "This computer is not paired with Muse yet. Run /login and choose Muse Bridge.");
  const startedAt = Date.now(), giveUpAt = startedAt + RETRY_MS;
  const elapsedMs = () => Date.now() - startedAt;
  let attempts = 0, lastCause = "", statusShown = false;
  const waiting = (text: string) => { statusShown = true; showConnectStatus(`${text}… ${Math.round(elapsedMs() / 1000)}s`); };
  try {
    for (;;) {
      attempts++;
      let vms: Vm[];
      try { vms = await fetchVms(accessToken, dev.apiUrl, signal); }
      catch (e: any) {
        if (signal?.aborted) throw new Error("aborted");
        if (e instanceof MuseHttpError && e.status === 401) throw new BridgeError("auth", AUTH_MESSAGE);
        lastCause = safeCause(e);
        if (!retryableFetch(e) || Date.now() + RETRY_POLL_MS > giveUpAt) {
          log("connect-gave-up", { attempts, elapsedMs: elapsedMs(), lastCause });
          throw new BridgeError("muse", `Could not reach Muse: ${e?.message ?? e}${causeOf(e)}`, `Could not reach Muse: ${lastCause}`);
        }
        log("fetch-vms-retry", { attempt: attempts, elapsedMs: elapsedMs(), error: lastCause });
        waiting("Muse unreachable, retrying");
        await sleep(RETRY_POLL_MS, signal);
        continue;
      }
      if (!vms.length) throw new BridgeError("auth", AUTH_MESSAGE);
      const vm = vms.find((v) => v.isDefault) ?? vms[0];
      let status: number | undefined;
      if (vm.state !== "SUSPENDED") {
        try {
          const l = await MuseLink.connect({ noiseHost: dev.noiseHost, vm, device: { nodeId: identityFrom(dev.mac).nodeId, displayName: dev.displayName, version: VERSION }, signal });
          if (attempts > 1) log("link-open-after-retry", { attempts, elapsedMs: elapsedMs(), lastCause });
          return l;
        } catch (e: any) {
          if (e?.status === 401 || e?.status === 403) throw new BridgeError("auth", AUTH_MESSAGE);
          if (e?.status !== 502 && e?.status !== 503 && e?.status !== 504) throw new BridgeError("muse", `Could not connect to Muse: ${e?.message ?? e}`, `Could not connect to Muse: ${safeCause(e)}`);
          status = e.status;
        }
      }
      lastCause = status ? `HTTP ${status}` : `VM state ${vm.state || "unknown"}`;
      log("vm-unavailable", { attempt: attempts, elapsedMs: elapsedMs(), state: vm.state, ...(status ? { status } : {}) });
      startWake(accessToken, vm, dev.apiUrl);
      if (Date.now() + RETRY_POLL_MS > giveUpAt) {
        log("connect-gave-up", { attempts, elapsedMs: elapsedMs(), lastCause });
        throw new BridgeError("muse", `${UNAVAILABLE_MESSAGE} (${lastCause} for ${Math.round(elapsedMs() / 1000)}s). Send your message again in a moment.`);
      }
      waiting(vm.state === "SUSPENDED" ? "Muse is waking up" : `Muse unreachable (${lastCause}), retrying`);
      await sleep(RETRY_POLL_MS, signal);
    }
  } finally {
    if (statusShown) showConnectStatus(undefined);
  }
}

async function getLink(accessToken: string, signal?: AbortSignal): Promise<MuseLink> {
  clearTimeout(idleTimer);
  if (link && !link.closed && linkToken === accessToken) { link.keepAlive(true); return link; }
  if (!linkConnecting) {
    link?.close(new Error("replaced"));
    linkConnecting = connectImpl(accessToken, signal).then((l) => {
      link = l; linkToken = accessToken;
      // A close reason can carry server-provided text, so it is payload like an error message.
      l.onClose = (why) => log("link-closed", { name: why?.name ?? "Error", messageBytes: encLen(why?.message ?? ""), ...(DEBUG_PAYLOADS ? { message: why?.message } : {}) });
      log("link-open");
      return l;
    }).finally(() => { linkConnecting = undefined; });
  }
  return linkConnecting;
}

// Tests replace the connection with a fake Muse.
let connectImpl: (accessToken: string, signal?: AbortSignal) => Promise<MuseLink> = connectDevice;
export const __test = { connectDevice, config: { options: OPTIONS, values: CONFIG, envName }, setConnect(fn: typeof connectImpl) { connectImpl = fn; link?.close(new Error("test reset")); link = undefined; } };

function releaseLink() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { link?.close(new Error("idle")); link = undefined; }, IDLE_CLOSE_MS);
  idleTimer.unref();
  link?.keepAlive(false);
}

const TERMINAL = new Set(["completed", "failed", "errored", "cancelled", "canceled"]);
const MESSAGE_EVENTS = new Set(["delta.message_start", "delta.text_append", "delta.message_done", "message.assistant"]);

// Send one message to a side chat and follow Muse's answer on the chat's live event stream, the way the Gadget SDK
// does: reply text arrives as deltas and completed messages, and task.status says when Muse is done. The side chat
// belongs to this computer, so every assistant message on it after our send belongs to this turn. A new side chat
// exists only once its first message is sent, so it is subscribed to right after sending; an existing one before.
//
// In coding mode the reply is Muse's newest message. In chat mode it is everything Muse said (it may answer in
// several messages), reported through onText as it grows.
// What one exchange did with its message: `sent` once the send was attempted (delivery from there is uncertain),
// `acked` once Muse confirmed it. Chat mode commits its sent-marker only on the ack.
interface SendNote { sent: boolean; acked: boolean }

async function exchange(threadId: string, text: string, isNew: boolean, accessToken: string, signal: AbortSignal | undefined, note: SendNote,
  mode: Mode = "coding", onText?: (text: string) => void, onAck?: () => void): Promise<string> {
  if (signal?.aborted) throw new Error("aborted");
  if (encLen(text) > FRAME_LIMIT) throw new BridgeError("muse", `internal: message of ${encLen(text)} bytes exceeds the Muse message limit`);
  const dev = loadDevice()!;
  const deviceId = dev ? identityFrom(dev.mac).nodeId : "";
  const l = await getLink(accessToken, signal);

  // On subscribing, Muse replays the chat's latest status. Only events after our send count, and a finished task
  // only once it was seen running, so a replayed "completed" from the previous turn never ends this one.
  const replies = new Map<string, { text: string; done: boolean }>();
  let armed = false, running = false, finished = false, busy = false, approval = "", lastEventAt = Date.now();
  let wake: () => void = () => {};
  const current = () => {
    const texts = [...replies.values()].map((r) => r.text).filter(Boolean);
    return mode === "chat" ? texts.join("\n\n") : texts[texts.length - 1] ?? "";
  };
  const onEvent = (ev: any) => {
    if (!armed) return;
    const n = eventName(ev), p = ev?.payload ?? {};
    lastEventAt = Date.now();
    if (n === "agent.status") {
      if (p.activity_code) log("status", p.activity_code);
      if (typeof p.activity_code === "string") busy = !["", "online", "idle"].includes(p.activity_code);
    } else if (n === "task.status") {
      if (p.status === "running") { running = true; busy = true; finished = false; }
      else if (TERMINAL.has(p.status) && running) { finished = true; busy = false; }
    } else if (n === "approvals.snapshot") {
      const pending = Array.isArray(p.pending_approvals) ? p.pending_approvals : [];
      approval = pending.length ? String(pending[0]?.display?.title ?? pending[0]?.title ?? "an action") : "";
      if (approval) log("approval-pending", { titleBytes: encLen(approval) });
    } else if (MESSAGE_EVENTS.has(n)) {
      const id = p.message_id ?? ev?.message_id ?? p.id;
      if (typeof id !== "string" || !id || p.role === "user") return;
      const r = replies.get(id) ?? { text: "", done: false };
      if (n === "delta.text_append" && typeof p.text === "string" && !r.done) r.text += p.text;
      if (n === "delta.message_done" || n === "message.assistant") {
        const full = eventText(ev);
        if (full) r.text = full;
        if (n === "delta.message_done" || p.display_text_ready !== false) r.done = true;
      }
      replies.set(id, r);
      if (mode === "chat") onText?.(current());
    }
    wake();
  };

  // A chat whose first message never got through does not exist yet: then it is subscribed to after sending.
  let sub = isNew ? undefined : await l.subscribe(threadId, onEvent).catch((e) => { if (e?.status === 404) return undefined; throw e; });
  try {
    if (signal?.aborted) throw new Error("aborted");
    note.sent = true; // from here the agent may have the message, even if the send fails or is aborted
    armed = true;
    const ack = await l.sendChat(text, threadId, deviceId, signal);
    note.acked = true;
    onAck?.();
    log("sent", { bytes: encLen(text), ...(DEBUG_PAYLOADS ? { head: text.slice(0, 120) } : {}), messageId: ack.messageId });
    if (!sub) sub = await l.subscribe(threadId, onEvent);

    const startedAt = Date.now(), waitMs = WAIT_MS[mode];
    while (Date.now() < startedAt + waitMs) {
      if (l.closed) throw new BridgeError("muse", "The connection to Muse dropped before the reply finished. Send your message again.");
      const all = [...replies.values()], allDone = all.every((r) => r.done);
      // Done: Muse finished the task and every message is complete; or, if the final status went missing, Muse is
      // idle with complete messages and nothing has happened for a while.
      if (all.length && allDone && (finished || (!busy && Date.now() - lastEventAt >= SETTLE_MS))) { const text = current(); log("reply", { bytes: encLen(text), ...(DEBUG_PAYLOADS ? { text } : {}) }); return text; }
      if (finished && !all.length && Date.now() - lastEventAt >= SETTLE_MS) { log("reply-empty"); return ""; }
      await Promise.race([sleep(POLL_MS, signal), new Promise<void>((r) => (wake = r))]);
    }
    const hint = approval ? `; Muse is waiting for your approval of ${approval} in the Muse app`
      : mode === "chat" ? "; if Muse is waiting for your approval, answer it in the Muse app" : "";
    const logHint = approval ? "; Muse is waiting for your approval in the Muse app" : hint;
    throw new BridgeError("timeout",
      `No reply from the Muse agent within ${Math.round(waitMs / 1000)}s (set MUSEBRIDGE_WAIT_SECONDS or waitSeconds in config.json to wait longer${hint})`,
      `No reply from the Muse agent within ${Math.round(waitMs / 1000)}s (set MUSEBRIDGE_WAIT_SECONDS or waitSeconds in config.json to wait longer${logHint})`);
  } catch (e: any) {
    if (e instanceof MuseHttpError && (e.status === 401 || e.status === 403)) throw new BridgeError("auth", AUTH_MESSAGE);
    throw e;
  } finally {
    sub?.close();
  }
}

// ---------- parsing the agent's reply ----------

// The first complete JSON object in `text`, ignoring code fences and surrounding prose.
function extractJson(text: string): any | undefined {
  const start = text.indexOf("{");
  if (start < 0) return undefined;
  let depth = 0, inString = false, escaped = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) {
      try { return JSON.parse(text.slice(start, i + 1)); } catch { return undefined; }
    }
  }
  return undefined;
}

type Parsed =
  | { kind: "final"; text: string }
  | { kind: "tool"; name: string; args: Record<string, any>; text?: string }
  | { kind: "invalid"; errors: string[] };

const invalid = (...errors: string[]): Parsed => ({ kind: "invalid", errors });

// Turn the agent's reply into a final answer or a validated tool call. Nothing unvalidated is ever returned as a tool call.
function parseReply(text: string, tools: any[]): Parsed {
  const obj = extractJson(text);
  if (!obj || typeof obj !== "object") return invalid("The reply did not contain a complete JSON object.");
  if (obj.type === "final") {
    return typeof obj.text === "string" ? { kind: "final", text: obj.text } : invalid('"final" needs a string field "text".');
  }
  if (obj.type !== "tool_call") return invalid(`"type" must be "tool_call" or "final", got ${JSON.stringify(obj.type)}.`);
  if (typeof obj.name !== "string" || !tools.some((t) => t.name === obj.name)) {
    return invalid(`Unknown tool ${JSON.stringify(obj.name)}. Available tools: ${tools.map((t) => t.name).join(", ")}.`);
  }
  if (!obj.arguments || typeof obj.arguments !== "object" || Array.isArray(obj.arguments)) return invalid('"arguments" must be a JSON object.');
  if (obj.text !== undefined && typeof obj.text !== "string") return invalid('"text" must be a string when present.');
  try {
    const args = validateToolCall(tools, { type: "toolCall", id: "bridge-check", name: obj.name, arguments: obj.arguments });
    return { kind: "tool", name: obj.name, args: args ?? obj.arguments, text: obj.text?.trim() ? obj.text : undefined };
  } catch (e: any) {
    return invalid(String(e?.message ?? e).slice(0, 600));
  }
}

// ---------- messages sent to the agent ----------

const PROTOCOL = `[PI BACKEND MODE]
You are acting as the model behind the Pi coding agent. Pi executes all
tools locally; you never execute anything yourself.

Follow Pi's system prompt above wherever it does not conflict with this
protocol. This protocol wins on conflicts.

Rules:
- Do not use your own tools, memory, saved notes, widgets, or web access in
  this thread. Do not save anything to memory from this thread.
- The user's files and computer are reachable ONLY through the Pi tools
  below. Do not start browser tasks, sub-agents, device commands or
  approval requests, and do not search for the files elsewhere.
- Reply with exactly ONE JSON object and nothing else. No prose, no
  markdown, no code fences.
- The object is either:
  {"type":"tool_call","name":"<one of the tools below>","arguments":{...}}
  or:
  {"type":"final","text":"<answer for the user>"}
- A tool_call may carry an optional "text" field, shown to the user before
  the tool runs. Use it for updates in the style of a coding agent: what
  you already know, a rough plan, what you have checked and what remains.
  Do not narrate every single tool call; omit "text" when it adds nothing.
- One tool call per reply. After Pi runs it, you will receive the result
  and may then request the next step.
- Arguments must validate against the tool's JSON schema. Required fields
  are required. Do not invent tools or fields.
- If the user's request is complete, or no tool is needed, use "final".
- Tool results arrive as {"type":"tool_result","name":...,"ok":...,"content":...}.

Tools available (JSON schema):
`;

const RESYNC_HEAD = "[PI CONTEXT RESYNC] Pi's conversation changed (it was compacted, or a turn was interrupted). Treat the following as the authoritative current context, replacing anything it contradicts. Respond to its final item according to the protocol.\n";
const CONTEXT_HEAD = "[PI CONTEXT] Current conversation so far; respond to its final item according to the protocol.\n";
const PRIME_ACK = '\n\nReply now with {"type":"final","text":"ready"} only.';

const fingerprint = (m: any) => createHash("sha1").update(JSON.stringify([m?.role, m?.content])).digest("hex").slice(0, 12);

function textOf(content: any): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((p: any) => (p?.type === "text" ? p.text : p?.type === "image" ? "[image omitted]" : "")).join("\n");
}

const toolsJson = (tools: any[]) => JSON.stringify(tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })));

function toolResultMessage(m: any): string {
  const build = (c: string) => JSON.stringify(m.isError
    ? { type: "tool_result", name: m.toolName, ok: false, error: c }
    : { type: "tool_result", name: m.toolName, ok: true, content: c });
  return build(fitMiddle(textOf(m.content), Math.min(RESULT_CAP, MSG_CAP - 2_000), build));
}

const assistantText = (m: any): string => (m.content ?? []).filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n");

// The Pi messages the agent has not seen yet, as plain text (user messages) or tool_result JSON. Replies given in
// chat mode in between are passed on as context.
function deltaText(delta: any[]): string {
  return delta.map((m) => (m.role === "toolResult" ? toolResultMessage(m) : m.role === "user" ? textOf(m.content)
    : m.role === "assistant" && m.model === "muse-chat" && assistantText(m) ? `[Your reply in chat mode] ${assistantText(m)}` : "")).filter(Boolean).join("\n");
}

// The whole current Pi context as text, newest items kept in full and older ones clipped or dropped to fit `budget`.
function serializeContext(messages: any[], budget: number): string {
  const items = messages.map((m, i) => {
    const cap = i === messages.length - 1 ? budget : ITEM_CAP;
    const clip = (s: string) => (s.length > cap ? s.slice(0, Math.ceil(cap * 0.6)) + "\n[... truncated ...]\n" + s.slice(s.length - Math.floor(cap * 0.4)) : s);
    if (m.role === "user") return `[USER] ${clip(textOf(m.content))}`;
    if (m.role === "toolResult") return `[TOOL_RESULT ${m.toolName} ${m.isError ? "error" : "ok"}] ${clip(textOf(m.content))}`;
    if (m.role === "assistant") {
      const parts = (m.content ?? []).map((p: any) => (p.type === "text" ? p.text : p.type === "toolCall" ? JSON.stringify({ type: "tool_call", name: p.name, arguments: p.arguments }) : ""));
      return `[ASSISTANT] ${clip(parts.filter(Boolean).join("\n"))}`;
    }
    return "";
  }).filter(Boolean);
  let omitted = 0;
  while (items.length > 1 && encLen(items.join("\n")) > budget) { items.shift(); omitted++; }
  return (omitted ? `[... ${omitted} earlier items omitted by Muse Bridge ...]\n` : "") + items.join("\n");
}

// ---------- planning a turn ----------

interface TurnInput {
  key: string;
  st: SessionState | undefined;
  messages: any[];
  systemPrompt: string;
  tools: any[];
  toolsText: string;
  toolsFp: string;
  signal?: AbortSignal;
}
interface TurnPlan {
  threadId: string;
  isNew: boolean; // a side chat that does not exist yet (its first message creates it)
  prime?: string; // sent (and acknowledged) first when the priming text cannot share a message with the context
  message: string;
}

// Decide which Muse thread to use and what to send: just the new messages when the thread is in step with Pi,
// otherwise a resync into the same thread (after compaction) or a freshly primed thread.
async function planTurn(t: TurnInput): Promise<TurnPlan> {
  const { st, messages } = t;
  const inStep = !!st && !st.dirty && st.sentCount >= 2 && st.sentCount <= messages.length - 1 &&
    messages[st.sentCount - 1]?.role === "assistant" && fingerprint(messages[st.sentCount - 2]) === st.lastFp;

  if (inStep && st && !st.resync) {
    const delta = messages.slice(st.sentCount);
    if (!delta.length) throw new BridgeError("invalid", "Muse Bridge: Pi asked for a reply but sent no new message.");
    const toolsUpdate = st.toolsFp !== t.toolsFp ? "[PI TOOLS UPDATE] " + t.toolsText + "\n" : "";
    return { threadId: st.threadId, isNew: false, message: REMINDER + "\n" + toolsUpdate + fitMiddle(deltaText(delta), MSG_CAP - encLen(t.toolsText) - 500) };
  }

  // Out of step (Pi compacted, a turn failed or was aborted, the history was edited): resend the context into the
  // same chat rather than leave it behind for a new one. Only a chat that has completed a turn is known to exist.
  if (st && st.sentCount > 0) {
    const toolsUpdate = st.toolsFp !== t.toolsFp ? "[PI TOOLS UPDATE] " + t.toolsText + "\n" : "";
    return { threadId: st.threadId, isNew: false, message: REMINDER + "\n" + toolsUpdate + RESYNC_HEAD + serializeContext(messages, MSG_CAP - encLen(toolsUpdate) - 2_000) };
  }

  // New side chat (a fresh id creates it): prime it with Pi's system prompt, the protocol and the tool schemas,
  // plus the current context. Device tokens can't archive chats, so a replaced one is simply left behind.
  const threadId = randomUUID();

  const prime = fitMiddle(t.systemPrompt, Math.max(8_000, MSG_CAP - encLen(t.toolsText) - 4_000)) + "\n\n" + PROTOCOL + t.toolsText;
  const onlyUser = messages.length === 1 && messages[0].role === "user";
  const body = onlyUser ? "User message: " + textOf(messages[0].content) : CONTEXT_HEAD + serializeContext(messages, MSG_CAP - 2_000);
  if (encLen(prime) + encLen(body) + 100 <= MSG_CAP) return { threadId, isNew: true, message: prime + "\n\n" + body };
  return { threadId, isNew: true, prime: prime + PRIME_ACK, message: REMINDER + "\n" + fitMiddle(body, MSG_CAP - 500) };
}

// There is no stop/cancel verb in the gadget protocol, so a chat turn cut off after its message may have reached
// Muse is reconciled in words: the next message carries this prefix, quoting the interrupted message in case it
// never arrived. The two are answered as one combined message, because the interruption often means the first was
// sent too early or needs the second as a correction. A user abort and a failure differ in what the user saw: after
// Escape they may already have the answer and want the task abandoned; after a timeout or dropped link an answer
// Muse already gave may never have reached them, so it must be included again and the task finished. It is the one
// addition chat mode makes to the user's words, and only after such an interruption.
const interruptedPrefix = (prev: string, by: "abort" | "failure" = "failure"): string =>
  "[Interrupted in Pi: the previous turn was cut off before its reply reached Pi, and its message may or may not have reached you. " +
  "Treat that message and the message below as a single combined message and answer them together where they relate, separately where they do not. " +
  (by === "abort"
    ? "Do not repeat any answer you already gave to the first part verbatim; revise, shorten or drop whatever the second part makes redundant. " +
      "If the first part was a task you have not finished, abandon it instead of completing it, and do not redo actions you already took. "
    : "Any answer you already gave to the first part may not have reached the user, so include that answer in full in your combined response unless the message below makes it redundant. " +
      "If the first part was a task you have not finished, finish it unless the message below says otherwise, and do not redo actions you already took. ") +
  "If the message below says to ignore the previous one, follow that instead.]" +
  (prev ? `\nThe interrupted message was: ${JSON.stringify(fitMiddle(prev, 4_000))}` : "") + "\n\n";

// Chat mode: Muse keeps the conversation in its side chat, so each turn sends only the user's new message(s), as
// they are. sentCount points just past the last user message Muse has acknowledged; lastFp fingerprints that
// message. A message whose send was never acknowledged stays unsent, so Pi's own retry (or the next turn) sends
// it again instead of losing it. When the two no longer line up (Pi compacted, or the history was rewritten) only
// the newest user message is sent, into the same chat. A new chat started mid-session (after using
// muse/muse-coding) first gets the conversation so far.
function planChat(st: SessionState | undefined, messages: any[]): TurnPlan & { sentCount: number; lastFp: string } {
  let lastUser = -1;
  messages.forEach((m, i) => { if (m.role === "user") lastUser = i; });
  if (lastUser < 0) throw new BridgeError("invalid", "Muse Bridge: there is no message to send to Muse.");
  const mark = { sentCount: lastUser + 1, lastFp: fingerprint(messages[lastUser]) };
  // New user words, plus any answers given in coding mode in between (as context; tool traffic is left out).
  const userText = (ms: any[]) => ms.map((m) => (m.role === "user" ? textOf(m.content)
    : m.role === "assistant" && m.model !== "muse-chat" && assistantText(m) ? `[Your reply in coding mode] ${assistantText(m)}` : "")).filter(Boolean).join("\n\n");

  if (st && st.sentCount >= 1) {
    const inStep = st.sentCount <= messages.length && fingerprint(messages[st.sentCount - 1]) === st.lastFp;
    let text = inStep ? userText(messages.slice(st.sentCount)) : textOf(messages[lastUser].content);
    // Pi retrying a turn that failed after Muse acknowledged its message: no new words, so repeat the last
    // message under the interrupted prefix rather than refusing the retry. That construction is the one case
    // where the interrupted message is already the whole text below, so it is not quoted again.
    const retryRepeat = !text && !!st.interrupted;
    if (retryRepeat) text = textOf(messages[lastUser].content);
    if (!text) throw new BridgeError("invalid", "Muse Bridge: there is no new message to send to Muse.");
    if (st.interrupted) text = interruptedPrefix(retryRepeat ? "" : st.interruptedText ?? "", st.interruptedBy) + text;
    return { threadId: st.threadId, isNew: false, message: fitMiddle(text, MSG_CAP), ...mark };
  }

  const earlier = messages.slice(0, lastUser).filter((m) => m.role === "user" || m.role === "assistant").map((m) => {
    const text = m.role === "user" ? textOf(m.content) : assistantText(m);
    return text ? `[${m.role === "user" ? "Me" : "You"}] ${text.length > ITEM_CAP ? text.slice(0, ITEM_CAP) + " [...]" : text}` : "";
  }).filter(Boolean);
  while (earlier.length && encLen(earlier.join("\n")) > MSG_CAP / 2) earlier.shift();
  const now = textOf(messages[lastUser].content);
  const message = earlier.length ? `[Our conversation so far, from Pi]\n${earlier.join("\n")}\n\n[My new message]\n${now}` : now;
  if (st?.interrupted) {
    // The first message may have arrived even though its ack was lost and sentCount is still 0. Reconcile in the
    // same thread instead of resending the conversation as if it were new; subscribing first is safe either way,
    // because a chat that never got created answers 404 and is then created by the send.
    return { threadId: st.threadId, isNew: false, message: fitMiddle(interruptedPrefix(st.interruptedText ?? "", st.interruptedBy) + message, MSG_CAP), ...mark };
  }
  // A recorded thread with sentCount 0 never got its first message acknowledged: reuse its id, send as new.
  return { threadId: st?.threadId ?? randomUUID(), isNew: true, message: fitMiddle(message, MSG_CAP), ...mark };
}

function guardWorkingDirectory() {
  const cwd = realPath(process.cwd());
  const denied = DENY_DIRS.find((d) => (d === HOME_REAL ? cwd === d : cwd === d || cwd.startsWith(d + sep)));
  if (denied) throw new BridgeError("denied",
    `Muse Bridge does not run in ${cwd} (protected: ${denied}). Start Pi in a project folder, or adjust MUSEBRIDGE_DENY_DIRS / denyDirs in config.json.`,
    "Muse Bridge does not run in a protected folder. Start Pi in a project folder, or adjust MUSEBRIDGE_DENY_DIRS / denyDirs in config.json.");
}

// ---------- the Pi stream ----------

async function plainTurn(stream: any, output: any, messages: any[], systemPrompt: string, accessToken: string, signal: AbortSignal | undefined, note: { sent: boolean }) {
  const body = messages.map((m) => (m.role === "user" ? textOf(m.content) : m.role === "assistant" ? assistantText(m) : "")).filter(Boolean).join("\n\n");
  // All of them share one chat; each request stands alone.
  const known = loadState().summaryThread, threadId = known ?? randomUUID();
  const head = known ? "[NEW REQUEST] Independent of every earlier message in this chat: ignore them and answer only this.\n\n" : "";
  const message = fitMiddle(head + (systemPrompt ? systemPrompt + "\n\n" : "") + body, MSG_CAP);
  const reply = await exchange(threadId, message, !known, accessToken, signal, note);
  if (!known) mutateState((all) => { all.summaryThread = threadId; });
  const obj = extractJson(reply); // the chat may still answer in the protocol's shape
  const text = obj?.type === "final" && typeof obj.text === "string" && reply.trim().startsWith("{") ? obj.text : reply;
  output.usage.input = Math.ceil(encLen(message) / 4);
  output.usage.output = Math.ceil(reply.length / 4);
  output.usage.totalTokens = output.usage.input + output.usage.output;
  emitText(stream, output, text.trim() ? text : "(the Muse agent returned an empty answer)");
  stream.push({ type: "done", reason: output.stopReason, message: output });
  stream.end();
}

function streamBridge(model: any, context: any, options?: any) {
  const stream = createAssistantMessageEventStream();
  (async () => {
    const output: any = {
      role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "pending", timestamp: Date.now(),
    };
    const mode = modeOf(model);
    const key = modeKey(sessionKey(), mode);
    const signal: AbortSignal | undefined = options?.signal;
    const note: SendNote = { sent: false, acked: false };
    try {
      stream.push({ type: "start", partial: output });
      if (mode === "coding") guardWorkingDirectory(); // chat never touches files
      const accessToken: string = options?.apiKey ?? "";
      if (!accessToken || !loadDevice()) throw new BridgeError("auth", "This computer is not paired with Muse yet. Run /login and choose Muse Bridge.");
      const sys = replaySystem(context);
      if (mode === "chat") return await chatTurn(stream, output, key, sys.messages, accessToken, signal, note);

      const tools: any[] = sys.tools;
      const messages: any[] = sys.messages;
      const systemPrompt: string = sys.systemPrompt;
      // No tools (Pi's compaction and branch summaries): a one-off request whose answer is plain text. It goes to the
      // summaries chat without the JSON protocol and leaves the session's coding chat as it is.
      if (!tools.length) return await plainTurn(stream, output, messages, systemPrompt, accessToken, signal, note);

      const toolsText = toolsJson(tools);
      const toolsFp = createHash("sha1").update(toolsText).digest("hex").slice(0, 12);

      const plan = await planTurn({ key, st: loadState().sessions[key], messages, systemPrompt, tools, toolsText, toolsFp, signal });
      mutateState((all) => {
        all.sessions[key] = { sentCount: 0, lastFp: "", toolsFp: "", ...all.sessions[key], threadId: plan.threadId, dirty: false, resync: false, updated: new Date().toISOString() };
      });
      let fresh = plan.isNew; // only the first message of a new side chat creates it
      const send = (text: string) => { const isNew = fresh; fresh = false; return exchange(plan.threadId, text, isNew, accessToken, signal, note); };
      if (plan.prime) await send(plan.prime);

      // Send; an invalid reply gets exactly one repair message, a second one ends the turn.
      let reply = await send(plan.message);
      let parsed = parseReply(reply, tools);
      if (parsed.kind === "invalid") {
        // Validation errors can quote the received arguments, so they count as payload too.
        log("invalid-reply", { errorCount: parsed.errors.length, replyBytes: encLen(reply), ...(DEBUG_PAYLOADS ? { errors: parsed.errors, reply } : {}) });
        const repair = `${REMINDER}\nYour last reply was invalid and was NOT executed:\n- ${parsed.errors.join("\n- ")}\nReply again with exactly one corrected JSON object.`;
        reply = await send(repair);
        parsed = parseReply(reply, tools);
        if (parsed.kind === "invalid") {
          throw new BridgeError("invalid",
            `The Muse agent twice failed to return a valid protocol reply (${parsed.errors.join("; ")}). Last reply: ${reply.slice(0, 200)}`,
            "The Muse agent twice failed to return a valid protocol reply.");
        }
      }

      // Muse reports no usage, so report an estimate (characters / 4): it lets Pi compact at the right time.
      const inputChars = systemPrompt.length + toolsText.length +
        messages.reduce((n, m) => n + (m.role === "assistant" ? JSON.stringify(m.content).length : textOf(m.content).length), 0);
      output.usage.input = Math.ceil(inputChars / 4);
      output.usage.output = Math.ceil(reply.length / 4);
      output.usage.totalTokens = output.usage.input + output.usage.output;

      if (parsed.kind === "final") emitText(stream, output, parsed.text.length ? parsed.text : "(the Muse agent returned an empty answer)");
      else { if (parsed.text) emitText(stream, output, parsed.text); emitToolCall(stream, output, parsed.name, parsed.args); }

      updateSession(key, (s) => Object.assign(s, {
        sentCount: messages.length + 1, lastFp: fingerprint(messages[messages.length - 1]), toolsFp, dirty: false, resync: false, updated: new Date().toISOString(),
      }));
      stream.push({ type: "done", reason: output.stopReason, message: output });
      stream.end();
    } catch (error: any) {
      const aborted = !!signal?.aborted || error?.message === "aborted";
      // The agent may already hold our message: the coding thread no longer matches Pi's context, so the next turn
      // resyncs it. A chat carries on in the same side chat; chatTurn marks it interrupted itself, with the
      // interrupted message's words. A failure before the send was attempted leaves the message unsent, and the
      // retry sends it plain.
      if (note.sent && error?.kind !== "auth" && mode === "coding") {
        try { updateSession(key, (s) => { s.dirty = true; }); } catch {}
      }
      output.stopReason = aborted ? "aborted" : "error";
      output.errorMessage = aborted ? "Request aborted" : error instanceof BridgeError ? error.message : `Muse Bridge: ${error?.message ?? error}`;
      // The log gets the safe variant of a bridge error; an unknown error's text is payload, so without payload
      // logging only its name and size are recorded.
      log("error", aborted ? { kind: "aborted", message: output.errorMessage }
        : error instanceof BridgeError ? { kind: error.kind, message: DEBUG_PAYLOADS ? output.errorMessage : error.logMessage, ...(DEBUG_PAYLOADS && output.errorMessage !== error.logMessage ? { logMessage: error.logMessage } : {}) }
        : { kind: "unknown", name: error?.name ?? "Error", messageBytes: encLen(output.errorMessage ?? ""), ...(DEBUG_PAYLOADS ? { message: output.errorMessage } : {}) });
      stream.push({ type: "error", reason: output.stopReason, error: output });
      stream.end();
    } finally {
      releaseLink();
    }
  })();
  return stream;
}

// One chat turn: send the user's words, show Muse's reply as it is written, and end when Muse is done.
async function chatTurn(stream: any, output: any, key: string, messages: any[], accessToken: string, signal: AbortSignal | undefined, note: SendNote) {
  const plan = planChat(loadState().sessions[key], messages);
  // Record the thread now (a crash still reuses it), but commit the sent-marker only when Muse acknowledges the
  // message: committing it here would lose the message if the send is aborted or fails before the ack.
  mutateState((all) => {
    all.sessions[key] = { sentCount: 0, lastFp: "", toolsFp: "", ...all.sessions[key], threadId: plan.threadId, dirty: false, resync: false, updated: new Date().toISOString() };
  });
  const commitSent = () => updateSession(key, (s) => {
    s.sentCount = plan.sentCount; s.lastFp = plan.lastFp; s.interrupted = false; s.interruptedText = undefined; s.interruptedBy = undefined; s.updated = new Date().toISOString();
  });
  let shown = "";
  const show = (text: string) => {
    if (!output.content.length) { output.content.push({ type: "text", text: "" }); stream.push({ type: "text_start", contentIndex: 0, partial: output }); }
    if (!text.startsWith(shown)) return; // Muse rewrote what it had said: the final text replaces it at the end
    const delta = text.slice(shown.length);
    if (!delta) return;
    shown = text;
    output.content[0].text = text;
    stream.push({ type: "text_delta", contentIndex: 0, delta, partial: output });
  };
  let reply: string;
  try {
    reply = (await exchange(plan.threadId, plan.message, plan.isNew, accessToken, signal, note, "chat", show, commitSent)) || "(Muse sent no reply)";
  } catch (error: any) {
    // Cut off after the send was attempted: the next message reconciles in words, quoting this one. The last
    // user message is the interrupted one, whether or not Muse acknowledged it.
    if (note.sent && error?.kind !== "auth") {
      const lastUser = [...messages].reverse().find((m) => m.role === "user");
      const interruptedBy = signal?.aborted || error?.message === "aborted" ? "abort" : "failure";
      try { updateSession(key, (s) => { s.interrupted = true; s.interruptedText = lastUser ? textOf(lastUser.content) : undefined; s.interruptedBy = interruptedBy; }); } catch {}
    }
    throw error;
  }
  show(reply);
  output.content[0].text = reply;
  stream.push({ type: "text_end", contentIndex: 0, content: reply, partial: output });
  output.stopReason = "stop";
  output.usage.input = Math.ceil(messages.reduce((n, m) => n + textOf(m.content).length, 0) / 4);
  output.usage.output = Math.ceil(reply.length / 4);
  output.usage.totalTokens = output.usage.input + output.usage.output;
  stream.push({ type: "done", reason: output.stopReason, message: output });
  stream.end();
}

// The reply arrives whole (there is no token streaming), so it is replayed to Pi in a few chunks.
function emitText(stream: any, output: any, text: string) {
  const contentIndex = output.content.length;
  output.content.push({ type: "text", text: "" });
  stream.push({ type: "text_start", contentIndex, partial: output });
  for (let i = 0; i < text.length; i += TEXT_CHUNK) {
    const delta = text.slice(i, i + TEXT_CHUNK);
    output.content[contentIndex].text += delta;
    stream.push({ type: "text_delta", contentIndex, delta, partial: output });
  }
  stream.push({ type: "text_end", contentIndex, content: text, partial: output });
  output.stopReason = "stop";
}

function emitToolCall(stream: any, output: any, name: string, args: Record<string, any>) {
  const id = `mb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const contentIndex = output.content.length;
  output.content.push({ type: "toolCall", id, name, arguments: {} });
  stream.push({ type: "toolcall_start", contentIndex, partial: output });
  stream.push({ type: "toolcall_delta", contentIndex, delta: JSON.stringify(args), partial: output });
  output.content[contentIndex].arguments = args;
  stream.push({ type: "toolcall_end", contentIndex, toolCall: { type: "toolCall", id, name, arguments: args }, partial: output });
  output.stopReason = "toolUse";
}

// ---------- login (Pi's built-in /login) ----------

// Pairing this computer with Muse over Bluetooth yields device tokens, which Pi stores and refreshes like any
// OAuth credential. The extra fields are what refresh needs; identity and endpoints also go to DEVICE_FILE.
const bridgeAuth = {
  oauth: {
    name: "Muse Bridge (pair this computer with your Muse)",
    loginLabel: "Pair this computer with your Muse (Bluetooth)",

    async login(interaction: any) {
      let sdkToken = savedSdkToken();
      if (sdkToken) {
        interaction.notify({ type: "info", message: "Muse Bridge pairs this computer with your Muse as a gadget, over Bluetooth, with the Muse app on your phone. Using your saved Gadget SDK token." });
      } else {
        interaction.notify({
          type: "info",
          message: "Muse Bridge pairs this computer with your Muse as a gadget, over Bluetooth, with the Muse app on your phone. First create a Gadget SDK token at gadgets.muse.ai (Account > SDK tokens) and paste it below.",
          links: [{ url: "https://gadgets.muse.ai/settings/sdk-tokens", label: "gadgets.muse.ai SDK tokens" }],
        });
        sdkToken = (await interaction.prompt({ type: "secret", message: "Gadget SDK token (mgst_...)", placeholder: "mgst_..." })).trim();
      }
      if (!SDK_TOKEN_RE.test(sdkToken)) throw new Error("That does not look like a Gadget SDK token (it starts with mgst_). Copy it again from gadgets.muse.ai and run /login.");

      const identity = loadOrCreateIdentity(join(STATE_DIR, "identity.json"));
      const name = displayName();
      let deviceSaved = false;
      const p = await pairOverBluetooth({
        identity, sdkToken, version: VERSION, binDir: BIN_DIR, signal: interaction.signal,
        notify: (type, message) => interaction.notify({ type, message }),
        afterProvisioned: async (prov) => {
          interaction.notify({ type: "progress", message: "Registering this computer with your Muse..." });
          saveDevice({ mac: identity.mac, apiUrl: prov.apiUrl, noiseHost: prov.noiseHost || DEFAULT_NOISE_HOST, displayName: name });
          deviceSaved = true;
          const vm = prov.vms.find((v) => v.isDefault) ?? prov.vms[0];
          const l = await MuseLink.connect({ noiseHost: prov.noiseHost || DEFAULT_NOISE_HOST, vm, device: { nodeId: identity.nodeId, displayName: name, version: VERSION } });
          l.close(new Error("registered"));
        },
      });
      if (!deviceSaved) throw new Error("Pairing finished without registering the device.");
      saveSdkToken(sdkToken);
      interaction.notify({ type: "info", message: `Paired as "${name}". Choose muse/muse-chat (talk to Muse) or muse/muse-coding (Muse drives Pi's tools) with /model.` });
      return {
        type: "oauth" as const,
        access: p.access, refresh: p.refresh, expires: Date.now() + TOKEN_LIFETIME_MS,
        nodeId: identity.nodeId, apiUrl: p.apiUrl || DEFAULT_API, sdkToken,
      };
    },

    async refresh(credential: any, signal: AbortSignal) {
      try {
        const t = await refreshDeviceToken(credential.refresh, credential.nodeId, credential.apiUrl || DEFAULT_API, credential.sdkToken, signal);
        return { ...credential, access: t.access, refresh: t.refresh, expires: Date.now() + TOKEN_LIFETIME_MS };
      } catch (e: any) {
        if (e instanceof MuseHttpError && e.status === 401) throw new Error(AUTH_MESSAGE);
        throw e;
      }
    },

    async toAuth(credential: any) {
      return { apiKey: credential.access };
    },
  },
};

// ---------- extension entry point ----------

const processAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === "EPERM"; }
};

export default function (pi: any) {
  const model = (id: string, name: string) => ({
    id, name, api: "musebridge", provider: "muse", baseUrl: "musebridge://device",
    reasoning: false, input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 225_000, // below Muse's own compaction point, so Pi compacts first
    maxTokens: 8192,
  });
  pi.registerProvider(createProvider({
    id: "muse",
    name: "Muse Bridge",
    baseUrl: "musebridge://device",
    auth: bridgeAuth,
    models: [model("muse-chat", "Muse"), model("muse-coding", "Muse (coding)")],
    api: { stream: streamBridge, streamSimple: streamBridge },
  }));

  pi.on("session_start", async (event: any, ctx: any) => {
    const key = ctx.sessionManager?.getSessionFile?.() ?? `ephemeral:${process.pid}`;
    currentKey = key;
    uiCtx = ctx;
    // The session key is a file path; a hash still tells sessions apart in a shared log.
    log("session_start", { reason: event?.reason, keyKind: key.startsWith("ephemeral:") ? "ephemeral" : "file", keyHash: createHash("sha1").update(key).digest("hex").slice(0, 12), ...(DEBUG_PAYLOADS ? { key } : {}) });

    // Forget side chats that will never be resumed: the one a "new" session replaces, and those of file-less
    // (ephemeral) sessions whose Pi process is gone. File-backed sessions are kept, since they can be resumed.
    mutateState((all) => {
      if (event?.reason === "new") { delete all.sessions[key]; delete all.sessions[modeKey(key, "chat")]; }
      for (const k of Object.keys(all.sessions)) {
        if (k.split("#")[0] === key || !k.startsWith("ephemeral:")) continue;
        const pid = Number(k.slice("ephemeral:".length).split("#")[0]);
        if (Number.isInteger(pid) && pid > 0 && processAlive(pid)) continue;
        delete all.sessions[k];
      }
    });
  });

  // After Pi compacts, the next coding turn tells the same Muse side chat what the new context is. (A chat needs
  // nothing: Muse keeps its own history, and the next turn just sends the newest message.)
  pi.on("session_compact", async () => {
    log("session_compact");
    updateSession(sessionKey(), (s) => { s.resync = true; });
  });
}
