// node tests/run.js          -> checks v2/src.js
// node tests/run.js --built  -> checks the built v2/obs.js
// SS_DEBUG=1 shows the page's console output, a test name as an argument runs just that one
const assert = require("assert");
const { load, BUILT } = require("./harness");
const workerTests = require("./worker.test");

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const has = (s, ...parts) => parts.forEach(p => assert.ok(s.includes(p), `expected to find ${JSON.stringify(p)} in:\n${s}`));
const lacks = (s, ...parts) => parts.forEach(p => assert.ok(!s.includes(p), `did not expect ${JSON.stringify(p)} in:\n${s}`));
const noErrors = page => assert.deepStrictEqual(page.errors(), []);
const text = el => el?.textContent.trim().replace(/\s+/g, " ");

// ── 1. fill-in worksheet ───────────────────────────────────
test("worksheet of label + input rows is solved as blanks, not multiple choice", async () => {
  const p = await load(`
    <h2>Worksheet</h2>
    <div class="sheet">
      <div class="row"><label for="q1">1) 3 + 4 =</label><input id="q1" type="text"></div>
      <div class="row"><label for="q2">2) 6 x 7 =</label><input id="q2" type="text"></div>
      <div class="row"><label for="q3">3) 9 - 5 =</label><input id="q3" type="text"></div>
    </div>`, { reply: () => "BOX 1: 7\nBOX 2: 42\nBOX 3: 4" });
  await p.press("S");
  assert.strictEqual(p.calls.length, 1);
  assert.strictEqual(p.last().mode, "blanks");
  has(p.last().pageText, "BOX 3", "6 x 7");
  lacks(p.last().pageText, "OPTIONS", "multiple choice");
  assert.deepStrictEqual(p.marked(), []);
  p.doc.getElementById("q2").focus();
  await p.press("T");
  assert.strictEqual(p.doc.getElementById("q2").value, "42");
  noErrors(p);
});

// ── 2. essay with page furniture around it ─────────────────
test("essay box with links, a settings dropdown and Back/Next gets the full solve", async () => {
  const p = await load(`
    <ul class="links"><li><a href="/home">Home</a></li><li><a href="/grades">Grades</a></li><li><a href="/help">Help</a></li></ul>
    <div class="settings"><label>Font size <select><option>Small</option><option>Large</option></select></label></div>
    <div class="q"><p>Explain in a paragraph why the seasons change on Earth.</p><textarea></textarea></div>
    <div class="controls"><button>Back</button><button>Next</button></div>`,
    { reply: () => "ANSWER: tilt\nTYPE: Earth's axis is tilted.\nSTEP: one\nSTEP: two" });
  await p.press("S");
  assert.strictEqual(p.calls.length, 1);
  assert.strictEqual(p.last().mode, "solve");
  has(p.last().pageText, "seasons change");
  assert.deepStrictEqual(p.marked(), []);
  await p.press("T");
  assert.strictEqual(p.doc.querySelector("textarea").value, "Earth's axis is tilted.");
  noErrors(p);
});

test("essay box next to a toolbar-ish row of buttons still gets the full solve", async () => {
  const p = await load(`
    <div class="q"><p>Describe the water cycle in your own words.</p>
      <div class="tools"><button>Bold</button><button>Italic</button><button>Underline</button></div>
      <textarea></textarea></div>`, { reply: () => "ANSWER: cycle\nTYPE: Water evaporates...\nSTEP: one" });
  await p.press("S");
  assert.strictEqual(p.calls.length, 1);
  assert.strictEqual(p.last().mode, "solve");
  assert.deepStrictEqual(p.marked(), []);
  noErrors(p);
});

