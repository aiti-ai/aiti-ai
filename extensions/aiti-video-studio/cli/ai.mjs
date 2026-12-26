/** OpenAI-compatible chat completions adapter for ai-decide / ai-fix. */

export function makeInvokeAI({ url, model = "gpt-4o-mini", key = "", timeoutMs = 60_000 }) {
  if (!url) return undefined;
  const endpoint = /\/v1\/?$/.test(url) ? `${url.replace(/\/$/, "")}/chat/completions` : url;
  return async ({ system, messages = [], maxTokens, temperature }) => {
    const body = {
      model,
      messages: [
        ...(system ? [{ role: "system", content: system }] : []),
        ...messages.map((m) => ({ role: m.role, content: m.content })),
      ],
      ...(maxTokens ? { max_tokens: maxTokens } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
    };
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(key ? { authorization: `Bearer ${key}` } : {}),
        },
        body: JSON.stringify(body),
        signal: ac.signal,
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`AI HTTP ${res.status}: ${text.slice(0, 300)}`);
      let data;
      try { data = JSON.parse(text); } catch { throw new Error(`AI returned non-JSON: ${text.slice(0, 300)}`); }
      const content = data?.choices?.[0]?.message?.content;
      if (typeof content !== "string") throw new Error("AI response missing choices[0].message.content");
      return { text: content, model: data?.model || model };
    } finally {
      clearTimeout(timer);
    }
  };
}
