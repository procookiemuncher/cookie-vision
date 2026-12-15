// Worker access key: only enforced once ACCESS_KEY is set in Cloudflare, so deploying this can't lock anyone out
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { load, sleep } = require("./harness");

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
  const counter = await exchange({ pageText: "Question 3/10. Score: 8/10. Who wrote Hamlet? Name the author.", mode: "solve", subject: "Default" });
  assert.strictEqual(tools(counter.sent), "[]", "progress counters aren't fractions");
  const frac = await exchange({ pageText: "Simplify 6/8 and explain your answer.", mode: "solve", subject: "Default" });
  assert.ok(tools(frac.sent).includes("codeExecution"), "a real fraction still is");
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
  has(r.prompt, '"box_text"', "JSON", '"box_text" must fit it');
  lacks(r.prompt, "TYPE must fit");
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

// jsdom draws nothing and gives every element a 400x20 box; figures need a real size and a canvas that "works"
function bigBox(doc, ...ids) {
  ids.forEach((id, i) => {
    const el = doc.getElementById(id);
    const rect = { x: 50, y: 40 + i * 320, left: 50, top: 40 + i * 320, width: 400, height: 300, right: 450, bottom: 340 + i * 320 };
    el.getBoundingClientRect = () => rect;
    el.getClientRects = () => [rect];
  });
}
// tainted: like a browser drawing a cross-origin picture without CORS, reading it back throws
function fakeCanvas(win, { tainted = false } = {}) {
  win.HTMLCanvasElement.prototype.getContext = () => ({ fillRect() {}, drawImage() {}, fillStyle: "" });
  win.HTMLCanvasElement.prototype.toDataURL = () => {
    if (tainted) throw new win.DOMException("Tainted canvases may not be exported.", "SecurityError");
    return "data:image/png;base64,Q0FOVkFT";
  };
}

test("page: a page that's only a canvas is solved from the picture, not 'no text found'", async () => {
  const p = await load(`<div id="app"><canvas id="board" width="400" height="300"></canvas></div>`, {
    setup: (win, doc) => { fakeCanvas(win); bigBox(doc, "board"); },
  });
  await p.press("S");
  assert.strictEqual(p.calls.length, 1);
  assert.strictEqual(p.last().mode, "solve");
  has(p.last().pageText, "Solve the question shown in the attached image");
  assert.deepStrictEqual(p.last().images, ["data:image/png;base64,Q0FOVkFT"]);
  lacks(p.doc.getElementById("__ss_step__").textContent, "no text found");
  noErrors(p);
});

test("page: an image-only <img> page with a short label keeps the label", async () => {
  const p = await load(`<p>Item 3</p><img id="scan" src="data:image/png;base64,U0NBTg==">`, { setup: (win, doc) => bigBox(doc, "scan") });
  await p.press("S");
  assert.strictEqual(p.calls.length, 1);
  has(p.last().pageText, "Item 3\nSolve the question shown");
  assert.deepStrictEqual(p.last().images, ["data:image/png;base64,U0NBTg=="]);
  noErrors(p);
});

test("page: no text and no picture still says 'no text found' without calling the worker", async () => {
  const p = await load(`<p>Hi</p>`);
  await p.press("S");
  assert.strictEqual(p.calls.length, 0);
  has(p.doc.getElementById("__ss_step__").textContent, "no text found");
  noErrors(p);
});

