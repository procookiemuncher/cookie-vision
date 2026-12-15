// Worker access key: only enforced once ACCESS_KEY is set in Cloudflare, so deploying this can't lock anyone out
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { load } = require("./harness");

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
  has(all.prompt, "true or false for each option", "comma-separated");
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

// ── structured output ──────────────────────────────────────
const jsonText = o => [{ text: JSON.stringify(o) }];

test("worker: non-code requests ask for JSON with the work before the answer", async () => {
  const r = await exchange({ pageText: "Who wrote Hamlet? Explain briefly.", mode: "solve", subject: "English" },
    () => jsonText({ steps: ["Hamlet is a tragedy from about 1600.", "It is by Shakespeare."], answer: "William Shakespeare", box_text: "William Shakespeare" }));
  const cfg = r.sent[0].generationConfig;
  assert.strictEqual(cfg.responseMimeType, "application/json");
  assert.deepStrictEqual(cfg.responseSchema.propertyOrdering, ["steps", "answer", "box_text"]);
  assert.strictEqual(r.sent[0].tools, undefined);
  has(r.prompt, '"box_text"', "JSON");
  lacks(r.prompt, "Start response directly with ANSWER:");
  assert.strictEqual(r.out.result, "ANSWER: William Shakespeare\nTYPE: William Shakespeare\nSTEP: Hamlet is a tragedy from about 1600.\nSTEP: It is by Shakespeare.");
  assert.strictEqual(r.out.format, "json");
});

test("worker: code execution requests stay on the line format (no schema)", async () => {
  const r = await exchange({ ...page, subject: "Math" });
  assert.strictEqual(r.sent[0].generationConfig.responseSchema, undefined);
  assert.strictEqual(r.sent[0].generationConfig.responseMimeType, undefined);
  has(r.prompt, "Start response directly with ANSWER:");
});

test("worker: JSON choice and blanks come back as CHOICE / BOX n / STEP n lines", async () => {
  const c = await exchange({ pageText: "Which planet is largest?\n\nOPTIONS:\nA. Mars\nB. Jupiter", mode: "choice", subject: "Science" },
    () => [{ text: "CHOICE: B\nSTEP: Jupiter is the biggest" }]);
  assert.strictEqual(c.out.result, "CHOICE: B\nSTEP: Jupiter is the biggest");
  const c2 = await exchange({ pageText: "Which author wrote Hamlet?\n\nOPTIONS:\nA. Dickens\nB. Shakespeare", mode: "choice", subject: "English" },
    (n, b) => { assert.deepStrictEqual(b.generationConfig.responseSchema.propertyOrdering, ["steps", "choice"]); return jsonText({ steps: ["Hamlet is Shakespeare's."], choice: "B" }); });
  assert.strictEqual(c2.out.result, "CHOICE: B\nSTEP: Hamlet is Shakespeare's.");
  const b = await exchange({ pageText: "Translate.\n\nFILL-IN BOXES (top to bottom):\nBOX 1 (nearby text: hola)\nBOX 2 (nearby text: adios)", mode: "blanks" },
    () => jsonText({ steps: [{ box: 2, step: "adios means goodbye" }, { box: 0, step: "junk" }], answers: [{ box: 2, answer: "goodbye" }, { box: 1, answer: "hello" }, { box: 3, answer: "" }] }));
  assert.strictEqual(b.out.result, "BOX 1: hello\nBOX 2: goodbye\nBOX 3: NONE\nSTEP 2: adios means goodbye");
});

test("worker: LaTeX with single backslashes inside JSON survives", async () => {
  // \frac \times \neq \beta \rho are valid JSON escapes (form feed, tab, newline, backspace, return); \sqrt isn't
  const raw = String.raw`{"steps":["$\frac{1}{2} \times 2 \neq \beta$","$\sqrt{4} = 2$"],"answer":"$\rho = \frac{m}{V}$","box_text":"1"}`;
  const r = await exchange({ pageText: "Explain what the symbols in the density formula mean.", mode: "solve", subject: "English" }, () => [{ text: raw }]);
  assert.strictEqual(r.out.result, String.raw`ANSWER: $\rho = \frac{m}{V}$` + "\nTYPE: 1\n" + String.raw`STEP: $\frac{1}{2} \times 2 \neq \beta$` + "\n" + String.raw`STEP: $\sqrt{4} = 2$`);
  const ok = await exchange({ pageText: "Explain what the symbols in the density formula mean.", mode: "solve", subject: "English" },
    () => jsonText({ steps: ["$\\frac{1}{2}$"], answer: "$\\frac{1}{2}$", box_text: "Line one.\n\nLine two." }));
  assert.strictEqual(ok.out.result, "ANSWER: $\\frac{1}{2}$\nTYPE: Line one. Line two.\nSTEP: $\\frac{1}{2}$");
});