// ── 3. custom div dropdown ─────────────────────────────────
test("role=combobox dropdown: Alt+T picks the option instead of throwing", async () => {
  const p = await load(`
    <p>What is the capital of France?</p>
    <div class="dd"><div id="cb" role="combobox" tabindex="0" aria-controls="lb" aria-expanded="false">Select an answer</div>
    <ul id="lb" role="listbox" style="display:none"><li role="option">London</li><li role="option">Paris</li><li role="option">Rome</li></ul></div>`, {
    reply: () => "ANSWER: Paris\nTYPE: Paris\nSTEP: x",
    setup: (win, doc) => {
      const cb = doc.getElementById("cb"), lb = doc.getElementById("lb");
      cb.addEventListener("click", () => { lb.style.display = "block"; cb.setAttribute("aria-expanded", "true"); });
      lb.querySelectorAll("li").forEach(li => li.addEventListener("click", () => { cb.textContent = li.textContent; lb.style.display = "none"; }));
    },
  });
  await p.press("S");
  assert.strictEqual(p.last().mode, "solve");
  await p.press("T");
  noErrors(p);
  const cbText = text(p.doc.getElementById("cb"));
  assert.ok(cbText === "Paris" || p.clipboard.includes("Paris"), `combobox shows ${cbText}, clipboard ${p.clipboard}`);
});

// ── 4. dropdowns with a blank first option / placeholder ───
test("dropdown with a blank first option gets the real answer, not the blank", async () => {
  const p = await load(`
    <p>Fill in the blanks.</p>
    <div>The capital of Italy is <select id="s1"><option value=""></option><option>Paris</option><option>Rome</option></select>.</div>
    <div>The capital of France is <select id="s2"><option value=""></option><option>Paris</option><option>Rome</option></select>.</div>`,
    { reply: () => "BOX 1: Rome.\nBOX 2: Paris (the capital)" });
  await p.press("S");
  assert.strictEqual(p.last().mode, "blanks");
  has(p.last().pageText, "Rome", "Paris");
  p.doc.getElementById("s1").focus();
  await p.press("T");
  assert.strictEqual(p.doc.getElementById("s1").value, "Rome");
  p.doc.getElementById("s2").focus();
  await p.press("T");
  assert.strictEqual(p.doc.getElementById("s2").value, "Paris");
  noErrors(p);
});

test("dropdown with a 'Choose' placeholder can be filled, and 4 doesn't pick 14", async () => {
  const p = await load(`
    <p>Answer both.</p>
    <div>2 + 2 = <select id="a"><option>Choose...</option><option>14</option><option>4</option></select></div>
    <div>5 + 5 = <select id="b"><option>Choose...</option><option>10</option><option>100</option></select></div>`,
    { reply: () => "BOX 1: 4\nBOX 2: 10" });
  await p.press("S");
  p.doc.getElementById("a").focus();
  await p.press("T");
  assert.strictEqual(p.doc.getElementById("a").value, "4");
  p.doc.getElementById("b").focus();
  await p.press("T");
  assert.strictEqual(p.doc.getElementById("b").value, "10");
  noErrors(p);
});

// ── 5. Back/Next vs real options ───────────────────────────
test("A/B/C options win over Back/Next buttons", async () => {
  const p = await load(`
    <div class="question"><p>Which number is prime?</p>
      <div class="choices"><div>A. 4</div><div>B. 7</div><div>C. 9</div></div></div>
    <div class="controls"><button>Back</button><button>Next</button></div>`,
    { reply: () => "CHOICE: B\nSTEP: 7 has no divisors" });
  await p.press("S");
  assert.strictEqual(p.calls.length, 1);
  assert.strictEqual(p.last().mode, "choice");
  has(p.last().pageText, "7");
  lacks(p.last().pageText.split("OPTIONS")[1] || "", "Next", "Back");
  assert.deepStrictEqual(p.marked().map(text), ["B. 7"]);
  noErrors(p);
});

test("buttons wrapped in .option containers are detected", async () => {
  const p = await load(`
    <p>Pick the largest planet.</p>
    <div class="options">
      <div class="option"><button>Mars</button></div>
      <div class="option"><button>Jupiter</button></div>
      <div class="option"><button>Venus</button></div>
    </div>`, { reply: () => "CHOICE: B\nSTEP: biggest" });
  await p.press("S");
  assert.strictEqual(p.last().mode, "choice");
  has(p.last().pageText, "Mars", "Jupiter", "Venus");
  assert.deepStrictEqual(p.marked().map(text), ["Jupiter"]);
  noErrors(p);
});