test("page: logos, avatars, nav images and MathJax SVG are skipped; figures carry the text next to them", async () => {
  const p = await load(`
    <nav><img id="navpic" src="data:image/png;base64,TkFW" alt="Home"></nav>
    <img id="logo" class="site-logo" src="data:image/png;base64,TE9HTw==">
    <div class="q"><p>Question 1: Use the graph to find the slope of the line.</p>
      <figure><img id="fig" src="data:image/png;base64,RklH" alt="line graph"><figcaption>Figure 1: a line through (0,1) and (2,5)</figcaption></figure></div>
    <div class="q"><p>Question 2: What is the area of the shaded region?</p><img id="fig2" src="https://cdn.example/q2-shape.png"></div>
    <img id="me" class="user-avatar" src="data:image/png;base64,QVZB">
    <img id="iconfile" src="https://cdn.example/img/help-icon.png">
    <p>Question 3: Which company has the largest share?</p><img id="pie" src="https://cdn.example/charts/market-share.png">
    <p>Simplify <mjx-container class="MathJax"><svg id="mj" viewBox="0 0 10 10"><title>x squared</title></svg></mjx-container> fully.</p>`, {
    setup: (win, doc) => { fakeCanvas(win, { tainted: true }); bigBox(doc, "navpic", "logo", "fig", "fig2", "me", "iconfile", "pie", "mj"); },
  });
  await p.press("S");
  const body = p.last();
  assert.deepStrictEqual(body.images, ["data:image/png;base64,RklH", "https://cdn.example/q2-shape.png", "https://cdn.example/charts/market-share.png"]);
  assert.strictEqual(body.imageNotes.length, 3);
  has(body.imageNotes[2], "Question 3: Which company");
  has(body.imageNotes[0], "Figure 1: a line through (0,1) and (2,5)", "line graph", "Question 1: Use the graph");
  has(body.imageNotes[1], "Question 2: What is the area");
  noErrors(p);
});

test("page: snapshot pictures say which earlier part they came from", async () => {
  const p = await load(`<p>Part A: the graph below shows a car's speed over time.</p><img id="g" src="data:image/png;base64,R1JBUEg=">`, {
    setup: (win, doc) => bigBox(doc, "g"),
  });
  await p.press("P");
  await p.press("S");
  const body = p.last();
  assert.strictEqual(body.images.length, 2, "the snapshot's picture and the page's own");
  has(body.imageNotes[0], "EARLIER PART 1", "Part A");
  lacks(body.imageNotes[1], "EARLIER PART");
  noErrors(p);
});

// ── answer box hints ───────────────────────────────────────
test("page: worksheet boxes carry their placeholder, step, maxlength, pattern, units and rounding rules", async () => {
  const p = await load(`
    <p>Round all answers to the nearest hundredth.</p>
    <div class="row"><label for="a">1) Speed of a car that goes 100 m in 9 s:</label><input id="a" type="number" step="0.01" placeholder="0.00"> m/s</div>
    <div class="row"><label for="b">2) Price after a 15% discount on $40:</label>$<input id="b" type="text" maxlength="6"></div>
    <div class="row"><label for="c">3) 3 out of 8, as a decimal:</label><input id="c" type="text" pattern="[0-9.]+" aria-describedby="h3"> %<span id="h3">Use two decimal places</span></div>
    <div class="row"><label for="d">4) Translate hola</label><input id="d" type="text" placeholder="Type your answer here"> in the box</div>`,
    { reply: () => "BOX 1: 11.11\nBOX 2: 34.00\nBOX 3: 37.50\nBOX 4: hello" });
  await p.press("S");
  const t = p.last().pageText;
  assert.strictEqual(p.last().mode, "blanks");
  has(t, "FORMAT RULES ON THIS PAGE: Round all answers to the nearest hundredth\nFILL-IN BOXES");
  has(t, 'BOX 1 (format: numbers only, 2 decimal places (step 0.01), placeholder "0.00", "m/s" printed after the box | nearby text:');
  has(t, 'BOX 2 (format: max 6 characters, "$" printed before the box | nearby text:');
  has(t, 'BOX 3 (format: must match the pattern [0-9.]+, "%" printed after the box, the page says: two decimal places; as a decimal | nearby text:');
  has(t, "BOX 4 (nearby text: 4) Translate hola");
  lacks(t, "Type your answer here", '"in" printed');
  p.doc.getElementById("a").focus();
  await p.press("T");
  assert.strictEqual(p.doc.getElementById("a").value, "11.11");
  noErrors(p);
});