test("worker: a model that ignores the schema is still read as lines", async () => {
  const r = await exchange({ pageText: "Who wrote Hamlet? Explain briefly.", mode: "solve", subject: "English" }, () => [{ text: "**ANSWER:** Shakespeare\nTYPE: Shakespeare" }]);
  assert.strictEqual(r.out.result, "ANSWER: Shakespeare\nTYPE: Shakespeare");
  assert.strictEqual(r.out.format, "text");
});

test("worker: Gemini refusing the schema or the tool falls back to the old plain request", async () => {
  const refuse = () => new Response(JSON.stringify({ error: { code: 400, status: "INVALID_ARGUMENT", message: "unknown field" } }), { status: 400 });
  for (const body of [{ pageText: "Who wrote Hamlet? Explain briefly.", mode: "solve", subject: "English" }, { ...page, subject: "Math" }]) {
    const r = await exchange(body, n => n === 1 ? refuse() : [{ text: "ANSWER: ok\nTYPE: ok" }]);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.sent.length, 2);
    const second = r.sent[1];
    assert.strictEqual(second.tools, undefined);
    assert.strictEqual(second.generationConfig.responseSchema, undefined);
    assert.strictEqual(second.generationConfig.thinkingConfig.thinkingBudget, 1024);
    assert.strictEqual(r.out.result, "ANSWER: ok\nTYPE: ok");
  }
});

test("worker: a JSON reply cut off at MAX_TOKENS is an error, not a blank answer", async () => {
  const r = await exchange({ pageText: "Who wrote Hamlet? Explain briefly.", mode: "solve", subject: "English" },
    () => geminiReply([{ text: '{"steps":["Hamlet is' }], "MAX_TOKENS"));
  assert.strictEqual(r.status, 500);
  has(r.out.error, "MAX_TOKENS");
});

// ── thinking budget ────────────────────────────────────────
const PNG = "data:image/png;base64,iVBORw0KGgo=";
const budget = r => r.sent[0].generationConfig.thinkingConfig.thinkingBudget;
const cap = r => r.sent[0].generationConfig.maxOutputTokens;

test("worker: vocab stays light, multi-step math and figures get more thinking", async () => {
  const vocab = await exchange({ pageText: "Translate.\n\nFILL-IN BOXES (top to bottom):\nBOX 1 (nearby text: hola)", mode: "blanks", subject: "English" }, () => [{ text: "BOX 1: hello" }]);
  assert.strictEqual(budget(vocab), 1024);
  assert.strictEqual(cap(vocab), 16384, "same output cap as before for simple requests");
  const choice = await exchange({ pageText: "Which author wrote Hamlet?\n\nOPTIONS:\nA. Dickens\nB. Shakespeare", mode: "choice", subject: "English" }, () => [{ text: "CHOICE: B" }]);
  assert.strictEqual(budget(choice), 1024);
  assert.strictEqual(cap(choice), 8192);
  const simple = await exchange({ ...page, subject: "Math" });
  assert.strictEqual(budget(simple), 2048);
  const word = await exchange({ pageText: "You invest $500 at 4% compound interest, compounded monthly. What is the total after 3 years?", mode: "solve", subject: "Math" });
  assert.strictEqual(budget(word), 4096);
  const figure = await exchange({ pageText: "You invest $500 at 4% compound interest, compounded monthly. What is the total after 3 years?", mode: "solve", subject: "Math", images: [PNG] });
  assert.strictEqual(budget(figure), 8192);
  assert.ok(cap(figure) >= 8192 + 16384, `cap ${cap(figure)} leaves room for the answer after thinking`);
  const twoPics = await exchange({ pageText: "Describe how the two paintings differ in mood.", mode: "solve", subject: "English", images: [PNG, PNG] });
  assert.strictEqual(budget(twoPics), 2048);
});