test("<, >, = buttons and 'Close' as an answer are kept as options", async () => {
  const p = await load(`
    <p>Compare 3/4 ___ 2/3</p>
    <div class="answers"><button>&lt;</button><button>&gt;</button><button>=</button></div>`, { reply: () => "CHOICE: B\nSTEP: 0.75 > 0.67" });
  await p.press("S");
  has(p.last().pageText, "A. <", "B. >", "C. =");
  assert.deepStrictEqual(p.marked().map(text), [">"]);
  const q = await load(`
    <p>Which word is the opposite of open?</p>
    <div class="answers"><button>Close</button><button>Window</button><button>Door</button><button>Wide</button></div>`, { reply: () => "CHOICE: A\nSTEP: x" });
  await q.press("S");
  has(q.last().pageText, "A. Close", "D. Wide");
  noErrors(p); noErrors(q);
});

// ── 6. navbar on <body> ────────────────────────────────────
test("a 'navbar' class on <body> doesn't hide the whole page", async () => {
  const p = await load(`<main><p>What is 12 times 12? Show your work.</p></main>`, { bodyAttrs: 'class="has-navbar"' });
  await p.press("S");
  assert.strictEqual(p.calls.length, 1);
  has(p.last().pageText, "12 times 12");
  noErrors(p);
});

// ── 7. math inside a sentence ──────────────────────────────
test("math inside a sentence keeps the words around it", async () => {
  const p = await load(`
    <p>Solve <span class="katex"><span class="katex-mathml"><math><semantics><mrow><msup><mi>x</mi><mn>2</mn></msup><mo>=</mo><mn>49</mn></mrow><annotation encoding="application/x-tex">x^2 = 49</annotation></semantics></math></span><span class="katex-html" aria-hidden="true">x2=49</span></span> for the positive value of x.</p>`);
  await p.press("S");
  assert.strictEqual(p.calls.length, 1);
  has(p.last().pageText, "Solve", "x^2 = 49", "positive value of x");
  lacks(p.last().pageText, "x2=49");
  noErrors(p);
});

test("MathJax assistive MathML inside a sentence keeps the words too", async () => {
  const p = await load(`
    <p>Find <mjx-container class="MathJax"><mjx-math aria-hidden="true">y=3x</mjx-math><mjx-assistive-mml><math><mi>y</mi><mo>=</mo><mn>3</mn><mi>x</mi></math></mjx-assistive-mml></mjx-container> when x equals two.</p>`);
  await p.press("S");
  has(p.last().pageText, "Find", "y=3x", "when x equals two");
  noErrors(p);
});

// ── 8. text the walker used to skip ────────────────────────
test("display:contents wrappers, iframes and shadow DOM inside plain divs are read", async () => {
  const p = await load(`
    <div style="display:contents"><p>Part A: a train travels 60 miles per hour.</p></div>
    <div>Read the passage below. <iframe id="f"></iframe></div>
    <div>Use the table. <x-card id="card"></x-card></div>`, {
    setup: (win, doc) => {
      doc.getElementById("f").contentDocument.body.innerHTML = "<p>How far does the train go in 3 hours?</p>";
      doc.getElementById("card").attachShadow({ mode: "open" }).innerHTML = "<p>Table: hours 1, 2, 3</p>";
    },
  });
  await p.press("S");
  has(p.last().pageText, "60 miles per hour", "in 3 hours", "Table: hours 1, 2, 3", "Read the passage", "Use the table");
  noErrors(p);
});

// ── 9. multi-select ────────────────────────────────────────
test("select-all reply 'B (e.g. a prime)' marks one option", async () => {
  const p = await load(`
    <fieldset><legend>Select all prime numbers.</legend>
      <label><input type="checkbox" name="p" value="4">4</label>
      <label><input type="checkbox" name="p" value="7">7</label>
      <label><input type="checkbox" name="p" value="9">9</label>
      <label><input type="checkbox" name="p" value="15">15</label>
    </fieldset>`, { reply: () => "CHOICE: B (e.g. a prime)\nSTEP: 7 is prime" });
  await p.press("S");
  assert.strictEqual(p.last().mode, "choice");
  assert.strictEqual(p.last().multi, true);
  assert.deepStrictEqual(p.marked().map(text), ["7"]);
  noErrors(p);
});

