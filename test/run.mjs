// Muse Bridge test harness: drives the registered provider's streamSimple against a fake Muse connection, and
// checks the Noise channel and the Bluetooth pairing protocol against independent peer implementations.
// Run: node test/run.mjs   (prints each scenario with the actual observed values)
import { execFileSync } from "node:child_process";
import { createCipheriv, createDecipheriv, createECDH, createHash, createHmac, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fakeMuse } from "./fake-muse.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "musebridge-test-"));
const home = join(tmp, "home"), proj = join(home, "proj"), stateDir = join(home, ".pi", "agent", "musebridge");
mkdirSync(proj, { recursive: true }); mkdirSync(stateDir, { recursive: true });
process.env.HOME = home;
process.env.MUSEBRIDGE_POLL_MS = "250";
process.env.MUSEBRIDGE_SETTLE_MS = "1200";
process.env.MUSEBRIDGE_WAIT_SECONDS = "6";
process.env.MUSEBRIDGE_DEBUG = "1";
process.env.MUSEBRIDGE_RETRY_SECONDS = "4";
process.chdir(proj);
writeFileSync(join(stateDir, "device.json"), JSON.stringify({ mac: "02:11:22:33:44:55", apiUrl: "https://api.example", noiseHost: "noise.example", displayName: "Muse Bridge (test)" }));

const fixture = JSON.parse(readFileSync(join(here, "pi-fixture.json"), "utf8"));
const TOOLS = fixture.tools, SYS = fixture.systemPrompt;
const model = { api: "musebridge", provider: "muse", id: "muse-coding" };
const chatModel = { api: "musebridge", provider: "muse", id: "muse-chat" };
const fake = fakeMuse();

const uiLog = { notify: [], status: [] };
const fakeUi = () => ({
  notify: (message, type) => uiLog.notify.push({ message, type }),
  setStatus: (key, text) => uiLog.status.push({ key, text }),
});
async function load(tag) {
  const mod = await import(`../musebridge.ts?${tag}`);
  const handlers = {}; let provider;
  mod.default({ registerProvider: (a, b) => (provider = b ?? a), on: (ev, fn) => (handlers[ev] = fn) });
  mod.__test.setConnect(fake.connect);
  return { provider, handlers };
}
let H = await load("a");

const script = (...replies) => { fake.script = [...replies]; };
const sent = () => fake.sent;
const clearSent = () => { fake.sent.length = 0; };
const threadCount = () => fake.chats.size;
const state = () => JSON.parse(readFileSync(join(stateDir, "state.json"), "utf8"));
const user = (t) => ({ role: "user", content: t, timestamp: 1 });
const result = (name, text, isError = false) => ({ role: "toolResult", toolCallId: "x", toolName: name, content: [{ type: "text", text }], isError, timestamp: 1 });
const call = (name, args) => JSON.stringify({ type: "tool_call", name, arguments: args });
const final = (text) => JSON.stringify({ type: "final", text });

async function turn(messages, { tools = TOOLS, signal, sys = SYS, h = H, apiKey = "test-access-token", model: mdl = model } = {}) {
  const t0 = Date.now(), events = [];
  const stream = h.provider.streamSimple(mdl, { systemPrompt: sys, messages, tools }, { signal, apiKey });
  let end;
  for await (const ev of stream) { events.push(ev.type); if (ev.type === "done") end = ev.message; if (ev.type === "error") end = ev.error; }
  return { events, msg: end, secs: ((Date.now() - t0) / 1000).toFixed(1) };
}
async function session(name, reason = "startup", h = H) {
  await h.handlers.session_start({ reason }, { sessionManager: { getSessionFile: () => join(tmp, name + ".jsonl") }, ui: fakeUi() });
}

let pass = 0, fail = 0;
function check(label, ok, detail = "") { (ok ? pass++ : fail++); console.log(`   ${ok ? "PASS" : "FAIL"} ${label}${detail ? "  -> " + detail : ""}`); }
async function scenario(name, fn) {
  console.log(`\n## ${name}`);
  clearSent(); uiLog.notify.length = 0; uiLog.status.length = 0;
  try { await fn(); } catch (e) { fail++; console.log("   FAIL exception:", e?.stack ?? e); }
}
const textOf = (msg) => msg.content.filter((c) => c.type === "text").map((c) => c.text).join("");
const hasEvents = (evs, ...want) => want.every((w) => evs.includes(w));

await scenario("1 plain text reply", async () => {
  await session("s1"); script(final("Hello from Muse"));
  const r = await turn([user("hi")]);
  check("stop reason stop", r.msg.stopReason === "stop", r.msg.stopReason);
  check("text delivered", textOf(r.msg) === "Hello from Muse", textOf(r.msg));
  check("event order start..done", r.events[0] === "start" && r.events.at(-1) === "done" && hasEvents(r.events, "text_start", "text_delta", "text_end"), r.events.join(","));
  const s = sent();
  check("one message sent to a new side chat, priming + user", s.length === 1 && s[0].isNew && s[0].text.includes("[PI BACKEND MODE]") && s[0].text.includes("User message: hi"), `${s.length} msg, ${s[0]?.bytes} bytes`);
  check("system prompt, tool schemas and no-own-tools rule included", s[0].text.includes("expert coding assistant") && s[0].text.includes('"name":"bash"') && s[0].text.includes("Do not start browser tasks"));
  check("usage is an estimate, cost zero", r.msg.usage.input > 0 && r.msg.usage.cost.total === 0, `input≈${r.msg.usage.input} output≈${r.msg.usage.output}`);
  check("state file written with thread", Object.values(state().sessions).some((x) => x.threadId), JSON.stringify(Object.values(state().sessions)[0]));
});

await scenario("2 empty reply", async () => {
  await session("s2"); script(final(""));
  const r = await turn([user("say nothing")]);
  check("placeholder text for empty answer", r.msg.stopReason === "stop" && /empty answer/.test(textOf(r.msg)), textOf(r.msg));
});

await scenario("3 long reply is chunked", async () => {
  await session("s3"); const long = "abc ".repeat(300); script(final(long));
  const r = await turn([user("long")]);
  const deltas = r.events.filter((e) => e === "text_delta").length;
  check("many text deltas", deltas >= 7, `${deltas} deltas`);
  check("reassembled text equals reply", textOf(r.msg) === long, `${textOf(r.msg).length} chars`);
});

await scenario("4 single tool call, then tool result -> final", async () => {
  await session("s4"); script(call("read", { path: "a.txt" }));
  const msgs = [user("read a.txt")];
  const r1 = await turn(msgs);
  const tc = r1.msg.content.find((c) => c.type === "toolCall");
  check("stop reason toolUse", r1.msg.stopReason === "toolUse", r1.msg.stopReason);
  check("tool call parsed", tc?.name === "read" && tc.arguments.path === "a.txt", JSON.stringify(tc));
  check("toolcall events balanced", hasEvents(r1.events, "toolcall_start", "toolcall_delta", "toolcall_end") && r1.events.at(-1) === "done", r1.events.join(","));
  msgs.push(r1.msg, result("read", "hello file"));
  script(final("It says hello file."));
  const before = threadCount();
  const r2 = await turn(msgs);
  const s = sent();
  check("final answer", textOf(r2.msg) === "It says hello file.", textOf(r2.msg));
  check("delta only: tool_result JSON, no re-priming", s.length === 2 && !s[1].text.includes("PI BACKEND MODE") && s[1].text.includes('"type":"tool_result","name":"read","ok":true,"content":"hello file"'), s[1].text.slice(0, 160));
  check("protocol reminder on follow-up", s[1].text.startsWith("[Pi protocol:"));
  check("same side chat reused (subscribed before sending)", threadCount() === before && s[0].thread === s[1].thread && !s[1].isNew, s[1].thread);
});

await scenario("4b tool call with an update text before it", async () => {
  await session("s4b");
  script(JSON.stringify({ type: "tool_call", text: "Checking a.txt first.", name: "read", arguments: { path: "a.txt" } }));
  const msgs = [user("read a.txt")];
  const r1 = await turn(msgs);
  check("text block before tool call", r1.msg.content[0]?.type === "text" && r1.msg.content[0].text === "Checking a.txt first." && r1.msg.content[1]?.type === "toolCall", JSON.stringify(r1.msg.content));
  check("stop reason still toolUse", r1.msg.stopReason === "toolUse", r1.msg.stopReason);
  check("text events before toolcall events", r1.events.indexOf("text_end") < r1.events.indexOf("toolcall_start"), r1.events.join(","));
  msgs.push(r1.msg, result("read", "hello file"));
  script(final("It says hello file."));
  const r2 = await turn(msgs);
  check("final after update + tool result", textOf(r2.msg) === "It says hello file.", textOf(r2.msg));
});

await scenario("5 sequential tool calls and an error result", async () => {
  await session("s5"); script(call("bash", { command: "ls" }), call("read", { path: "missing" }), final("missing file."));
  const msgs = [user("do it")];
  let r = await turn(msgs); msgs.push(r.msg, result("bash", "a.txt\nb.txt"));
  r = await turn(msgs); msgs.push(r.msg, result("read", "ENOENT: no such file", true));
  r = await turn(msgs);
  const s = sent();
  check("three exchanges on one chat", s.length === 3 && new Set(s.map((x) => x.thread)).size === 1, `${s.length} sent`);
  check("error result sent with ok:false + error", s[2].text.includes('"ok":false') && s[2].text.includes('"error":"ENOENT'), s[2].text.slice(0, 140));
  check("ended with final", r.msg.stopReason === "stop", textOf(r.msg));
});

