// ============================================================
//  AI SOLVER FOR TUTORING.ORG
//  Paste into browser console OR save as a bookmarklet
//
//  CONTROLS:
//  Alt+P → Snapshot this page as context (repeat for multi-part questions)
//  Alt+S → Solve current page, plus any snapshots (multiple choice: dash next to the correct letter)
//  Alt+H → Reveal the steps (again → hide the widget)
//  Ctrl+N / Alt+N → Next step (once revealed)
//  Alt+B → Back a step
//  Alt+V → Toggle show/hide
//  Alt+T → Hold to type the answer into the nearest fill-in box (or copy if none)
//  Ctrl+T / Control+T / Alt+C → Copy the answer to clipboard (FRQ)
//  Paste an image on the page → Add screenshot as snapshot for Alt+S
// ============================================================

(function () {

  const WORKER_URL = "https://cookie-vision.thegoatcodercookie.workers.dev";
  const WIDGET_ID = "__ss_widget__";
  const AUTO_HIDE_MS = 15000;

  if (document.getElementById(WIDGET_ID)) return;

  // the worker's access key rides on the bookmarklet's script URL (…/obs.js?k=KEY), so it never lives in this repo
  const ACCESS_KEY = (() => {
    try {
      const srcs = [document.currentScript?.src, ...[...document.querySelectorAll('script[src*="obs.js"],script[src*="src.js"]')].map(s => s.src)];
      for (const src of srcs) {
        const k = src && new URL(src, location.href).searchParams.get("k");
        if (k) return k;
      }
    } catch (_) {}
    return "";
  })();

  // ── Math rendering ───────────────────────────────────────
  // Temml is bundled into obs.js by the build and turns LaTeX into MathML, which Chrome draws natively:
  // real stacked fractions, roots and exponents, nothing to download, so a site's CSP or its own old
  // MathJax can't break it. MathJax from the CDN is only the fallback when Temml isn't there (raw src.js).
  const TEMML = typeof temml !== "undefined" ? temml : window.temml;
  // only \( \) : mathHtml() rewrites everything to that, so a stray price like $5 is left alone
  let mathBlocked = () => {};
  const mathBlockedPromise = new Promise(r => { mathBlocked = r; });
  if (!TEMML && !window.MathJax) {
    window.MathJax = {
      tex: { inlineMath: [['\\(', '\\)']] },
      options: { skipHtmlTags: ['script','noscript','style','textarea','pre'] }
    };
    const mj = document.createElement("script");
    mj.src = "https://cdn.jsdelivr.net/npm/mathjax@3/es5/tex-chtml.js";
    mj.async = true;
    mj.onerror = () => { console.log("[ss] mathjax blocked, showing plain text math"); mathBlocked(); };
    document.head.appendChild(mj);
  }

  // ── Subject Detection ──────────────────────────────────────
  const subjectKeywords = {
    Math: [
      /solv/i, /equation/i, /calculat/i, /find\s*x/i, /derivative/i, /graph/i,
      /integra/i, /factor/i, /simplif/i, /polynomial/i, /quadratic/i, /slope/i,
      /intercept/i, /exponent/i, /logarithm/i, /fraction/i, /inequalit/i,
      /trigonometr/i, /sine|cosine|tangent/i, /algebra/i, /geometry/i,
      /[+\-*/=<>]{2,}/, /\d+\s*[+\-*/^]\s*\d+/, /\bx\s*[=+\-*/^]\s*\d/i
    ],
    English: [
      /\bessay/i, /\banalyz/i, /\btheme/i, /\bcharacter/i, /\bargument/i,
      /\bquote/i, /\bdiscuss/i, /\bliterar/i, /\bmetaphor/i, /\bsymbol/i,
      /\bnarrat/i, /\bauthor/i, /\bpoem/i, /\brheto/i, /\bthesis/i,
      /\btone/i, /\bperspective/i, /\bpassage/i, /\bcontext\s*clue/i,
      /\bvocabulary/i, /\bgrammar/i, /\bsentence/i, /\bparagraph/i
    ],
    History: [
      /\bwar\b/i, /\brevolution/i, /\bpresident/i, /\btreaty/i, /\bciviliz/i,
      /\bcoloni/i, /\bempire/i, /\bamendment/i, /\bconstitution/i, /\bindependence/i,
      /\bcivil\s*rights/i, /\bcold\s*war/i, /\bworld\s*war/i, /\b\d{4}\s*(ad|bc|ce|bce)/i,
      /\bhistor/i, /\bancient/i, /\bmedieval/i, /\bdemocra/i, /\bmonarch/i
    ],
    Science: [
      /\breaction/i, /\batom/i, /\bDNA\b/i, /\bphotosynthe/i, /\bforce\b/i,
      /\benergy/i, /\bcell\b/i, /\bmolecul/i, /\belement/i, /\bchemic/i,
      /\bphysic/i, /\bbiolog/i, /\becosystem/i, /\bgravit/i, /\bveloci/i,
      /\bgenetic/i, /\bevolution/i, /\borganism/i, /\bhypothes/i, /\bexperiment/i
    ]
  };

  function detectSubject(pageText) {
    // a Markdown table's "| --- | --- |" row isn't math
    pageText = pageText.replace(/^\|(?:\s*:?-+:?\s*\|)+\s*$/gm, "");
    const scores = { Math: 0, English: 0, History: 0, Science: 0 };
    for (const [subject, patterns] of Object.entries(subjectKeywords)) {
      for (const pat of patterns) {
        const matches = pageText.match(new RegExp(pat, 'gi'));
        if (matches) scores[subject] += matches.length;
      }
    }
    let best = "Default", bestScore = 0;
    for (const [subject, score] of Object.entries(scores)) {
      if (score > bestScore) { bestScore = score; best = subject; }
    }
    return bestScore >= 2 ? best : "Default";
  }

  // ── Prompts Config ─────────────────────────────────────────
  const promptsConfig = {
    Math: `You are a math tutor. Find and solve the question.
ANSWER: [final answer]
STEP: [formula]
STEP: [plug in numbers]
STEP: [simplify]
STEP: [final result]
Be precise. No fluff.`,
    English: `You are an English teacher. Answer the question.
ANSWER: [main thesis/answer]
STEP: [evidence or reasoning 1]
STEP: [evidence or reasoning 2]
STEP: [conclusion]
Be concise.`,
    History: `You are a history expert. Answer the question.
ANSWER: [fact/date/answer]
STEP: [historical context]
STEP: [why it matters]
STEP: [related events]
Be factual.`,
    Science: `You are a science tutor. Answer the question.
ANSWER: [concept/answer]
STEP: [explanation 1]
STEP: [explanation 2]
STEP: [real-world example]
Be clear.`,
    Default: `Answer the question clearly.
ANSWER: [answer]
STEP: [reasoning 1]
STEP: [reasoning 2]`
  };

  // ── Styles ───────────────────────────────────────────────
  const style = document.createElement("style");
  style.textContent = `
    #${WIDGET_ID} {
      position: fixed !important;
      bottom: 6px !important;
      right: 10px !important;
      z-index: 2147483647 !important;
      padding: 4px 8px 12px 8px !important;
      min-width: 0 !important;
      max-width: 280px !important;
      background: transparent !important;
      border: none !important;
      border-radius: 6px !important;
      box-shadow: none !important;
      backdrop-filter: none !important;
      pointer-events: none !important;
      user-select: none !important;
      display: flex !important;
      align-items: flex-end !important;
      justify-content: flex-end !important;
      box-sizing: border-box !important;
      transition: opacity 0.2s !important;
    }
    #__ss_step__ {
      text-align: right !important;
      line-height: 1.4 !important;
      font-size: 11px !important;
      font-family: Georgia, serif !important;
      color: rgba(0,0,0,1) !important;
    }
    #__ss_step__ math {
      font-size: 1.3em !important;
      color: rgba(0,0,0,1) !important;
      margin: 0 2px !important;
    }
    #__ss_step__ mjx-container {
      display: inline !important;
      margin: 0 2px !important;
      font-size: 95% !important;
    }
    #__ss_counter__ {
      position: absolute !important;
      bottom: 1px !important;
      right: 4px !important;
      font-family: monospace !important;
      font-size: 7px !important;
      letter-spacing: 0.06em !important;
      color: rgba(0,0,0,0.5) !important;
    }
    #__ss_mj__ mjx-container,
    #__ss_mj__ mjx-container * {
      color: rgba(0,0,0,1) !important;
      fill: rgba(0,0,0,1) !important;
    }
  `;
  document.head.appendChild(style);

  // ── MathJax color ─────────────────────────────────────────
  const mjStyle = document.createElement("style");
  mjStyle.id = "__ss_mj__";
  mjStyle.textContent = `
    #__ss_step__ mjx-container,
    #__ss_step__ mjx-container * {
      color: rgba(0,0,0,1) !important;
      fill: rgba(0,0,0,1) !important;
    }
  `;
  document.head.appendChild(mjStyle);

  // ── DOM ──────────────────────────────────────────────────
  const root = document.createElement("div");
  root.id = WIDGET_ID;
  root.style.cssText = "opacity:0;";
  root.innerHTML = `<div id="__ss_step__"></div><div id="__ss_counter__"></div>`;
  document.body.appendChild(root);

  // tiny dot in the bottom-right corner while a request is in flight
  const busyDot = document.createElement("div");
  busyDot.style.cssText = "position:fixed!important;right:8px!important;bottom:8px!important;width:6px!important;height:6px!important;border-radius:50%!important;background:rgba(0,0,0,0.45)!important;z-index:2147483647!important;pointer-events:none!important;display:none!important;";
  document.body.appendChild(busyDot);
  const setBusy = on => busyDot.style.setProperty("display", on ? "block" : "none", "important");

  const elStep    = document.getElementById("__ss_step__");
  const elCounter = document.getElementById("__ss_counter__");

  // ── State ─────────────────────────────────────────────────
  let steps = [], workStart = 0, currentStep = 0, stepsRevealed = false, visible = false, autoHideTimer = null;
  let typeAnswer = "";
  let lastAnswer = "";
  let boxAnswers = new Map(); // answer box element -> what to type (pages with several fill-in boxes)
  let typingSessions = new WeakMap(); // box element -> { text, index } for pause & resume
  let isHolding = false;
  let typingTask = null;
  let pendingRestart = false;
  let activeWake = null;
  const ownEvents = new WeakSet();

  // ── Visibility ────────────────────────────────────────────
  function show() {
    visible = true;
    root.style.setProperty("opacity", "1", "important");
    clearTimeout(autoHideTimer);
    autoHideTimer = setTimeout(hide, AUTO_HIDE_MS);
  }

  function hide() {
    visible = false;
    root.style.setProperty("opacity", "0", "important");
  }

  // the dash outlives the auto-hide; only the manual toggle or a new solve removes it
  function toggleVisible() {
    if (marks.length) { clearChoiceMarks(); hide(); return; }
    visible ? hide() : show();
  }

  function clearStepsAndHide() {
    pauseHold();
    typingSessions = new WeakMap();
    steps = []; workStart = 0; currentStep = 0; stepsRevealed = false; typeAnswer = ""; lastAnswer = ""; boxAnswers = new Map();
    elStep.innerHTML = "";
    elCounter.textContent = "";
    clearChoiceMarks();
    hide();
  }

  // ── Math text ─────────────────────────────────────────────
  // $$x$$, \[x\], \(x\), $x$ (but not "$5 and $10")
  const MATH_RE = /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|(?<!\\)\$(?!\s)((?:\\.|[^$\\])+?)(?<!\s)\$(?!\d)/g;
  const BARE_LATEX_RE = /\\[a-zA-Z]+|[\w)\]}]\^[\w{(\\-]|_\{/;

  function splitMath(text) {
    const parts = [];
    let last = 0;
    for (const m of text.matchAll(MATH_RE)) {
      if (m.index > last) parts.push({ math: false, s: text.slice(last, m.index) });
      parts.push({ math: true, s: m[1] ?? m[2] ?? m[3] ?? m[4] });
      last = m.index + m[0].length;
    }
    if (last < text.length) parts.push({ math: false, s: text.slice(last) });
    return parts;
  }

  const escapeHtml = t => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  // 3/4 -> \frac{3}{4} so it draws as a stacked fraction (numbers, single letters and (groups) only;
  // "km/h" or a date like 1/2/2024 is left alone)
  const FRAC_PART = String.raw`(?:\d+(?:\.\d+)?|[a-zA-Z]|\([^()]+\))`;
  const SLASH_FRAC_RE = new RegExp(String.raw`(?<![\w./)\\])(${FRAC_PART})\s*/\s*(${FRAC_PART})(?![\w./(])`, "g");
  const unwrap = t => /^\(.*\)$/.test(t) ? t.slice(1, -1) : t;
  const slashToFrac = tex => tex.replace(SLASH_FRAC_RE, (_, a, b) => `\\frac{${unwrap(a)}}{${unwrap(b)}}`);

  // "a=b=c" -> ["a", "=b", "=c"], only at the top level (not inside {}, (), [] or \left…\right)
  function splitAtEquals(tex) {
    const pieces = [];
    let depth = 0, start = 0;
    for (let i = 0; i < tex.length; i++) {
      const c = tex[i];
      if (c === "\\") {
        const cmd = tex.slice(i).match(/^\\([a-zA-Z]+|.)/)?.[1] || "";
        if (cmd === "left") depth++;
        else if (cmd === "right") depth--;
        i += cmd.length;
        continue;
      }
      if (c === "{" || c === "(" || c === "[") depth++;
      else if (c === "}" || c === ")" || c === "]") depth--;
      else if (c === "=" && depth === 0 && i > start) { pieces.push(tex.slice(start, i)); start = i; }
    }
    pieces.push(tex.slice(start));
    return pieces.filter(p => p.trim());
  }

  // one formula -> MathML (Temml) or \( \) for MathJax; plain text if the LaTeX won't parse
  function mathPart(tex) {
    if (!TEMML) return `\\(${escapeHtml(tex)}\\)`;
    try {
      // a long chain "a = b = c" is drawn as separate pieces so the widget can wrap it at each "="
      // (a browser never line-breaks inside one <math>); \displaystyle keeps fractions full size
      return splitAtEquals(slashToFrac(tex))
        .map((piece, i) => TEMML.renderToString(`\\displaystyle ${i ? "{}" : ""}${piece}`, { throwOnError: true, annotate: true }))
        .join("<wbr>");
    } catch (e) {
      console.log("[ss] temml couldn't parse", JSON.stringify(tex), e.message);
      return escapeHtml(plainAnswer(`$${tex}$`));
    }
  }

  // model text -> HTML that is safe to insert, with every formula rendered
  function mathHtml(text) {
    let parts = splitMath(text);
    if (!parts.some(p => p.math) && (BARE_LATEX_RE.test(text) || SLASH_FRAC_RE.test(text))) {
      SLASH_FRAC_RE.lastIndex = 0;
      // no delimiters at all: typeset it if it's pure math, otherwise just tidy it up (math mode eats spaces)
      const bare = text.replace(/(?<!\\)\$/g, "");
      const words = bare.replace(/\\text\{[^{}]*\}|\\[a-zA-Z]+/g, "");
      parts = /[a-zA-Z]{3,}/.test(words) ? [{ math: false, s: plainAnswer(bare) }] : [{ math: true, s: bare }];
    }
    return parts.map(p => p.math ? mathPart(p.s) : textHtml(p.s.replace(/\\\$/g, "$"))).join("");
  }

  // plain words can still hold a number fraction ("divide 3/4 by 2"): draw just that bit as a fraction
  const NUM_FRAC_RE = /(?<![\w./])(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)(?![\w./])/g;
  function textHtml(t) {
    if (!TEMML) return escapeHtml(t);
    let out = "", last = 0;
    for (const m of t.matchAll(NUM_FRAC_RE)) {
      out += escapeHtml(t.slice(last, m.index)) + mathPart(`\\frac{${m[1]}}{${m[2]}}`);
      last = m.index + m[0].length;
    }
    return out + escapeHtml(t.slice(last));
  }

  // ── Render step ───────────────────────────────────────────
  // resolves once MathJax can typeset, or once it clearly never will (CSP, MathJax v2 on the page)
  const mathJaxSettled = new Promise(resolve => {
    const started = Date.now();
    const check = () => {
      if (window.MathJax?.typesetPromise) resolve(window.MathJax.startup?.promise);
      else if (Date.now() - started > 5000) resolve();
      else setTimeout(check, 100);
    };
    check();
    mathBlockedPromise.then(resolve);
  });

  function showPlainMath() {
    const walker = document.createTreeWalker(elStep, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (node.nodeValue.includes("\\(")) node.nodeValue = plainAnswer(node.nodeValue);
    }
  }

  let typesetQueue = Promise.resolve(); // one typeset at a time, rapid Alt+N would overlap them

  async function renderStep() {
    if (!steps.length) return;
    window.MathJax?.typesetClear?.([elStep]);
    elStep.innerHTML = steps[currentStep] || "";
    elCounter.textContent = stepsRevealed ? `${currentStep + 1}/${steps.length}` : "";
    typesetQueue = typesetQueue.then(async () => {
      if (!elStep.textContent.includes("\\(")) return;
      await mathJaxSettled;
      if (window.MathJax?.typesetPromise) await window.MathJax.typesetPromise([elStep]);
      else showPlainMath();
    }).catch(e => { console.log("[ss] typeset failed", e); showPlainMath(); });
    await typesetQueue;
    clearTimeout(autoHideTimer);
    autoHideTimer = setTimeout(hide, AUTO_HIDE_MS);
  }

  function showError(e) {
    console.log("[ss] error", e);
    elStep.innerHTML = `<span style="color:rgba(0,0,0,0.4);font-size:11px;font-family:monospace">err: ${escapeHtml(String(e.message).slice(0, 160))}</span>`;
    elCounter.textContent = "";
    show();
  }

  // Alt+H: reveal the steps; press again to hide the whole widget (Alt+N steps forward from there)
  // multi-question pages show their answers straight away, so the first Alt+H jumps to the worked steps instead
  function toggleSteps() {
    if (!steps.length) return;
    const workShowing = !workStart || currentStep >= workStart;
    if (stepsRevealed && visible && workShowing) {
      hide();
      return;
    }
    stepsRevealed = true;
    currentStep = workStart || (steps.length > 1 ? 1 : 0);
    renderStep();
    show();
  }

  function nextStep() {
    if (!steps.length || !stepsRevealed) return;
    currentStep = (currentStep + 1) % steps.length;
    renderStep();
    if (!visible) show();
  }

  function prevStep() {
    if (!steps.length || !stepsRevealed) return;
    currentStep = (currentStep - 1 + steps.length) % steps.length;
    renderStep();
    if (!visible) show();
  }

  // ── Page scraper ──────────────────────────────────────────
  // Toolbars, menus and nav bars are noise; the question is never in them
  const CHROME_SELECTOR = 'nav,header,footer,aside,[role="toolbar"],[role="navigation"],[role="banner"],[role="menu"],[role="menubar"],[role="contentinfo"],[class*="toolbar" i],[class*="navbar" i]';

  // <body class="has-navbar"> is common; matching body/html would throw away the whole page
  function inChrome(el, extra = "") {
    const hit = el.closest?.(CHROME_SELECTOR + extra);
    return Boolean(hit) && hit.tagName !== "BODY" && hit.tagName !== "HTML";
  }

  const SKIP_TEXT_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "TEXTAREA", "SELECT"]);
  const BLOCK_TEXT_TAGS = new Set(["H1", "H2", "H3", "H4", "H5", "H6", "P", "LI", "TD", "TH", "LABEL", "PRE", "CODE", "BLOCKQUOTE", "DT", "DD", "CAPTION", "LEGEND", "BUTTON"]);

  // KaTeX / MathJax / bare MathML -> its TeX source (or the MathML text), so the words around it survive
  const MATH_NODES = ".katex, mjx-container, math";
  const tagOf = el => (el.tagName || "").toUpperCase();

  function mathToText(m) {
    const tex = m.querySelector?.('annotation[encoding="application/x-tex"]')?.textContent?.trim();
    if (tex) return tex;
    const mml = tagOf(m) === "MATH" ? m : m.querySelector?.("math");
    return ((mml || m).textContent || "").trim().replace(/\s+/g, " ");
  }

  function extractAccessibleText(el) {
    let raw;
    if (el.matches?.(MATH_NODES)) raw = mathToText(el);
    else if (el.querySelector?.(MATH_NODES)) {
      // swap each formula for its plain text inside a copy, keep the sentence
      const clone = el.cloneNode(true);
      clone.querySelectorAll(MATH_NODES).forEach(m => {
        if (clone.contains(m) && m.parentNode) m.replaceWith(clone.ownerDocument.createTextNode(` ${mathToText(m)} `));
      });
      clone.querySelectorAll('[aria-hidden="true"]').forEach(h => h.remove());
      raw = clone.textContent || "";
    } else raw = el.innerText || el.textContent || "";
    raw = raw.trim().replace(/\s+/g, " ");
    if (raw) return raw;
    const alt = el.getAttribute?.("aria-label") || el.querySelector?.("img[alt]")?.getAttribute("alt") || "";
    return alt.trim().replace(/\s+/g, " ");
  }

  const CONTAINER_TAGS = new Set(["DIV", "SECTION", "ARTICLE", "MAIN", "FORM", "FIELDSET", "UL", "OL", "TABLE", "TBODY", "THEAD", "TR"]);

  // children whose text the parent's innerText would miss or mangle
  const needsOwnWalk = c => {
    const t = tagOf(c);
    return t === "IFRAME" || t === "SVG" || t === "IMG" || t === "TABLE" || Boolean(c.shadowRoot) || t.includes("-") && !c.matches(MATH_NODES)
      || c.matches?.(TABLE_ROLES) || c.ownerDocument.defaultView?.getComputedStyle(c).display === "contents";
  };

  // ── Tables as Markdown ────────────────────────────────────
  // A data table read cell by cell loses which number sits under which heading; as a Markdown table the
  // rows and columns survive. Layout tables (nested tables, paragraphs in cells, one row or one column)
  // are read like any other block.
  const TABLE_ROLES = '[role="table"],[role="grid"],[role="treegrid"]';
  const FORM_CONTROLS = 'input,textarea,select,[contenteditable="true"],[contenteditable=""],[role="textbox"],math-field,.mq-editable-field';

  function tableRows(t) {
    const rows = tagOf(t) === "TABLE"
      ? [...t.rows].map(r => ({ el: r, cells: [...r.cells] }))
      // ARIA tables: rows and cells of this table only, not of one nested inside it
      : [...t.querySelectorAll('[role="row"]')].filter(r => r.closest(TABLE_ROLES) === t).map(r => ({
          el: r,
          cells: [...r.querySelectorAll('[role="cell"],[role="gridcell"],[role="columnheader"],[role="rowheader"]')].filter(c => c.closest('[role="row"]') === r),
        }));
    return rows.filter(r => r.cells.length && r.el.getClientRects().length);
  }

  function dataTableRows(t) {
    if (t.querySelector(`table,${TABLE_ROLES}`)) return null;
    const rows = tableRows(t);
    if (rows.length < 2 || Math.max(...rows.map(r => r.cells.length)) < 2) return null;
    if (rows.some(r => r.cells.some(c => cleanText(c).length > 400))) return null;
    return rows;
  }

  // what a form control in a cell looks like in the table: a blank, its value, a tick box or the dropdown's choices
  function controlMark(el) {
    const type = (el.getAttribute("type") || "").toLowerCase();
    if (type === "hidden") return "";
    if (type === "radio" || type === "checkbox") return el.checked ? "[x]" : "[ ]";
    if (/^(submit|button|reset)$/.test(type)) return el.value || "";
    if (tagOf(el) === "SELECT") return `[${selectOptionsText(el) || "dropdown"}]`;
    const v = (el.value ?? "").trim();
    return v ? `[${v}]` : "___";
  }

  function cellText(cell) {
    let t;
    if (!cell.querySelector(FORM_CONTROLS)) t = extractAccessibleText(cell);
    else {
      const clone = cell.cloneNode(true);
      const live = [...cell.querySelectorAll(FORM_CONTROLS)];
      [...clone.querySelectorAll(FORM_CONTROLS)].forEach((c, i) => {
        // a box nested in an editor that was already swapped out is gone from the clone
        if (clone.contains(c)) c.replaceWith(clone.ownerDocument.createTextNode(` ${controlMark(live[i])} `));
      });
      clone.querySelectorAll('[aria-hidden="true"],script,style').forEach(n => n.remove());
      t = (clone.textContent || "").trim().replace(/\s+/g, " ");
    }
    return t.replace(/\|/g, "\\|");
  }

  function tableToMarkdown(t, rows) {
    // a cell spanning columns or rows keeps its text in the first slot and leaves the others blank
    const grid = [];
    rows.forEach(({ cells }, r) => {
      grid[r] = grid[r] || [];
      let col = 0;
      for (const cell of cells) {
        while (grid[r][col] !== undefined) col++;
        const text = cellText(cell);
        const colSpan = Math.min(Math.max(1, +cell.colSpan || +cell.getAttribute("aria-colspan") || 1), 20);
        const rowSpan = Math.min(Math.max(1, +cell.rowSpan || +cell.getAttribute("aria-rowspan") || 1), rows.length - r);
        for (let dr = 0; dr < rowSpan; dr++) {
          grid[r + dr] = grid[r + dr] || [];
          for (let dc = 0; dc < colSpan; dc++) grid[r + dr][col + dc] = dr || dc ? "" : text;
        }
        col += colSpan;
      }
    });
    const width = Math.max(...grid.map(row => row.length));
    const line = row => `| ${Array.from({ length: width }, (_, i) => row[i] ?? "").join(" | ")} |`;
    const captionEl = tagOf(t) === "TABLE" ? t.caption : null;
    const caption = (captionEl ? cleanText(captionEl) : "") || (t.getAttribute("aria-label") || "").trim();
    return [
      ...(caption ? [`Table: ${caption}`] : []),
      line(grid[0]),
      `| ${Array(width).fill("---").join(" | ")} |`,
      ...grid.slice(1).map(line),
    ].join("\n");
  }

  function getPageText() {
    const sel = window.getSelection?.()?.toString().trim();
    if (sel && sel.length >= 20) return sel.slice(0, 8000);
    shownPass++;
    const collect = onlyShown => {
      const seen = new Set(), onscreen = [], offscreen = [];
      const pushText = (el, t) => {
        if (!t || t.length <= 2 || seen.has(t)) return;
        seen.add(t);
        // what the tutor can see goes first so a long page can't push the question out
        (viewportArea(el) > 0 ? onscreen : offscreen).push(t);
      };
      const walkChildren = (nodes, owner) => {
        for (const child of nodes) {
          if (child.nodeType === 3) {
            const dt = child.nodeValue.trim().replace(/\s+/g, " ");
            if (dt.length > 2) pushText(owner, dt);
          } else walk(child);
        }
      };
      const walk = node => {
        if (!node || root.contains(node)) return;
        if (node.nodeType === 1) {
          const tag = tagOf(node);
          if (SKIP_TEXT_TAGS.has(tag) || inChrome(node)) return;
          if (tag === "SVG") {
            const label = node.getAttribute("aria-label") || node.querySelector("title")?.textContent || "";
            if (label.trim() && (!onlyShown || isShown(node))) pushText(node, label.trim());
            return;
          }
          if (tag === "IMG") {
            const alt = (node.getAttribute("alt") || "").trim();
            if (alt && (!onlyShown || isShown(node))) pushText(node, alt);
            return;
          }
          if (tag === "IFRAME") {
            try { if (node.contentDocument?.body) walk(node.contentDocument.body); } catch (_) {}
            return;
          }
          if (!node.getClientRects?.().length) {
            // display:contents has no box of its own but its children still render
            if (node.ownerDocument.defaultView?.getComputedStyle(node).display === "contents") walkChildren(node.childNodes, node);
            return;
          }
          if (onlyShown && !isShown(node)) return;
          if (node.shadowRoot) {
            walkChildren(node.shadowRoot.childNodes, node);
            return;
          }
          if (tag === "TABLE" || node.matches?.(TABLE_ROLES)) {
            const rows = dataTableRows(node);
            if (rows) { pushText(node, tableToMarkdown(node, rows)); return; }
          }
          const kids = [...node.children];
          const mustDescend = kids.some(needsOwnWalk);
          const hasBlockChild = mustDescend || kids.some(c => BLOCK_TEXT_TAGS.has(tagOf(c)) || CONTAINER_TAGS.has(tagOf(c)));
          if (!mustDescend && (BLOCK_TEXT_TAGS.has(tag) || !hasBlockChild)) {
            pushText(node, extractAccessibleText(node));
            return;
          }
          walkChildren(node.childNodes, node);
        }
      };
      if (document.body) walk(document.body);
      return [...onscreen, ...offscreen];
    };
    // stacked questions: only what's actually on top. A page-wide invisible overlay would hide
    // everything, so if that leaves almost nothing, take the unfiltered text instead.
    let chunks = collect(true);
    if (chunks.join("").length < 40) chunks = collect(false);

    const lines = chunks.join("\n").split("\n");
    const seenLines = new Set();
    const cleaned = [];
    for (const line of lines) {
      const normalized = line.trim().toLowerCase();
      // table rows repeat on purpose (every table has a | --- | row, two rows can hold the same numbers)
      if (normalized.startsWith("|")) { cleaned.push(line.trim()); continue; }
      if (normalized && !seenLines.has(normalized)) {
        seenLines.add(normalized);
        cleaned.push(line.trim());
      }
    }

    return cleaned.join("\n").slice(0, 8000);
  }

  // ── Chart / image capture ─────────────────────────────────
  const MAX_TOTAL_IMAGES = 8, MAX_IMAGES = 4, MAX_SIDE = 1024, MIN_W = 80, MIN_H = 60;

  function drawToDataUrl(source, w, h) {
    const scale = Math.min(1, MAX_SIDE / Math.max(w, h));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(w * scale));
    c.height = Math.max(1, Math.round(h * scale));
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(source, 0, 0, c.width, c.height);
    return c.toDataURL("image/png");
  }

  // a CSP that blocks data: images fires onerror; a page that never answers at all gets a timeout
  const loadImage = src => new Promise((resolve, reject) => {
    const img = new Image();
    const timer = setTimeout(() => reject(new Error("image load timed out")), 3000);
    img.onload = () => { clearTimeout(timer); resolve(img); };
    img.onerror = e => { clearTimeout(timer); reject(e); };
    img.src = src;
  });

  async function elementToDataUrl(el) {
    const r = el.getBoundingClientRect();
    const w = Math.round(r.width), h = Math.round(r.height);
    if (el.tagName === "CANVAS") return drawToDataUrl(el, w, h);
    if (el.tagName === "IMG") {
      if (el.src.startsWith("data:")) return el.src;
      try { return drawToDataUrl(el, w, h); } catch (_) {}
      // cross-origin without CORS: the browser can't read it, so the worker fetches the URL itself
      const src = el.currentSrc || el.src;
      if (/^https?:/i.test(src)) return src;
      throw new Error("unreadable image " + src.slice(0, 30));
    }
    // SVG: serialize and rasterize
    const clone = el.cloneNode(true);
    clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    clone.setAttribute("width", w);
    clone.setAttribute("height", h);
    if (!clone.getAttribute("viewBox")) clone.setAttribute("viewBox", `0 0 ${w} ${h}`);
    const svgUrl = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(new XMLSerializer().serializeToString(clone));
    return drawToDataUrl(await loadImage(svgUrl), w, h);
  }

  // Logos, avatars, icons, banners and the site's own chrome are never the figure a question is about,
  // and formulas drawn as SVG by MathJax are already in the page text
  const IMAGE_NOISE_RE = /(?:^|[\s_\-/.])(?:logo|avatar|icon|emoji|sprite|badge|favicon|profile|spinner|loader|banner|advert|ads?|sponsor|social|share)(?=$|[\s_\-/.\d])/i;
  // a file name only gets the unambiguous words: "velocity-profile.png", "market-share.png" and
  // "social_studies_map.png" are figures
  const FILE_NOISE_RE = /(?:^|[\s_\-/.])(?:logo|avatar|icon|emoji|sprite|favicon|spinner|loader)(?=$|[\s_\-/.\d])/i;

  function isNoiseImage(el, w, h) {
    if (inChrome(el) || el.closest?.('button,[role="button"],mjx-container,.katex,.MathJax,math')) return true;
    if (Math.max(w / h, h / w) > 10) return true; // dividers, rules, scrollbars
    const file = tagOf(el) === "IMG" ? (el.currentSrc || el.src || "").replace(/^data:.*$/s, "").split(/[?#]/)[0].split("/").pop() : "";
    return IMAGE_NOISE_RE.test(`${el.getAttribute("class") || ""} ${el.id || ""}`) || FILE_NOISE_RE.test(file)
      || /^(?:logo|avatar|icon|profile picture)\b/i.test(el.getAttribute("alt") || "");
  }

  // The figures worth sending: biggest visible first, at most MAX_IMAGES, then in page order
  function imageCandidates() {
    const seenSrc = new Set();
    return deepQueryAll("canvas,svg,img")
      .filter(el => !root.contains(el) && !el.closest?.("svg svg"))
      .map(el => {
        const r = el.getBoundingClientRect();
        return { el, w: r.width, h: r.height, area: viewportArea(el) };
      })
      .filter(c => c.area > 0 && c.w >= MIN_W && c.h >= MIN_H && !isNoiseImage(c.el, c.w, c.h))
      .sort((a, b) => b.area - a.area)
      .filter(c => {
        // a thumbnail and its zoomed copy are the same picture
        const src = tagOf(c.el) === "IMG" && (c.el.currentSrc || c.el.src);
        if (!src) return true;
        if (seenSrc.has(src)) return false;
        seenSrc.add(src);
        return true;
      })
      .slice(0, MAX_IMAGES)
      .map(c => c.el)
      .sort(domOrderSort);
  }

  // The nearest text on one side of an element, climbing out of wrappers that hold nothing else
  function textBeside(el, side) {
    const step = side === "before" ? "previousSibling" : "nextSibling";
    for (let n = el, depth = 0; n && depth < 6 && tagOf(n) !== "BODY"; n = n.parentElement, depth++) {
      for (let s = n[step]; s; s = s[step]) {
        if (s.nodeType === 1 && (root.contains(s) || SKIP_TEXT_TAGS.has(tagOf(s)))) continue;
        const t = s.nodeType === 3 ? s.nodeValue.trim().replace(/\s+/g, " ") : s.nodeType === 1 ? cleanText(s) : "";
        if (t.length >= 3) return t;
      }
    }
    return "";
  }

  // What the model is told about a picture: [IMAGE 2 near: "Figure 3 | Question 2: use the graph..."]
  function imageNear(el) {
    const caption = el.closest?.("figure")?.querySelector("figcaption");
    const labelledBy = (el.getAttribute("aria-labelledby") || "").split(/\s+/).filter(Boolean)
      .map(id => el.ownerDocument.getElementById(id)).filter(Boolean).map(cleanText).join(" ");
    const own = [caption ? cleanText(caption) : "", labelledBy, el.getAttribute("aria-label"), el.getAttribute("alt"), el.getAttribute("title"),
      tagOf(el) === "SVG" ? el.querySelector("title")?.textContent : ""].map(t => (t || "").trim().replace(/\s+/g, " ")).filter(Boolean);
    const before = textBeside(el, "before");
    const around = before ? before.slice(-120) : textBeside(el, "after").slice(0, 120);
    return [...new Set([...own, around].filter(Boolean))].join(" | ").slice(0, 200);
  }

  // ── CSS diagrams ──────────────────────────────────────────
  // A number line, labelled shape or fraction bar built from positioned <div>s reads as "0 A B C 1" in the
  // page text, which says nothing about where anything sits. Spotted by its labels (several short texts,
  // absolutely positioned inside one positioned box) and drawn to a picture through SVG <foreignObject>.
  // Same-origin DOM only; a CSP that blocks data: images, or a browser that taints the canvas, just means
  // no picture.
  const DIAGRAM_MIN_LABELS = 4, DIAGRAM_MAX_NODES = 400, DIAGRAM_MAX_LEAVES = 2000;

  function findCssDiagram(skip = []) {
    const labelsIn = new Map();
    let checked = 0;
    for (const el of deepQueryAll("div,span,p,label,b,i,em,strong,sub,sup")) {
      if (el.children.length || root.contains(el)) continue;
      const t = (el.textContent || "").trim();
      if (!t || t.length > 12) continue;
      if (++checked > DIAGRAM_MAX_LEAVES) break;
      const win = el.ownerDocument.defaultView;
      // the label itself, or the tick/marker wrapping it, is what's positioned
      let abs = null;
      for (let n = el, i = 0; n && i < 3 && !abs; n = n.parentElement, i++) if (win.getComputedStyle(n).position === "absolute") abs = n;
      if (!abs) continue;
      let box = abs.parentElement;
      while (box && tagOf(box) !== "BODY" && win.getComputedStyle(box).position === "static") box = box.parentElement;
      if (!box || tagOf(box) === "BODY") continue;
      if (!labelsIn.has(box)) labelsIn.set(box, new Set());
      labelsIn.get(box).add(abs);
    }
    let best = null, bestCount = DIAGRAM_MIN_LABELS - 1;
    for (const [box, labels] of labelsIn) {
      if (labels.size <= bestCount || inChrome(box) || skip.some(s => box.contains(s) || s.contains(box))) continue;
      const r = box.getBoundingClientRect();
      if (r.width < MIN_W || r.height < MIN_H || r.width > 2000 || r.height > 2000 || !viewportArea(box)) continue;
      if (box.querySelectorAll("*").length > DIAGRAM_MAX_NODES) continue;
      best = box;
      bestCount = labels.size;
    }
    return best;
  }

  // computed styles copied inline, so the copy inside the SVG lays out like the page did
  const DIAGRAM_STYLES = ["display", "position", "left", "top", "right", "bottom", "width", "height", "box-sizing",
    "margin-top", "margin-right", "margin-bottom", "margin-left", "padding-top", "padding-right", "padding-bottom", "padding-left",
    "border-top", "border-right", "border-bottom", "border-left", "border-radius", "background-color", "background-image",
    "color", "font-family", "font-size", "font-weight", "font-style", "line-height", "text-align", "vertical-align",
    "white-space", "letter-spacing", "text-decoration", "transform", "transform-origin", "opacity", "z-index", "overflow",
    "flex-direction", "justify-content", "align-items", "gap", "grid-template-columns", "grid-template-rows"];

  async function rasterizeElement(el) {
    const r = el.getBoundingClientRect();
    const w = Math.round(r.width), h = Math.round(r.height);
    const win = el.ownerDocument.defaultView;
    const clone = el.cloneNode(true);
    const from = [el, ...el.querySelectorAll("*")], to = [clone, ...clone.querySelectorAll("*")];
    from.forEach((node, i) => {
      const cs = win.getComputedStyle(node);
      to[i].setAttribute("style", DIAGRAM_STYLES.map(p => `${p}:${cs.getPropertyValue(p)}`).filter(d => !/:$/.test(d)).join(";"));
    });
    clone.querySelectorAll("script,iframe,object,embed").forEach(n => n.remove());
    // the copy sits at the top-left corner of its own picture
    clone.style.position = "relative";
    clone.style.left = clone.style.top = "0";
    clone.style.margin = "0";
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><foreignObject x="0" y="0" width="100%" height="100%">${new XMLSerializer().serializeToString(clone)}</foreignObject></svg>`;
    return drawToDataUrl(await loadImage("data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg)), w, h);
  }

  // Biggest visible charts/figures on the page as { src, near }: a data URL (or a URL the worker can
  // fetch) and the page text next to it, plus one CSS-built diagram if there's room. Never throws.
  async function getPageImages(els = imageCandidates()) {
    const out = (await Promise.all(els.map(async el => {
      try { return { src: await elementToDataUrl(el), near: imageNear(el) }; }
      catch (e) { console.log("[ss] image skipped", el.tagName, e); return null; }
    }))).filter(Boolean);
    if (out.length < MAX_IMAGES) {
      try {
        const diagram = findCssDiagram(els);
        if (diagram) out.push({ src: await rasterizeElement(diagram), near: `diagram drawn on the page | ${imageNear(diagram)}` });
      } catch (e) { console.log("[ss] css diagram skipped", e); }
    }
    console.log("[ss] images", out.length);
    return out;
  }

  // ── Worker API ────────────────────────────────────────────
  // pageImages: already captured by the caller (image-only pages), so they aren't captured twice
  async function solveWithWorker(pageText, promptOverride, snapshotImages = [], multi = false, pageImages = null) {
    const images = [...snapshotImages, ...(pageImages || await getPageImages())].slice(-MAX_TOTAL_IMAGES);
    const subject = detectSubject(pageText);
    const prompt = promptOverride || promptsConfig[subject];

    try {
      const res = await fetch(`${WORKER_URL}/solve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: ACCESS_KEY, pageText, subject, prompt, images: images.map(i => i.src), imageNotes: images.map(i => i.near || ""), multi, mode: promptOverride === mcqPrompt ? "choice" : promptOverride === blanksPrompt ? "blanks" : "solve" })
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err?.error || `HTTP ${res.status}`);
      }

      const data = await res.json();
      if (data.error) throw new Error(data.error);
      return tidyReply(data.result);
    } catch (e) {
      e.fromWorker = true;
      throw e;
    }
  }

  // ── Parse response ────────────────────────────────────────
  const LATEX_SYMBOLS = { le: "<=", leq: "<=", ge: ">=", geq: ">=", ne: "!=", neq: "!=", lt: "<", gt: ">", pm: "+/-", approx: "~", infty: "infinity", cdot: "*", times: "*", div: "/", pi: "pi" };

  // brackets only where flattening a fraction would change its meaning
  const group = x => /^-?(\\[a-zA-Z]+|[\w.]+)$|^sqrt\([^()]*\)$/.test(x) ? x : `(${x})`;

  function plainAnswer(a) {
    let t = splitMath(a).map(p => p.s).join("").replace(/\\\$/g, "$"), before;
    do { // innermost first, so nested fractions and roots unwind
      before = t;
      t = t.replace(/\\(?:d|t)?frac\{([^{}]*)\}\{([^{}]*)\}/g, (_, top, bottom) => `${group(top)}/${group(bottom)}`)
        .replace(/\\sqrt\{([^{}]*)\}/g, "sqrt($1)");
    } while (t !== before);
    t = t.replace(/\\([a-zA-Z]+)/g, (_, cmd) => LATEX_SYMBOLS[cmd] || "")
      .replace(/\\[,;:! ]/g, " ").replace(/[{}]/g, "").replace(/\s+/g, " ").trim();
    return t.length > 4000 ? t.slice(0, 4000) : t;
  }

  // The worker tidies replies already; this covers an older worker or a model having an off day:
  // "**Answer:** 5", "- Step 2: x", "Box 3) y" and ``` fences -> "ANSWER: 5", "STEP 2: x", "BOX 3: y"
  const MARKER_RE = /^\s*(?:[>•-]\s*|\*\s+)*(\*\*|__)?\s*(answer|type|step|choice|box)\s*(\d+)?\s*(?:\*\*|__)?\s*([:.)-])\s*(?:\*\*|__)?(.*)$/i;

  function tidyReply(raw) {
    return String(raw ?? "").split("\n").filter(l => !/^\s*```/.test(l)).map(line => {
      const m = MARKER_RE.exec(line);
      if (!m || (m[4] !== ":" && !m[3])) return line;
      const rest = (m[1] ? m[5].replace(/\s*(?:\*\*|__)\s*$/, "") : m[5]).trim();
      return `${m[2].toUpperCase()}${m[3] ? ` ${m[3]}` : ""}: ${rest}`;
    }).join("\n");
  }

  function parseResponse(text) {
    const lines = text.split("\n").map(l => l.trim()).filter(Boolean);
    let answer = "", type = "";
    const parsedSteps = [];
    for (const line of lines) {
      if (line.startsWith("ANSWER:")) answer = line.replace("ANSWER:", "").trim();
      else if (line.startsWith("TYPE:")) type = line.replace("TYPE:", "").trim();
      // a single question's steps sometimes come numbered ("STEP 2:")
      else if (/^STEP\s*\d*:/.test(line)) parsedSteps.push(line.replace(/^STEP\s*\d*:/, "").trim());
    }
    type = /^none$/i.test(type) ? "" : type;
    // model skipped TYPE: fall back to the answer with the latex stripped
    if (!type && answer) type = plainAnswer(answer);
    return { answer, type, steps: parsedSteps };
  }

  const blanksPrompt = "blanks";

  // ── Multiple choice (adaptive) ────────────────────────────
  const mcqPrompt = `Find the multiple choice question and pick the single correct option from the OPTIONS list.
CHOICE: [letter only]
STEP: [one-line reason]
Be precise.`;

  // "A, C" / "A and C" / "(A) (C)" -> ["A","C"]. Only the leading run of capital letters counts,
  // so the prose after it ("B (e.g. a prime)") can't add stray picks.
  function parseLetterList(reply) {
    const out = [], re = /[\s,;&]*(?:and\s+)?\(?([A-H])\)?(?=[\s,;.:&)]|$)/y;
    re.lastIndex = 0;
    for (let m; (m = re.exec(reply));) out.push(m[1]);
    return [...new Set(out)];
  }

  // Walks open shadow roots and same-origin iframes
  function deepQueryAll(selector, scope = document, out = []) {
    scope.querySelectorAll(selector).forEach(el => out.push(el));
    scope.querySelectorAll("*").forEach(el => {
      if (el.shadowRoot) deepQueryAll(selector, el.shadowRoot, out);
      if (el.tagName === "IFRAME") {
        try { if (el.contentDocument) deepQueryAll(selector, el.contentDocument, out); } catch (_) {}
      }
    });
    return out;
  }

  const cleanText = el => {
    const t = (el.innerText || el.textContent || "").trim().replace(/\s+/g, " ");
    if (t) return t;
    return (el.getAttribute?.("aria-label") || el.querySelector?.("img[alt]")?.getAttribute("alt") || "").trim().replace(/\s+/g, " ");
  };

  // ── Real visibility ───────────────────────────────────────
  // Some sites stack every question on top of each other, so "inside the viewport" isn't enough:
  // an element only counts if it isn't faded out / hidden and nothing unrelated is painted over it.
  let shownPass = 0;
  const shownCache = new WeakMap();

  function styleShown(el) {
    const win = el.ownerDocument.defaultView;
    if (!win) return false;
    const cs = win.getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse" || parseFloat(cs.opacity) < 0.05) return false;
    const parent = el.parentElement || el.getRootNode?.().host;
    return parent ? styleShown(parent) : true;
  }

  function topElementAt(el, x, y) {
    let scope = el.getRootNode?.();
    if (!scope || !scope.elementFromPoint) scope = el.ownerDocument;
    let hit = scope.elementFromPoint(x, y);
    while (hit?.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  }

  function computeShown(el) {
    const win = el.ownerDocument.defaultView;
    if (!win || !styleShown(el)) return false;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    const pts = [
      [r.left + r.width * 0.5, r.top + r.height * 0.5],
      [r.left + r.width * 0.2, r.top + r.height * 0.5],
      [r.left + r.width * 0.8, r.top + r.height * 0.5],
      [r.left + r.width * 0.5, r.top + r.height * 0.2],
      [r.left + r.width * 0.5, r.top + r.height * 0.8],
    ].filter(([x, y]) => x >= 0 && y >= 0 && x < win.innerWidth && y < win.innerHeight);
    if (!pts.length) return true; // can't hit-test off screen
    const labels = el.labels ? [...el.labels] : [];
    for (const [x, y] of pts) {
      let hit = null;
      try { hit = topElementAt(el, x, y); } catch (_) {}
      if (!hit || hit === el || el.contains(hit) || hit.contains(el)) return true;
      if (labels.some(l => l === hit || l.contains(hit))) return true;
    }
    return false;
  }

  // cached per pass (a pass = one Alt+S / Alt+P / Alt+T press) so big pages stay fast
  function isShown(el) {
    if (seeAll) return rendered(el);
    const c = shownCache.get(el);
    if (c && c.pass === shownPass) return c.v;
    const v = computeShown(el);
    shownCache.set(el, { pass: shownPass, v });
    return v;
  }

  // seeAll: when mapping every question on the page, covered / faded / off-screen ones count too
  let seeAll = false;
  function rendered(el) {
    const win = el.ownerDocument.defaultView;
    if (!win || !el.getClientRects().length) return false;
    const cs = win.getComputedStyle(el);
    return cs.display !== "none" && cs.visibility !== "hidden";
  }

  function viewportArea(el) {
    const win = el.ownerDocument.defaultView;
    if (!win) return 0;
    const r = el.getBoundingClientRect();
    if (seeAll) return rendered(el) ? Math.max(1, r.width * r.height) : 0;
    const w = Math.min(r.right, win.innerWidth) - Math.max(r.left, 0);
    const h = Math.min(r.bottom, win.innerHeight) - Math.max(r.top, 0);
    if (w <= 0 || h <= 0) return 0;
    return isShown(el) ? w * h : 0;
  }

  // The clickable row that holds an input / role element
  function optionElementFor(input, siblings) {
    const label = input.labels?.[0] || input.closest("label");
    if (label && !siblings.some(s => s !== input && label.contains(s))) return label;
    let el = input;
    for (let i = 0; i < 4 && el.parentElement; i++) {
      const p = el.parentElement;
      if (siblings.filter(s => p.contains(s)).length > 1 || cleanText(p).length > 300) break;
      el = p;
    }
    return el;
  }

  function isMultiChoice(els) {
    return els.some(e =>
      e.matches?.('input[type="checkbox"],[role="checkbox"]')
      || e.querySelector?.('input[type="checkbox"],[role="checkbox"]')
      || e.control?.type === "checkbox"
      || e.closest?.('[aria-multiselectable="true"]')
    );
  }

  // Strategy 1: radio / checkbox inputs and ARIA roles
  function groupsFromInputs() {
    const inputs = deepQueryAll('input[type="radio"],input[type="checkbox"],[role="radio"],[role="option"],[role="checkbox"]')
      .filter(inp => !root.contains(inp) && !inp.disabled && !inChrome(inp));
    const buckets = new Map();
    for (const inp of inputs) {
      const key = (inp.name && inp.ownerDocument.location + "#" + inp.name)
        || inp.closest('[role="radiogroup"],[role="listbox"],[role="group"],fieldset')
        || inp.parentElement?.parentElement;
      if (!key) continue;
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(inp);
    }
    const groups = [];
    for (const members of buckets.values()) {
      if (members.length < 2 || members.length > 10) continue;
      // custom radios hide the real input (display:none / opacity:0); what counts is the row you click
      const els = members.map(m => optionElementFor(m, members));
      if (new Set(els).size !== els.length) continue;
      if (!els.every(el => seeAll ? rendered(el) : isShown(el))) continue;
      groups.push(els);
    }
    return groups;
  }

  // Page controls, never answer options
  // only words that are never an answer: "close", "start", "<" and ">" can all be real options
  const NAV_WORDS = /^(back|next|prev(ious)?|continue|submit|skip|check( (my )?answers?)?|try again|hint|go back)\b|^[«»‹›←→]+$/i;
  const isNavControl = el => {
    const t = cleanText(el);
    return t.length <= 25 && NAV_WORDS.test(t.replace(/^[\s«‹←]+|[\s»›→]+$/g, "") || t);
  };
  // a real link to another page (as opposed to href="#" / javascript: buttons)
  const isNavLink = el => tagOf(el) === "A" && /^(?!#|javascript:)\S/i.test(el.getAttribute("href") || "");

  // Strategy 2: ARIA checked/pressed/selected or button choice groups inside a question container
  function groupsFromAriaAndButtons() {
    const candidates = deepQueryAll('[aria-checked],[aria-pressed],[aria-selected],button')
      .filter(el => {
        if (root.contains(el) || el.disabled || inChrome(el, ',[role="tablist"],[role="menu"]') || isNavControl(el)) return false;
        const t = cleanText(el);
        return t.length > 0 && t.length <= 300 && (seeAll ? rendered(el) : isShown(el));
      });
    const buckets = new Map();
    for (const el of candidates) {
      const key = el.closest('[role="radiogroup"],[role="group"],[role="listbox"],fieldset,[class*="question" i],[class*="choice" i],[class*="option" i],[class*="answer" i]')
        || (el.parentElement?.children.length > 1 ? el.parentElement : el.parentElement?.parentElement);
      if (!key || key === el.ownerDocument.body) continue;
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(el);
    }
    const groups = [];
    for (const members of buckets.values()) {
      if (members.length < 2 || members.length > 10) continue;
      const els = members.map(m => optionElementFor(m, members));
      if (new Set(els).size !== els.length) continue;
      groups.push(els);
    }
    return groups;
  }

  // Strategy 3: options that start with a letter (A. / (B) / C:)
  function letterMatchEl(el) {
    const t = cleanText(el);
    if (!t || t.length > 300) return null;
    const m = t.match(/^\(?([A-Ha-h])[.):]?(\s+\S|$)/);
    if (!m) return null;
    // If this element is just a standalone letter badge ("A" or "(A)"), prefer its option row parent
    if (t.length <= 3 && el.parentElement) {
      const pt = cleanText(el.parentElement);
      if (pt.length > t.length && pt.length <= 300 && !/\bB[.)]/.test(pt)) {
        return { el: el.parentElement, letter: m[1].toUpperCase(), len: pt.length };
      }
    }
    return { el, letter: m[1].toUpperCase(), len: t.length };
  }

  function groupsFromLetters() {
    const byLetter = {};
    deepQueryAll("label,li,button,p,span,div").forEach(el => {
      if (root.contains(el) || !isShown(el)) return;
      const hit = letterMatchEl(el);
      if (!hit) return;
      const best = byLetter[hit.letter];
      if (!best || hit.len < cleanText(best).length) byLetter[hit.letter] = hit.el;
    });
    const letters = Object.keys(byLetter).sort();
    if (letters.length < 2 || letters[0] !== "A" || letters[1] !== "B") return [];
    return [letters.map(l => byLetter[l])];
  }

  // Strategy 4: a short row of similar, clickable siblings (allowing a leading prompt or nested button)
  function isClickableChoice(el) {
    const win = el.ownerDocument.defaultView;
    if (isNavLink(el) || isNavControl(el)) return false;
    const own = el.tagName === "BUTTON" || el.tagName === "LABEL" || el.tagName === "A"
      || el.getAttribute("tabindex") !== null || el.getAttribute("role") === "button"
      || win?.getComputedStyle(el).cursor === "pointer";
    if (own) return true;
    const inner = el.querySelector?.('button,a,label,[role="button"],[role="radio"],[role="checkbox"],[tabindex]');
    return Boolean(inner && !isNavLink(inner) && !isNavControl(inner) && cleanText(inner).length > 0);
  }

  function groupsFromSiblings() {
    const groups = [];
    deepQueryAll("div,ul,ol,section,fieldset").forEach(parent => {
      if (root.contains(parent) || inChrome(parent, ',[role="tablist"]')) return;
      let kids = [...parent.children].filter(k => (seeAll ? rendered(k) : viewportArea(k) > 0) && cleanText(k).length > 0);
      if (kids.length >= 3 && !isClickableChoice(kids[0])) kids = kids.slice(1);
      if (kids.length < 2 || kids.length > 8) return;
      if (new Set(kids.map(k => k.tagName)).size !== 1) return;
      const ok = kids.every(k => cleanText(k).length < 250 && isClickableChoice(k));
      if (ok) groups.push(kids);
    });
    return groups;
  }

  function pickBestGroup(groups) {
    let best = null, bestScore = 0;
    for (const els of groups) {
      const visible = els.filter(el => viewportArea(el) > 0).length;
      if (visible < els.length) continue;
      const score = els.reduce((sum, el) => sum + viewportArea(el), 0);
      if (score > bestScore) { bestScore = score; best = els; }
    }
    return best;
  }

  // Strategy 3 variant for pages with many questions: walk the A/B/C… hits in page order and start a
  // new question at every A. Works whether each question has its own wrapper or they're all flat siblings.
  function allGroupsFromLetters() {
    let hits = [];
    deepQueryAll("label,li,button,p,span,div").forEach(el => {
      if (root.contains(el) || !isShown(el)) return;
      const hit = letterMatchEl(el);
      if (hit && !hits.some(h => h.el === hit.el)) hits.push(hit);
    });
    // "A. Carrot B. Apple" on the wrapper and "A. Carrot" on the row: keep the row
    hits = hits.filter(h => !hits.some(o => o !== h && o.letter === h.letter && h.el.contains(o.el)));
    hits.sort((a, b) => domOrderSort(a.el, b.el));
    const groups = [];
    let cur = null;
    for (const h of hits) {
      if (h.letter === "A") { cur = [h]; groups.push(cur); continue; }
      if (cur && h.letter.charCodeAt(0) === cur[cur.length - 1].letter.charCodeAt(0) + 1) cur.push(h);
    }
    return groups.filter(g => g.length >= 2).map(g => g.map(h => h.el));
  }

  // Label + input rows look like a row of clickable options; real options don't hold their own text boxes
  // (one "Other: ___" option is fine)
  const notFillIns = g => g.filter(el => el.querySelector?.(ANSWER_BOX_SELECTOR)).length < 2;

  // Every question's option group on the page (sorted top-to-bottom / DOM order). Never throws.
  function findAllChoiceGroups(minGroups = 2) {
    seeAll = true; shownPass++;
    try {
      for (const strategy of [groupsFromInputs, groupsFromAriaAndButtons, allGroupsFromLetters, groupsFromSiblings]) {
        let groups = [];
        try { groups = strategy().filter(g => g.length >= 2 && notFillIns(g)); } catch (_) {}
        if (groups.length >= minGroups) {
          console.log("[ss] strategy", strategy.name, groups.length, "questions");
          groups.sort((a, b) => domOrderSort(a[0], b[0]));
          groups.strategy = strategy; // a reference: the build mangles function names
          return groups;
        }
      }
      return [];
    } finally { seeAll = false; shownPass++; }
  }

  // The question text that belongs to one group: widen from its options until another group's options appear
  function groupContext(els, groups) {
    let node = els[0];
    while (node.parentElement && !els.every(e => node.contains(e))) node = node.parentElement;
    const others = groups.flat().filter(e => !els.includes(e));
    if (others.some(o => node.contains(o))) {
      // flat list of questions: the question is the run of siblings right before this group's first option
      let first = els[0];
      while (first.parentElement !== node) first = first.parentElement;
      const parts = [];
      for (let sib = first.previousElementSibling; sib && parts.length < 3 && !others.some(o => sib.contains(o)); sib = sib.previousElementSibling) {
        parts.unshift(cleanText(sib));
      }
      return parts.join(" ").slice(-500);
    }
    let best = cleanText(node);
    while (node.parentElement && node.parentElement !== node.ownerDocument.body) {
      const up = node.parentElement;
      if (others.some(o => up.contains(o))) break;
      const t = cleanText(up);
      if (t) best = t;
      if (t.length > 500) break;
      node = up;
    }
    return best.slice(0, 500);
  }

  // multi-question replies end with "STEP n:" lines; they go after the answers, tagged with their question number
  function setStepsWithWork(answerSteps, raw, count) {
    const work = [];
    for (const m of raw.matchAll(/^\s*STEP\s*(\d+)\s*[:.)-]\s*(.+)$/gim)) {
      const n = +m[1];
      if (n >= 1 && n <= count) work.push({ n, html: `<span style="font-size:8px;color:rgba(0,0,0,0.35);display:block;text-align:right;letter-spacing:0.08em;font-family:monospace">${n}</span>${mathHtml(m[2].trim())}` });
    }
    work.sort((a, b) => a.n - b.n); // stable, so each question's steps keep their order
    steps = [...answerSteps, ...work.map(w => w.html)];
    workStart = work.length ? answerSteps.length : 0;
  }

  // Several multiple choice questions: ONE request for all, then a dash on every correct option
  async function runAllChoicesSolve(groups, ctx) {
    const items = groups.map(els => ({
      els,
      multi: isMultiChoice(els),
      options: els.map((el, i) => ({ el, letter: String.fromCharCode(65 + i), text: cleanText(el).replace(/^\(?[A-Ha-h][.):]\s*/, "") })),
      context: groupContext(els, groups)
    }));
    const list = items.map((it, i) =>
      `BOX ${i + 1} (${it.multi ? "select all that apply, reply with comma-separated option letters" : "multiple choice, reply with the option letter only"}. question: ${it.context} | OPTIONS: ${it.options.map(o => `${o.letter}. ${o.text.slice(0, 80)}`).join(" ; ")})`
    ).join("\n");
    const raw = await solveWithWorker(`${ctx.text}FILL-IN BOXES (top to bottom):\n${list}`, blanksPrompt, ctx.images);
    console.log("[ss] multi-choice reply:", JSON.stringify(raw.slice(0, 600)));
    const picks = [], letters = [];
    for (const m of raw.matchAll(/^\s*BOX\s*(\d+)\s*[:.)-]\s*(.+)$/gim)) {
      const it = items[+m[1] - 1];
      if (!it) continue;
      const reply = m[2].trim();
      if (it.multi) {
        const pickedLetters = parseLetterList(reply);
        const opts = pickedLetters.map(l => it.options.find(o => o.letter === l)).filter(Boolean);
        if (opts.length) { opts.forEach(o => picks.push(o.el)); letters[+m[1] - 1] = opts.map(o => o.letter).join(","); }
      } else {
        const letter = reply.match(/^\(?([A-Ha-h])\b/)?.[1]?.toUpperCase();
        const opt = it.options.find(o => o.letter === letter)
          || it.options.find(o => o.text && reply.toLowerCase().includes(o.text.toLowerCase()));
        if (opt) { picks.push(opt.el); letters[+m[1] - 1] = opt.letter; }
      }
    }
    if (!picks.length) return false;
    markChoices(picks);
    setStepsWithWork([`<span style="font-size:8px;color:rgba(0,0,0,0.35);display:block;text-align:right;letter-spacing:0.08em;font-family:monospace">ans</span>${items.map((_, i) => `${i + 1}${letters[i] || "?"}`).join(" ")}`], raw, items.length);
    return true;
  }

  function findChoiceGroup() {
    for (const strategy of [groupsFromInputs, groupsFromAriaAndButtons, groupsFromLetters, groupsFromSiblings]) {
      let els = null;
      try { els = pickBestGroup(strategy().filter(notFillIns)); } catch (_) {}
      if (els) {
        console.log("[ss] strategy", strategy.name, els.length, "options");
        return els.map((el, i) => ({
          el,
          letter: String.fromCharCode(65 + i),
          text: cleanText(el).replace(/^\(?[A-Ha-h][.):]\s*/, "")
        }));
      }
    }
    return null;
  }

  // The dash is an overlay on the top page; the site's own DOM is never touched
  let marks = [], markTimer = null, markDocs = [];

  function clearChoiceMarks() {
    clearInterval(markTimer);
    marks.forEach(m => m.node.remove());
    marks = [];
    markDocs.forEach(d => d.removeEventListener("pointerdown", onMarkClick, true));
    markDocs = [];
  }

  // one dash: gone as soon as its own option is clicked. With a single dash any click removes it.
  function onMarkClick(e) {
    if (marks.length <= 1) { clearChoiceMarks(); return; }
    const path = e.composedPath ? e.composedPath() : [e.target];
    marks.filter(m => path.includes(m.el)).forEach(m => {
      m.node.remove();
      marks.splice(marks.indexOf(m), 1);
    });
    if (!marks.length) clearChoiceMarks();
  }

  function placeMark(m) {
    const el = m.el;
    // a dash only shows while its question is the one actually on top (stacked questions)
    if (!el.isConnected || !isShown(el)) { m.node.style.display = "none"; return; }
    let { left, top, height } = el.getBoundingClientRect();
    for (let win = el.ownerDocument.defaultView; win && win.frameElement; win = win.parent) {
      const f = win.frameElement.getBoundingClientRect();
      left += f.left; top += f.top;
    }
    m.node.style.display = "block";
    m.node.style.left = `${Math.max(2, left - 14)}px`;
    m.node.style.top = `${top + height / 2 - 10}px`;
  }

  // Dashes for several questions at once; each follows its own option
  function markChoices(els) {
    clearChoiceMarks();
    marks = els.map(el => {
      const node = document.createElement("div");
      node.textContent = "-";
      node.style.cssText = "position:fixed!important;z-index:2147483647!important;font:bold 16px/20px monospace!important;color:rgba(0,0,0,0.55)!important;pointer-events:none!important;user-select:none!important;background:transparent!important;display:none;";
      document.body.appendChild(node);
      return { el, node };
    });
    const tick = () => { shownPass++; marks.forEach(placeMark); };
    tick();
    markTimer = setInterval(tick, 150);
    markDocs = [...new Set([document, ...els.map(el => el.ownerDocument)])];
    markDocs.forEach(d => d.addEventListener("pointerdown", onMarkClick, true));
  }

  const markChoice = el => markChoices([el]);

  async function runChoiceSolve(choices, pageText, snapshotImages) {
    const multi = isMultiChoice(choices.map(c => c.el));
    const optionList = choices.map(c => `${c.letter}. ${c.text}`).join("\n");
    const raw = await solveWithWorker(`${pageText}\n\nOPTIONS:\n${optionList}`, mcqPrompt, snapshotImages, multi);
    console.log("[ss] options", choices.map(c => c.letter + ": " + c.text), "multi:", multi, "reply", raw);
    const choiceLine = (raw.match(/CHOICE:\s*(.+)/) || raw.match(/ANSWER:\s*(.+)/))?.[1] || "";
    let picked = [];
    if (multi) {
      const pickedLetters = parseLetterList(choiceLine);
      picked = pickedLetters.map(l => choices.find(c => c.letter === l)).filter(Boolean);
    } else {
      const letter = choiceLine.match(/^\(?([A-Ha-h])\b/)?.[1]?.toUpperCase();
      const answerText = raw.match(/ANSWER:\s*(.+)/)?.[1]?.toLowerCase();
      const single = choices.find(c => c.letter === letter)
        || (answerText && choices.find(c => c.text && answerText.includes(c.text.toLowerCase())));
      if (single) picked = [single];
    }
    if (!picked.length) return false;
    markChoices(picked.map(p => p.el));
    // the reason stays hidden until Alt+H
    steps = [
      `<span style="font-size:8px;color:rgba(0,0,0,0.35);display:block;text-align:right;letter-spacing:0.08em;font-family:monospace">ans</span>${picked.map(p => p.letter).join(", ")}`,
      ...parseResponse(raw).steps.map(mathHtml)
    ];
    return true;
  }

  // ── Fill-in answer box (Alt+T) & Copy (Ctrl+T / Alt+C) ─────
  const ANSWER_BOX_SELECTOR = 'input:not([type]),input[type="text"],input[type="number"],input[type="tel"],input[type="email"],input[type="url"],textarea,select,[contenteditable="true"],[contenteditable="plaintext-only"],[contenteditable=""],[role="textbox"],[role="combobox"],.mq-editable-field,math-field,.cm-content';

  // Closest visible, editable box to the center of the screen — that's whatever
  // question the student is currently looking at, not some stray search bar.
  function findAnswerBoxes() {
    const raw = deepQueryAll(ANSWER_BOX_SELECTOR).filter(el => {
      if (root.contains(el) || el.disabled || el.readOnly || inChrome(el)) return false;
      const id = `${el.id} ${el.className} ${el.name || ""}`.toLowerCase();
      if (/search|filter/.test(id) || isSettingsControl(el)) return false;
      // counts boxes scrolled off-screen too, otherwise the list depends on where the tutor is scrolled
      return isShown(el);
    });
    // Avoid double-counting an inner textarea/span inside a MathQuill or rich editor wrapper
    return raw.filter(el => !raw.some(other => other !== el && other.contains(el)));
  }

  // font size / language / sort-by dropdowns are page settings, not questions
  // UI words only: "volume", "speed" or "sort" can be the question itself
  const SETTINGS_WORDS = /\b(font|text ?size|zoom|dark ?mode|per ?page|settings?|preferences?|playback|accessibility)\b/i;
  function isSettingsControl(el) {
    if (tagOf(el) !== "SELECT" && el.getAttribute("role") !== "combobox") return false;
    if (el.closest('[class*="setting" i],[id*="setting" i],[class*="preference" i]')) return true;
    const own = `${el.id} ${el.name || ""} ${el.getAttribute("aria-label") || ""}`;
    // the label's own words only (a <label> wrapping the select would also contain every option)
    const label = el.labels?.[0] || el.closest("label");
    let labelText = "";
    if (label) {
      const clone = label.cloneNode(true);
      clone.querySelectorAll("select,option,[role=listbox]").forEach(n => n.remove());
      labelText = cleanText(clone);
    }
    return SETTINGS_WORDS.test(own) || (labelText.length <= 30 && SETTINGS_WORDS.test(labelText));
  }

  // essay-style boxes want a written response, not a one-word fill-in
  const isContentEditableEl = el => {
    if (!el) return false;
    if (el.isContentEditable) return true;
    const ce = el.getAttribute?.("contenteditable");
    return ce !== null && ce !== undefined && ce.toLowerCase() !== "false";
  };
  const isRichTextBox = el => isContentEditableEl(el) || (el.getAttribute?.("role") === "textbox" && !/^(INPUT|TEXTAREA)$/.test(tagOf(el)));
  const isLongForm = el => tagOf(el) === "TEXTAREA" || (isContentEditableEl(el) && !el.closest(".mq-editable-field,.cm-content"));

  function distFromCenter(el) {
    const win = el.ownerDocument.defaultView;
    const r = el.getBoundingClientRect();
    return Math.hypot(r.left + r.width / 2 - win.innerWidth / 2, r.top + r.height / 2 - win.innerHeight / 2);
  }

  // the box the tutor just clicked into wins, otherwise whatever is closest to the middle of the screen
  function findAnswerBox() {
    const candidates = findAnswerBoxes();
    if (!candidates.length) return null;
    const focused = candidates.find(el => el.ownerDocument.activeElement === el || el.contains?.(el.ownerDocument.activeElement));
    if (focused) return focused;
    return candidates.sort((a, b) => distFromCenter(a) - distFromCenter(b))[0];
  }

  // Text of the question that belongs to this box: widen the container until it would swallow another box
  function boxContext(el, boxes) {
    let node = el.parentElement, best = "";
    while (node && node !== node.ownerDocument.body) {
      if (boxes.some(o => o !== el && node.contains(o))) break;
      const t = cleanText(node);
      if (t) best = t;
      if (t.length > 500) break;
      node = node.parentElement;
    }
    return best.slice(0, 500);
  }

  function setNativeValue(el, value) {
    if (!/^(INPUT|TEXTAREA)$/.test(el.tagName)) throw new Error(`can't set a value on <${el.tagName.toLowerCase()}>`);
    const win = el.ownerDocument.defaultView || window;
    const proto = el.tagName === "TEXTAREA" ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    setter ? setter.call(el, value) : (el.value = value);
  }

  // ── Spanish-tailored hold-to-type simulator ───────────────
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const randRange = (min, max) => min + Math.random() * (max - min);
  const randBell = (min, max) => (randRange(min, max) + randRange(min, max)) / 2;
  const randInt = (min, max) => Math.floor(randRange(min, max + 1));

  function waitHold(ms) {
    if (!isHolding) return Promise.resolve();
    return new Promise(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        if (activeWake === cancel) activeWake = null;
        clearTimeout(timer);
        resolve();
      };
      const cancel = () => finish();
      const timer = setTimeout(finish, ms);
      activeWake = cancel;
    });
  }

  function pauseHold() {
    isHolding = false;
    pendingRestart = false;
    if (activeWake) {
      const wake = activeWake;
      activeWake = null;
      wake();
    }
  }

  const ACCENT_BASE = {
    á: "a", é: "e", í: "i", ó: "o", ú: "u", ü: "u", ñ: "n",
    Á: "A", É: "E", Í: "I", Ó: "O", Ú: "U", Ü: "U", Ñ: "N"
  };
  const QWERTY_NEIGHBORS = {
    q: "wa", w: "qeas", e: "wrsd", r: "etdf", t: "ryfg", y: "tugh", u: "yihj", i: "uojk", o: "ipklñ", p: "olñ",
    a: "qwsz", s: "wedxza", d: "erfcxs", f: "rtgvcd", g: "tyhbvf", h: "yujnbg", j: "uikmnh", k: "iolmj", l: "opkñ", "ñ": "lpo",
    z: "asx", x: "zsdc", c: "xdfv", v: "cfgb", b: "vghn", n: "bhjm", m: "njk"
  };
  const FAST_BIGRAMS = new Set(["de", "la", "el", "en", "es", "qu", "ue", "ar", "er", "or", "ll", "rr", "ch"]);
  const SHIFTED_CHARS = new Set('~!@#$%^&*()_+{}|:"<>?¿'.split(""));
  const CODE_MAP = {
    " ": "Space", "\n": "Enter", ",": "Comma", ".": "Period", "/": "Slash", ";": "Semicolon",
    "'": "Quote", "-": "Minus", "=": "Equal", "[": "BracketLeft", "]": "BracketRight", "\\": "Backslash",
    "`": "Backquote", "¿": "Equal", "¡": "Equal", "?": "Slash", "!": "Digit1"
  };
  const MATH_TOKENS = new Set([
    "sqrt", "sin", "cos", "tan", "csc", "sec", "cot", "log", "ln", "exp", "abs", "lim", "pi",
    "infinity", "cm", "mm", "km", "kg", "mg", "ml", "hr", "hrs", "min", "sec", "mph", "kph", "and", "or", "none"
  ]);

  function isMathOrShortAnswer(text) {
    const t = (text || "").trim();
    if (t.length <= 6) return true;
    const words = t.match(/[a-zA-ZáéíóúüñÁÉÍÓÚÜÑ]{2,}/g) || [];
    const realWords = words.filter(w => !MATH_TOKENS.has(w.toLowerCase()));
    if (realWords.length === 0) return true;
    if (/[=+\-*/^<>]/.test(t) && /\d/.test(t) && realWords.length <= 1) return true;
    return false;
  }

  function isRestrictedInput(el) {
    if (el.classList?.contains("mq-editable-field")) return true;
    if (tagOf(el) !== "INPUT") return false;
    const t = (el.type || "text").toLowerCase();
    return /^(number|tel|email|url)$/.test(t) || Boolean(el.getAttribute("pattern"));
  }

  function keyInfo(ch) {
    if (ch === "Backspace") return { key: "Backspace", code: "Backspace", keyCode: 8, which: 8, shiftKey: false };
    if (ch === "\n") return { key: "Enter", code: "Enter", keyCode: 13, which: 13, shiftKey: false };
    const isUpper = ch !== ch.toLowerCase() && ch === ch.toUpperCase();
    const shiftKey = isUpper || SHIFTED_CHARS.has(ch);
    const base = ACCENT_BASE[ch] || ch;
    let code = CODE_MAP[ch] || "";
    if (!code) {
      if (/^[a-zA-Z]$/.test(base)) code = "Key" + base.toUpperCase();
      else if (/^[0-9]$/.test(base)) code = "Digit" + base;
    }
    if (ch === "ñ" || ch === "Ñ") code = "Semicolon";
    const kc = ch === " " ? 32 : /^[a-zA-Z0-9]$/.test(base) ? base.toUpperCase().charCodeAt(0) : ch.charCodeAt(0);
    return { key: ch, code, keyCode: kc, which: kc, shiftKey };
  }

  function dispatchKey(el, type, info) {
    const win = el.ownerDocument.defaultView || window;
    const ev = new win.KeyboardEvent(type, {
      key: info.key, code: info.code, keyCode: info.keyCode, which: info.which,
      shiftKey: info.shiftKey, altKey: false, ctrlKey: false, metaKey: false,
      bubbles: true, cancelable: true, view: win
    });
    ownEvents.add(ev);
    el.dispatchEvent(ev);
  }

  function makeInputEvent(win, type, inputType, data, cancelable) {
    if (typeof win.InputEvent === "function") {
      return new win.InputEvent(type, { bubbles: true, cancelable, inputType, data, view: win });
    }
    const ev = new win.Event(type, { bubbles: true, cancelable });
    ev.inputType = inputType;
    ev.data = data;
    return ev;
  }

  function nextCharAt(text, idx) {
    const cp = text.codePointAt(idx);
    return cp === undefined ? "" : String.fromCodePoint(cp);
  }

  function sliceLastCodePoint(str) {
    const arr = Array.from(str);
    arr.pop();
    return arr.join("");
  }

  function placeCaretAtEnd(el) {
    const doc = el.ownerDocument, win = doc.defaultView || window;
    const sel = win.getSelection?.();
    if (!sel) return;
    try {
      const range = doc.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    } catch (_) {}
  }

  function getRichBoxText(el) {
    if (!el.querySelector?.("br,div,p")) return (el.textContent || "").replace(/\u00A0/g, " ");
    let out = "";
    const walk = n => {
      if (n.nodeType === 3) { out += n.nodeValue; return; }
      if (n.nodeType !== 1) return;
      const tag = tagOf(n);
      if (tag === "BR") { out += "\n"; return; }
      const isBlock = (tag === "DIV" || tag === "P") && n !== el;
      if (isBlock && out && !out.endsWith("\n")) out += "\n";
      for (const c of n.childNodes) walk(c);
    };
    walk(el);
    return out.replace(/\u00A0/g, " ");
  }

  function deleteLastCharInRichBox(el) {
    const nodes = [];
    const walk = n => {
      if (n.nodeType === 3 && n.nodeValue.length) nodes.push(n);
      else if (n.nodeType === 1) {
        if (tagOf(n) === "BR") nodes.push(n);
        else for (const c of n.childNodes) walk(c);
      }
    };
    walk(el);
    const last = nodes.pop();
    if (!last) return;
    if (last.nodeType === 1) { last.remove(); return; }
    last.nodeValue = sliceLastCodePoint(last.nodeValue);
    if (!last.nodeValue && last.parentNode) last.remove();
  }

  function getBoxText(el) {
    if (el.classList?.contains("mq-editable-field")) return "";
    if (isRichTextBox(el)) return getRichBoxText(el);
    return el.value ?? "";
  }

  function longestMatchingPrefix(cur, target) {
    const a = Array.from(cur), b = Array.from(target);
    const len = Math.min(a.length, b.length);
    let utf16 = 0;
    for (let i = 0; i < len; i++) {
      if (a[i] !== b[i]) break;
      utf16 += b[i].length;
    }
    return utf16;
  }

  function hasBoxFocus(box, focusTarget = box) {
    const doc = box.ownerDocument, active = doc.activeElement;
    if (!active) return false;
    if (active === box || active === focusTarget || box.contains(active)) return true;
    const rootNode = focusTarget.getRootNode?.();
    if (rootNode && rootNode !== doc && rootNode.activeElement) {
      return rootNode.activeElement === box || rootNode.activeElement === focusTarget || box.contains(rootNode.activeElement);
    }
    return false;
  }

  function stepInputChar(el, ch, state) {
    const doc = el.ownerDocument, win = doc.defaultView || window;
    const isDel = ch === "Backspace";
    const isNum = tagOf(el) === "INPUT" && (el.type || "").toLowerCase() === "number";
    const info = keyInfo(ch);
    dispatchKey(el, "keydown", info);
    el.dispatchEvent(makeInputEvent(win, "beforeinput", isDel ? "deleteContentBackward" : "insertText", isDel ? null : ch, true));
    if (isNum) {
      state.buf = isDel ? sliceLastCodePoint(state.buf) : state.buf + ch;
      setNativeValue(el, state.buf);
    } else {
      const val = el.value ?? "";
      let start = val.length, end = val.length;
      try {
        if (typeof el.selectionStart === "number") start = el.selectionStart;
        if (typeof el.selectionEnd === "number") end = el.selectionEnd;
      } catch (_) {}
      let nextVal = val, caret = start;
      if (isDel) {
        if (start !== end) {
          nextVal = val.slice(0, start) + val.slice(end);
          caret = start;
        } else if (start > 0) {
          const before = Array.from(val.slice(0, start));
          const removed = before.pop() || "";
          nextVal = before.join("") + val.slice(start);
          caret = start - removed.length;
        }
      } else {
        nextVal = val.slice(0, start) + ch + val.slice(end);
        caret = start + ch.length;
      }
      setNativeValue(el, nextVal);
      try { el.setSelectionRange(caret, caret); } catch (_) {}
      state.buf = nextVal;
    }
    el.dispatchEvent(makeInputEvent(win, "input", isDel ? "deleteContentBackward" : "insertText", isDel ? null : ch, false));
    dispatchKey(el, "keyup", info);
  }

  function stepRichChar(el, ch) {
    const doc = el.ownerDocument, win = doc.defaultView || window;
    const isDel = ch === "Backspace";
    const info = keyInfo(ch);
    dispatchKey(el, "keydown", info);
    let ok = false;
    try { ok = Boolean(doc.execCommand?.(isDel ? "delete" : "insertText", false, isDel ? null : ch)); } catch (_) {}
    if (!ok) {
      el.dispatchEvent(makeInputEvent(win, "beforeinput", isDel ? "deleteContentBackward" : "insertText", isDel ? null : ch, true));
      if (isDel) deleteLastCharInRichBox(el);
      else if (el.lastChild && el.lastChild.nodeType === 3) el.lastChild.nodeValue += ch;
      else el.appendChild(doc.createTextNode(ch));
      placeCaretAtEnd(el);
      el.dispatchEvent(makeInputEvent(win, "input", isDel ? "deleteContentBackward" : "insertText", isDel ? null : ch, false));
    }
    dispatchKey(el, "keyup", info);
  }

  function stepMathQuillChar(inner, ch) {
    const win = inner.ownerDocument.defaultView || window;
    const isDel = ch === "Backspace";
    const info = keyInfo(ch);
    dispatchKey(inner, "keydown", info);
    if (!isDel) dispatchKey(inner, "keypress", info);
    if (/^(INPUT|TEXTAREA)$/.test(inner.tagName)) {
      const val = inner.value ?? "";
      setNativeValue(inner, isDel ? sliceLastCodePoint(val) : val + ch);
    }
    inner.dispatchEvent(makeInputEvent(win, "input", isDel ? "deleteContentBackward" : "insertText", isDel ? null : ch, false));
    dispatchKey(inner, "keyup", info);
  }

  function emitCharStep(box, focusTarget, ch, state) {
    if (box.classList?.contains("mq-editable-field")) stepMathQuillChar(focusTarget, ch);
    else if (isRichTextBox(box)) stepRichChar(box, ch);
    else stepInputChar(box, ch, state);
  }

  function buildFastSet(text) {
    const fast = new Set();
    const lower = text.toLowerCase();
    for (let i = 1; i < lower.length; i++) {
      if (FAST_BIGRAMS.has(lower.slice(i - 1, i + 1))) fast.add(i);
    }
    for (const m of lower.matchAll(/ción|mente/g)) {
      for (let j = 1; j < m[0].length; j++) fast.add(m.index + j);
    }
    return fast;
  }

  function charDelay(text, idx, prevCh, ch, fastSet) {
    if (idx === 0) return randRange(30, 75);
    let pause = 0;
    if (prevCh && /[,.;?!\n]/.test(prevCh)) {
      pause += randBell(200, 420);
    } else if (prevCh === " " && idx > 1 && !/[,.;?!\n]/.test(text[idx - 2] || "") && text.length > 12 && Math.random() < 0.12) {
      pause += randBell(400, 900);
    }
    const isUpper = ch !== ch.toLowerCase() && ch === ch.toUpperCase();
    const isDigit = /^[0-9]$/.test(ch);
    const isSymbol = !isUpper && !isDigit && !/^[a-záéíóúüñ\s]$/.test(ch);
    if (isUpper) pause += randRange(35, 95);
    else if (isDigit) pause += randRange(45, 110);
    else if (isSymbol) pause += randRange(45, 115);
    else if (ACCENT_BASE[ch] && !fastSet.has(idx)) pause += randRange(25, 70);

    const base = (!pause && fastSet.has(idx) && !isUpper) ? randBell(50, 85) : randBell(85, 175);
    return base + pause;
  }

  function overshootChars(text, startPos, maxCount, maxAllowed) {
    const out = [];
    let p = startPos;
    while (out.length < maxCount && p < text.length && p < maxAllowed) {
      const c = nextCharAt(text, p);
      if (!c || c.length > 1 || c === "\n") break;
      out.push(c);
      p += c.length;
    }
    return out;
  }

  function planMistakeAt(text, pos, maxAllowed) {
    const ch = nextCharAt(text, pos);
    if (!ch || ch.length > 1) return null;
    const remaining = maxAllowed - pos;
    if (remaining < 1) return null;

    // 1. Spanish accent / ñ slip
    if (ACCENT_BASE[ch] && Math.random() < 0.16) {
      const extra = overshootChars(text, pos + 1, Math.min(randInt(0, 2), remaining - 1), maxAllowed);
      return { wrong: [ACCENT_BASE[ch], ...extra], correct: [ch], spanLen: 1 };
    }

    // 2. ¿ / ¡ and comma/punctuation slips
    if ((ch === "¿" || ch === "¡") && Math.random() < 0.14) {
      const extra = overshootChars(text, pos + 1, Math.min(randInt(1, 2), remaining), maxAllowed);
      if (extra.length) return { wrong: extra, correct: [ch], spanLen: 1 };
    }
    if (ch === "," && pos > 0 && !(/\d/.test(text[pos - 1]) && /\d/.test(text[pos + 1] || "")) && Math.random() < 0.12) {
      if (Math.random() < 0.5) {
        const extra = overshootChars(text, pos + 1, Math.min(randInt(0, 1), remaining - 1), maxAllowed);
        return { wrong: [".", ...extra], correct: [","], spanLen: 1 };
      }
      const extra = overshootChars(text, pos + 1, Math.min(randInt(1, 2), remaining), maxAllowed);
      if (extra.length) return { wrong: extra, correct: [","], spanLen: 1 };
    }

    // 3. Capitalization slips (sentence-start miss or held Shift e.g. EStá)
    const isUpper = /[A-ZÁÉÍÓÚÜÑ]/.test(ch);
    const isLower = /[a-záéíóúüñ]/.test(ch);
    if (isUpper && (pos === 0 || /(?:[.?!]\s|[¿¡\n])$/.test(text.slice(0, pos))) && Math.random() < 0.10) {
      const extra = overshootChars(text, pos + 1, Math.min(randInt(0, 1), remaining - 1), maxAllowed);
      return { wrong: [ch.toLowerCase(), ...extra], correct: [ch], spanLen: 1 };
    }
    if (isLower && pos > 0 && /[A-ZÁÉÍÓÚÜÑ]/.test(text[pos - 1]) && Math.random() < 0.10) {
      const extra = overshootChars(text, pos + 1, Math.min(randInt(0, 1), remaining - 1), maxAllowed);
      return { wrong: [ch.toUpperCase(), ...extra], correct: [ch], spanLen: 1 };
    }

    // 4. Letter transposition (e.g. uq -> qu, ed -> de)
    if (pos + 1 < text.length && remaining >= 2) {
      const nextCh = nextCharAt(text, pos + 1);
      if (nextCh && nextCh.length === 1 && /[a-záéíóúüñA-ZÁÉÍÓÚÜÑ]/.test(ch) && /[a-záéíóúüñA-ZÁÉÍÓÚÜÑ]/.test(nextCh)
          && ch.toLowerCase() !== nextCh.toLowerCase() && Math.random() < 0.035) {
        return { wrong: [nextCh, ch], correct: [ch, nextCh], spanLen: 2 };
      }
    }

    // 5. Adjacent QWERTY + ñ typo
    const baseLower = (ACCENT_BASE[ch] || ch).toLowerCase();
    const neighbors = QWERTY_NEIGHBORS[baseLower];
    if (neighbors && Math.random() < 0.045) {
      let nCh = neighbors[randInt(0, neighbors.length - 1)];
      if (isUpper) nCh = nCh.toUpperCase();
      const extra = overshootChars(text, pos + 1, Math.min(randInt(0, 2), remaining - 1), maxAllowed);
      return { wrong: [nCh, ...extra], correct: [ch], spanLen: 1 };
    }

    return null;
  }

  function clearBoxContent(box, isRich) {
    const doc = box.ownerDocument, win = doc.defaultView || window;
    if (isRich) {
      let ok = false;
      try {
        doc.execCommand?.("selectAll", false, null);
        ok = Boolean(doc.execCommand?.("delete", false, null));
      } catch (_) {}
      if (!ok || getRichBoxText(box) !== "") {
        box.textContent = "";
        box.dispatchEvent(makeInputEvent(win, "input", "deleteContentBackward", null, false));
      }
      return;
    }
    setNativeValue(box, "");
    box.dispatchEvent(makeInputEvent(win, "input", "deleteContentBackward", null, false));
  }

  async function syncBoxSession(box, focusTarget, text, state, isMq, isRich, stillFocused) {
    const session = typingSessions.get(box);
    const win = box.ownerDocument.defaultView || window;
    let changed = false;

    if (!session || session.text !== text) {
      if (!isMq && getBoxText(box) !== "") {
        clearBoxContent(box, isRich);
        changed = true;
      }
      return { index: 0, changed };
    }
    if (isMq) return { index: session.index, changed: false };

    const cur = getBoxText(box);
    const lcp = longestMatchingPrefix(cur, text);
    const tail = Array.from(cur.slice(lcp));
    if (!tail.length) return { index: lcp, changed: false };

    if (tail.length <= 12) {
      if (isRich) placeCaretAtEnd(box);
      else try { const len = (box.value ?? "").length; box.setSelectionRange(len, len); } catch (_) {}
      state.buf = cur;
      for (let i = 0; i < tail.length; i++) {
        if (!isHolding || !stillFocused()) break;
        await waitHold(randBell(65, 115));
        if (!isHolding || !stillFocused()) break;
        emitCharStep(box, focusTarget, "Backspace", state);
        changed = true;
      }
      return { index: longestMatchingPrefix(getBoxText(box), text), changed };
    }

    const clean = text.slice(0, lcp);
    if (isRich) { box.textContent = clean; placeCaretAtEnd(box); }
    else setNativeValue(box, clean);
    box.dispatchEvent(makeInputEvent(win, "input", "deleteContentBackward", null, false));
    return { index: lcp, changed: true };
  }

  async function executeMistake(box, focusTarget, text, index, prevCh, mistake, fastSet, state, stillFocused) {
    await waitHold(charDelay(text, index, prevCh, mistake.wrong[0], fastSet));
    if (!isHolding || !stillFocused()) return false;
    emitCharStep(box, focusTarget, mistake.wrong[0], state);
    let prev = mistake.wrong[0];
    for (let i = 1; i < mistake.wrong.length; i++) {
      if (!box.isConnected) return true;
      await sleep(charDelay(text, index + i, prev, mistake.wrong[i], fastSet));
      if (!box.isConnected) return true;
      emitCharStep(box, focusTarget, mistake.wrong[i], state);
      prev = mistake.wrong[i];
    }
    // Pause briefly to "notice" the typo before backspacing
    await sleep(randRange(180, 350));
    for (let i = 0; i < mistake.wrong.length; i++) {
      if (!box.isConnected) return true;
      await sleep(randRange(65, 115));
      if (!box.isConnected) return true;
      emitCharStep(box, focusTarget, "Backspace", state);
    }
    prev = prevCh;
    for (let i = 0; i < mistake.correct.length; i++) {
      if (!box.isConnected) return true;
      await sleep(randBell(80, 145));
      if (!box.isConnected) return true;
      emitCharStep(box, focusTarget, mistake.correct[i], state);
      prev = mistake.correct[i];
    }
    return true;
  }

  async function typeAnswerIntoBox(box, text) {
    const doc = box.ownerDocument, win = doc.defaultView || window;
    const isMq = Boolean(box.classList?.contains("mq-editable-field"));
    const isRich = !isMq && isRichTextBox(box);
    const focusTarget = isMq ? (box.querySelector("textarea") || box) : box;
    focusTarget.focus();

    const startActive = doc.activeElement;
    const trackFocus = hasBoxFocus(box, focusTarget);
    const stillFocused = () => box.isConnected && (trackFocus ? hasBoxFocus(box, focusTarget) : doc.activeElement === startActive);
    const onBlurCheck = () => {
      if (!stillFocused() && activeWake) { const w = activeWake; activeWake = null; w(); }
    };
    if (doc !== document) {
      doc.addEventListener("keyup", onDocKeyUp, true);
      win?.addEventListener("blur", pauseHold);
    }
    focusTarget.addEventListener("blur", onBlurCheck);

    const state = { buf: "" };
    let changed = false;

    try {
      const synced = await syncBoxSession(box, focusTarget, text, state, isMq, isRich, stillFocused);
      let index = synced.index;
      changed = synced.changed;

      if (!isMq) {
        if (isRich) placeCaretAtEnd(box);
        else {
          state.buf = box.value ?? "";
          try { const len = state.buf.length; box.setSelectionRange(len, len); } catch (_) {}
        }
      }
      if (index >= text.length) {
        typingSessions.delete(box);
        pendingRestart = false;
        return;
      }

      const fastSet = buildFastSet(text);
      const allowTypos = !isMathOrShortAnswer(text) && !isRestrictedInput(box);
      const rawMax = /^(INPUT|TEXTAREA)$/.test(tagOf(box)) ? box.maxLength : -1;
      const maxAllowed = typeof rawMax === "number" && rawMax > 0 ? rawMax : Infinity;
      let cooldown = 0;

      while (index < text.length && isHolding && stillFocused()) {
        pendingRestart = false;
        const ch = nextCharAt(text, index);
        const prevCh = index > 0 ? text[index - 1] : "";
        const mistake = (allowTypos && cooldown <= 0) ? planMistakeAt(text, index, maxAllowed) : null;

        if (mistake) {
          const ran = await executeMistake(box, focusTarget, text, index, prevCh, mistake, fastSet, state, stillFocused);
          if (!ran) break;
          changed = true;
          if (!box.isConnected) return;
          index += mistake.spanLen;
          cooldown = randInt(8, 14);
        } else {
          await waitHold(charDelay(text, index, prevCh, ch, fastSet));
          if (!isHolding || !stillFocused()) break;
          emitCharStep(box, focusTarget, ch, state);
          changed = true;
          index += ch.length;
          if (cooldown > 0) cooldown--;
        }
        typingSessions.set(box, { text, index });
      }

      if (index >= text.length) typingSessions.delete(box);
      else typingSessions.set(box, { text, index });
    } finally {
      focusTarget.removeEventListener("blur", onBlurCheck);
      if (doc !== document) {
        doc.removeEventListener("keyup", onDocKeyUp, true);
        win?.removeEventListener("blur", pauseHold);
      }
      if (changed && !isRich && box.isConnected) {
        (isMq ? focusTarget : box).dispatchEvent(new win.Event("change", { bubbles: true }));
      }
    }
  }

  // The dropdown option that matches the model's reply. Blank and "Choose…" placeholders never match,
  // and "4" picks 4 over 14: exact match first, then the option named as a whole word in the reply.
  const PLACEHOLDER_RE = /^(choose|select|pick)\b|^-+.*-+$|^\.{3}$|^…$/i;
  const optKey = t => (t || "").trim().toLowerCase().replace(/^["'(\[]+|[.,;:!?"')\]]+$/g, "").trim();
  const escapeRe = t => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const wordIn = (hay, needle) => new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(needle)}($|[^\\p{L}\\p{N}])`, "u").test(hay);

  function bestOption(options, reply) {
    const real = options.filter(o => optKey(o.text) && !PLACEHOLDER_RE.test(o.text.trim()));
    const norm = optKey(reply), head = optKey(reply.replace(/\s*[([—–:-].*$/, ""));
    if (!norm) return null;
    return real.find(o => optKey(o.text) === norm || (o.value && optKey(o.value) === norm))
      || real.find(o => optKey(o.text) === head)
      || real.filter(o => wordIn(norm, optKey(o.text))).sort((a, b) => b.text.length - a.text.length)[0]
      || (norm.length >= 3 && real.find(o => wordIn(optKey(o.text), norm)))
      || null;
  }

  function clickLikeUser(el) {
    const win = el.ownerDocument.defaultView;
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
      const Ev = type.startsWith("pointer") && win.PointerEvent ? win.PointerEvent : win.MouseEvent;
      el.dispatchEvent(new Ev(type, { bubbles: true, cancelable: true, view: win }));
    }
  }

  // <div role="combobox">: open it, then click the matching option in its listbox
  async function fillCombobox(el, text) {
    const inner = el.querySelector?.("input,textarea");
    if (inner) return fillAnswerBox(inner, text);
    const doc = el.ownerDocument;
    const listFor = () => {
      const ids = `${el.getAttribute("aria-controls") || ""} ${el.getAttribute("aria-owns") || ""}`.trim().split(/\s+/).filter(Boolean);
      const lists = ids.map(id => doc.getElementById(id)).filter(Boolean);
      if (!lists.length) lists.push(...[...doc.querySelectorAll('[role="listbox"]')].filter(l => l.getClientRects().length));
      return lists.flatMap(l => [...l.querySelectorAll('[role="option"]')]).filter(o => o.getClientRects().length && o.getAttribute("aria-disabled") !== "true");
    };
    el.focus?.();
    if (!listFor().length) { clickLikeUser(el); await new Promise(r => setTimeout(r, 60)); }
    const match = bestOption(listFor().map(o => ({ el: o, text: cleanText(o), value: o.getAttribute("data-value") || "" })), text);
    if (!match) return false;
    match.el.scrollIntoView?.({ block: "nearest" });
    clickLikeUser(match.el);
    return true;
  }

  async function fillAnswerBox(el, text) {
    if (el.tagName === "SELECT") {
      const match = bestOption([...el.options].filter(o => !o.disabled), text);
      if (!match) return false;
      el.focus();
      el.value = match.value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }
    if (el.getAttribute("role") === "combobox" && !/^(INPUT|TEXTAREA)$/.test(el.tagName) && !isContentEditableEl(el)) {
      return fillCombobox(el, text);
    }
    if (el.tagName === "MATH-FIELD") {
      el.focus();
      el.value = text;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }
    await typeAnswerIntoBox(el, text);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.cssText = "position:fixed;left:-9999px;top:-9999px;opacity:0;";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    }
  }

  function getCopyableAnswer() {
    if (boxAnswers.size) {
      const box = findAnswerBox();
      if (box && boxAnswers.has(box)) return boxAnswers.get(box);
      return [...boxAnswers.values()].join("\n");
    }
    return typeAnswer || lastAnswer;
  }

  async function runCopyAnswer() {
    const text = getCopyableAnswer();
    if (!text) { console.log("[ss] copy: no answer from the last solve"); return; }
    const ok = await copyText(text);
    console.log("[ss] copy:", ok ? "ok" : "failed", JSON.stringify(text.slice(0, 120)));
    if (ok) await flashCopied();
  }

  async function flashCopied() {
    if (visible) elCounter.textContent = "copied";
    for (let i = 0; i < 2; i++) {
      setBusy(true); await new Promise(r => setTimeout(r, 120));
      setBusy(false); await new Promise(r => setTimeout(r, 120));
    }
  }

  async function runTypeAnswer() {
    shownPass++;
    if (!typeAnswer && !lastAnswer && !boxAnswers.size) { console.log("[ss] alt+t: no typed answer from the last solve"); return; }
    const box = findAnswerBox();
    if (!box) { console.log("[ss] alt+t: no fillable box found, copying to clipboard"); await runCopyAnswer(); return; }
    const text = boxAnswers.size ? boxAnswers.get(box) : (typeAnswer || lastAnswer);
    if (!text) { console.log("[ss] alt+t: no answer for that box, click into the one you want or scroll it to the middle"); return; }
    console.log("[ss] alt+t: typing", JSON.stringify(text), "into", box.tagName, box.type || "", box.id || box.className || "");
    setBusy(true);
    try {
      if (await fillAnswerBox(box, text) === false) throw new Error("no matching option");
      console.log("[ss] alt+t: box value is now", JSON.stringify(box.value ?? box.textContent));
    } catch (e) {
      console.log("[ss] alt+t: couldn't type into that box, copying instead", e);
      if (await copyText(text)) flashCopied();
    } finally { setBusy(false); }
  }

  function startHoldType() {
    isHolding = true;
    if (typingTask) { pendingRestart = true; return; }
    pendingRestart = false;
    typingTask = runTypeAnswer().finally(() => {
      typingTask = null;
      if (pendingRestart && isHolding) startHoldType();
    });
  }

  function selectOptionsText(el) {
    if (el.tagName !== "SELECT") return "";
    return [...el.options].filter(o => !o.disabled && o.text.trim() && !PLACEHOLDER_RE.test(o.text.trim())).map(o => o.text.trim()).join(" | ");
  }

  function boxKind(el) {
    const opts = selectOptionsText(el);
    if (opts) return `dropdown, reply with exact option text: ${opts} | `;
    if (isLongForm(el)) return "written response box, reply with the full answer on one line | ";
    return "";
  }

  // ── Answer box format hints ───────────────────────────────
  // What the box itself says about the answer it wants: its attributes, a unit printed next to it, and
  // rounding rules from the text around it. Without these the model types "12.5 cm" into a box that
  // already has "cm" after it, or 12.5 where the page asked for the nearest whole number.
  const UNIT_WORDS = new Set(("% ‰ ° °C °F $ € £ ¥ ¢ ₹ mm cm m km in ft yd mi mg g kg lb lbs oz mL ml L kL s sec ms min h hr hrs " +
    "mph kph N kN J kJ cal kcal W kW Pa kPa atm mmHg mol M K Hz kHz V mA Ω eV units unit degrees degree percent dollars cents " +
    "seconds minutes hours days weeks years meters metres centimeters kilometers millimeters inches feet yards miles grams " +
    "kilograms pounds ounces liters litres milliliters gallons cups").split(" "));

  // "cm²", "m/s", "%", "square units" from the start of the text after a box; "$" from the end of the text before it
  function unitToken(text, side) {
    const t = (text || "").trim();
    if (side === "before") return /[$€£¥₹]$/.test(t) ? t.slice(-1) : "";
    const m = t.match(/^((?:sq\.?|square|cu\.?|cubic)\s+)?([^\s,;:!?()]+?)(\^?[23]|[²³])?\.?(?=[\s,;:!?)]|$)/);
    if (!m) return "";
    if (!m[2].split("/").every(u => UNIT_WORDS.has(u) || (u.length > 2 && UNIT_WORDS.has(u.toLowerCase())))) return "";
    // one-letter units and "in" are words or variables too ("m and n", "in the table"): only on their own
    const alone = /^[\s.,;:!?)]*$/.test(t.slice(m[0].length));
    if (!m[1] && !m[3] && !alone && (m[2] === "in" || /^[a-zA-Z]$/.test(m[2]))) return "";
    return m[0].replace(/\.$/, "");
  }

  // the text printed right next to a box, from its own siblings or its wrapper's (stops at another box)
  function besideBox(el, side) {
    const step = side === "after" ? "nextSibling" : "previousSibling";
    for (let n = el, depth = 0; n && depth < 3 && tagOf(n) !== "BODY"; n = n.parentElement, depth++) {
      if (depth && n.querySelectorAll(ANSWER_BOX_SELECTOR).length > 1) break;
      for (let s = n[step]; s; s = s[step]) {
        if (s.nodeType === 1 && (s.matches(ANSWER_BOX_SELECTOR) || s.querySelector(ANSWER_BOX_SELECTOR))) return "";
        const t = s.nodeType === 3 ? s.nodeValue : s.nodeType === 1 && !SKIP_TEXT_TAGS.has(tagOf(s)) ? cleanText(s) : "";
        if (!t || !t.trim()) continue;
        // a short <span>cm</span> or input-group addon is a label; a whole next paragraph isn't
        if (s.nodeType === 1 && t.trim().length > 16) return "";
        return side === "after" ? t.trim().slice(0, 24) : t.trim().slice(-24);
      }
    }
    return "";
  }

  const FORMAT_RULE_RES = [
    /\bround(?:ed|ing)?\b[^.;\n]{0,40}?\b(?:to|the)\s+(?:the\s+)?nearest\s+(?:whole(?:\s+number)?|integer|tenths?|hundredths?|thousandths?|ten-thousandths?|tens?|hundreds?|thousands?|cents?|dollars?|degrees?|percent|units?)\b/i,
    /\b(?:nearest|closest)\s+(?:whole\s+number|integer|tenth|hundredth|thousandth|cent|degree|percent)\b/i,
    /\b(?:\d+|one|two|three|four|five|six)\s+(?:decimal\s+places?|significant\s+(?:figures|digits)|sig\.?\s*figs?)\b/i,
    /\b(?:in|as)\s+(?:an?\s+)?(?:simplest\s+(?:radical\s+)?form|lowest\s+terms|(?:improper|mixed|proper)\s+(?:fraction|number)|fraction|decimal|percent(?:age)?|whole\s+number|integer|scientific\s+notation|exact\s+(?:form|value|answer)|radical\s+form|terms\s+of\s+(?:π|pi)|slope[-\s]intercept\s+form|point[-\s]slope\s+form|standard\s+form|vertex\s+form|factored\s+form|interval\s+notation|set[-\s]builder\s+notation|radians|degrees)\b/i,
    /\bdo\s+not\s+(?:round|include\s+(?:the\s+)?(?:units|commas|spaces|dollar\s+signs?|percent\s+signs?))\b/i,
    /\binclude\s+(?:the\s+)?units\b/i,
    /\b(?:no|without)\s+(?:units|commas|spaces)\b/i,
    /\buse\s+(?:π|pi|g)\s*(?:=|≈)\s*[\d.]+/i,
  ];

  // "round to the nearest tenth", "as a fraction in simplest form", "2 decimal places" -> at most 3 short rules
  function formatRules(text) {
    const found = [];
    for (const re of FORMAT_RULE_RES) {
      const m = (text || "").match(re);
      if (m) found.push(m[0].replace(/\s+/g, " ").trim());
    }
    const lower = found.map(f => f.toLowerCase());
    return found.filter((f, i) => !lower.some((o, j) => j !== i && o.includes(lower[i]) && (o !== lower[i] || j < i))).slice(0, 3);
  }

  const GENERIC_HINT_RE = /^(?:(?:type|enter|write|input|add|your|an|the|answer|response|text|value|here|\.{3}|…)\s*)*$/i;

  function boxHints(el, context = "") {
    const attr = n => (el.getAttribute?.(n) || "").trim();
    const hints = [];
    const type = attr("type").toLowerCase();
    if (type === "number" || /^(?:numeric|decimal)$/i.test(attr("inputmode"))) hints.push("numbers only");
    const step = attr("step");
    if (/^\d*\.?\d+$/.test(step) && +step > 0) {
      const places = (step.split(".")[1] || "").length;
      hints.push(+step === 1 ? "whole numbers (step 1)" : places ? `${places} decimal place${places > 1 ? "s" : ""} (step ${step})` : `steps of ${step}`);
    }
    if (attr("min") || attr("max")) hints.push(`between ${attr("min") || "…"} and ${attr("max") || "…"}`);
    const maxLen = +attr("maxlength");
    if (maxLen > 0 && maxLen < 10000) hints.push(`max ${maxLen} characters`);
    if (attr("pattern")) hints.push(`must match the pattern ${attr("pattern").slice(0, 60)}`);
    const placeholder = attr("placeholder") || attr("data-placeholder") || attr("aria-placeholder");
    if (placeholder && !GENERIC_HINT_RE.test(placeholder)) hints.push(`placeholder "${placeholder.slice(0, 60)}"`);
    const label = attr("aria-label") || attr("title");
    if (label && label.length <= 80 && !GENERIC_HINT_RE.test(label) && !context.includes(label)) hints.push(`labelled "${label}"`);
    const before = unitToken(besideBox(el, "before"), "before");
    const after = unitToken(besideBox(el, "after"), "after");
    if (before) hints.push(`"${before}" printed before the box`);
    if (after) hints.push(`"${after}" printed after the box`);
    const described = attr("aria-describedby").split(/\s+/).filter(Boolean)
      .map(id => el.ownerDocument.getElementById(id)).filter(Boolean).map(cleanText).join(" ");
    const rules = formatRules(`${context} ${described} ${label} ${placeholder}`);
    if (rules.length) hints.push(`the page says: ${rules.join("; ")}`);
    return hints.join(", ");
  }

  // one box in the FILL-IN BOXES list: kind, format hints, then the text around it
  function boxLine(el, n, boxes) {
    const context = boxContext(el, boxes);
    const hints = boxHints(el, context);
    return `BOX ${n} (${boxKind(el)}${hints ? `format: ${hints} | ` : ""}nearby text: ${context || "none"})`;
  }

  // rules written once for the whole worksheet ("Round all answers to the nearest hundredth."): only from
  // lines that aren't some box's own text, those are already on that box's line
  function pageRulesLine(text, boxes) {
    const contexts = boxes.map(el => boxContext(el, boxes));
    const loose = text.split("\n").filter(line => !contexts.some(c => c.includes(line.trim()))).join("\n");
    const rules = formatRules(loose);
    return rules.length ? `FORMAT RULES ON THIS PAGE: ${rules.join("; ")}\n` : "";
  }

  function domOrderSort(a, b) {
    if (a === b) return 0;
    const pos = a.compareDocumentPosition(b);
    return pos & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : pos & Node.DOCUMENT_POSITION_PRECEDING ? 1 : 0;
  }

  // Page with several fill-in boxes (e.g. a list of Spanish questions): one request, one answer per box
  async function runBlanksSolve(boxes, ctx) {
    boxes = boxes.sort(domOrderSort);
    const list = boxes.map((el, i) => boxLine(el, i + 1, boxes)).join("\n");
    const text = getPageText();
    const pageText = `${ctx.text}${text}\n\n${pageRulesLine(text, boxes)}FILL-IN BOXES (top to bottom):\n${list}`;
    const raw = await solveWithWorker(pageText, blanksPrompt, ctx.images);
    console.log("[ss] blanks reply:", JSON.stringify(raw.slice(0, 600)));
    const answers = [];
    for (const m of raw.matchAll(/^\s*BOX\s*(\d+)\s*[:.)-]\s*(.+)$/gim)) {
      const i = +m[1] - 1, text = m[2].trim();
      if (boxes[i] && text && !/^none$/i.test(text)) { boxAnswers.set(boxes[i], text); answers[i] = text; }
    }
    if (!boxAnswers.size) return false;
    setStepsWithWork(boxes.map((_, i) => `${i + 1}. ${escapeHtml(answers[i] || "—")}`), raw, boxes.length);
    return true;
  }

  // Mixed page (boxes, dropdowns, and/or multiple choice questions): solve everything in one request
  async function runMixedSolve(items, ctx) {
    const allBoxEls = items.filter(it => it.kind === "box").map(it => it.el);
    const allChoiceGroups = items.filter(it => it.kind === "choice").map(it => it.els);
    const list = items.map((it, i) => {
      if (it.kind === "choice") {
        const opts = it.options.map(o => `${o.letter}. ${o.text.slice(0, 80)}`).join(" ; ");
        return `BOX ${i + 1} (${it.multi ? "select all that apply, reply with comma-separated option letters" : "multiple choice, reply with the option letter only"}. question: ${groupContext(it.els, allChoiceGroups)} | OPTIONS: ${opts})`;
      }
      return boxLine(it.el, i + 1, allBoxEls);
    }).join("\n");
    const text = getPageText();
    const raw = await solveWithWorker(`${ctx.text}${text}\n\n${pageRulesLine(text, allBoxEls)}FILL-IN BOXES (top to bottom):\n${list}`, blanksPrompt, ctx.images);
    console.log("[ss] mixed reply:", JSON.stringify(raw.slice(0, 600)));
    const picks = [], summary = [];
    for (const m of raw.matchAll(/^\s*BOX\s*(\d+)\s*[:.)-]\s*(.+)$/gim)) {
      const idx = +m[1] - 1, it = items[idx];
      if (!it) continue;
      const reply = m[2].trim();
      if (it.kind === "choice") {
        if (it.multi) {
          const pickedLetters = parseLetterList(reply);
          const opts = pickedLetters.map(l => it.options.find(o => o.letter === l)).filter(Boolean);
          if (opts.length) { opts.forEach(o => picks.push(o.el)); summary[idx] = opts.map(o => o.letter).join(","); }
        } else {
          const letter = reply.match(/^\(?([A-Ha-h])\b/)?.[1]?.toUpperCase();
          const opt = it.options.find(o => o.letter === letter)
            || it.options.find(o => o.text && reply.toLowerCase().includes(o.text.toLowerCase()));
          if (opt) { picks.push(opt.el); summary[idx] = opt.letter; }
        }
      } else if (reply && !/^none$/i.test(reply)) {
        boxAnswers.set(it.el, reply);
        summary[idx] = reply;
      }
    }
    if (!picks.length && !boxAnswers.size) return false;
    if (picks.length) markChoices(picks);
    setStepsWithWork([
      `<span style="font-size:8px;color:rgba(0,0,0,0.35);display:block;text-align:right;letter-spacing:0.08em;font-family:monospace">ans</span>${items.map((_, i) => `${i + 1}. ${escapeHtml(summary[i] || "—")}`).join(" ")}`
    ], raw, items.length);
    return true;
  }

  // ── Snapshots (multi-part questions) ──────────────────────
  // Alt+P stores the current page; the next Alt+S solves with all of them as context
  let snapshots = [];

  async function takeSnapshot() {
    setBusy(true);
    try {
      snapshots.push({ text: getPageText(), images: await getPageImages() });
      console.log("[ss] snapshot", snapshots.length);
    } finally { setBusy(false); }
    // two quick blinks confirm the capture
    for (let i = 0; i < 2; i++) {
      setBusy(true); await new Promise(r => setTimeout(r, 150));
      setBusy(false); await new Promise(r => setTimeout(r, 150));
    }
  }

  function takeSnapshots() {
    const taken = snapshots;
    snapshots = [];
    if (!taken.length) return { text: "", images: [] };
    const seen = new Set();
    const parts = taken.map((snap, i) => {
      const lines = snap.text.split("\n").filter(l => l.startsWith("|") || !seen.has(l.toLowerCase()) && seen.add(l.toLowerCase()));
      return `EARLIER PART ${i + 1}:\n${lines.join("\n")}`;
    });
    return {
      text: `${parts.join("\n\n")}\n\nCURRENT PART (answer this one, using the earlier parts as context):\n`,
      // a snapshot's pictures say which earlier part they came from; a pasted screenshot has no text of its own
      images: taken.flatMap((snap, i) => snap.images.map(img => snap.text
        ? { ...img, near: `EARLIER PART ${i + 1}${img.near ? `: ${img.near}` : ""}` }
        : img))
    };
  }

  // ── Solve ─────────────────────────────────────────────────
  async function runSolve() {
    shownPass++;
    setBusy(true);
    try { await solveCurrentPage(); } finally { setBusy(false); }
  }

  async function solveCurrentPage() {
    pauseHold();
    typingSessions = new WeakMap();
    clearChoiceMarks();
    steps = []; workStart = 0; currentStep = 0; stepsRevealed = false; typeAnswer = ""; lastAnswer = ""; boxAnswers = new Map();
    hide();
    const ctx = takeSnapshots();
    const allBoxes = findAnswerBoxes();
    let groups = findAllChoiceGroups(1);
    // Drop boxes that live inside a detected choice group (e.g. "Other" input inside radio group)
    const boxes = allBoxes.filter(b => !groups.some(g => g.some(el => el.contains(b))));
    // one essay box next to a loose row of buttons: the buttons are page furniture, give the essay the full solve
    const essayOnly = boxes.length === 1 && isLongForm(boxes[0]) && [groupsFromSiblings, groupsFromAriaAndButtons].includes(groups.strategy);
    if (essayOnly) groups = [];
    console.log("[ss] detected:", boxes.length, "boxes,", groups.length, "choice groups");

    // a lone dropdown goes through the fill-in path so the model sees its options and Alt+T can pick one
    const loneDropdown = boxes.length === 1 && !groups.length && tagOf(boxes[0]) === "SELECT";

    // 2+ items of any mix (multiple boxes, multiple MCQs, or mixed MCQ + box/dropdown)
    if (boxes.length + groups.length >= 2 || loneDropdown) {
      if (groups.length === 0) {
        try {
          if (await runBlanksSolve(boxes, ctx)) {
            currentStep = 0;
            stepsRevealed = true;
            await renderStep();
            clearTimeout(autoHideTimer);
            autoHideTimer = setTimeout(hide, AUTO_HIDE_MS);
            return;
          }
        } catch (e) {
          if (e.fromWorker) return showError(e);
          console.log("[ss] blanks failed", e);
        }
      } else if (boxes.length === 0) {
        try { if (await runAllChoicesSolve(groups, ctx)) return; }
        catch (e) {
          if (e.fromWorker) return showError(e);
          console.log("[ss] multi-choice failed", e);
        }
      } else {
        const items = [
          ...boxes.map(el => ({ kind: "box", anchor: el, el })),
          ...groups.map(els => ({
            kind: "choice",
            anchor: els[0],
            els,
            multi: isMultiChoice(els),
            options: els.map((el, i) => ({ el, letter: String.fromCharCode(65 + i), text: cleanText(el).replace(/^\(?[A-Ha-h][.):]\s*/, "") }))
          }))
        ].sort((a, b) => domOrderSort(a.anchor, b.anchor));
        try {
          if (await runMixedSolve(items, ctx)) {
            if (boxAnswers.size) {
              currentStep = 0;
              stepsRevealed = true;
              await renderStep();
              clearTimeout(autoHideTimer);
              autoHideTimer = setTimeout(hide, AUTO_HIDE_MS);
            }
            return;
          }
        } catch (e) {
          if (e.fromWorker) return showError(e);
          console.log("[ss] mixed failed", e);
        }
      }
    }

    const choices = essayOnly ? null : groups.length === 1
      ? groups[0].map((el, i) => ({ el, letter: String.fromCharCode(65 + i), text: cleanText(el).replace(/^\(?[A-Ha-h][.):]\s*/, "") }))
      : findChoiceGroup();
    if (!choices) console.log("[ss] no multiple choice group found");
    if (choices) {
      try {
        const pageText = ctx.text + getPageText();
        if (await runChoiceSolve(choices, pageText, ctx.images)) return;
      } catch (e) {
        if (e.fromWorker) return showError(e);
        console.log("[ss] mcq failed", e);
      }
    }
    // stays hidden while solving; Alt+H reveals the answer
    elStep.style.color = "rgba(0,0,0,1)";
    elCounter.textContent = "";
    steps = []; workStart = 0; currentStep = 0; stepsRevealed = false;

    try {
      let pageText = ctx.text + getPageText();
      let pageImages = null;
      if (pageText.trim().length < 20) {
        // next to no text: the question is probably a picture (a canvas, a scanned worksheet), so look before giving up
        pageImages = await getPageImages();
        if (ctx.images.length || pageImages.length) {
          pageText = `${pageText.trim() ? `${pageText.trim()}\n` : ""}Solve the question shown in the attached image(s).`;
        }
      }
      if (pageText.trim().length < 20) {
        elStep.innerHTML = `<span style="color:rgba(0,0,0,0.4);font-size:11px;font-family:monospace">no text found</span>`;
        show();
        return;
      }
      // the one box Alt+T will type into: its format decides what TYPE: should look like
      // (with one box on the page, a rounding rule anywhere on it is about that box)
      const format = boxes.length === 1 ? boxHints(boxes[0], `${boxContext(boxes[0], boxes)}\n${pageText}`) : "";
      if (format) pageText += `\n\nANSWER BOX FORMAT: ${format}`;
      const raw = await solveWithWorker(pageText, undefined, ctx.images, false, pageImages);
      const parsed = parseResponse(raw);
      console.log("[ss] solve reply:", JSON.stringify(raw.slice(0, 300)), "-> type:", JSON.stringify(parsed.type));
      if (!parsed.answer && !parsed.steps.length) {
        elStep.innerHTML = `<span style="color:rgba(0,0,0,0.4);font-size:11px;font-family:monospace">no answer found</span>`;
        show();
        return;
      }
      steps = [
        `<span style="font-size:8px;color:rgba(0,0,0,0.35);display:block;text-align:right;letter-spacing:0.08em;font-family:monospace">ans</span>${mathHtml(parsed.answer)}`,
        ...parsed.steps.map(mathHtml)
      ];
      typeAnswer = parsed.type;
      lastAnswer = plainAnswer(parsed.answer);
      currentStep = 0;
      await renderStep();
      root.style.setProperty("opacity", "1", "important");
      clearTimeout(autoHideTimer);
      autoHideTimer = setTimeout(hide, AUTO_HIDE_MS);
    } catch (e) {
      showError(e);
    }
  }

  // ── Paste image snapshot (for cross-origin iframes / PDFs) ─
  document.addEventListener("paste", (e) => {
    if (e.target?.closest?.('input,textarea,[contenteditable],[role="textbox"]')) return;
    const item = [...(e.clipboardData?.items || [])].find(it => it.type.startsWith("image/"));
    if (!item) return;
    const file = item.getAsFile();
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      if (typeof reader.result !== "string") return;
      snapshots.push({ text: "", images: [{ src: reader.result, near: "pasted screenshot" }] });
      console.log("[ss] pasted image snapshot", snapshots.length);
      for (let i = 0; i < 2; i++) {
        setBusy(true); await new Promise(r => setTimeout(r, 150));
        setBusy(false); await new Promise(r => setTimeout(r, 150));
      }
    };
    reader.readAsDataURL(file);
  });

  // ── Keys ──────────────────────────────────────────────────
  const keyLetter = e => /^Key[A-Z]$/.test(e.code || "") ? e.code.slice(3).toLowerCase() : (e.key || "").toLowerCase();
  const isAltKeyEvent = e => e.key === "Alt" || e.key === "AltGraph" || /^Alt/.test(e.code || "");

  function onDocKeyUp(e) {
    if (ownEvents.has(e) || !isHolding) return;
    if (keyLetter(e) === "t" || isAltKeyEvent(e) || !e.altKey) pauseHold();
  }

  document.addEventListener("keydown", (e) => {
    if (ownEvents.has(e)) return;
    // use the physical key so mac option+letter (which types ß, ∂, etc) still works
    const k = keyLetter(e);
    if (e.ctrlKey && !e.altKey && !e.metaKey && k === "n") { e.preventDefault(); nextStep(); return; }
    if (e.ctrlKey && !e.altKey && !e.metaKey && k === "t") { e.preventDefault(); runCopyAnswer(); return; }
    if (!e.altKey) return;
    if (k === "s") { e.preventDefault(); runSolve(); }
    if (k === "p") { e.preventDefault(); takeSnapshot(); }
    if (k === "n") { e.preventDefault(); nextStep(); }
    if (k === "b") { e.preventDefault(); prevStep(); }
    if (k === "v") { e.preventDefault(); toggleVisible(); }
    if (k === "h") { e.preventDefault(); steps.length ? toggleSteps() : toggleVisible(); }
    if (k === "t") { e.preventDefault(); if (e.repeat) return; startHoldType(); }
    if (k === "c") { e.preventDefault(); runCopyAnswer(); }
  });
  document.addEventListener("keyup", onDocKeyUp, true);
  window.addEventListener("blur", pauseHold);

})();
