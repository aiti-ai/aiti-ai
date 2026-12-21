/**
 * git-ops-client · start a local pi session with a prompt through the host API.
 *
 * Used by the merge card's AI handoff. `apiUrl` is the consumer's basePath-aware
 * URL builder; the host answers { sessionId } or an error body.
 */

/**
 * @param {(p: string) => string} apiUrl
 * @param {{ cwd: string, prompt: string }} args
 * @returns {Promise<{ sessionId?: string, error?: string }>}
 */
export async function startAiSession(apiUrl, { cwd, prompt }) {
  try {
    const res = await fetch(apiUrl("/api/agent/new"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd, type: "prompt", message: prompt }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { error: data?.error || `HTTP ${res.status}` };
    return data?.sessionId ? { sessionId: data.sessionId } : {};
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}