// ── images ─────────────────────────────────────────────────
test("worker: each image follows its own label, numbered by its place in the request", async () => {
  const r = await exchange({
    pageText: "Use the figures to answer questions 1 and 2 about the paintings.", mode: "solve", subject: "English",
    images: [PNG, "not an image", PNG], imageNotes: ['Question 1: the "Mona Lisa"', "broken", "  Question 2:\n the   portrait "],
  });
  const parts = r.sent[0].contents[0].parts;
  assert.strictEqual(parts.length, 5, "prompt + (label, image) x2; the unreadable one is skipped");
  assert.strictEqual(parts[1].text, `[IMAGE 1 near: "Question 1: the 'Mona Lisa'"]`);
  assert.ok(parts[2].inlineData);
  assert.strictEqual(parts[3].text, `[IMAGE 3 near: "Question 2: the portrait"]`);
  assert.ok(parts[4].inlineData);
  has(r.prompt, "[IMAGE 1 near:");
  const plain = await exchange({ ...page, images: [PNG] });
  assert.strictEqual(plain.sent[0].contents[0].parts[1].text, "[IMAGE 1]", "old bookmarklets send no notes");
});

test("worker: image-only page (no text, a picture) is solved from the picture", async () => {
  const r = await exchange({ pageText: "", mode: "solve", images: [PNG] });
  assert.strictEqual(r.status, 200);
  has(r.prompt, "Solve the question shown in the attached image");
  const short = await exchange({ pageText: "Q3", mode: "solve", images: [PNG] });
  has(short.prompt, "Q3\nSolve the question shown");
  const none = await exchange({ pageText: "", mode: "solve" });
  assert.strictEqual(none.status, 400);
  const unreadable = await exchange({ pageText: "", mode: "solve", images: ["javascript:alert(1)"] });
  assert.strictEqual(unreadable.status, 400);
  assert.strictEqual(unreadable.sent.length, 0, "Gemini never called");
});

// ── bookmarklet pages (jsdom, fake worker) ─────────────────
const noErrors = p => assert.deepStrictEqual(p.errors(), []);

test("page: a data table reaches the model as a Markdown table", async () => {
  const p = await load(`
    <p>Use the table to find the rate of change.</p>
    <table><caption>Distance over time</caption>
      <thead><tr><th>Time (h)</th><th>Distance (mi)</th></tr></thead>
      <tbody><tr><td>1</td><td>60</td></tr><tr><td>2</td><td>60</td></tr><tr><td>3</td><td><input type="text" id="blank"></td></tr></tbody>
    </table>
    <p>Second table:</p>
    <table><tr><th>a|b</th><th colspan="2">Results</th></tr><tr><td rowspan="2">x</td><td>1</td><td>60</td></tr><tr><td>2</td><td>7</td></tr></table>`);
  await p.press("S");
  const t = p.last().pageText;
  has(t, "Table: Distance over time\n| Time (h) | Distance (mi) |\n| --- | --- |\n| 1 | 60 |\n| 2 | 60 |\n| 3 | ___ |");
  // repeated rows and the second separator survive the line dedupe; pipes in cells are escaped
  has(t, "| a\\|b | Results |  |\n| --- | --- | --- |\n| x | 1 | 60 |\n|  | 2 | 7 |");
  has(t, "rate of change", "Second table:");
  noErrors(p);
});

test("page: ARIA grids become Markdown too, layout tables stay plain text", async () => {
  const p = await load(`
    <p>How old is Ann in this list of students?</p>
    <div role="table" aria-label="Students"><div role="row"><span role="columnheader">Name</span><span role="columnheader">Age</span></div>
      <div role="row"><span role="cell">Ann</span><span role="cell">9</span></div></div>
    <table class="layout"><tr><td><p>Read the passage on the left and answer below.</p></td></tr></table>`);
  await p.press("S");
  const t = p.last().pageText;
  has(t, "Table: Students\n| Name | Age |\n| --- | --- |\n| Ann | 9 |");
  has(t, "Read the passage on the left");
  lacks(t, "| Read the passage");
  noErrors(p);
});

module.exports = tests;