test("page: a single answer box sends its format so TYPE fits it", async () => {
  const p = await load(`
    <p>A rectangle is 3.2 cm by 4.15 cm. Find its area. Round to the nearest tenth.</p>
    <label>Area: <input id="area" type="text" placeholder="e.g. 12.5"> cm²</label>`,
    { reply: () => "ANSWER: $13.3 \\text{ cm}^2$\nTYPE: 13.3\nSTEP: $3.2 \\times 4.15$" });
  await p.press("S");
  assert.strictEqual(p.last().mode, "solve");
  has(p.last().pageText, 'ANSWER BOX FORMAT: placeholder "e.g. 12.5", "cm²" printed after the box, the page says: Round to the nearest tenth');
  await p.press("T");
  assert.strictEqual(p.doc.getElementById("area").value, "13.3");
  noErrors(p);
});

test("page: a box with nothing special about it adds no format line", async () => {
  const p = await load(`<p>Explain in a paragraph why the seasons change on Earth.</p><textarea></textarea>`,
    { reply: () => "ANSWER: tilt\nTYPE: The axis is tilted." });
  await p.press("S");
  lacks(p.last().pageText, "ANSWER BOX FORMAT");
  noErrors(p);
});

// ── reply parsing in the bookmarklet ───────────────────────
test("page: bold, bulleted, numbered or fenced reply lines still parse (older worker)", async () => {
  const p = await load(`<p>What is 1/2 + 1/4? Show the work.</p><input id="x" type="text">`, {
    reply: () => "```\n**Answer:** $\\frac{3}{4}$\n**Type:** 3/4\n- Step 1: $\\frac{1}{2} + \\frac{1}{4}$\n* STEP 2: $= \\frac{3}{4}$\n```",
  });
  await p.press("S");
  await p.press("H");
  assert.strictEqual(p.doc.getElementById("__ss_counter__").textContent, "2/3", "answer + both steps");
  await p.press("T");
  assert.strictEqual(p.doc.getElementById("x").value, "3/4");
  noErrors(p);

  const c = await load(`
    <p>Which number is prime?</p>
    <label><input type="radio" name="q">4</label><label><input type="radio" name="q">7</label><label><input type="radio" name="q">9</label>`,
    { reply: () => "**Choice:** B\n- Step: 7 has no divisors" });
  await c.press("S");
  assert.deepStrictEqual(c.marked().map(el => el.textContent.trim()), ["7"]);
  noErrors(c);

  const b = await load(`
    <div class="row"><label for="q1">1) 3 + 4 =</label><input id="q1" type="text"></div>
    <div class="row"><label for="q2">2) 6 x 7 =</label><input id="q2" type="text"></div>`,
    { reply: () => "**Box 1:** 7\n**Box 2)** 42\nStep 2: $6 \\times 7 = 42$" });
  await b.press("S");
  b.doc.getElementById("q2").focus();
  await b.press("T");
  assert.strictEqual(b.doc.getElementById("q2").value, "42");
  noErrors(b);
});

// ── CSS diagrams ───────────────────────────────────────────
// an <img> that "loads" (or fails like a CSP block would) as soon as it gets a src; srcs are kept for checking
function fakeImages(win, { fail = false } = {}) {
  win.__imgSrcs = [];
  win.Image = class {
    set src(v) {
      this._src = v;
      win.__imgSrcs.push(v);
      setTimeout(() => (fail ? this.onerror?.(new win.Event("error")) : this.onload?.()), 0);
    }
    get src() { return this._src; }
  };
}

const NUMBER_LINE = `
  <p>Which point on the number line below shows 3/4?</p>
  <div id="line" style="position:relative;width:400px;height:80px;border-top:2px solid black">
    <span style="position:absolute;left:0">0</span><span style="position:absolute;left:25%">P</span>
    <div style="position:absolute;left:50%"><span>Q</span></div><span style="position:absolute;left:75%">R</span>
    <span style="position:absolute;left:100%">1</span>
  </div>`;