test("several select-all questions: prose after the letters is ignored", async () => {
  const q = (n, opts) => `<fieldset><legend>Question ${n}: select all that apply.</legend>${opts.map(o => `<label><input type="checkbox" name="q${n}">${o}</label>`).join("")}</fieldset>`;
  const p = await load(q(1, ["4", "7", "9", "15"]) + q(2, ["red", "dog", "blue", "cat"]),
    { reply: () => "BOX 1: B (e.g. a prime)\nBOX 2: A, C - both are colors" });
  await p.press("S");
  assert.deepStrictEqual(p.marked().map(text), ["7", "red", "blue"]);
  noErrors(p);
});

// ── 10. hidden radios ──────────────────────────────────────
test("display:none radios directly inside a <form> are detected through their labels", async () => {
  const p = await load(`
    <form><p>What is 5 + 5?</p>
      <input type="radio" name="q" id="r1" style="display:none"><label for="r1">8</label>
      <input type="radio" name="q" id="r2" style="display:none"><label for="r2">10</label>
      <input type="radio" name="q" id="r3" style="display:none"><label for="r3">12</label>
    </form>`, { reply: () => "CHOICE: B\nSTEP: 5+5" });
  await p.press("S");
  assert.strictEqual(p.last().mode, "choice");
  has(p.last().pageText, "A. 8", "B. 10", "C. 12");
  assert.deepStrictEqual(p.marked().map(text), ["10"]);
  noErrors(p);
});

test("opacity:0 radios still work", async () => {
  const p = await load(`
    <p>Which is a mammal?</p>
    <label class="opt"><input type="radio" name="m" style="opacity:0;position:absolute">Shark</label>
    <label class="opt"><input type="radio" name="m" style="opacity:0;position:absolute">Whale</label>
    <label class="opt"><input type="radio" name="m" style="opacity:0;position:absolute">Trout</label>`,
    { reply: () => "CHOICE: B\nSTEP: mammal" });
  await p.press("S");
  assert.strictEqual(p.last().mode, "choice");
  assert.deepStrictEqual(p.marked().map(text), ["Whale"]);
  noErrors(p);
});

// ── 11. svg labels ─────────────────────────────────────────
test("SVG aria-label / title text is sent", async () => {
  const p = await load(`
    <div><p>Find the length of the hypotenuse.</p><svg aria-label="Right triangle with legs 6 and 8"><path d="M0 0L10 10"></path></svg></div>`);
  await p.press("S");
  has(p.last().pageText, "hypotenuse", "legs 6 and 8");
  noErrors(p);
});

// ── 12. a single dropdown ──────────────────────────────────
test("a single dropdown question sends its options and Alt+T fills it", async () => {
  const p = await load(`
    <p>Choose the capital of Spain.</p>
    <select id="s"><option>Choose...</option><option>Lisbon</option><option>Madrid</option><option>Seville</option></select>`,
    { reply: b => b.mode === "blanks" ? "BOX 1: Madrid" : "ANSWER: Madrid\nTYPE: Madrid\nSTEP: x" });
  await p.press("S");
  has(p.last().pageText, "Lisbon", "Madrid", "Seville");
  await p.press("T");
  assert.strictEqual(p.doc.getElementById("s").value, "Madrid");
  noErrors(p);
});

test("a lone 'Volume' dropdown in a math question still sends its options", async () => {
  const p = await load(`
    <p>A cube has sides of 3 cm.</p>
    <label>Volume of the cube: <select id="v" name="volume"><option value="">Select</option><option>9 cm³</option><option>27 cm³</option></select></label>`,
    { reply: b => b.mode === "blanks" ? "BOX 1: 27 cm³" : "ANSWER: 27\nTYPE: 27" });
  await p.press("S");
  has(p.last().pageText, "9 cm³", "27 cm³");
  await p.press("T");
  assert.strictEqual(p.doc.getElementById("v").value, "27 cm³");
  noErrors(p);
});

// ── 13. several A/B questions from plain divs ──────────────
test("several A/B questions laid out as flat divs are all solved", async () => {
  const p = await load(`
    <div class="quiz">
      <div>1. Which is a fruit?</div><div>A. Carrot</div><div>B. Apple</div>
      <div>2. Which is a color?</div><div>A. Blue</div><div>B. Chair</div>
    </div>`, { reply: () => "BOX 1: B\nBOX 2: A" });
  await p.press("S");
  assert.strictEqual(p.calls.length, 1);
  has(p.last().pageText, "BOX 2", "Carrot", "Blue");
  assert.deepStrictEqual(p.marked().map(text), ["B. Apple", "A. Blue"]);
  noErrors(p);
});