await scenario("6 malformed JSON -> repair succeeds", async () => {
  await session("s6"); script("I will read the file now!", call("read", { path: "a.txt" }));
  const r = await turn([user("go")]); const s = sent();
  check("repair message sent once", s.length === 2 && s[1].text.includes("NOT executed"), s[1]?.text.slice(0, 200));
  check("repaired call executed", r.msg.stopReason === "toolUse" && r.msg.content[0].name === "read");
});

await scenario("6b schema violation -> repair names the error", async () => {
  await session("s6b"); script(call("read", {}), call("read", { path: "ok.txt" }));
  const r = await turn([user("go")]); const s = sent();
  check("repair mentions validation error", s.length === 2 && /path/i.test(s[1].text), s[1]?.text.slice(0, 260).replace(/\n/g, " | "));
  check("second try accepted", r.msg.stopReason === "toolUse");
  script(call("nosuchtool", {}), final("ok"));
  const r2 = await turn([user("go2")]); const s2 = sent();
  check("unknown tool rejected, repair lists tools", /Unknown tool/.test(s2.at(-1).text) && r2.msg.stopReason === "stop", s2.at(-1).text.slice(0, 200).replace(/\n/g, " | "));
});

await scenario("7 JSON inside code fences", async () => {
  await session("s7"); script("```json\n" + call("bash", { command: "pwd" }) + "\n```");
  const r = await turn([user("pwd")]);
  check("accepted without repair", sent().length === 1 && r.msg.stopReason === "toolUse" && r.msg.content[0].arguments.command === "pwd");
});

await scenario("8 two invalid replies -> error, nothing executed, next turn resyncs", async () => {
  await session("s8"); script("nope", "still nope");
  const r = await turn([user("x")]);
  check("stop reason error", r.msg.stopReason === "error", r.msg.errorMessage?.slice(0, 160));
  check("no tool call produced", !r.msg.content.some((c) => c.type === "toolCall"));
  check("session marked dirty", Object.values(state().sessions).some((x) => x.dirty));
  const errorLog = readFileSync(join(stateDir, "debug.log"), "utf8");
  check("debug log keeps the error message without the reply text", /error \{"kind":"invalid","message":"The Muse agent twice failed to return a valid protocol reply\."\}/.test(errorLog) && !errorLog.includes("still nope") && !errorLog.includes("Last reply:"));
  const before = threadCount(); script(final("recovered"));
  const r2 = await turn([user("x"), r.msg, user("try again")]);
  check("next turn starts a fresh side chat with context", threadCount() === before + 1 && sent().at(-1).text.includes("[PI BACKEND MODE]") && sent().at(-1).text.includes("try again"), textOf(r2.msg));
});

await scenario("9 reply that is still streaming", async () => {
  await session("s9"); script("__PARTIAL__:" + call("read", { path: "slow.txt" }));
  const r = await turn([user("slow")]);
  check("waited for the complete reply", r.msg.stopReason === "toolUse" && r.msg.content[0].arguments.path === "slow.txt", `${r.secs}s`);
});

await scenario("10 device token rejected", async () => {
  await session("s10"); script("__AUTH__");
  const r = await turn([user("hi")]);
  check("clear auth error pointing to /login", r.msg.stopReason === "error" && /device token/.test(r.msg.errorMessage) && /\/login/.test(r.msg.errorMessage), r.msg.errorMessage);
  check("nothing delivered", sent().length === 0);
  check("not marked dirty", !state().sessions[Object.keys(state().sessions).find((k) => k.endsWith("s10.jsonl"))]?.dirty);
});

await scenario("10b not paired / no credential", async () => {
  await session("s10b"); script(final("x"));
  const r = await turn([user("hi")], { apiKey: "" });
  check("asks to run /login, nothing sent", r.msg.stopReason === "error" && /not paired/.test(r.msg.errorMessage) && sent().length === 0, r.msg.errorMessage);
});

await scenario("11 abort mid-wait", async () => {
  await session("s11"); script("__HANG__");
  const ac = new AbortController(); setTimeout(() => ac.abort(), 1500);
  const r = await turn([user("hang")], { signal: ac.signal });
  check("stop reason aborted, promptly", r.msg.stopReason === "aborted" && Number(r.secs) < 3, `${r.secs}s`);
  check("session marked dirty", Object.values(state().sessions).some((x) => x.dirty));
  const before = threadCount(); script(final("fresh"));
  await turn([user("hang"), r.msg, user("again")]);
  check("next turn resyncs on a new side chat", threadCount() === before + 1, `chats ${before}->${threadCount()}`);
});

await scenario("12 timeout", async () => {
  await session("s12"); script("__NOREPLY__");
  const r = await turn([user("quiet")]);
  check("timeout error", r.msg.stopReason === "error" && /No reply from the Muse agent within 6s/.test(r.msg.errorMessage), `${r.secs}s: ${r.msg.errorMessage}`);
});

await scenario("13 /compact resync (same chat)", async () => {
  await session("s13"); script(final("one"));
  const m = [user("first")]; const r = await turn(m); m.push(r.msg);
  const t = threadCount();
  await H.handlers.session_compact({});
  script(final("after compact"));
  const compacted = [user("[Compaction summary] user asked 'first'; assistant said 'one'."), user("next question")];
  const r2 = await turn(compacted); const last = sent().at(-1);
  check("resync message into same chat", last.text.includes("[PI CONTEXT RESYNC]") && last.text.includes("Compaction summary") && threadCount() === t, last.text.slice(0, 140).replace(/\n/g, " | "));
  check("answer returned", textOf(r2.msg) === "after compact");
  script(final("later")); await turn([...compacted, r2.msg, user("and then")]);
  check("subsequent turn is delta-only again", !sent().at(-1).text.includes("RESYNC") && sent().at(-1).text.includes("and then"), sent().at(-1).text.slice(0, 80));
});

await scenario("13b compaction (no tools): plain-text summary accepted, coding chat untouched", async () => {
  await session("s13b"); script(final("one"));
  const m = [user("first")]; const r = await turn(m); m.push(r.msg);
  const before = JSON.stringify(state().sessions), t = threadCount();
  script("## Goal\n- answer 'first'\n\n## Progress\n- done");
  const c = await turn([user("<conversation>\n[User]: first\n[Assistant]: one\n</conversation>")], { tools: [], sys: "You are a context summarization assistant." });
  const s = sent().at(-1);
  check("summary returned as text", c.msg.stopReason === "stop" && textOf(c.msg).startsWith("## Goal"), c.msg.errorMessage ?? textOf(c.msg).slice(0, 40));
  check("sent once, to the summaries chat, without the JSON protocol", sent().length === 2 && s.isNew && !s.text.includes("[PI BACKEND MODE]") && s.text.includes("summarization assistant") && s.text.includes("[Assistant]: one") && threadCount() === t + 1);
  check("the session's coding chat state is unchanged", JSON.stringify(state().sessions) === before);
  const t2 = threadCount();
  script(final("summary text")); const j = await turn([user("go")], { tools: [], sys: "summarize" });
  check("a protocol-shaped reply is unwrapped", textOf(j.msg) === "summary text", textOf(j.msg));
  const s2 = sent().at(-1);
  check("later summaries reuse the one summaries chat, marked as a new request", threadCount() === t2 && !s2.isNew && s2.text.startsWith("[NEW REQUEST]") && s2.thread === s.thread, `${t2}->${threadCount()}`);
});

await scenario("13c a failed turn after a good one resyncs the same chat", async () => {
  await session("s13c"); script(final("one"));
  const m = [user("first")]; const r = await turn(m); m.push(r.msg, user("second"));
  const t = threadCount(), sid = sent().at(-1).thread;
  script("still nope", "nope again");
  const bad = await turn(m);
  check("turn failed", bad.msg.stopReason === "error", bad.msg.errorMessage);
  script(final("recovered")); const ok = await turn(m); const last = sent().at(-1);
  check("no new chat: context resent into the same one", threadCount() === t && last.thread === sid && !last.isNew && last.text.includes("[PI CONTEXT RESYNC]") && last.text.includes("second"), `${t}->${threadCount()}`);
  check("answer returned", textOf(ok.msg) === "recovered");
});

await scenario("14 /new starts a new side chat", async () => {
  await session("s14a"); script(final("a")); await turn([user("old session")]);
  const t = threadCount();
  await session("s14b", "new"); script(final("b")); await turn([user("new session")]);
  check("fresh chat + priming", threadCount() === t + 1 && sent().at(-1).text.includes("[PI BACKEND MODE]"), `chats ${t}->${threadCount()}`);
});

await scenario("15 unicode round-trip", async () => {
  await session("s15"); const u = "naïve café 日本語 🚀 \"quoted\" \\ back\nline"; script(final(u));
  const r = await turn([user(u)]);
  check("sent text intact", sent()[0].text.endsWith(u));
  check("reply intact", textOf(r.msg) === u, textOf(r.msg));
});

await scenario("16 session resume reuses the chat", async () => {
  await session("s16"); script(final("one"));
  const m = [user("q1")]; const r = await turn(m); m.push(r.msg);
  const t = threadCount();
  const H2 = await load("restart"); await session("s16", "resume", H2);
  script(final("two")); m.push(user("q2")); const r2 = await turn(m, { h: H2 });
  check("no new chat after restart", threadCount() === t && !sent().at(-1).text.includes("PI BACKEND MODE") && textOf(r2.msg) === "two", `chats ${t}->${threadCount()}`);
});