test("page: a number line built from positioned divs is sent as a picture", async () => {
  const p = await load(NUMBER_LINE, {
    setup: (win, doc) => { fakeCanvas(win); fakeImages(win); bigBox(doc, "line"); },
    reply: () => "ANSWER: R\nTYPE: R",
  });
  await p.press("S");
  assert.strictEqual(p.calls.length, 1);
  assert.deepStrictEqual(p.last().images, ["data:image/png;base64,Q0FOVkFT"]);
  has(p.last().imageNotes[0], "diagram drawn on the page", "Which point on the number line");
  const svg = decodeURIComponent(p.win.__imgSrcs[0]);
  has(svg, "<foreignObject", "position:absolute;left:75%", ">R<");
  noErrors(p);
});

test("page: a CSP that blocks the diagram picture just leaves it out", async () => {
  const p = await load(NUMBER_LINE, {
    setup: (win, doc) => { fakeCanvas(win); fakeImages(win, { fail: true }); bigBox(doc, "line"); },
    reply: () => "ANSWER: R\nTYPE: R",
  });
  await p.press("S");
  assert.strictEqual(p.calls.length, 1);
  assert.deepStrictEqual(p.last().images, []);
  has(p.last().pageText, "number line");
  noErrors(p);
});

test("page: ordinary positioned bits (a badge, a tooltip) aren't a diagram", async () => {
  const p = await load(`
    <div id="card" style="position:relative"><p>What is the capital of France? Answer in one word.</p>
      <span style="position:absolute;right:0">New</span><span style="position:absolute;top:0">5 pts</span></div>`, {
    setup: (win, doc) => { fakeCanvas(win); fakeImages(win); bigBox(doc, "card"); },
  });
  await p.press("S");
  assert.deepStrictEqual(p.last().images, []);
  assert.strictEqual(p.win.__imgSrcs.length, 0);
  noErrors(p);
});

test("page: a table's | --- | row doesn't make a history page look like math", async () => {
  const p = await load(`
    <p>Use the timeline to explain which event of the revolution came first and why it mattered to the war.</p>
    <table><tr><th>Year</th><th>Event</th><th>Where</th></tr><tr><td>1775</td><td>Lexington and Concord</td><td>Massachusetts</td></tr>
      <tr><td>1776</td><td>Declaration of Independence</td><td>Philadelphia</td></tr></table>`);
  await p.press("S");
  has(p.last().pageText, "| --- | --- | --- |");
  assert.strictEqual(p.last().subject, "History");
  noErrors(p);
});

// ── Spanish hold-to-type simulator ─────────────────────────
async function waitFor(fn, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (!fn() && Date.now() < deadline) await sleep(15);
  if (!fn()) throw new Error("timed out in waitFor");
}

function cycleRandom(win, values) {
  let i = 0;
  win.Math.random = () => values[i++ % values.length];
}