test("several A/B questions each in their own div are all solved", async () => {
  const p = await load(`
    <div class="q"><p>1. Which is a fruit?</p><div>A. Carrot</div><div>B. Apple</div></div>
    <div class="q"><p>2. Which is a color?</p><div>A. Blue</div><div>B. Chair</div></div>`,
    { reply: () => "BOX 1: B\nBOX 2: A" });
  await p.press("S");
  assert.deepStrictEqual(p.marked().map(text), ["B. Apple", "A. Blue"]);
  noErrors(p);
});

// ── 14. worker access key (client side) ────────────────────
test("the access key from the bookmarklet's script URL is sent to the worker", async () => {
  const p = await load(`<p>What is 12 times 12? Show your work.</p>`, {
    setup: (win, doc) => {
      const s = doc.createElement("script");
      s.src = "https://example.github.io/cookie-vision/v2/obs.js?t=1&k=s3cret";
      s.type = "text/plain";
      doc.body.appendChild(s);
    },
  });
  await p.press("S");
  assert.strictEqual(p.last().key, "s3cret");
  noErrors(p);
});

// ── math in the widget ─────────────────────────────────────
const stepHtml = p => p.doc.getElementById("__ss_step__").innerHTML;

test("answer and steps draw fractions as real stacked fractions (MathML), no CDN needed", async () => {
  const p = await load(`<p>What is 1/2 + 1/4? Show the work.</p>`, {
    reply: () => "ANSWER: $\\frac{3}{4}$\nTYPE: 3/4\nSTEP: $\\frac{1}{2} + \\frac{1}{4}$\nSTEP: $\\frac{2}{4} + \\frac{1}{4}$\nSTEP: x = 3/4\nSTEP: Divide 3/4 by 1 at 60 km/h on 1/2/2024",
  });
  await p.press("S");
  assert.strictEqual(p.doc.querySelector('script[src*="mathjax"]'), null, "mathjax shouldn't load when temml is bundled");
  has(stepHtml(p), "<math", "<mfrac>");
  lacks(stepHtml(p), "\\(", "3/4");
  await p.press("H"); // reveal steps
  has(stepHtml(p), "<mfrac>");
  await p.press("N"); await p.press("N");
  has(stepHtml(p), "<mfrac>"); // bare "x = 3/4" from the model
  await p.press("N");
  has(stepHtml(p), "<mfrac>", "km/h", "1/2/2024"); // number fraction in words drawn, units and dates left alone
  noErrors(p);
});

test("multiple choice keeps the model's worked steps for Alt+H", async () => {
  const p = await load(`
    <p>What is 1/2 + 1/4?</p>
    <label><input type="radio" name="f">1/6</label><label><input type="radio" name="f">3/4</label><label><input type="radio" name="f">2/6</label>`,
    { reply: () => "CHOICE: B\nSTEP: $\\frac{1}{2} = \\frac{2}{4}$\nSTEP: $\\frac{2}{4} + \\frac{1}{4} = \\frac{3}{4}$" });
  await p.press("S");
  await p.press("H");
  has(stepHtml(p), "<mfrac>");
  assert.strictEqual(p.doc.getElementById("__ss_counter__").textContent, "2/3");
  noErrors(p);
});

const counter = p => p.doc.getElementById("__ss_counter__").textContent;
const widgetShown = p => p.doc.getElementById("__ss_widget__").style.display !== "none" && p.doc.getElementById("__ss_widget__").style.opacity !== "0";

