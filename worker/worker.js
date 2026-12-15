const MODEL = "gemini-3.8-flash";

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
  });

// compares every character so the key can't be guessed one letter at a time from response timing
function sameKey(given, expected) {
  if (typeof given !== "string" || given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

const MAX_ATTEMPTS = 3;
const MAX_RETRY_WAIT_MS = 5000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// how long Gemini asked us to wait, if it said
function askedWait(response, data) {
  const header = Number(response.headers.get("retry-after"));
  if (header > 0) return header * 1000;
  const info = data?.error?.details?.find?.((d) => d.retryDelay);
  return info ? parseFloat(info.retryDelay) * 1000 : 0;
}

// retries rate limits, overloads and dropped connections; anything else comes straight back
async function callGemini(url, init) {
  for (let attempt = 1; ; attempt++) {
    const backoff = 1000 * 2 ** (attempt - 1) + Math.random() * 250;
    let response, raw;
    try {
      response = await fetch(url, init);
      raw = await response.text();
    } catch (err) {
      if (attempt >= MAX_ATTEMPTS) throw err;
      await sleep(backoff);
      continue;
    }
    let data = null;
    try {
      data = JSON.parse(raw);
    } catch {}
    const transient = response.status === 408 || response.status === 429 || response.status >= 500;
    const wait = transient ? askedWait(response, data) : 0;
    // a long quota reset isn't worth hanging the widget for
    if (!transient || attempt >= MAX_ATTEMPTS || wait > MAX_RETRY_WAIT_MS) return { response, data, raw };
    await sleep(Math.max(wait, backoff));
  }
}

// data URL or http(s) URL -> Gemini inlineData part (null if unusable)
async function imagePart(src) {
  const m = /^data:(image\/[\w.+-]+);base64,(.+)$/.exec(src || "");
  if (m) return { inlineData: { mimeType: m[1], data: m[2] } };
  if (!/^https?:\/\//i.test(src || "")) return null;
  try {
    const res = await fetch(src);
    const mimeType = (res.headers.get("content-type") || "").split(";")[0];
    if (!res.ok || !mimeType.startsWith("image/")) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > MAX_IMAGE_BYTES) return null;
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return { inlineData: { mimeType, data: btoa(bin) } };
  } catch {
    return null;
  }
}

// ── Code execution ───────────────────────────────────────
// Python only for pages that compute something: operators between numbers, powers, LaTeX, math
// symbols, "x = 5". Bare digits don't count: question numbers, dates and "BOX 1" are on every page.
const MATH_TEXT = [
  /\d\s*[+*×÷^=<>≤≥]\s*[-−(]?\s*\d/,
  /\d\s+[-−]\s+\d/,
  /\d\s*[x×]\s*\d/,
  // a fraction, but not a date (1/2/2024) or a progress counter ("Question 3/10", "Score: 8/10")
  /(?<!\b(?:question|item|page|score|problem|part|slide|card|step|no\.?)\s*:?\s*#?\s*)(?<![\d/.#])\d+\s*\/\s*\d+(?![\d/])/i,
  /\b[a-zA-Z]\s*\^\s*[-(]?\w/,
  /(?<![\w.])[a-zA-Z]\s*=\s*[-−(]?\s*\d/,
  /\\(?:frac|sqrt|cdot|times|div|pi|int|sum|log|ln|sin|cos|tan|theta)(?![a-zA-Z])/,
  /[√π∫∑≤≥≠±×÷²³]/,
  /\b(?:sin|cos|tan|log|ln)\s*\(/i,
];
const looksMathy = text => MATH_TEXT.some(re => re.test(text));
const wantsCode = (subject, pageText) => subject === "Math" || subject === "Science" || looksMathy(pageText);

const CODE_NOTE = `PYTHON: you can run Python code. Use it to do or check every calculation (arithmetic, powers, roots, logs, trig, unit conversions, rounding) instead of working it out in your head. Then write the reply in the format below as plain text after the code: never print the reply from the code and never put it in a code block.`;

// ── Thinking budget ──────────────────────────────────────
// Lookups and vocab keep the old 1024. Math/science gets more, more again for multi-step problems,
// long worksheets of math boxes and figures to read.
const MULTI_STEP_RE = /\b(?:then|after|total|each|per|rate|ratio|percent|interest|compound|probability|average|mean|derivative|integral|system|simultaneous|convert|velocity|acceleration|molar|concentration|half-life)\b/i;

function thinkingBudget({ pageText, mathy, imageCount }) {
  let level = 0;
  if (mathy) {
    level++;
    const numbers = (pageText.match(/\d+(?:\.\d+)?/g) || []).length;
    if (numbers >= 6 || MULTI_STEP_RE.test(pageText)) level++;
    if ((pageText.match(/^BOX \d+/gm) || []).length >= 4) level++;
  }
  if (imageCount >= 2 || (imageCount && mathy)) level++;
  return [1024, 2048, 4096, 8192][Math.min(level, 3)];
}

// ── Reading the reply ────────────────────────────────────
// "**Answer:** 5", "- STEP: x", "Box 2) y" -> the plain "ANSWER: 5" lines the bookmarklet reads.
// A single question's steps carry no number ("Step 1:" -> "STEP:"); fill-in boxes keep theirs.
const MARKER_RE = /^\s*(?:[>•-]\s*|\*\s+)*(\*\*|__)?\s*(answer|type|step|choice|box)\s*(\d+)?\s*(?:\*\*|__)?\s*([:.)-])\s*(?:\*\*|__)?(.*)$/i;

function tidyLine(line, kind) {
  const m = MARKER_RE.exec(line);
  if (!m || (m[4] !== ":" && !m[3])) return line;
  const label = m[2].toUpperCase();
  const n = m[3] && (label === "BOX" || (label === "STEP" && kind === "blanks")) ? ` ${m[3]}` : "";
  const rest = (m[1] ? m[5].replace(/\s*(?:\*\*|__)\s*$/, "") : m[5]).trim();
  return `${label}${n}: ${rest}`;
}

const START_RE = { solve: /^ANSWER:/, choice: /^CHOICE:/, blanks: /^BOX 1:/ };

// Text parts only. With code execution the model may write a draft, run Python, then write the real
// reply: keep what comes after the last code run, or failing that, everything from the last ANSWER:/CHOICE:/BOX 1:.
function replyText(parts, kind) {
  const segments = [""];
  let ranCode = false;
  for (const p of parts) {
    if (p.executableCode || p.codeExecutionResult) { ranCode = true; segments.push(""); }
    else if (!p.thought && typeof p.text === "string") segments[segments.length - 1] += p.text;
  }
  const tidy = t => t.split("\n").filter(l => !/^\s*```/.test(l)).map(l => tidyLine(l, kind));
  if (!ranCode) return tidy(segments.join("")).join("\n");
  const after = tidy(segments[segments.length - 1]);
  const lines = after.some(l => START_RE[kind].test(l)) ? after : tidy(segments.filter(t => t.trim()).join("\n"));
  let at = -1;
  lines.forEach((l, i) => { if (START_RE[kind].test(l)) at = i; });
  return (at > 0 ? lines.slice(at) : lines).join("\n");
}

// ── Prompts ──────────────────────────────────────────────
// the bookmarklet guesses the subject from the page's words; anything else gets no extra rules
const SUBJECT_RULES = {
  Math: `MATH:
- Keep exact values (fractions, radicals, π) unless the question asks for a decimal or says to round
- Round only the final answer, to exactly the places asked, and keep trailing zeros (2.50 for the nearest hundredth)
- Give the answer in the form asked for: simplest form, mixed number, slope-intercept, interval notation, scientific notation, degrees or radians
- Watch signs, order of operations and the domain (no negative lengths or probabilities, no dividing by zero)`,
  Science: `SCIENCE:
- Convert units before plugging in (g to kg, cm to m, °C to K, mL to L) and carry the units through every step
- Give the final answer with its unit and with significant figures matching the least precise value given, unless the question says how to round
- Use standard constants (g = 9.8 m/s², R = 8.314 J/(mol·K), N_A = 6.022 × 10^23) unless the page gives its own values
- Sanity-check the size and sign of the result (a speed can't be negative, a percent yield can't pass 100)`,
  English: `ENGLISH:
- Base answers on the passage: point to specific evidence (a short quote or close paraphrase), not general knowledge
- Written responses: a clear claim, the evidence, then how the evidence supports the claim; match the length and point of view asked for
- Vocabulary and grammar: use the context clues and give the exact word form the sentence needs`,
  History: `HISTORY:
- Be precise with names, dates, places and causes, and stay in the period and region asked about
- Written responses: answer the prompt directly with a claim, specific evidence (people, events, documents, dates) and why it matters (cause and effect, change over time)
- Source questions: use what the source says plus its context (author, audience, purpose, date)`,
};

const PRECISION = `PRECISION:
- Never round or truncate any intermediate value, keep all decimal places until the final step
- For e^x: use at least 10 decimal places
- For (1 + r/n)^(nt): always compute using e^(nt x ln(1 + r/n)) for maximum precision
- Double-check all exponent calculations step by step
- When rounding the final answer, round to the closest value (up OR down, whichever is nearer)`;

const SELF_CHECK = {
  // field: what the typed answer is called in this reply format (TYPE line, or box_text in JSON)
  solve: field => `SELF-CHECK before you reply:
- Re-read the question: does the answer give exactly what it asks for (the right quantity, unit, form and number of parts)?
- Check the sign, the units and the rounding against the wording, and plug the answer back in when you can
- If ANSWER BOX FORMAT is listed, ${field} must fit it: a unit or $ printed next to the box means type the number only; use exactly the decimal places, length and pattern it gives`,
  blanks: `SELF-CHECK before you reply:
- For each box, re-read its own question: right quantity, unit, form, spelling and accents?
- Check signs, units and rounding against the wording and the page's instructions
- A box's format hints (numbers only, decimal places, a unit printed before or after it, placeholder, max characters, pattern, rounding rules) say exactly what fits: when a unit or $ is printed next to the box, type the number only; keep trailing zeros when decimal places are given`,
};

// LaTeX that has to live inside a JSON string
const JSON_LATEX = `- Inside the JSON strings write every LaTeX backslash twice: "$\\\\frac{3}{4}$", "$\\\\sqrt{2}$"`;

// what the reply looks like: the old ANSWER:/STEP: lines, or JSON fields when a response schema is on
const FORMATS = {
  solve: {
    text: () => `FORMAT:
- Start response directly with ANSWER: — no intro text or preamble ever
- If page text is pure unreadable gibberish with no recognizable words or math, respond with:
  "ANSWER: Could not read page clearly."
- Use LaTeX math notation for ALL equations, wrapped in $...$
- Write every fraction as \\frac{a}{b} (never a/b), roots as \\sqrt{x}, powers as x^{n}
- Format EVERY response EXACTLY like this (each on its own line, nothing else):

ANSWER: [final answer]
TYPE: [${TYPE_RULE}]
STEP: [formula in LaTeX]
STEP: [plug in numbers in LaTeX]
STEP: [simplify in LaTeX]
STEP: [simplify further in LaTeX]
STEP: [final calculation in LaTeX]
STEP: [rounded answer]

- Each STEP line shows ONE small change from the previous step
- No labels, no extra words, no blank lines — just ANSWER: and STEP: lines
- For written subjects: each STEP is one short sentence, no LaTeX needed
- Extract questions only, ignore all navigation, ads, and irrelevant page content`,
    json: () => `FORMAT: reply with JSON matching the response schema, worked steps first:
- "steps": the worked solution, each entry ONE small change from the previous one: formula, plug in numbers, simplify, simplify further, final calculation, rounded answer. LaTeX for every equation, wrapped in $...$. For written subjects each step is one short sentence, no LaTeX needed
- "answer": the final answer (LaTeX wrapped in $...$ for math)
- "box_text": ${TYPE_RULE}
- If page text is pure unreadable gibberish with no recognizable words or math, answer "Could not read page clearly." with no steps
- Write every fraction as \\frac{a}{b} (never a/b), roots as \\sqrt{x}, powers as x^{n}
${JSON_LATEX}
- Extract questions only, ignore all navigation, ads, and irrelevant page content`,
  },
  choice: {
    text: multi => `Reply with these lines and nothing else:
CHOICE: [${multi ? "comma-separated letters only, e.g. A, C" : "letter only"}]
STEP: [work / reason]
- For math, show the work as 2-6 STEP lines: each STEP is one equation in LaTeX wrapped in $...$ (fractions as \\frac{a}{b}), one small change from the previous step, ending at the chosen option's value
- For non-math questions, 1-3 STEP lines, each one short sentence`,
    json: multi => `Reply with JSON matching the response schema, your own work first:
- "steps": for math 2-6 entries, each one equation in LaTeX wrapped in $...$ (fractions as \\frac{a}{b}), one small change from the previous step, ending at the chosen option's value; for non-math questions 1-3 entries, each one short sentence
- "choice": ${multi ? "the correct letters, comma-separated, e.g. \"A, C\"" : "the letter only, e.g. \"B\""}
${JSON_LATEX}`,
  },
  blanks: {
    text: () => `Reply with one line per box first, then the worked steps, and nothing else:
BOX 1: [exactly what the student should type]
BOX 2: [exactly what the student should type]
STEP 1: [work for box 1]
STEP 1: [work for box 1]
STEP 2: [work for box 2]

- BOX lines: only the answer itself: no explanation, no LaTeX, no $ signs, no quotes
${BLANKS_RULES}
- Keep the same numbering as the list; if a box has no determinable answer write BOX n: NONE
- After ALL the BOX lines, give each math box 2-4 STEP n lines (n = its box number): each one equation in LaTeX wrapped in $...$ (fractions as \\frac{a}{b}), one small change from the previous step, ending at the answer
- For a box needing reasoning give 1-2 STEP n lines, each one short sentence; skip steps for vocabulary, spelling and translation boxes`,
    json: () => `Reply with JSON matching the response schema, worked steps first:
- "steps": each math box gets 2-4 entries {"box": n, "step": "..."} (n = its box number): each one equation in LaTeX wrapped in $...$ (fractions as \\frac{a}{b}), one small change from the previous step, ending at the answer. A box needing reasoning gets 1-2 short sentences; vocabulary, spelling and translation boxes get none
- "answers": one {"box": n, "answer": "..."} for EVERY box in the list, same numbering. The answer is only what the student should type: no explanation, no LaTeX, no $ signs, no quotes; "NONE" if a box has no determinable answer
${BLANKS_RULES}
${JSON_LATEX}`,
  },
};

const TYPE_RULE = "the literal plain text a student would type or paste into the answer box for this question — no LaTeX, no $ signs, no units unless the box asks for them. For short/math boxes give the exact value (e.g. x=5, 3/4, 2.47, mitochondria). For free-response, explanation, or short-essay questions, write the full clear plain-text response ready to paste. Write NONE only if the question cannot be answered in text (e.g. drawing a graph or plotting points)";

const IMAGES_NOTE = `Images of the charts/figures on the page are attached after the page text, each right after a label like [IMAGE 1 near: "..."] quoting the page text next to it: use that to tell which figure belongs to which question.`;

const BLANKS_RULES = `- For language questions answer in the target language with correct accents and spelling
- Multiple choice boxes: solve the question yourself first, then check each option against your result and give its letter(s)`;

function buildPrompt({ mode, multi, pageText, subject, hasImages, code, json }) {
  const rules = (SUBJECT_RULES[subject] ? `\n${SUBJECT_RULES[subject]}\n` : "") + (code ? `\n${CODE_NOTE}\n` : "");
  const format = FORMATS[mode][json ? "json" : "text"](multi);

  // multiple choice: the letter(s) first, then the worked steps for Alt+H
  if (mode === "choice") {
    return `You are an expert tutor. ${multi ? "Pick ALL correct options from OPTIONS for the select-all-that-apply question below." : "Pick the single correct option from OPTIONS for the question below."}${hasImages ? ` Attached images are part of the question. ${IMAGES_NOTE}` : ""}
${rules}
SOLVE FIRST, THEN MATCH:
- Work the question out on your own before looking at OPTIONS, so a distractor can't steer you
- Then check EVERY option against your own result. ${multi ? "Decide true or false for each option separately and select exactly the true ones." : "The option that matches is the answer; if none matches exactly, redo the work before settling on the closest."}
- Distractors are built from common mistakes: wrong sign, units not converted, rounding too early, the right value for a different quantity, an always/never claim with an exception

${format}

PAGE TEXT:
${pageText}`;
  }

  // several fill-in boxes on one page (e.g. a list of vocab/translation questions)
  if (mode === "blanks") {
    return `You are an expert tutor. The page below has several fill-in answer boxes, listed at the end under FILL-IN BOXES with the text nearest each one. Work out the correct answer for EACH box.${hasImages ? ` Attached images are part of the questions. ${IMAGES_NOTE}` : ""}
${rules}
${SELF_CHECK.blanks}

${format}

PAGE TEXT:
${pageText}`;
  }

  return `You are an expert tutor. Find and answer any questions in the page text below. If it has EARLIER PART sections, they are context from previous parts of the same problem; answer the CURRENT PART.
${hasImages ? `\n${IMAGES_NOTE} Read values, labels and shapes from them; they are part of the question.\n` : ""}${rules}
${PRECISION}

${SELF_CHECK.solve(json ? '"box_text"' : "TYPE")}

${format}

PAGE TEXT:
${pageText}`;
}

// ── Structured replies ───────────────────────────────────
const STR = { type: "STRING" };
const STEP_LIST = { type: "ARRAY", items: STR };
const numbered = field => ({
  type: "ARRAY",
  items: { type: "OBJECT", properties: { box: { type: "INTEGER" }, [field]: STR }, required: ["box", field], propertyOrdering: ["box", field] },
});
// the work comes first in every schema, so the answer is written after it instead of before
const SCHEMAS = {
  solve: { type: "OBJECT", properties: { steps: STEP_LIST, answer: STR, box_text: STR }, required: ["steps", "answer", "box_text"], propertyOrdering: ["steps", "answer", "box_text"] },
  choice: { type: "OBJECT", properties: { steps: STEP_LIST, choice: STR }, required: ["steps", "choice"], propertyOrdering: ["steps", "choice"] },
  blanks: { type: "OBJECT", properties: { steps: numbered("step"), answers: numbered("answer") }, required: ["steps", "answers"], propertyOrdering: ["steps", "answers"] },
};

// "\frac" written with one backslash parses as a form feed + "rac" (\t in \times, \b in \beta, \r in \rho,
// \n in \neq), and "\sqrt" doesn't parse at all. Both get their backslash back.
const LATEX_AFTER_NEWLINE = /\n(?=(?:eq|e|u|abla|ot|otin|eg|leq|geq|ewline|mid|i|subseteq|subset|cong|sim|parallel|exists|less|gtr)(?![a-zA-Z]))/g;

function unmangle(value, latex) {
  if (value == null || typeof value === "object") return "";
  const s = String(value).replace(/\f/g, "\\f").replace(/\x08/g, "\\b").replace(/\t(?=[a-zA-Z])/g, "\\t").replace(/\r(?=[a-zA-Z])/g, "\\r");
  return latex ? s.replace(LATEX_AFTER_NEWLINE, "\\n") : s;
}

function parseJsonReply(text) {
  const body = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  if (!body.startsWith("{")) return null;
  try { return JSON.parse(body); } catch {}
  // lone backslashes that aren't JSON escapes (\sqrt, \left) get doubled, real escapes are left alone
  try { return JSON.parse(body.replace(/\\(["\\/bfnrt]|u[0-9a-fA-F]{4})|\\/g, (m, esc) => esc ? m : "\\\\")); } catch {}
  return null;
}

const oneLine = s => s.replace(/\s*[\r\n]+\s*/g, " ").replace(/\t/g, " ").trim();

// JSON fields -> the ANSWER:/TYPE:/STEP:, CHOICE: or BOX n:/STEP n: lines every bookmarklet version reads
function jsonToLines(kind, o) {
  if (!o || typeof o !== "object") return "";
  const list = a => (Array.isArray(a) ? a : []);
  const step = (s, n = "") => {
    const t = oneLine(unmangle(s, true));
    return t ? [`STEP${n}: ${t}`] : [];
  };
  if (kind === "choice") {
    return [`CHOICE: ${oneLine(unmangle(o.choice))}`, ...list(o.steps).flatMap(s => step(s))].join("\n");
  }
  if (kind === "blanks") {
    const boxNo = x => (Number.isInteger(Number(x?.box)) && Number(x.box) > 0 ? Number(x.box) : 0);
    const answers = list(o.answers).filter(boxNo).sort((a, b) => boxNo(a) - boxNo(b))
      .map(a => `BOX ${boxNo(a)}: ${oneLine(unmangle(a.answer)) || "NONE"}`);
    return [...answers, ...list(o.steps).filter(boxNo).flatMap(s => step(s.step, ` ${boxNo(s)}`))].join("\n");
  }
  return [
    `ANSWER: ${oneLine(unmangle(o.answer, true))}`,
    `TYPE: ${oneLine(unmangle(o.box_text)) || "NONE"}`,
    ...list(o.steps).flatMap(s => step(s)),
  ].join("\n");
}

const joinText = parts => parts.filter(p => !p.thought && typeof p.text === "string").map(p => p.text).join("");

// "[IMAGE 2 near: "Figure 3: speed against time"]": the page text the bookmarklet found next to the picture
function imageLabel(i, note) {
  const near = typeof note === "string" ? note.replace(/\s+/g, " ").replace(/"/g, "'").trim().slice(0, 160) : "";
  return `[IMAGE ${i + 1}${near ? ` near: "${near}"` : ""}]`;
}

export default {
  async fetch(request, env) {

    // Allow bookmarklet to call this from any website
    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
        },
      });
    }

    // Alt+M in the bookmarklet asks for the model name
    if (request.method === "GET") return json({ model: MODEL });

    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405 });
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return new Response("Invalid JSON", { status: 400 });
    }

    // once ACCESS_KEY is set in Cloudflare, only bookmarklets carrying it (…/obs.js?k=KEY) can spend the Gemini quota
    if (env.ACCESS_KEY && !sameKey(body?.key, env.ACCESS_KEY)) {
      return json({ error: "missing or wrong access key (add &k=YOUR_KEY to the bookmarklet's obs.js URL)" }, 401);
    }

    const { images, mode, multi } = body;
    const imageList = (Array.isArray(images) ? images : []).slice(0, 8);
    let pageText = typeof body.pageText === "string" ? body.pageText : "";

    // a page that is only a picture (scanned worksheet, canvas) comes with images and next to no text
    if (pageText.length < 20 && !imageList.length) {
      return json({ error: "No page text provided" }, 400);
    }

    if (!env.GEMINI_API_KEY) {
      return json({ error: "GEMINI_API_KEY secret is not set in Cloudflare" }, 500);
    }

    // each image goes in right after its label, numbered by its place in the request, so a picture
    // that couldn't be fetched doesn't shift the numbers of the ones after it
    const notes = Array.isArray(body.imageNotes) ? body.imageNotes : [];
    const fetched = await Promise.all(imageList.map(imagePart));
    const imageCount = fetched.filter(Boolean).length;
    const imageParts = fetched.flatMap((part, i) => (part ? [{ text: imageLabel(i, notes[i]) }, part] : []));

    if (pageText.length < 20) {
      if (!imageCount) return json({ error: "No page text provided, and none of the images could be read" }, 400);
      pageText = `${pageText.trim() ? `${pageText.trim()}\n` : ""}Solve the question shown in the attached image(s).`;
    }

    const subject = SUBJECT_RULES[body.subject] ? body.subject : "Default";
    const kind = mode === "choice" || mode === "blanks" ? mode : "solve";
    const isChoice = kind === "choice";
    const hasImages = imageCount > 0;

    // Python checks the arithmetic, but only where there is arithmetic: it costs time on everything else.
    // Everything else gets a response schema, so the answer can't come back in some other layout.
    const mathy = wantsCode(subject, pageText);
    let plan = { code: mathy, json: !mathy, budget: thinkingBudget({ pageText, mathy, imageCount }) };

    const requestBody = p => ({
      contents: [{ parts: [{ text: buildPrompt({ mode: kind, multi, pageText, subject, hasImages, code: p.code, json: p.json }) }, ...imageParts] }],
      tools: p.code ? [{ codeExecution: {} }] : undefined,
      generationConfig: {
        temperature: 0,
        // thinking tokens and the Python code come out of this too, so a bigger budget gets a bigger cap
        maxOutputTokens: (isChoice ? 8192 : 16384) + (p.budget - 1024) + (p.code ? 4096 : 0),
        thinkingConfig: { thinkingBudget: p.budget },
        ...(p.json ? { responseMimeType: "application/json", responseSchema: SCHEMAS[kind] } : {}),
      },
    });
    const send = p => callGemini(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: JSON.stringify(requestBody(p)),
    });

    try {
      let { response, data, raw } = await send(plan);
      if (response.status === 400 && (plan.code || plan.json)) {
        // a model that turns down the tool or the schema still gets the plain request that always worked
        console.log("gemini refused", plan, data?.error?.message);
        plan = { code: false, json: false, budget: 1024 };
        ({ response, data, raw } = await send(plan));
      }

      if (!response.ok || !data) {
        const e = data?.error;
        const why = e?.message || raw.slice(0, 200) || "empty body";
        return json({ error: `Gemini ${response.status}${e?.status ? ` ${e.status}` : ""}: ${why}`, details: data }, 500);
      }

      const candidate = data.candidates?.[0];
      const finishReason = candidate?.finishReason;
      const parts = candidate?.content?.parts || [];
      // a reply that ignored the schema (or a cut-off one) is read as lines like before
      const structured = plan.json ? parseJsonReply(joinText(parts)) : null;
      let text = structured ? jsonToLines(kind, structured) : replyText(parts, kind);

      if (finishReason === "MAX_TOKENS" && !structured) {
        // keep whatever finished; the last line is probably cut in half
        text = text.slice(0, text.lastIndexOf("\n") + 1);
        if (!/^\s*(ANSWER:|CHOICE:|BOX\s*\d)/m.test(text)) {
          return json({ error: "Gemini response truncated (MAX_TOKENS)", finishReason, raw: data }, 500);
        }
      }

      if (!text) {
        const reason = data.promptFeedback?.blockReason || (finishReason !== "STOP" && finishReason);
        return json(
          { error: reason ? `Empty Gemini response (${reason})` : "Empty Gemini response", finishReason, raw: data },
          500
        );
      }

      return json({ result: text, model: MODEL, code: plan.code, format: structured ? "json" : "text" });

    } catch (err) {
      return json({ error: err.message }, 500);
    }
  },
};