test("alt+t: hold-to-type ignores repeat keydown and pauses on keyup, Alt-release, and blur before finishing", async () => {
  const target = "¿Dónde está el niño hoy en la clase?";
  const p = await load(`<p>Translate into Spanish.</p><input id="ans" type="text">`, {
    reply: () => `ANSWER: ${target}\nTYPE: ${target}`,
    setup: (win) => cycleRandom(win, [0.5]), // steady ~130ms/char without random pauses/typos
  });
  await p.press("S");
  const box = p.doc.getElementById("ans");
  box.focus();

  // OS key-repeat alone must not start typing
  p.keyDown("T", { altKey: true, repeat: true });
  await sleep(160);
  assert.strictEqual(box.value, "");
  assert.strictEqual(p.isBusy(), false);

  let changes = 0;
  box.addEventListener("change", () => { changes++; });

  // Hold Alt+T, send repeat keydowns while held, release T after a few chars
  p.keyDown("T", { altKey: true });
  assert.strictEqual(p.isBusy(), true);
  p.keyDown("T", { altKey: true, repeat: true });
  await waitFor(() => box.value.length >= 3);
  p.keyUp("T", { altKey: true });
  await p.waitIdle();

  const lenAfterKeyUp = box.value.length;
  assert.ok(lenAfterKeyUp >= 3 && lenAfterKeyUp < target.length, `expected partial value, got ${JSON.stringify(box.value)}`);
  assert.ok(target.startsWith(box.value), `paused value ${JSON.stringify(box.value)} should be an exact prefix`);
  assert.strictEqual(changes, 1, "change fires on pause");

  // Release Alt pauses too
  p.keyDown("T", { altKey: true });
  await waitFor(() => box.value.length >= lenAfterKeyUp + 2);
  p.keyUp("Alt", { altKey: false });
  await p.waitIdle();
  const lenAfterAltUp = box.value.length;
  assert.ok(lenAfterAltUp >= lenAfterKeyUp + 2 && lenAfterAltUp < target.length);

  // Window blur pauses too
  p.keyDown("T", { altKey: true });
  await waitFor(() => box.value.length >= lenAfterAltUp + 2);
  p.win.dispatchEvent(new p.win.Event("blur"));
  await p.waitIdle();
  assert.ok(box.value.length >= lenAfterAltUp + 2 && box.value.length < target.length);
  noErrors(p);
});

test("alt+t: pauses only after finishing an in-flight typo correction", async () => {
  const target = "¿Cómo está el niño?";
  const p = await load(`<p>Translate this Spanish question completely.</p><input id="ans" type="text">`, {
    reply: () => `ANSWER: ${target}\nTYPE: ${target}`,
    // First few random draws trigger missing '¿' with 1-2 char overshoot on pos 0
    setup: (win) => cycleRandom(win, [0.02, 0.9, 0.4, 0.3]),
  });
  await p.press("S");
  const box = p.doc.getElementById("ans");
  box.focus();

  let sawMistake = false;
  box.addEventListener("input", () => {
    if (box.value.length > 0 && !target.startsWith(box.value)) {
      sawMistake = true;
      // Release Alt+T right in the middle of the typo!
      p.keyUp("T", { altKey: true });
    }
  });

  p.keyDown("T", { altKey: true });
  await p.waitIdle();
  assert.ok(sawMistake, "expected a mid-typing typo to occur");
  assert.ok(box.value.length >= 1 && box.value.length < target.length, `expected pause before completion, got ${JSON.stringify(box.value)}`);
  assert.ok(target.startsWith(box.value), `paused box ${JSON.stringify(box.value)} must not keep an uncorrected typo`);
  noErrors(p);
});

test("alt+t: resuming continues from paused index and syncs manual edits/deletions", async () => {
  const target = "El niño está feliz en casa.";
  const p = await load(`<p>Translate this sentence into Spanish.</p><input id="ans" type="text">`, {
    reply: () => `ANSWER: ${target}\nTYPE: ${target}`,
    setup: (win) => cycleRandom(win, [0.5]),
  });
  await p.press("S");
  const box = p.doc.getElementById("ans");
  box.focus();

  p.keyDown("T", { altKey: true });
  await waitFor(() => box.value.length >= 6);
  p.keyUp("T", { altKey: true });
  await p.waitIdle();
  const paused = box.value;
  assert.ok(paused.length >= 6 && paused.length < target.length);

  // Track every input value during resume: it must never reset to "" or restart from index 0
  const seenValues = [];
  box.addEventListener("input", () => seenValues.push(box.value));

  p.keyDown("T", { altKey: true });
  await p.waitIdle();
  p.keyUp("T", { altKey: true });

  assert.strictEqual(box.value, target);
  assert.ok(seenValues.length > 0);
  assert.ok(seenValues.every(v => v.startsWith(paused)), `resumed without restarting: ${JSON.stringify(seenValues)}`);

  // Now test manual deletion and manual wrong char while paused on a textarea
  const target2 = "¿Por qué cantas hoy?";
  const p2 = await load(`<p>Translate this second sentence into Spanish.</p><textarea id="ta"></textarea>`, {
    reply: () => `ANSWER: ${target2}\nTYPE: ${target2}`,
    setup: (win) => cycleRandom(win, [0.5]),
  });
  await p2.press("S");
  const ta = p2.doc.getElementById("ta");
  ta.focus();

  p2.keyDown("T", { altKey: true });
  await waitFor(() => ta.value.length >= 7);
  p2.keyUp("T", { altKey: true });
  await p2.waitIdle();

  // Delete 2 chars and add a wrong char 'x' while paused
  ta.value = ta.value.slice(0, -2) + "x";
  p2.keyDown("T", { altKey: true });
  await p2.waitIdle();
  p2.keyUp("T", { altKey: true });
  assert.strictEqual(ta.value, target2);
  noErrors(p);
  noErrors(p2);
});

