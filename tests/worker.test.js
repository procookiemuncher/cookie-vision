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

// ── code execution ─────────────────────────────────────────
const tools = sent => JSON.stringify(sent[0].tools || []);

test("worker: Python only for math/science or pages with real arithmetic", async () => {
  const math = await exchange({ ...page, subject: "Math" });
  assert.ok(tools(math.sent).includes("codeExecution"), "math gets code execution");
  has(math.prompt, "PYTHON");
  const sci = await exchange({ ...page, subject: "Science" });
  assert.ok(tools(sci.sent).includes("codeExecution"));
  const eq = await exchange({ pageText: "Solve for x: 3x + 5 = 20. Show your work.", mode: "solve", subject: "Default" });
  assert.ok(tools(eq.sent).includes("codeExecution"), "an equation turns it on without a subject");
  const words = await exchange({ pageText: "Question 1 of 10, due 12/14/2026. Who wrote Hamlet?", mode: "solve", subject: "English" });
  assert.strictEqual(tools(words.sent), "[]", "no arithmetic, no Python");
  lacks(words.prompt, "PYTHON");
  const vocab = await exchange({ pageText: "Translate.\n\nFILL-IN BOXES (top to bottom):\nBOX 1 (nearby text: hola)\nBOX 2 (nearby text: adios)", mode: "blanks" }, () => [{ text: "BOX 1: hello" }]);
  assert.strictEqual(tools(vocab.sent), "[]", "BOX numbers alone aren't math");
});

test("worker: code parts are dropped and only the reply after the last run is kept", async () => {
  const r = await exchange({ ...page, subject: "Math" }, () => [
    { text: "let me think", thought: true },
    { text: "I'll check this in Python.\nANSWER: 140\nSTEP: draft" },
    { executableCode: { language: "PYTHON", code: "print(12*12)" } },
    { codeExecutionResult: { outcome: "OUTCOME_OK", output: "144\n" } },
    { text: "**ANSWER:** 144\n**TYPE:** 144\nStep 1: $12 \\times 12$\nSTEP: $144$" },
  ]);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.out.result, "ANSWER: 144\nTYPE: 144\nSTEP: $12 \\times 12$\nSTEP: $144$");
  assert.strictEqual(r.out.code, true);
});

test("worker: reply written before the code ran is still found", async () => {
  const r = await exchange({ ...page, subject: "Math" }, () => [
    { text: "Working.\nANSWER: 144\nTYPE: 144\nSTEP: $12 \\cdot 12$" },
    { executableCode: { language: "PYTHON", code: "print(12*12)" } },
    { codeExecutionResult: { outcome: "OUTCOME_OK", output: "144\n" } },
    { text: "The code agrees." },
  ]);
  assert.strictEqual(r.out.result, "ANSWER: 144\nTYPE: 144\nSTEP: $12 \\cdot 12$\nThe code agrees.");
});

test("worker: markdown around the markers is cleaned up", async () => {
  const solve = await exchange({ ...page, subject: "Math" }, () => [{ text: "```\n**Answer:** 4\n- **Type:** 4\n* Step 2: $2+2$\n```" }]);
  assert.strictEqual(solve.out.result, "ANSWER: 4\nTYPE: 4\nSTEP: $2+2$");
  const blanks = await exchange({ pageText: "Add.\n\nFILL-IN BOXES (top to bottom):\nBOX 1 (nearby text: 3 + 4 =)", mode: "blanks" },
    () => [{ text: "**Box 1)** 7\nStep 1: $3+4=7$\nstep-by-step done" }]);
  assert.strictEqual(blanks.out.result, "BOX 1: 7\nSTEP 1: $3+4=7$\nstep-by-step done");
});

module.exports = tests;
