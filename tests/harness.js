// Loads the solver into a jsdom page with a fake worker, so key presses can be checked without a browser.
// jsdom has no layout, so every rendered element gets a made-up box: one row per element in document
// order (top = index * 30), and nothing for display:none / display:contents, like a real browser.
const { JSDOM, VirtualConsole } = require("jsdom");
const fs = require("fs");
const path = require("path");

const BUILT = process.argv.includes("--built");
// the built file already carries Temml; for src.js, wrap it the same way the build does
const read = f => fs.readFileSync(path.join(__dirname, "..", "v2", f), "utf8");
const SRC = BUILT ? read("obs.js") : `(function(){\n${read("vendor/temml.min.js")}\n${read("src.js")}\n})();`;
const ROW = 30;

const unhandled = [];
process.on("unhandledRejection", e => unhandled.push(e));

const sleep = ms => new Promise(r => setTimeout(r, ms));

function installLayout(win) {
  const { Element } = win;
  const hidden = el => {
    for (let n = el; n; n = n.parentElement || n.getRootNode?.().host) {
      if (n.ownerDocument.defaultView.getComputedStyle(n).display === "none") return true;
    }
    return false;
  };
  const rectFor = el => {
    const rootNode = el.getRootNode();
    const idx = [...rootNode.querySelectorAll("*")].indexOf(el);
    const top = (rootNode.host ? 2000 : 0) + idx * ROW;
    return { x: 50, y: top, left: 50, top, width: 400, height: 20, right: 450, bottom: top + 20 };
  };
  const zero = { x: 0, y: 0, left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
  const invisible = el => !el.isConnected || hidden(el)
    || el.ownerDocument.defaultView.getComputedStyle(el).display === "contents";
  Element.prototype.getBoundingClientRect = function () { return invisible(this) ? zero : rectFor(this); };
  Element.prototype.getClientRects = function () { return invisible(this) ? [] : [rectFor(this)]; };
  Object.defineProperty(win, "innerHeight", { value: 100000, configurable: true });
  Object.defineProperty(win, "innerWidth", { value: 1200, configurable: true });
}

// reply: (body) => string the fake worker sends back as `result`
async function load(html, { reply = () => "ANSWER: 4\nTYPE: 4\nSTEP: x", setup, bodyAttrs = "" } = {}) {
  const errors = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", e => errors.push(e.message || String(e)));
  if (process.env.SS_DEBUG) vc.on("log", (...a) => console.log("   page:", ...a));
  const dom = new JSDOM(`<!DOCTYPE html><html><head></head><body ${bodyAttrs}>${html}</body></html>`, {
    runScripts: "outside-only", pretendToBeVisual: true, virtualConsole: vc, url: "https://school.example/quiz",
  });
  const win = dom.window, doc = win.document;
  installLayout(win);
  // same-origin iframes get the same fake layout
  doc.querySelectorAll("iframe").forEach(f => f.contentWindow && installLayout(f.contentWindow));

  const calls = [];
  win.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    const result = reply(body);
    return { ok: true, status: 200, json: async () => ({ result }) };
  };
  const clipboard = [];
  Object.defineProperty(win.navigator, "clipboard", { value: { writeText: async t => { clipboard.push(t); } }, configurable: true });
  doc.execCommand = () => false;
  if (setup) await setup(win, doc);

  const before = unhandled.length;
  win.eval(SRC);

  const isBusy = () => [...doc.body.children].some(n => n.style.width === "6px" && n.style.height === "6px" && n.style.display === "block");
  const waitIdle = async (timeout = 20000) => {
    const deadline = Date.now() + timeout;
    while (isBusy() && Date.now() < deadline) await sleep(20);
    if (isBusy()) throw new Error("timed out waiting for bookmarklet idle");
  };
  const keyProps = (code, mods = {}) => code === "Alt"
    ? { code: "AltLeft", key: "Alt", bubbles: true, ...mods }
    : { code: `Key${code}`, key: code.toLowerCase(), bubbles: true, ...mods };
  const keyDown = (code, mods = { altKey: true }) => doc.dispatchEvent(new win.KeyboardEvent("keydown", keyProps(code, mods)));
  const keyUp = (code, mods = { altKey: true }) => doc.dispatchEvent(new win.KeyboardEvent("keyup", keyProps(code, mods)));

  const press = async (code, mods = { altKey: true }) => {
    keyDown(code, mods);
    await sleep(120);
    if (code === "T" && mods.altKey !== false) await waitIdle();
    keyUp(code, mods);
  };

  // which page elements currently have a dash next to them
  const marked = () => {
    const dashes = [...doc.body.children].filter(n => n.textContent === "-" && n.style.position === "fixed" && n.style.display === "block");
    const all = [...doc.querySelectorAll("*")];
    return dashes.map(d => {
      const top = parseFloat(d.style.top);
      return all.find(el => Math.abs(el.getBoundingClientRect().top + 10 - 10 - top) < 1);
    });
  };

  return {
    win, doc, calls, clipboard, press, keyDown, keyUp, waitIdle, isBusy, marked,
    errors: () => [...errors, ...unhandled.slice(before).map(e => e?.message || String(e))],
    last: () => calls[calls.length - 1],
    close: () => win.close(),
  };
}

module.exports = { load, sleep, BUILT };