test("alt+t: Spanish text in input, textarea, and contenteditable matches exact string even with typos/corrections", async () => {
  const spanish = "¡Qué día tan útil! ¿Cómo está el niño pingüino?";
  const randomPattern = [0.01, 0.22, 0.55, 0.04, 0.78, 0.02, 0.45, 0.88];

  // 1. <input>
  const pIn = await load(`<p>Write the complete sentence in Spanish.</p><input id="box" type="text">`, {
    reply: () => `ANSWER: ${spanish}\nTYPE: ${spanish}`,
    setup: (win) => cycleRandom(win, randomPattern),
  });
  await pIn.press("S");
  const inp = pIn.doc.getElementById("box");
  const inEvents = [];
  for (const type of ["keydown", "beforeinput", "input", "keyup", "change"]) {
    inp.addEventListener(type, e => inEvents.push({
      type, key: e.key, inputType: e.inputType, data: e.data,
      altKey: e.altKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey,
    }));
  }
  inp.focus();
  await pIn.press("T");
  assert.strictEqual(inp.value, spanish);
  assert.ok(inEvents.some(e => e.type === "input" && e.inputType === "deleteContentBackward"), "typos/backspaces ran on <input>");
  assert.ok(inEvents.some(e => e.type === "beforeinput" && e.inputType === "insertText"), "beforeinput fired on <input>");
  assert.ok(inEvents.some(e => e.type === "change"), "change fired on <input>");
  const keyEvs = inEvents.filter(e => e.type === "keydown" || e.type === "keyup");
  assert.ok(keyEvs.every(e => e.altKey === false && e.ctrlKey === false && e.metaKey === false), "modifiers cleared on synthetic key events");
  assert.ok(keyEvs.some(e => e.key === "Q" && e.shiftKey === true), "shiftKey true for uppercase");
  noErrors(pIn);

  // 2. <textarea>
  const pTa = await load(`<p>Write the complete sentence in Spanish.</p><textarea id="box"></textarea>`, {
    reply: () => `ANSWER: ${spanish}\nTYPE: ${spanish}`,
    setup: (win) => cycleRandom(win, randomPattern),
  });
  await pTa.press("S");
  const ta = pTa.doc.getElementById("box");
  let taDeletes = 0;
  ta.addEventListener("input", e => { if (e.inputType === "deleteContentBackward") taDeletes++; });
  ta.focus();
  await pTa.press("T");
  assert.strictEqual(ta.value, spanish);
  assert.ok(taDeletes > 0, "typos/backspaces ran on <textarea>");
  noErrors(pTa);

  // 3. contenteditable (both default fallback & execCommand path)
  const pCe = await load(`<p>Write the complete sentence in Spanish.</p><div id="ce" contenteditable="true"></div>`, {
    reply: () => `ANSWER: ${spanish}\nTYPE: ${spanish}`,
    setup: (win, doc) => {
      cycleRandom(win, randomPattern);
      const ce = doc.getElementById("ce");
      doc.__execCalls = [];
      doc.execCommand = (cmd, _ui, val) => {
        doc.__execCalls.push({ cmd, val });
        if (cmd === "insertText") { ce.textContent += val; return true; }
        if (cmd === "delete") { ce.textContent = Array.from(ce.textContent).slice(0, -1).join(""); return true; }
        if (cmd === "selectAll") return true;
        return false;
      };
    },
  });
  await pCe.press("S");
  const ce = pCe.doc.getElementById("ce");
  ce.focus();
  await pCe.press("T");
  assert.strictEqual(ce.textContent, spanish);
  assert.ok(pCe.doc.__execCalls.some(c => c.cmd === "insertText"), "execCommand insertText used");
  assert.ok(pCe.doc.__execCalls.some(c => c.cmd === "delete"), "execCommand delete used for corrections");
  noErrors(pCe);
});

