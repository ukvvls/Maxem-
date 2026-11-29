/**
 * Maxem Cloudflare Worker — optional secure AI proxy.
 * Configure GEMINI_API_KEY as a Worker secret:
 *   npx wrangler secret put GEMINI_API_KEY
 * Static frontend calls POST /api/lesson with { title, text, prompt }.
 */
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }
    if (url.pathname !== "/api/lesson" || request.method !== "POST") {
      return new Response(JSON.stringify({ error: "Not found" }), { status: 404, headers: JSON_HEADERS });
    }

    const origin = request.headers.get("Origin") || "";
    const allowed = (env.ALLOWED_ORIGINS || "").split(",").map(x => x.trim()).filter(Boolean);
    if (allowed.length && !allowed.includes(origin)) {
      return new Response(JSON.stringify({ error: "Origin not allowed" }), { status: 403, headers: { ...JSON_HEADERS, ...corsHeaders(request, env) } });
    }
    if (!env.GEMINI_API_KEY) {
      return new Response(JSON.stringify({ error: "Server AI key is not configured" }), { status: 503, headers: { ...JSON_HEADERS, ...corsHeaders(request, env) } });
    }

    try {
      const payload = await request.json();
      const title = String(payload.title || "Lesson").slice(0, 120);
      const text = String(payload.text || "").slice(0, 24000);
      if (text.length < 30) return new Response(JSON.stringify({ error: "Lesson text is too short" }), { status: 400, headers: { ...JSON_HEADERS, ...corsHeaders(request, env) } });

      const prompt = payload.prompt || `Analyze this lesson in Arabic. Return JSON only with keys: summary, explanation, keyPoints, branches (array of {title,detail}), questions (array of {question,options,answer,explanation}). Do not invent facts.\nTitle: ${title}\nText:\n${text}`;
      const upstream = await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent", {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: "application/json" } })
      });
      if (!upstream.ok) {
        const detail = await upstream.text();
        return new Response(JSON.stringify({ error: "AI provider request failed", detail: detail.slice(0, 500) }), { status: 502, headers: { ...JSON_HEADERS, ...corsHeaders(request, env) } });
      }
      const data = await upstream.json();
      const result = data.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!result) throw new Error("AI provider returned an empty response");
      return new Response(JSON.stringify({ result }), { status: 200, headers: { ...JSON_HEADERS, ...corsHeaders(request, env) } });
    } catch (error) {
      return new Response(JSON.stringify({ error: error.message || "Unexpected worker error" }), { status: 500, headers: { ...JSON_HEADERS, ...corsHeaders(request, env) } });
    }
  }
};

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "*";
  const configured = (env.ALLOWED_ORIGINS || "").split(",").map(x => x.trim()).filter(Boolean);
  const allowOrigin = configured.length ? (configured.includes(origin) ? origin : configured[0]) : origin;
  return {
    "access-control-allow-origin": allowOrigin,
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "Content-Type",
    "vary": "Origin"
  };
}
