const MODEL = "gemini-3.8-flash";

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
  });

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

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

    const { pageText, images, mode } = body;

    if (!pageText || pageText.length < 20) {
      return json({ error: "No page text provided" }, 400);
    }

    if (!env.GEMINI_API_KEY) {
      return json({ error: "GEMINI_API_KEY secret is not set in Cloudflare" }, 500);
    }

    const imageParts = (await Promise.all((Array.isArray(images) ? images : []).slice(0, 8).map(imagePart))).filter(Boolean);

    const solvePrompt = `You are an expert tutor. Find and answer any questions in the page text below. If it has EARLIER PART sections, they are context from previous parts of the same problem; answer the CURRENT PART.
${imageParts.length ? "\nImages of the charts/figures on the page are attached. Read values, labels and shapes from them; they are part of the question.\n" : ""}
PRECISION:
- Never round or truncate any intermediate value, keep all decimal places until the final step
- For e^x: use at least 10 decimal places
- For (1 + r/n)^(nt): always compute using e^(nt x ln(1 + r/n)) for maximum precision
- Double-check all exponent calculations step by step
- When rounding the final answer, round to the closest value (up OR down, whichever is nearer)

FORMAT:
- Start response directly with ANSWER: — no intro text or preamble ever
- If page text is pure unreadable gibberish with no recognizable words or math, respond with:
  "ANSWER: Could not read page clearly."
- Use LaTeX math notation for ALL equations, wrapped in $...$
- Format EVERY response EXACTLY like this (each on its own line, nothing else):

ANSWER: [final answer]
TYPE: [the literal plain text a student would type or paste into the answer box for this question — no LaTeX, no $ signs, no units unless the box asks for them. For short/math boxes give the exact value (e.g. x=5, 3/4, 2.47, mitochondria). For free-response, explanation, or short-essay questions, write the full clear plain-text response ready to paste. Write NONE only if the question cannot be answered in text (e.g. drawing a graph or plotting points)]
STEP: [formula in LaTeX]
STEP: [plug in numbers in LaTeX]
STEP: [simplify in LaTeX]
STEP: [simplify further in LaTeX]
STEP: [final calculation in LaTeX]
STEP: [rounded answer]

- Each STEP line shows ONE small change from the previous step
- No labels, no extra words, no blank lines — just ANSWER: and STEP: lines
- For written subjects: each STEP is one short sentence, no LaTeX needed
- Extract questions only, ignore all navigation, ads, and irrelevant page content

PAGE TEXT:
${pageText}`;

    // multiple choice only needs the letter, so skip the long worked solution
    const choicePrompt = `You are an expert tutor. Pick the single correct option from OPTIONS for the question below.${imageParts.length ? " Attached images are part of the question." : ""}
Reply with exactly two lines and nothing else:
CHOICE: [letter only]
STEP: [one-line reason]

PAGE TEXT:
${pageText}`;

    // several fill-in boxes on one page (e.g. a list of vocab/translation questions)
    const blanksPrompt = `You are an expert tutor. The page below has several fill-in answer boxes, listed at the end under FILL-IN BOXES with the text nearest each one. Work out the correct answer for EACH box.${imageParts.length ? " Attached images are part of the questions." : ""}
Reply with exactly one line per box and nothing else:
BOX 1: [exactly what the student should type]
BOX 2: [exactly what the student should type]

- Type only the answer itself: no explanation, no LaTeX, no $ signs, no quotes
- For language questions answer in the target language with correct accents and spelling
- Keep the same numbering as the list; if a box has no determinable answer write BOX n: NONE

PAGE TEXT:
${pageText}`;

    const isChoice = mode === "choice";
    const fullPrompt = isChoice ? choicePrompt : mode === "blanks" ? blanksPrompt : solvePrompt;

    try {
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${env.GEMINI_API_KEY}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ parts: [{ text: fullPrompt }, ...imageParts] }],
            generationConfig: {
              temperature: 0,
              maxOutputTokens: isChoice ? 2048 : 4096,
              thinkingConfig: { thinkingBudget: 1024 },
            },
          }),
        }
      );

      const data = await response.json();

      if (!response.ok) return json({ error: "Gemini API error", details: data }, 500);

      const candidate = data?.candidates?.[0];
      const finishReason = candidate?.finishReason;
      if (finishReason === "MAX_TOKENS") {
        return json({ error: "Gemini response truncated (MAX_TOKENS)", finishReason, raw: data }, 500);
      }

      const parts = candidate?.content?.parts || [];
      const text = parts
        .filter((part) => !part.thought && typeof part.text === "string")
        .map((part) => part.text)
        .join("");

      if (!text) {
        return json(
          {
            error:
              finishReason && finishReason !== "STOP"
                ? `Empty Gemini response (${finishReason})`
                : "Empty Gemini response",
            finishReason,
            raw: data,
          },
          500
        );
      }

      return json({ result: text, model: MODEL });

    } catch (err) {
      return json({ error: err.message }, 500);
    }
  },
};