test("alt+t: short/math answers skip typos and MathQuill receives paced char events", async () => {
  const p = await load(`<p>Solve this simple math problem: 2 + 2 =</p><input id="short" type="text">`, {
    reply: () => "ANSWER: 42\nTYPE: 42",
    setup: (win) => cycleRandom(win, [0.001]), // even extreme low random must not add typos on short/math
  });
  await p.press("S");
  const box = p.doc.getElementById("short");
  let backspaces = 0;
  box.addEventListener("input", e => { if (e.inputType === "deleteContentBackward") backspaces++; });
  box.focus();
  await p.press("T");
  assert.strictEqual(box.value, "42");
  assert.strictEqual(backspaces, 0);

  const mq = await load(`<p>Simplify the algebraic expression below:</p><span id="mq" class="mq-editable-field"><textarea id="mqta"></textarea></span>`, {
    reply: () => "ANSWER: x^2\nTYPE: x^2",
    setup: (win) => cycleRandom(win, [0.5]),
  });
  await mq.press("S");
  const mqta = mq.doc.getElementById("mqta");
  const evTypes = [];
  for (const t of ["keydown", "keypress", "input", "keyup"]) {
    mqta.addEventListener(t, () => evTypes.push(t));
  }
  mq.doc.getElementById("mq").focus();
  await mq.press("T");
  assert.strictEqual(mqta.value, "x^2");
  has(evTypes.join(","), "keydown,keypress,input,keyup");
  noErrors(p);
  noErrors(mq);
});

test("solveCurrentPage resets saved typing sessions on a new Alt+S solve", async () => {
  let answer = "Buenos días amigo";
  const p = await load(`<p>Translate the Spanish greeting below.</p><input id="ans" type="text">`, {
    reply: () => `ANSWER: ${answer}\nTYPE: ${answer}`,
    setup: (win) => cycleRandom(win, [0.5]),
  });
  await p.press("S");
  const box = p.doc.getElementById("ans");
  box.focus();

  p.keyDown("T", { altKey: true });
  await waitFor(() => box.value.length >= 6);
  p.keyUp("T", { altKey: true });
  await p.waitIdle();
  assert.ok(box.value.length >= 6 && box.value.length < answer.length);

  // Solve again (even with same text prefix): saved session must reset and restart cleanly from index 0
  answer = "Buenos tardes hoy";
  await p.press("S");
  let sawClear = false;
  box.addEventListener("input", () => { if (box.value === "") sawClear = true; });
  box.focus();
  await p.press("T");
  assert.ok(sawClear, "box should clear and restart from index 0 after a new Alt+S solve");
  assert.strictEqual(box.value, "Buenos tardes hoy");
  noErrors(p);
});