await scenario("17 oversized messages are cut under the message limit", async () => {
  await session("s17"); script(final("ready"), call("bash", { command: "cat big" }), final("done"));
  const m = [user("big task " + "x".repeat(600_000))];
  let r = await turn(m); m.push(r.msg, result("bash", ("é日本語-line\n").repeat(60_000)));
  r = await turn(m);
  const s = sent();
  check("every message ≤ 200,000 bytes", s.every((x) => x.bytes <= 200_000), s.map((x) => x.bytes).join(", "));
  check("truncation marked explicitly", s.slice(1).every((x) => x.text.includes("truncated by Muse Bridge")), `${s.length} messages`);
  check("turn succeeded", r.msg.stopReason === "stop");
});

await scenario("18 does not run in the home directory or ~/.pi", async () => {
  for (const dir of [home, join(home, ".pi")]) {
    process.chdir(dir); await session("s18"); script(final("should not happen"));
    const r = await turn([user("hi")]); process.chdir(proj);
    check(`denied in ${dir.replace(home, "~")}, nothing sent`, r.msg.stopReason === "error" && /does not run/.test(r.msg.errorMessage) && sent().length === 0, r.msg.errorMessage?.slice(0, 120));
  }
  const deniedLog = readFileSync(join(stateDir, "debug.log"), "utf8").split("\n").filter((l) => l.includes(' error {"kind":"denied"'));
  check("debug log error names the denial without paths", deniedLog.length >= 2 && deniedLog.every((l) => l.includes("protected folder") && !l.includes(home)), deniedLog.at(-1));
});

await scenario("19 connection dropped mid-turn: clear error, next turn reconnects on a fresh chat", async () => {
  await session("s19"); script("__DROPLINK__:" + final("lost"));
  const before = fake.connects;
  const r = await turn([user("flaky network")]);
  check("turn ends with a clear error", r.msg.stopReason === "error" && /dropped/.test(r.msg.errorMessage), r.msg.errorMessage ?? "");
  const closedLog = readFileSync(join(stateDir, "debug.log"), "utf8").split("\n").filter((l) => l.includes(" link-closed ")).at(-1) ?? "";
  check("debug log close reason holds no server text", closedLog.includes('"messageBytes"') && !closedLog.includes("server-reason-marker"), closedLog);
  const chats = threadCount(); script(final("survived"));
  const r2 = await turn([user("flaky network"), r.msg, user("again")]);
  check("next turn reconnects and resyncs on a new side chat", textOf(r2.msg) === "survived" && fake.connects === before + 1 && threadCount() === chats + 1, `${before}->${fake.connects}`);
});

await scenario("19b reply without a final task status settles once Muse is idle", async () => {
  await session("s19b"); script("__NOSTATUS__:" + final("quiet end"));
  const r = await turn([user("x")]);
  check("answer delivered after the quiet period", textOf(r.msg) === "quiet end" && Number(r.secs) >= 1, `${r.secs}s`);
});

await scenario("20 tool set change mid-session", async () => {
  await session("s20"); script(call("read", { path: "a" }), final("ok"));
  const m = [user("go")]; let r = await turn(m); m.push(r.msg, result("read", "x"));
  r = await turn(m, { tools: TOOLS.slice(0, 3) });
  check("[PI TOOLS UPDATE] sent", sent().at(-1).text.includes("[PI TOOLS UPDATE]"), sent().at(-1).text.slice(0, 60));
});

await scenario("21 the connection is shared across turns", async () => {
  await session("s21"); script(final("a"), final("b"));
  const before = fake.connects;
  const m = [user("one")]; const r = await turn(m); m.push(r.msg, user("two")); await turn(m);
  check("no reconnect between turns", fake.connects === before, `${before}->${fake.connects}`);
  check("an idle connection does not keep Pi running", fake.keepAlive === false, String(fake.keepAlive));
});

// ---------- muse/muse-chat ----------

const chatTurn = (messages, opts = {}) => turn(messages, { ...opts, model: chatModel });

await scenario("24a chat: plain words in, Muse's reply out, streamed", async () => {
  await session("c1"); script("__PARTIAL__:Octopuses have three hearts. Two pump blood to the gills.");
  const r = await chatTurn([user("tell me about octopuses")]);
  const s = sent();
  check("the message is sent as typed, nothing added", s.length === 1 && s[0].isNew && s[0].text === "tell me about octopuses", JSON.stringify(s[0]?.text));
  check("reply arrives as text", r.msg.stopReason === "stop" && textOf(r.msg) === "Octopuses have three hearts. Two pump blood to the gills.", textOf(r.msg));
  check("streamed while Muse writes (more than one delta)", r.events.filter((e) => e === "text_delta").length >= 2, r.events.join(","));
  check("never calls Pi tools", !r.msg.content.some((c) => c.type === "toolCall"));
});

await scenario("24b chat: follow-ups go to the same chat, only the new message", async () => {
  await session("c2"); script("Hi!", "__MULTI__:First part.|||Second part.");
  const m = [user("hello")]; const r = await chatTurn(m); m.push(r.msg, user("and more"));
  const r2 = await chatTurn(m); const s = sent();
  check("same chat, just the new words", s.length === 2 && s[1].thread === s[0].thread && !s[1].isNew && s[1].text === "and more", JSON.stringify(s[1]?.text));
  check("several Muse messages are joined", textOf(r2.msg) === "First part.\n\nSecond part.", JSON.stringify(textOf(r2.msg)));
});

await scenario("24c chat and coding keep separate chats in one Pi session", async () => {
  await session("c3"); script(call("read", { path: "a.txt" }), final("It says hi."));
  const m = [user("read a.txt")]; let r = await turn(m); m.push(r.msg, result("read", "hi")); r = await turn(m); m.push(r.msg);
  const codingThread = sent()[0].thread;
  script("Sure."); m.push(user("thanks, now just chat"));
  const r3 = await chatTurn(m); const last = sent().at(-1);
  check("chat gets its own new side chat", last.thread !== codingThread && last.isNew, last.thread);
  check("it starts with the conversation so far, without protocol JSON", last.text.includes("[Our conversation so far, from Pi]") && last.text.includes("[Me] read a.txt") && last.text.includes("[You] It says hi.") && !last.text.includes("tool_call") && !last.text.includes("PI BACKEND"), last.text.replace(/\n/g, " | "));
  check("reply delivered", textOf(r3.msg) === "Sure.");
  script(final("back to coding")); m.push(r3.msg, user("read b.txt"));
  const r4 = await turn(m); const back = sent().at(-1);
  check("back in coding: same coding chat, chat exchange passed on", back.thread === codingThread && back.text.includes("thanks, now just chat") && back.text.includes("[Your reply in chat mode] Sure.") && back.text.includes("read b.txt"), back.text.replace(/\n/g, " | "));
  script("Ok."); m.push(r4.msg, user("chat again"));
  await chatTurn(m); const again = sent().at(-1);
  check("back in chat: same chat, coding answer passed on, no tool traffic", again.thread === last.thread && again.text === "read b.txt\n\n[Your reply in coding mode] back to coding\n\nchat again", JSON.stringify(again.text));
});

await scenario("24d chat: works from the home folder; compaction keeps the chat", async () => {
  process.chdir(home); await session("c4"); script("Hello.");
  const m = [user("hi")]; const r = await chatTurn(m); process.chdir(proj);
  check("chat is allowed outside project folders", r.msg.stopReason === "stop", r.msg.errorMessage ?? "");
  const t = sent()[0].thread; await H.handlers.session_compact({});
  script("Still here.");
  await chatTurn([user("[Compaction summary] said hi."), user("you there?")]);
  check("after compaction, only the newest message, same chat", sent().at(-1).thread === t && sent().at(-1).text === "you there?", JSON.stringify(sent().at(-1).text));
});

await scenario("24e chat: waiting for an approval says so; abort keeps the chat, next message says interrupted", async () => {
  await session("c5"); script("__APPROVAL__");
  const r = await chatTurn([user("open example.com")]);
  check("timeout names the pending approval", r.msg.stopReason === "error" && /approval of Open example.com in the Muse app/.test(r.msg.errorMessage), r.msg.errorMessage);
  const timeoutLog = readFileSync(join(stateDir, "debug.log"), "utf8").split("\n").filter((l) => l.includes(' error {"kind":"timeout"')).at(-1) ?? "";
  check("debug log timeout omits the approval title", timeoutLog.includes("waiting for your approval in the Muse app") && !timeoutLog.includes("Open example.com"), timeoutLog);
  script("__HANG__"); const ac = new AbortController(); setTimeout(() => ac.abort(), 800);
  const m = [user("open example.com"), r.msg, user("hello?")];
  const r2 = await chatTurn(m, { signal: ac.signal });
  check("aborted", r2.msg.stopReason === "aborted");
  check("message after a cut-off turn carries the combined-message prefix quoting the interrupted one", sent().at(-1).text.startsWith("[Interrupted in Pi:") && sent().at(-1).text.includes("single combined message") && sent().at(-1).text.includes('The interrupted message was: "open example.com"') && sent().at(-1).text.endsWith("hello?"), JSON.stringify(sent().at(-1).text));
  check("after a timeout the prefix asks for the unseen answer in full", sent().at(-1).text.includes("may not have reached the user") && sent().at(-1).text.includes("include that answer in full") && sent().at(-1).text.includes("finish it"), JSON.stringify(sent().at(-1).text));
  script("Back."); m.push(r2.msg, user("ok"));
  await chatTurn(m); const s = sent();
  check("next turn continues the same chat, prefix quoting the aborted message plus the new one", s.at(-1).thread === s[0].thread && s.at(-1).text.startsWith("[Interrupted in Pi:") && s.at(-1).text.includes('The interrupted message was: "hello?"') && s.at(-1).text.endsWith("\n\nok"), JSON.stringify(s.at(-1).text));
  check("after a user abort the prefix says not to repeat and to abandon the task", s.at(-1).text.includes("Do not repeat any answer") && s.at(-1).text.includes("abandon it"), JSON.stringify(s.at(-1).text));
  script("Plain again."); m.push(user("and now plain"));
  await chatTurn(m);
  check("prefix is sent once, not on every following message", sent().at(-1).text === "and now plain", JSON.stringify(sent().at(-1).text));
});

