// Worker access key: only enforced once ACCESS_KEY is set in Cloudflare, so deploying this can't lock anyone out
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

let mod;
async function worker() {
  if (mod) return mod;
  // worker.js is an ES module without a package.json saying so; load a copy as .mjs
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cv-worker-")), "worker.mjs");
  fs.copyFileSync(path.join(__dirname, "..", "worker", "worker.js"), tmp);
  mod = (await import("file://" + tmp)).default;
  return mod;
}

const post = body => new Request("https://w.example/solve", {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});
const page = { pageText: "What is 12 times 12? Show your work.", mode: "solve" };

// fake Gemini so nothing leaves the machine
async function withGemini(fn) {
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    candidates: [{ finishReason: "STOP", content: { parts: [{ text: "ANSWER: 144" }] } }],
  }), { status: 200, headers: { "Content-Type": "application/json" } });
  try { return await fn(); } finally { globalThis.fetch = real; }
}

// one request through the worker against a fake Gemini. respond(n, sentBody) -> Gemini's reply parts
// (or a Response). Returns what the worker sent to Gemini and what it answered.
const geminiReply = (parts, finishReason = "STOP") => new Response(JSON.stringify({
  candidates: [{ finishReason, content: { parts } }],
}), { status: 200, headers: { "Content-Type": "application/json" } });

async function exchange(body, respond = () => [{ text: "ANSWER: 144" }], env = { GEMINI_API_KEY: "x" }) {
  const w = await worker();
  const sent = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const b = JSON.parse(init.body);
    sent.push(b);
    const r = respond(sent.length, b);
    return r instanceof Response ? r : geminiReply(r);
  };
  try {
    const res = await w.fetch(post(body), env);
    return { status: res.status, out: await res.json(), sent, prompt: sent[0]?.contents[0].parts[0].text };
  } finally { globalThis.fetch = real; }
}
const has = (s, ...parts) => parts.forEach(p => assert.ok(s.includes(p), `expected to find ${JSON.stringify(p)} in:\n${s}`));
const lacks = (s, ...parts) => parts.forEach(p => assert.ok(!s.includes(p), `did not expect ${JSON.stringify(p)} in:\n${s}`));

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test("worker: no ACCESS_KEY set -> still open (nothing breaks on deploy)", async () => {
  const w = await worker();
  const res = await withGemini(() => w.fetch(post(page), { GEMINI_API_KEY: "x" }));
  assert.strictEqual(res.status, 200);
});

test("worker: ACCESS_KEY set -> requests without the key are refused", async () => {
  const w = await worker();
  let calledGemini = false;
  const real = globalThis.fetch;
  globalThis.fetch = async () => { calledGemini = true; return new Response("{}"); };
  try {
    const res = await w.fetch(post(page), { GEMINI_API_KEY: "x", ACCESS_KEY: "s3cret" });
    assert.strictEqual(res.status, 401);
    const wrong = await w.fetch(post({ ...page, key: "nope" }), { GEMINI_API_KEY: "x", ACCESS_KEY: "s3cret" });
    assert.strictEqual(wrong.status, 401);
  } finally { globalThis.fetch = real; }
  assert.strictEqual(calledGemini, false);
});

test("worker: ACCESS_KEY set -> the right key gets through", async () => {
  const w = await worker();
  const res = await withGemini(() => w.fetch(post({ ...page, key: "s3cret" }), { GEMINI_API_KEY: "x", ACCESS_KEY: "s3cret" }));
  assert.strictEqual(res.status, 200);
  assert.strictEqual((await res.json()).result, "ANSWER: 144");
});

test("worker: CORS preflight still answers", async () => {
  const w = await worker();
  const res = await w.fetch(new Request("https://w.example/solve", { method: "OPTIONS" }), { ACCESS_KEY: "s3cret" });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get("Access-Control-Allow-Origin"), "*");
});

// ── prompts ────────────────────────────────────────────────
test("worker: the subject the bookmarklet sends picks the subject rules", async () => {
  const math = await exchange({ ...page, subject: "Math" });
  has(math.prompt, "MATH:", "keep trailing zeros");
  lacks(math.prompt, "SCIENCE:", "ENGLISH:");
  const sci = await exchange({ ...page, subject: "Science" });
  has(sci.prompt, "SCIENCE:", "significant figures");
  const eng = await exchange({ ...page, subject: "English" });
  has(eng.prompt, "ENGLISH:", "evidence");
  const hist = await exchange({ ...page, subject: "History" });
  has(hist.prompt, "HISTORY:");
  const odd = await exchange({ ...page, subject: "<script>" });
  lacks(odd.prompt, "MATH:", "SCIENCE:", "ENGLISH:", "HISTORY:", "<script>");
});

test("worker: multiple choice solves on its own before matching the options", async () => {
  const one = await exchange({ pageText: "What is 3 + 4?\n\nOPTIONS:\nA. 6\nB. 7\nC. 8", mode: "choice" }, () => [{ text: "CHOICE: B" }]);
  has(one.prompt, "before looking at OPTIONS", "check EVERY option", "single correct option");
  const all = await exchange({ pageText: "Select all primes.\n\nOPTIONS:\nA. 4\nB. 7\nC. 11", mode: "choice", multi: true }, () => [{ text: "CHOICE: B, C" }]);
  has(all.prompt, "true or false for each option", "comma-separated letters");
});

test("worker: solve and blanks prompts self-check units, signs and rounding", async () => {
  const solve = await exchange(page);
  has(solve.prompt, "SELF-CHECK", "rounding", "ANSWER BOX FORMAT");
  const blanks = await exchange({ pageText: "Fill in.\n\nFILL-IN BOXES (top to bottom):\nBOX 1 (nearby text: 2 + 2 =)", mode: "blanks" }, () => [{ text: "BOX 1: 4" }]);
  has(blanks.prompt, "SELF-CHECK", "type the number only", "BOX 1:");
});

module.exports = tests;