test("alt+t: <select> dropdowns still select immediately", async () => {
  const p = await load(`
    <p>Choose the Spanish word for apple.</p>
    <select id="sel"><option value="">Choose...</option><option>manzana</option><option>naranja</option></select>`, {
    reply: () => "BOX 1: manzana",
  });
  await p.press("S");
  const sel = p.doc.getElementById("sel");
  sel.focus();
  p.keyDown("T", { altKey: true });
  await sleep(15);
  assert.strictEqual(sel.value, "manzana");
  assert.strictEqual(p.isBusy(), false);
  p.keyUp("T", { altKey: true });
  noErrors(p);
});

test("alt+t: per-box sessions stay independent and contenteditable works with execCommand fallback", async () => {
  const p = await load(`
    <p>Answer both Spanish prompts in the boxes below.</p>
    <div class="row"><label for="b1">1) Morning:</label><input id="b1" type="text"></div>
    <div class="row"><label>2) Sentence:</label><div id="b2" contenteditable="true"></div></div>`, {
    reply: () => "BOX 1: Buenos días señor\nBOX 2: ¿Cómo está la niña?",
    setup: (win) => cycleRandom(win, [0.5]),
  });
  await p.press("S");
  const b1 = p.doc.getElementById("b1");
  const b2 = p.doc.getElementById("b2");

  // Start b1, pause partway
  b1.focus();
  p.keyDown("T", { altKey: true });
  await waitFor(() => b1.value.length >= 4);
  p.keyUp("T", { altKey: true });
  await p.waitIdle();
  const b1Paused = b1.value;
  assert.ok(b1Paused.length >= 4 && b1Paused.length < "Buenos días señor".length);

  // Fill b2 (contenteditable without execCommand support -> DOM fallback)
  b2.focus();
  await p.press("T");
  assert.strictEqual(b2.textContent, "¿Cómo está la niña?");

  // Resume b1 from its own saved session without overwriting b1Paused
  const b1Seen = [];
  b1.addEventListener("input", () => b1Seen.push(b1.value));
  b1.focus();
  await p.press("T");
  assert.strictEqual(b1.value, "Buenos días señor");
  assert.ok(b1Seen.every(v => v.startsWith(b1Paused)));
  noErrors(p);
});

test("alt+t: Spanish digraph speedups and punctuation pauses match timing profile", async () => {
  const target = "de la canción, mente.";
  const p = await load(`<p>Type the exact Spanish phrase into the answer box.</p><input id="ans" type="text">`, {
    reply: () => `ANSWER: ${target}\nTYPE: ${target}`,
    setup: (win) => cycleRandom(win, [0.5]),
  });
  await p.press("S");

  // Record typing setTimeout delays while running fast (1ms)
  const delays = [];
  const realSetTimeout = p.win.setTimeout;
  p.win.setTimeout = (fn, ms, ...args) => {
    delays.push(ms);
    return realSetTimeout(fn, 1, ...args);
  };

  const box = p.doc.getElementById("ans");
  box.focus();
  await p.press("T");
  assert.strictEqual(box.value, target);
  // First 19 transitions correspond to chars 0..19 of "de la canción, mente."
  // Index 1 ('e' in "de"), 4 ('a' in "la"), 10-12 ('i','ó','n' in "ción"), 16-19 ('e','n','t','e' in "mente") are fast (50-85ms)
  assert.ok(delays[1] >= 50 && delays[1] <= 85, `expected digraph 'de' speedup in 50..85ms, got ${delays[1]}`);
  assert.ok(delays[4] >= 50 && delays[4] <= 85, `expected digraph 'la' speedup in 50..85ms, got ${delays[4]}`);
  assert.ok(delays[10] >= 50 && delays[10] <= 85, `expected 'ción' speedup in 50..85ms, got ${delays[10]}`);
  // Index 14 (' ' right after ',') includes 200-420ms punctuation pause + base
  assert.ok(delays[14] >= 285 && delays[14] <= 600, `expected punctuation pause after ',' >= 285ms, got ${delays[14]}`);
  noErrors(p);
});

module.exports = tests;