await scenario("24f chat: abort before the send loses nothing", async () => {
  await session("c6");
  const ac = new AbortController(); ac.abort();
  const r = await chatTurn([user("first words")], { signal: ac.signal });
  check("aborted, nothing sent", r.msg.stopReason === "aborted" && sent().length === 0, `${r.msg.stopReason}, ${sent().length} sent`);
  script("Answer.");
  const r2 = await chatTurn([user("first words"), r.msg, user("second words")]);
  const s = sent();
  check("the aborted message is still delivered with the next one", s.length === 1 && s[0].text.includes("first words") && s[0].text.includes("second words") && !s[0].text.includes("[Interrupted in Pi:"), JSON.stringify(s[0]?.text));
  check("reply delivered", textOf(r2.msg) === "Answer.", textOf(r2.msg));
});

await scenario("24g chat: a send that fails before the ack is resent on Pi's retry", async () => {
  await session("c7"); script("Hi.");
  const m = [user("hello")]; const r = await chatTurn(m); m.push(r.msg, user("are you there?"));
  script("__AUTH__");
  const r2 = await chatTurn(m);
  check("auth error, message not recorded as sent", r2.msg.stopReason === "error" && sent().length === 1, `${r2.msg.stopReason}, ${sent().length} sent`);
  script("Back.");
  const r3 = await chatTurn(m); const s = sent();
  check("retry resends the same words plain, same chat", s.length === 2 && s[1].thread === s[0].thread && s[1].text === "are you there?", JSON.stringify(s[1]?.text));
  check("reply delivered", textOf(r3.msg) === "Back.", textOf(r3.msg));
});

await scenario("24h chat: failure after the ack, Pi's retry repeats under the interrupted prefix", async () => {
  await session("c8"); script("__DROPLINK__:never seen");
  const m = [user("do the thing")];
  const r = await chatTurn(m);
  check("dropped link is an error", r.msg.stopReason === "error" && /dropped/.test(r.msg.errorMessage), r.msg.errorMessage);
  script("Done now.");
  const r2 = await chatTurn(m); const s = sent();
  check("retry with no new words repeats the message with the prefix, without quoting it twice", s.length === 2 && s[1].thread === s[0].thread && s[1].text.startsWith("[Interrupted in Pi:") && !s[1].text.includes("The interrupted message was:") && s[1].text.endsWith("do the thing"), JSON.stringify(s[1]?.text));
  check("failure prefix asks for the unseen answer and finishing the task", s[1].text.includes("include that answer in full") && s[1].text.includes("finish it") && !s[1].text.includes("abandon it"), JSON.stringify(s[1]?.text));
  check("reply delivered", textOf(r2.msg) === "Done now.", textOf(r2.msg));
});

await scenario("24i chat: first message delivered but ack lost is reconciled, not resent as new", async () => {
  await session("c9"); script("__ACKLOST__:first answer unseen");
  const m = [user("do the first thing")];
  const r = await chatTurn(m);
  check("lost ack is an error", r.msg.stopReason === "error" && /ack lost/.test(r.msg.errorMessage), r.msg.errorMessage);
  await new Promise((resolve) => setTimeout(resolve, 300)); // Muse's first answer completes unseen in the side chat
  script("Combined answer."); m.push(r.msg, user("and the second thing"));
  const r2 = await chatTurn(m); const s = sent();
  check("next message reconciles in the same chat with the interrupted prefix", s.length === 2 && s[1].thread === s[0].thread && s[1].text.startsWith("[Interrupted in Pi:") && s[1].text.includes('The interrupted message was: "do the first thing"') && s[1].text.includes("and the second thing"), JSON.stringify(s[1]?.text));
  check("prefix says not to redo actions and to include the unseen answer", s[1].text.includes("do not redo actions") && s[1].text.includes("include that answer in full"), JSON.stringify(s[1]?.text));
  check("reply delivered", textOf(r2.msg) === "Combined answer.", textOf(r2.msg));
});

await scenario("24j chat: a short interrupted message is quoted even when the new one contains it", async () => {
  await session("c10"); script("__DROPLINK__:unseen");
  const m = [user("ok")];
  const r = await chatTurn(m);
  check("dropped link is an error", r.msg.stopReason === "error" && /dropped/.test(r.msg.errorMessage), r.msg.errorMessage);
  script("Booked."); m.push(r.msg, user("book"));
  await chatTurn(m); const s = sent();
  check("interrupted message quoted structurally, not by substring", s.at(-1).text.includes('The interrupted message was: "ok"') && s.at(-1).text.endsWith("\n\nbook"), JSON.stringify(s.at(-1).text));
});

await scenario("22 /login: Pi's built-in login flow (OAuth-style device tokens)", async () => {
  const auth = H.provider.auth.oauth;
  check("offered as an account sign-in with a clear label", !!auth && /Bluetooth/.test(auth.loginLabel) && !H.provider.auth.apiKey, auth?.loginLabel);
  const seen = { prompts: [], notes: [] };
  const interaction = (value) => ({ signal: new AbortController().signal, prompt: async (p) => (seen.prompts.push(p), value), notify: (e) => seen.notes.push(e) });
  let err;
  try { await auth.login(interaction("not-a-token")); } catch (e) { err = e; }
  check("asks for the SDK token as a secret, with a link to create one", seen.prompts[0]?.type === "secret" && seen.notes.some((n) => n.type === "info" && n.links?.[0]?.url.includes("gadgets.muse.ai")), JSON.stringify(seen.prompts[0]));
  check("a malformed token is refused before Bluetooth starts", err && /does not look like a Gadget SDK token/.test(err.message), err?.message);
  check("toAuth hands the access token to requests", (await auth.toAuth({ access: "AAA", refresh: "r", expires: 1 })).apiKey === "AAA");

  const realFetch = globalThis.fetch; let req;
  globalThis.fetch = async (url, init) => { req = { url, init }; return new Response(JSON.stringify({ payload: { access_token: "NEW-A", refresh_token: "NEW-R" } }), { status: 200 }); };
  const cred = { type: "oauth", access: "OLD-A", refresh: "hatch_refresh:OLD-R", expires: 0, nodeId: "homelink-334455", apiUrl: "https://api.example", sdkToken: "mgst_x" };
  const next = await auth.refresh(cred, new AbortController().signal);
  check("refresh rotates both tokens and keeps the extras", next.access === "NEW-A" && next.refresh === "NEW-R" && next.nodeId === cred.nodeId && next.expires > Date.now(), JSON.stringify({ ...next, sdkToken: "…" }));
  check("refresh request as the SDK sends it", req.url === "https://api.example/device_token/refresh" && req.init.headers.Authorization === "Bearer hatch_refresh:OLD-R" && JSON.parse(req.init.body).device_id === "homelink-334455" && JSON.parse(req.init.body).sdk_token === "mgst_x", `${req.url} ${req.init.headers.Authorization}`);
  globalThis.fetch = async () => new Response("no", { status: 401 });
  err = undefined; try { await auth.refresh(cred, new AbortController().signal); } catch (e) { err = e; }
  check("a revoked pairing says to run /login", err && /\/login/.test(err.message), err?.message);
  globalThis.fetch = realFetch;
});