test("worksheet with several boxes: answers fill in, Alt+H jumps to the worked steps", async () => {
  const p = await load(`
    <div class="row"><label for="q1">1) 1/2 + 1/4 =</label><input id="q1" type="text"></div>
    <div class="row"><label for="q2">2) 2/3 x 3 =</label><input id="q2" type="text"></div>`,
    { reply: () => "BOX 1: 3/4\nBOX 2: 2\nSTEP 1: $\\frac{1}{2} + \\frac{1}{4} = \\frac{2}{4} + \\frac{1}{4}$\nSTEP 1: $= \\frac{3}{4}$\nSTEP 2: $\\frac{2}{3} \\times 3 = 2$" });
  await p.press("S");
  has(stepHtml(p), "1. 3/4"); // answers come up first, as before
  await p.press("H");
  has(stepHtml(p), "<mfrac>");
  assert.strictEqual(counter(p), "3/5");
  await p.press("N"); await p.press("N");
  has(stepHtml(p), "<mfrac>"); // question 2's step
  p.doc.getElementById("q1").focus();
  await p.press("T");
  assert.strictEqual(p.doc.getElementById("q1").value, "3/4"); // STEP lines don't leak into the boxes
  noErrors(p);
});

test("worksheet reply without steps behaves like before", async () => {
  const p = await load(`
    <div class="row"><label for="q1">1) hola</label><input id="q1" type="text"></div>
    <div class="row"><label for="q2">2) adios</label><input id="q2" type="text"></div>`,
    { reply: () => "BOX 1: hello\nBOX 2: goodbye" });
  await p.press("S");
  has(stepHtml(p), "1. hello");
  await p.press("H");
  assert.ok(widgetShown(p));
  assert.strictEqual(counter(p), "2/2");
  await p.press("H");
  assert.ok(!widgetShown(p));
  noErrors(p);
});

test("several multiple choice questions keep their worked steps", async () => {
  const p = await load(`
    <div class="q"><p>1. What is 1/2 + 1/4?</p>
      <label><input type="radio" name="a">1/6</label><label><input type="radio" name="a">3/4</label><label><input type="radio" name="a">2/6</label></div>
    <div class="q"><p>2. What is 2 + 2?</p>
      <label><input type="radio" name="b">3</label><label><input type="radio" name="b">4</label><label><input type="radio" name="b">5</label></div>`,
    { reply: () => "BOX 1: B\nBOX 2: B\nSTEP 1: $\\frac{1}{2} = \\frac{2}{4}$\nSTEP 2: $2 + 2 = 4$" });
  await p.press("S");
  assert.strictEqual(p.last().mode, "blanks");
  assert.strictEqual(p.marked().length, 2);
  await p.press("H");
  has(stepHtml(p), "<mfrac>");
  assert.strictEqual(counter(p), "2/3");
  noErrors(p);
});

test("mixed page (box + multiple choice) keeps its worked steps", async () => {
  const p = await load(`
    <div class="q"><label for="q1">1) 1/2 + 1/4 =</label><input id="q1" type="text"></div>
    <div class="q"><p>2. What is 2 + 2?</p>
      <label><input type="radio" name="b">3</label><label><input type="radio" name="b">4</label><label><input type="radio" name="b">5</label></div>`,
    { reply: () => "BOX 1: 3/4\nBOX 2: B\nSTEP 1: $\\frac{1}{2} + \\frac{1}{4} = \\frac{3}{4}$\nSTEP 2: $2 + 2 = 4$" });
  await p.press("S");
  has(stepHtml(p), "3/4", "B");
  await p.press("H");
  has(stepHtml(p), "<mfrac>");
  assert.strictEqual(counter(p), "2/3");
  noErrors(p);
});

test("LaTeX the renderer can't parse falls back to readable text", async () => {
  const p = await load(`<p>What is 12 times 12? Show your work.</p>`, { reply: () => "ANSWER: $\\frac{1}{$\nTYPE: x\nSTEP: x" });
  await p.press("S");
  assert.ok(stepHtml(p).length > 0);
  noErrors(p);
});

(async () => {
  const only = process.argv.slice(2).filter(a => !a.startsWith("--")).join(" ");
  const all = [...tests, ...workerTests];
  let failed = 0;
  console.log(`testing ${BUILT ? "v2/obs.js (built)" : "v2/src.js"}`);
  for (const t of all) {
    if (only && !t.name.includes(only)) continue;
    try {
      await t.fn();
      console.log(`  ok   ${t.name}`);
    } catch (e) {
      failed++;
      console.log(`  FAIL ${t.name}\n       ${String(e.message).split("\n").join("\n       ")}`);
    }
  }
  console.log(failed ? `\n${failed} failing` : "\nall passing");
  process.exit(failed ? 1 : 0);
})();
