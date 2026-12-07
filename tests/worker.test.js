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

module.exports = tests;