await scenario("23 an unreachable Muse is retried, then reported clearly", async () => {
  const mod = await import("../musebridge.ts?a");
  const realFetch = globalThis.fetch; let calls = 0, state = "SUSPENDED";
  const vm = () => ({ vm_list: [{ vm_id: "v1", vm_ws_url: "wss://v1.example/", vm_auth_token: "t", default: true, vm_state: state }] });
  const wakes = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/vm/wake")) { wakes.push({ body: init?.body, auth: init?.headers?.Authorization }); return new Response('{"status":401}', { status: 401 }); }
    calls++; return new Response(JSON.stringify(vm()), { status: 200 });
  };
  let err, t0 = Date.now();
  try { await mod.__test.connectDevice("tok"); } catch (e) { err = e; }
  check("keeps checking while the VM is suspended", calls >= 2 && Date.now() - t0 >= 2500, `${calls} lookups in ${Date.now() - t0}ms`);
  check("then says Muse isn't reachable", err && /isn't reachable/.test(err.message), err?.message);
  check("the error names the last cause", err && /VM state SUSPENDED for \d+s/.test(err.message), err?.message);
  const connectStatus = uiLog.status.filter((s) => s.key === "muse-connect");
  check("the footer showed the wait, then cleared", connectStatus.some((s) => /waking up/.test(s.text ?? "")) && connectStatus.at(-1)?.text === undefined, JSON.stringify(connectStatus));
  const debugLog = readFileSync(join(stateDir, "debug.log"), "utf8");
  check("debug log has per-attempt diagnostics", /vm-unavailable .*SUSPENDED/.test(debugLog) && /connect-gave-up .*VM state SUSPENDED/.test(debugLog));
  check("debug log holds no message text", !/"head"/.test(debugLog) && /reply \{"bytes":\d+\}/.test(debugLog));
  const sessionLog = debugLog.split("\n").filter((l) => l.includes(" session_start "));
  check("debug log session keys are hashed, not paths", sessionLog.length > 0 && sessionLog.every((l) => l.includes('"keyHash"') && !l.includes(tmp)), sessionLog.at(-1));
  check("asks Muse to wake the VM once, as the SDK does", wakes.length === 1 && wakes[0].body === '{"vm_id":"v1"}' && wakes[0].auth === "Bearer tok", JSON.stringify(wakes));
  try { await mod.__test.connectDevice("tok"); } catch {}
  check("a refused wake (401) holds the next one off", wakes.length === 1, `${wakes.length} wakes`);
  calls = 0; setTimeout(() => (state = "RUNNING"), 1000);
  err = undefined; try { await mod.__test.connectDevice("tok"); } catch (e) { err = e; }
  check("connects once the VM is running again", calls >= 2 && err && /Could not connect to Muse/.test(err.message), `${calls} lookups, ${err?.message}`);
  const fetchFailed = () => { const e = new TypeError("fetch failed"); e.cause = Object.assign(new Error("getaddrinfo ENOTFOUND api.example"), { code: "ENOTFOUND" }); return e; };
  calls = 0; state = "RUNNING";
  globalThis.fetch = async () => { calls++; if (calls === 1) throw fetchFailed(); return new Response(JSON.stringify(vm()), { status: 200 }); };
  err = undefined; try { await mod.__test.connectDevice("tok"); } catch (e) { err = e; }
  check("a transient fetch failure is retried, not fatal", calls === 2 && err && /Could not connect to Muse/.test(err.message), `${calls} lookups, ${err?.message}`);
  calls = 0;
  globalThis.fetch = async () => { calls++; throw fetchFailed(); };
  err = undefined; try { await mod.__test.connectDevice("tok"); } catch (e) { err = e; }
  check("a persistent fetch failure names its cause to the user", calls >= 2 && err && /Could not reach Muse: fetch failed \(getaddrinfo ENOTFOUND api\.example\)/.test(err.message), `${calls} lookups, ${err?.message}`);
  check("its log message keeps only the error code", err?.logMessage === "Could not reach Muse: TypeError (ENOTFOUND)", err?.logMessage);
  const retryLog = readFileSync(join(stateDir, "debug.log"), "utf8").split("\n").filter((l) => l.includes("fetch-vms-retry"));
  check("fetch retry diagnostics hold no host name", retryLog.length >= 2 && retryLog.every((l) => l.includes("ENOTFOUND") && !l.includes("api.example")), retryLog.at(-1));
  calls = 0;
  globalThis.fetch = async () => { calls++; return new Response("no", { status: 403 }); };
  err = undefined; try { await mod.__test.connectDevice("tok"); } catch (e) { err = e; }
  check("a non-retryable fetch status fails at once", calls === 1 && err && /HTTP 403/.test(err.message) && err.logMessage === "Could not reach Muse: HTTP 403", `${calls} lookups, ${err?.message}`);
  globalThis.fetch = realFetch;
  // Debug can live in config.json instead of the shell environment; the env var, when set, wins.
  writeFileSync(join(stateDir, "config.json"), JSON.stringify({ debug: true }));
  delete process.env.MUSEBRIDGE_DEBUG;
  let logBytes = readFileSync(join(stateDir, "debug.log"), "utf8").length;
  await session("cfg-on", "startup", await load("cfg-on"));
  check("config.json debug:true enables the log without the env var", readFileSync(join(stateDir, "debug.log"), "utf8").length > logBytes);
  process.env.MUSEBRIDGE_DEBUG = "0";
  logBytes = readFileSync(join(stateDir, "debug.log"), "utf8").length;
  await session("cfg-off", "startup", await load("cfg-off"));
  check("MUSEBRIDGE_DEBUG=0 overrides config.json", readFileSync(join(stateDir, "debug.log"), "utf8").length === logBytes);
  // Payload logging is opt-in only, and implies debug logging.
  writeFileSync(join(stateDir, "config.json"), JSON.stringify({ debugPayloads: true }));
  delete process.env.MUSEBRIDGE_DEBUG;
  const hp = await load("cfg-payload");
  await session("cfg-payload", "startup", hp);
  script("payload-reply-marker");
  await turn([user("payload-request-marker")], { h: hp, model: chatModel });
  const payloadLog = readFileSync(join(stateDir, "debug.log"), "utf8");
  check("debugPayloads logs sent head and reply text", payloadLog.includes("payload-request-marker") && payloadLog.includes("payload-reply-marker"));
  const payloadSessionLog = payloadLog.split("\n").filter((l) => l.includes(" session_start ")).at(-1) ?? "";
  check("debugPayloads adds the session key on top of its hash", payloadSessionLog.includes('"keyHash"') && payloadSessionLog.includes('"keyKind":"file"') && payloadSessionLog.includes("cfg-payload.jsonl"), payloadSessionLog);
  process.env.MUSEBRIDGE_DEBUG = "1";
  writeFileSync(join(stateDir, "config.json"), JSON.stringify({ debug: false }));
});

await scenario("23b every setting resolves through the one registry: env, then config.json, then default", async () => {
  const savedEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("MUSEBRIDGE_")));
  const loadConfig = async (tag, env, config) => {
    for (const k of Object.keys(process.env)) if (k.startsWith("MUSEBRIDGE_")) delete process.env[k];
    Object.assign(process.env, env);
    writeFileSync(join(stateDir, "config.json"), typeof config === "string" ? config : JSON.stringify(config));
    return (await import(`../musebridge.ts?${tag}`)).__test.config;
  };
  const loadConfigError = async (tag, env, config) => {
    try { await loadConfig(tag, env, config); return ""; } catch (e) { return e.message; }
  };
  try {
    let c = await loadConfig("cfg-defaults", {}, {});
    check("defaults when neither source sets anything", c.values.debug === false && c.values.waitSeconds === 0 && c.values.retrySeconds === 120 && c.values.idleCloseMs === 120_000 && c.values.pollMs === 1_000 && c.values.settleMs === 6_000 && c.values.denyDirs.length === 0, JSON.stringify(c.values));
    c = await loadConfig("cfg-file", {}, { debug: true, debugPayloads: true, waitSeconds: 42, retrySeconds: 7, idleCloseMs: 999, pollMs: 111, settleMs: 222, denyDirs: ["~/x", "/tmp/y"] });
    check("config.json sets every kind", c.values.debug === true && c.values.debugPayloads === true && c.values.waitSeconds === 42 && c.values.retrySeconds === 7 && c.values.idleCloseMs === 999 && c.values.pollMs === 111 && c.values.settleMs === 222 && c.values.denyDirs.join(":") === "~/x:/tmp/y", JSON.stringify(c.values));
    c = await loadConfig("cfg-env", { MUSEBRIDGE_DEBUG: "false", MUSEBRIDGE_DEBUG_PAYLOADS: "true", MUSEBRIDGE_WAIT_SECONDS: "0", MUSEBRIDGE_RETRY_SECONDS: "9", MUSEBRIDGE_DENY_DIRS: "/a:/b" }, { debug: true, debugPayloads: false, waitSeconds: 42, retrySeconds: 7, denyDirs: ["/c"] });
    check("environment wins over config.json; booleans accept true/false and 1/0 there", c.values.debug === false && c.values.debugPayloads === true && c.values.waitSeconds === 0 && c.values.retrySeconds === 9 && c.values.denyDirs.join(":") === "/a:/b", JSON.stringify(c.values));
    let err = await loadConfigError("cfg-bad-env", { MUSEBRIDGE_DEBUG: "yes", MUSEBRIDGE_RETRY_SECONDS: "0x10" }, { debug: true, retrySeconds: 7 });
    check("invalid environment values fail fast, all listed", err.startsWith("Muse Bridge configuration error:") && err.includes("MUSEBRIDGE_DEBUG is not a valid boolean") && err.includes("MUSEBRIDGE_RETRY_SECONDS is not a valid number between 0 and inf"), err);
    err = await loadConfigError("cfg-bad-file", {}, { debug: 1, debugPayloads: "true", retrySeconds: "7", denyDirs: "/x", idlecloseMs: 5 });
    check("invalid config values and unknown keys fail fast; config booleans are true/false only", ["debug in config.json", "debugPayloads in config.json", "retrySeconds in config.json", "denyDirs in config.json", 'unknown config.json key "idlecloseMs"'].every((s) => err.includes(s)), err);
    err = await loadConfigError("cfg-overridden-bad", { MUSEBRIDGE_DEBUG: "1" }, { debug: 1 });
    check("an invalid config value fails even when the environment overrides it", err.includes("debug in config.json is not a valid boolean"), err);
    err = await loadConfigError("cfg-malformed", {}, "{nope");
    check("a malformed config.json fails fast", err.includes("config.json could not be read as JSON"), err);
    err = await loadConfigError("cfg-not-object", {}, "[]");
    check("a config.json that is not an object fails fast", err.includes("config.json is not a JSON object"), err);
    c = await loadConfig("cfg-zero", {}, { retrySeconds: 0, settleMs: 0 });
    check("number bounds are inclusive", c.values.retrySeconds === 0 && c.values.settleMs === 0, JSON.stringify(c.values));
    err = await loadConfigError("cfg-range", { MUSEBRIDGE_IDLE_CLOSE_MS: "999999999999", MUSEBRIDGE_POLL_MS: "0" }, {});
    check("numbers outside their bounds fail fast with the range named", err.includes("MUSEBRIDGE_IDLE_CLOSE_MS is not a valid number between 0 and 2147483647") && err.includes("MUSEBRIDGE_POLL_MS is not a valid number between 1 and 2147483647"), err);
    // The convention enforces itself: no MUSEBRIDGE_* literal outside the registry, and every option documented.
    const derived = new Set(Object.keys(c.options).map((k) => c.envName(k)));
    const source = readFileSync(join(here, "..", "musebridge.ts"), "utf8");
    const literals = new Set(source.match(/MUSEBRIDGE_[A-Z][A-Z_]*/g) ?? []);
    check("every MUSEBRIDGE_* name in the source is a registered option", [...literals].every((n) => derived.has(n)), [...literals].filter((n) => !derived.has(n)).join(", "));
    const readme = readFileSync(join(here, "..", "README.md"), "utf8");
    check("every option is documented in README by env name and config key", Object.keys(c.options).every((k) => readme.includes("`" + c.envName(k) + "`") && readme.includes("`" + k + "`")), Object.keys(c.options).filter((k) => !readme.includes("`" + c.envName(k) + "`") || !readme.includes("`" + k + "`")).join(", "));
  } finally {
    for (const k of Object.keys(process.env)) if (k.startsWith("MUSEBRIDGE_")) delete process.env[k];
    Object.assign(process.env, savedEnv);
    writeFileSync(join(stateDir, "config.json"), JSON.stringify({ debug: false }));
  }
});

await scenario("25 /new and dead ephemeral sessions are forgotten", async () => {
  await session("s25"); script(final("a")); await turn([user("old")]);
  await session("s25", "new");
  check("replaced session's chat mapping dropped", !Object.keys(state().sessions).some((k) => k.endsWith("s25.jsonl")));
  const all = state(); all.sessions["ephemeral:999999"] = { threadId: "ghost", sentCount: 2, lastFp: "x", toolsFp: "x", dirty: false, resync: false, updated: "" };
  writeFileSync(join(stateDir, "state.json"), JSON.stringify(all));
  await session("s25b");
  check("dead ephemeral session pruned", !state().sessions["ephemeral:999999"]);
  check("file-backed sessions are kept", Object.keys(state().sessions).some((k) => k.endsWith("s14a.jsonl")));
});

// ---------- the Noise channel, against an independent responder ----------

const noise = await import("../muse/noise.ts");
await scenario("26 Noise XX handshake and framed transport (against an independent responder)", async () => {
  // A responder written from the Noise spec (not from muse/noise.ts).
  const sha = (...b) => createHash("sha256").update(Buffer.concat(b)).digest();
  const hm = (k, d) => createHmac("sha256", k).update(d).digest();
  const hk = (ck, ikm) => { const t = hm(ck, ikm); const a = hm(t, Buffer.from([1])); return [a, hm(t, Buffer.concat([a, Buffer.from([2])]))]; };
  const kp = () => { const { privateKey, publicKey } = generateKeyPairSync("x25519"); return { priv: privateKey, pub: Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url") }; };
  const dh = (priv, pub) => diffieHellman({ privateKey: priv, publicKey: createPublicKey({ key: { kty: "OKP", crv: "X25519", x: pub.toString("base64url") }, format: "jwk" }) });
  const aead = (key, n, ad, data, enc) => {
    const iv = Buffer.alloc(12); iv.writeBigUInt64BE(BigInt(n), 4);
    if (enc) { const c = createCipheriv("aes-256-gcm", key, iv); c.setAAD(ad); return Buffer.concat([c.update(data), c.final(), c.getAuthTag()]); }
    const d = createDecipheriv("aes-256-gcm", key, iv); d.setAAD(ad); d.setAuthTag(data.subarray(-16)); return Buffer.concat([d.update(data.subarray(0, -16)), d.final()]);
  };
  let h = Buffer.alloc(32); h.write("Noise_XX_25519_AESGCM_SHA256"); let ck = h; h = sha(h, Buffer.alloc(0));
  let k, n = 0;
  const mixKey = (ikm) => { [ck, k] = hk(ck, ikm); n = 0; };
  const encHash = (p) => { const c = k ? aead(k, n++, h, p, true) : p; h = sha(h, c); return c; };
  const decHash = (c) => { const p = k ? aead(k, n++, h, c, false) : c; h = sha(h, c); return p; };

  const init = new noise.NoiseXXInitiator();
  const m1 = init.message1();
  h = sha(h, m1.subarray(0, 32)); decHash(m1.subarray(32));
  const e = kp(), s = kp();
  h = sha(h, e.pub); mixKey(dh(e.priv, m1.subarray(0, 32)));
  const encS = encHash(s.pub); mixKey(dh(s.priv, m1.subarray(0, 32)));
  init.readMessage2(Buffer.concat([e.pub, encS, encHash(Buffer.alloc(0))]));
  const m3 = init.message3();
  const rs = decHash(m3.subarray(0, 48)); mixKey(dh(e.priv, rs)); decHash(m3.subarray(48));
  const [k1, k2] = hk(ck, Buffer.alloc(0));
  const [send, recv] = init.split();
  check("handshake completes; both sides derive the same keys", aead(k1, 0, Buffer.alloc(0), send.encrypt(Buffer.alloc(0), Buffer.from("ping")), false).toString() === "ping");

  // Transport: the client's request decodes on our side; a response split over 3 Noise chunks reassembles there.
  const t = new noise.NoiseTransport(send, recv);
  const { streamId, frames } = t.request("POST", "/chat/stream", Buffer.from('{"x":1}'), [{ key: "x-app-id", value: "musegadget" }], true);
  const plain = aead(k1, 1, Buffer.alloc(0), frames[0], false);
  check("request frame carries verb, path and body", plain.includes(Buffer.from("/chat/stream")) && plain.includes(Buffer.from('{"x":1}')) && frames.length === 1, `${plain.length} bytes`);
  const v = (x) => { const o = []; x = BigInt(x); do { let b = Number(x & 0x7fn); x >>= 7n; if (x) b |= 0x80; o.push(b); } while (x); return Buffer.from(o); };
  const fld = (f, b) => Buffer.concat([v((f << 3) | 2), v(b.length), b]);
  const vf = (f, x) => Buffer.concat([v(f << 3), v(x)]);
  const big = randomBytes(150_000);
  const resp = Buffer.concat([vf(1, 201), fld(3, big), vf(4, 1)]);
  const env = fld(1, Buffer.concat([vf(1, streamId), fld(3, resp)]));
  let out, rn = 0;
  const chunks = [0, 1, 2].map((i) => Buffer.concat([vf(1, 77), vf(2, i), vf(3, 3), fld(4, env.subarray(i * 65489, (i + 1) * 65489))]));
  for (const c of chunks) out = t.decrypt(aead(k2, rn++, Buffer.alloc(0), c, true)) ?? out;
  check("multi-chunk response reassembles", out?.kind === "response" && out.status === 201 && out.data.equals(big) && out.end && out.streamId === streamId, `${out?.kind} ${out?.status} ${out?.data.length}B`);
  let tampered = false;
  try { t.decrypt(Buffer.from(aead(k2, rn, Buffer.alloc(0), chunks[0], true)).fill(1, 0, 4)); } catch { tampered = true; }
  check("tampered frame is rejected", tampered);
});

// ---------- Bluetooth pairing, against an independent phone ----------

const pairing = await import("../muse/pairing.ts");
await scenario("27 pairing protocol v5 end to end (against an independent phone implementation)", async () => {
  const id = pairing.identityFrom("02:aa:bb:cc:dd:ee");
  check("names follow the gadget conventions", id.nodeId === "homelink-ccddee" && id.bleName === "MuseGadgetCCDDEE" && id.deviceId === "hatch-link:02:aa:bb:cc:dd:ee", JSON.stringify(id));
  const toPhone = [], progress = [];
  let provisioned, verified;
  const transport = { mtu: () => 185, sendPackets: (p) => toPhone.push(...p) };
  const session = new pairing.PairingSession(id, "0.2.0", "mgst_" + "A".repeat(42) + "A");
  const ctl = new pairing.SetupController({
    session, transport, identity: id, version: "0.2.0",
    verify: async (c) => { verified = c; return c.access === "good" ? [{ vmId: "vm1", vmName: "vm1", vmUrl: "wss://x", vmToken: "t", isDefault: true }] : []; },
    onProgress: (m) => progress.push(m), onProvisioned: (p) => (provisioned = p),
  });
  // Phone side: frames writes the way the apps do, and reassembles notifications.
  const write = (obj) => { for (const p of pairing.encodeChunks(Buffer.from(JSON.stringify(obj)), 185)) ctl.onWrite(p); };
  const asm = new pairing.ChunkAssembler();
  const settle = () => new Promise((r) => setTimeout(r, 30));
  const read = async () => { await settle(); const msgs = []; while (toPhone.length) { const m = asm.feed(toPhone.shift()); if (m) msgs.push(m.toString()); } return msgs; };

  write({ action: "get_device_info" });
  const info = JSON.parse((await read())[0]);
  check("device_info advertises protocol 5, community mode", info.type === "device_info" && info.pairing_protocol === 5 && info.pairing_auth === "none" && info.pairing_policy === "confirm_app" && info.model === "hatch_link" && info.node_id === id.nodeId, JSON.stringify(info));

  write({ action: "provision_v2", ssid: "x", password: "y" });
  check("plaintext provisioning is refused", (await read())[0] === "error_encryption_required");

  const ecdh = createECDH("prime256v1"); ecdh.generateKeys();
  const mNonce = randomBytes(16);
  write({ action: "pairing_client_hello", version: 5, pairing_auth: "none", pairing_policy: "confirm_app", mobile_pub: ecdh.getPublicKey().toString("base64url"), mobile_nonce: mNonce.toString("base64url") });
  const ready = JSON.parse((await read())[0]);
  // The transcript, rebuilt from the published v5 format; its hash must match what the device reports.
  const transcript = ["hatch-link-pairing-v5", "version=5", "initiator_role=mobile", "responder_role=link", `device_id=${id.deviceId}`, `node_id=${id.nodeId}`, `mac=${id.mac}`,
    "model=hatch_link", "firmware_version=0.2.0", "selected_cipher_suite=p256-hkdf-sha256-aes-gcm-v1", "pairing_auth=none", "pairing_auth_epoch=0", "pairing_policy=confirm_app",
    "confirm_timeout_seconds=0", `mobile_pub=${ecdh.getPublicKey().toString("base64url")}`, `device_pub=${ready.device_pub}`, `mobile_nonce=${mNonce.toString("base64url")}`, `device_nonce=${ready.device_nonce}`].join("\n");
  const th = createHash("sha256").update(transcript).digest();
  check("pairing_ready transcript hash matches the v5 transcript", ready.type === "pairing_ready" && ready.transcript_hash === th.toString("base64url"));
  const secret = ecdh.computeSecret(Buffer.from(ready.device_pub, "base64url"));
  const salt = createHash("sha256").update(Buffer.concat([mNonce, Buffer.from(ready.device_nonce, "base64url"), th])).digest();
  const ss = Buffer.from(hkdfSync("sha256", secret, salt, "hatch-link ble setup v1", 32));
  const exp = (info) => createHmac("sha256", ss).update(Buffer.concat([Buffer.from(info), Buffer.from([1])])).digest();
  const txKey = exp("mobile->device"), rxKey = exp("device->mobile");
  const sid = createHash("sha256").update(Buffer.concat([Buffer.from("hatch-link session id v1"), th, secret])).digest().subarray(0, 16).toString("base64url");
  check("session id matches", ready.session_id === sid);
  let tx = 0n, rx = 0n;
  const nonce = (dir, c) => { const b = Buffer.alloc(12); b[0] = dir; b.writeBigUInt64BE(c, 4); return b; };
  const seal = (obj) => {
    const c = createCipheriv("aes-256-gcm", txKey, nonce(0, tx)); c.setAAD(Buffer.from(`hatch-link ble setup v1|${sid}|m2d|${tx}`));
    const ct = Buffer.concat([c.update(JSON.stringify(obj)), c.final()]);
    const env = { action: "pairing_encrypted", type: "pairing_encrypted", session_id: sid, counter: String(tx), ciphertext: ct.toString("base64url"), tag: c.getAuthTag().toString("base64url") };
    tx++; return env;
  };
  const open = (env) => {
    const d = createDecipheriv("aes-256-gcm", rxKey, nonce(1, rx)); d.setAAD(Buffer.from(`hatch-link ble setup v1|${sid}|d2m|${rx}`)); d.setAuthTag(Buffer.from(env.tag, "base64url"));
    rx++; return JSON.parse(Buffer.concat([d.update(Buffer.from(env.ciphertext, "base64url")), d.final()]).toString());
  };
  const recvAll = async () => (await read()).map((m) => open(JSON.parse(m)));

  write(seal({ action: "pairing_client_finished" }));
  const confirmed = (await recvAll())[0];
  check("finished -> pairing_confirmed carrying the SDK token", confirmed.status === "pairing_confirmed" && confirmed.sdk_token?.startsWith("mgst_"), JSON.stringify({ ...confirmed, sdk_token: "…" }));
  write(seal({ action: "wifi_scan" }));
  const scan = (await recvAll())[0];
  check("wifi_scan offers the current connection, open", scan.type === "wifi_scan_result" && scan.networks.length === 1 && scan.networks[0].secure === false, JSON.stringify(scan));
  write(seal({ action: "provision_v2", ssid: "Use current connection", password: "", access_token: "bad", refresh_token: "r", token_type: "device", username: "u", api_url_v2: "https://api.muse.ai", noise_host: "n.example" }));
  await new Promise((r) => setTimeout(r, 30));
  const failed = (await recvAll()).map((m) => m.status);
  check("tokens Muse rejects -> auth_failed, nothing provisioned", failed.at(-1) === "auth_failed" && !provisioned, failed.join(","));
  write(seal({ action: "provision_v2", ssid: "Use current connection", password: "", access_token: "good", refresh_token: "r2", token_type: "device", username: "u", api_url_v2: "https://api.muse.ai", noise_host: "n.example" }));
  await new Promise((r) => setTimeout(r, 30));
  const ok = (await recvAll()).map((m) => m.status);
  check("good tokens -> wifi_connecting, wifi_connected, auth_ok", ok.join(",") === "wifi_connecting,wifi_connected,auth_ok", ok.join(","));
  check("provisioned with the delivered tokens and endpoints", provisioned?.access === "good" && provisioned.refresh === "r2" && provisioned.noiseHost === "n.example" && provisioned.vms.length === 1 && verified?.apiUrl === "https://api.muse.ai");
  check("progress reported along the way", progress.length >= 3, progress.join(" / "));

  write({ action: "pairing_encrypted", session_id: sid, counter: "0", ciphertext: "AAAA", tag: "A".repeat(22) });
  check("replayed or forged record is rejected", (await read()).length >= 0 && !session.confirmed);
});

await scenario("28 pairOverBluetooth through a fake helper process (the JSON-lines contract)", async () => {
  const fakePath = join(tmp, "fake-ble-helper.mjs");
  const fakeLog = join(tmp, "fake-ble-helper.log");
  const fakeSource = `
import { createCipheriv, createDecipheriv, createECDH, createHash, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { ChunkAssembler, encodeChunks } from __PAIRING_MODULE__;
const log = (s) => appendFileSync(process.env.FAKE_HELPER_LOG, s + "\\n");
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const write = (obj) => { for (const p of encodeChunks(Buffer.from(JSON.stringify(obj)), 185)) emit({ ev: "write", data: p.toString("base64") }); };
log("name=" + process.argv[2]);
emit({ ev: "state", state: "poweredOn" });
emit({ ev: "advertising" });
emit({ ev: "subscribed", mtu: 185 });
emit({ ev: "subscribed", mtu: 256 }); // Linux repeats this when it learns the negotiated MTU
write({ action: "get_device_info" });
const ecdh = createECDH("prime256v1"); ecdh.generateKeys();
const mNonce = randomBytes(16);
let sid, txKey, rxKey, tx = 0n, rx = 0n;
const nonce = (dir, c) => { const b = Buffer.alloc(12); b[0] = dir; b.writeBigUInt64BE(c, 4); return b; };
const seal = (obj) => {
  const c = createCipheriv("aes-256-gcm", txKey, nonce(0, tx));
  c.setAAD(Buffer.from("hatch-link ble setup v1|" + sid + "|m2d|" + tx));
  const ct = Buffer.concat([c.update(JSON.stringify(obj)), c.final()]);
  const env = { action: "pairing_encrypted", type: "pairing_encrypted", session_id: sid, counter: String(tx), ciphertext: ct.toString("base64url"), tag: c.getAuthTag().toString("base64url") };
  tx++; return env;
};
const open = (env) => {
  const d = createDecipheriv("aes-256-gcm", rxKey, nonce(1, rx));
  d.setAAD(Buffer.from("hatch-link ble setup v1|" + sid + "|d2m|" + rx));
  d.setAuthTag(Buffer.from(env.tag, "base64url"));
  rx++; return JSON.parse(Buffer.concat([d.update(Buffer.from(env.ciphertext, "base64url")), d.final()]).toString());
};
const asm = new ChunkAssembler();
createInterface({ input: process.stdin }).on("line", (line) => {
  const obj = JSON.parse(line);
  if (obj.op !== "notify") return;
  const raw = asm.feed(Buffer.from(obj.data, "base64"));
  if (!raw) return;
  const msg = JSON.parse(raw.toString());
  log("notify=" + (msg.type || msg.status || "?"));
  if (msg.type === "device_info") {
    write({ action: "pairing_client_hello", version: 5, pairing_auth: "none", pairing_policy: "confirm_app",
      mobile_pub: ecdh.getPublicKey().toString("base64url"), mobile_nonce: mNonce.toString("base64url") });
    globalThis.__info = msg;
  } else if (msg.type === "pairing_ready") {
    const info = globalThis.__info;
    const transcript = ["hatch-link-pairing-v5", "version=5", "initiator_role=mobile", "responder_role=link",
      "device_id=" + info.device_id, "node_id=" + info.node_id, "mac=" + info.mac, "model=hatch_link",
      "firmware_version=" + info.version, "selected_cipher_suite=p256-hkdf-sha256-aes-gcm-v1", "pairing_auth=none",
      "pairing_auth_epoch=0", "pairing_policy=confirm_app", "confirm_timeout_seconds=0",
      "mobile_pub=" + ecdh.getPublicKey().toString("base64url"), "device_pub=" + msg.device_pub,
      "mobile_nonce=" + mNonce.toString("base64url"), "device_nonce=" + msg.device_nonce].join("\\n");
    const th = createHash("sha256").update(transcript).digest();
    const secret = ecdh.computeSecret(Buffer.from(msg.device_pub, "base64url"));
    const salt = createHash("sha256").update(Buffer.concat([mNonce, Buffer.from(msg.device_nonce, "base64url"), th])).digest();
    const ss = Buffer.from(hkdfSync("sha256", secret, salt, "hatch-link ble setup v1", 32));
    const exp = (label) => createHmac("sha256", ss).update(Buffer.concat([Buffer.from(label), Buffer.from([1])])).digest();
    txKey = exp("mobile->device"); rxKey = exp("device->mobile"); sid = msg.session_id;
    write(seal({ action: "pairing_client_finished" }));
  } else if (msg.type === "pairing_encrypted") {
    const plain = open(msg);
    log("status=" + (plain.status || plain.type || "?"));
    if (plain.status === "pairing_confirmed") write(seal({ action: "wifi_scan" }));
    else if (plain.type === "wifi_scan_result") write(seal({ action: "provision_v2", ssid: "Use current connection", password: "",
      access_token: "good", refresh_token: "refresh-1", token_type: "device", username: "user",
      api_url_v2: "https://api.example", noise_host: "noise.example" }));
  }
}).on("close", () => process.exit(0));
`;
  writeFileSync(fakePath, fakeSource.replace("__PAIRING_MODULE__", JSON.stringify(join(here, "../muse/pairing.ts"))));
  process.env.FAKE_HELPER_LOG = fakeLog;
  const notes = [];
  let registered;
  const provisioned = await pairing.pairOverBluetooth({
    identity: pairing.identityFrom("02:aa:bb:cc:dd:ee"),
    sdkToken: "mgst_" + "A".repeat(42) + "A",
    version: "0.2.0",
    binDir: join(tmp, "bin"),
    signal: new AbortController().signal,
    timeoutMs: 5000,
    notify: (kind, message) => notes.push(kind + ": " + message),
    helperCommand: { command: process.execPath, args: [fakePath] },
    verify: async (c) => c.access === "good" ? [{ vmId: "vm1", vmName: "vm1", vmUrl: "wss://x", vmToken: "t", isDefault: true }] : [],
    afterProvisioned: async (p) => { registered = p; },
  });
  // auth_ok is sent while the phone is still connected, but the fake helper
  // process may not have logged it yet when pairing resolves.
  let log = "";
  for (let i = 0; i < 40; i++) {
    log = readFileSync(fakeLog, "utf8");
    if (log.includes("status=auth_ok")) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  check("helper got the BLE name as its only argument", log.includes("name=MuseGadgetCCDDEE"), log.split("\n")[0]);
  check("advertising event produced the pairing instructions", notes.some((n) => n.includes("MuseGadgetCCDDEE")), notes.join(" / "));
  check("repeated subscribed event produced one connection message",
    notes.filter((n) => n.includes("The Muse app connected over Bluetooth")).length === 1, notes.join(" / "));
  check("provisioned through the fake helper", provisioned.access === "good" && provisioned.refresh === "refresh-1" && provisioned.noiseHost === "noise.example" && provisioned.vms.length === 1);
  check("afterProvisioned ran before pairing resolved", registered?.access === "good");
  check("phone saw auth_ok", log.includes("status=auth_ok"), log.replace(/\n/g, " | "));
});

await scenario("29 Linux helper launcher and preflight", async () => {
  const fakeBin = join(tmp, "fakebin");
  mkdirSync(fakeBin, { recursive: true });
  const fakePython = join(fakeBin, "python3");
  const oldPath = process.env.PATH;
  try {
    writeFileSync(fakePython, "#!/bin/sh\nexit 0\n");
    chmodSync(fakePython, 0o755);
    process.env.PATH = fakeBin + ":" + oldPath;
    const cmd = await pairing.ensureHelper(join(tmp, "bin"), () => {}, "linux");
    check("Linux launches the Python BlueZ helper", cmd.command === "python3" && cmd.args.length === 1 && cmd.args[0].endsWith("ble-helper-linux.py"), JSON.stringify(cmd));

    writeFileSync(fakePython, "#!/bin/sh\necho '{\"ev\":\"error\",\"message\":\"BlueZ denied access; add yourself to the bluetooth group\"}'\nexit 1\n");
    chmodSync(fakePython, 0o755);
    let err;
    try { await pairing.ensureHelper(join(tmp, "bin"), () => {}, "linux"); } catch (e) { err = e; }
    check("preflight error is surfaced verbatim", /bluetooth group/.test(err?.message ?? ""), err?.message);

    writeFileSync(fakePython, "#!/bin/sh\nexec sleep 5\n");
    chmodSync(fakePython, 0o755);
    const controller = new AbortController();
    const started = Date.now();
    const pending = pairing.ensureHelper(join(tmp, "bin"), () => {}, "linux", controller.signal);
    setTimeout(() => controller.abort(), 50);
    err = undefined;
    try { await pending; } catch (e) { err = e; }
    check("preflight is async and cancellable", err?.message === "Pairing cancelled." && Date.now() - started < 2000,
      `${err?.message ?? "no error"} after ${Date.now() - started} ms`);
  } finally {
    process.env.PATH = oldPath;
  }
  let err;
  try { await pairing.ensureHelper(join(tmp, "bin"), () => {}, "win32"); } catch (e) { err = e; }
  check("unsupported platforms still fail clearly", /macOS and Linux/.test(err?.message ?? ""), err?.message);
});

await scenario("30 Linux BLE helper unit checks (no Bluetooth hardware)", async () => {
  let out;
  try {
    out = execFileSync("python3", [join(here, "ble-helper-linux-test.py")], { encoding: "utf8" });
  } catch (e) {
    if (e?.code === "ENOENT") {
      console.log("   SKIP helper unit checks (python3 not found)");
      return;
    }
    throw e;
  }
  for (const line of out.trim().split("\n")) console.log(line);
  check("helper unit checks pass", out.includes("all checks passed"));
});

await scenario("31 current Pi normalized transcript (system messages carry prompt and tools)", async () => {
  await session("s31"); script(final("Normalized transcript works."));
  const bash = TOOLS.find((t) => t.name === "bash");
  const messages = [
    { role: "system", content: SYS + "\n\nBase system marker.", sections: { extra: "Current section marker.", stale: "Stale section marker." }, toolsAdded: TOOLS, timestamp: 0 },
    { role: "system", content: "Later system marker.", sections: { stale: null }, toolsRemoved: [{ name: "write" }, { name: "bash" }], toolsAdded: [{ ...bash, description: "Redefined bash marker." }], timestamp: 1 },
    user("normalized hi"),
  ];
  let end;
  for await (const ev of H.provider.streamSimple(model, { messages }, { apiKey: "test-access-token" })) {
    if (ev.type === "done") end = ev.message;
    if (ev.type === "error") end = ev.error;
  }
  const s = sent();
  check("final answer", textOf(end) === "Normalized transcript works.", textOf(end));
  check("prompt and current section recovered, stale section dropped", s[0].text.includes("expert coding assistant") && s[0].text.includes("Current section marker.") && !s[0].text.includes("Stale section marker."));
  check("Pi prompt order: later system content before sections", s[0].text.indexOf("Base system marker.") < s[0].text.indexOf("Later system marker.") && s[0].text.indexOf("Later system marker.") < s[0].text.indexOf("Current section marker."));
  check("removed tool dropped, redefined tool kept", !s[0].text.includes('"name":"write"') && s[0].text.includes('"name":"bash"') && s[0].text.includes("Redefined bash marker."));
  check("user message still delivered", s[0].text.includes("User message: normalized hi"));

  clearSent();
  await session("s31b"); script(final("Hybrid transcript works."));
  const hybridMessages = [
    { role: "system", content: "", toolsRemoved: [{ name: "write" }, { name: "bash" }], toolsAdded: [{ ...bash, description: "Hybrid redefined bash marker." }], timestamp: 1 },
    user("hybrid hi"),
  ];
  let hybridEnd;
  for await (const ev of H.provider.streamSimple(model, { systemPrompt: SYS, tools: TOOLS, messages: hybridMessages }, { apiKey: "test-access-token" })) {
    if (ev.type === "done") hybridEnd = ev.message;
    if (ev.type === "error") hybridEnd = ev.error;
  }
  const hybridSent = sent();
  check("hybrid final answer", textOf(hybridEnd) === "Hybrid transcript works.", textOf(hybridEnd));
  check("context.tools seed the replay", hybridSent[0].text.includes('"name":"read"') && !hybridSent[0].text.includes('"name":"write"') && hybridSent[0].text.includes("Hybrid redefined bash marker."));
  check("hybrid user message still delivered", hybridSent[0].text.includes("User message: hybrid hi"));
});

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
process.exit(fail ? 1 : 0);
