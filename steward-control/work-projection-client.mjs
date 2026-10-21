export class WorkProjectionClient {
  constructor({ baseUrl, token, timeoutMs = 5000, fetchImpl = globalThis.fetch } = {}) {
    this.baseUrl = String(baseUrl || "").replace(/\/$/, "");
    this.token = String(token || "");
    this.timeoutMs = Math.max(10, Number(timeoutMs) || 5000);
    this.fetchImpl = fetchImpl;
  }

  async get(ref) {
    if (!this.baseUrl || !this.token) throw Object.assign(new Error("Work Projection is not configured"), { statusCode: 503 });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/api/work/items/${encodeURIComponent(String(ref || ""))}`, {
        headers: { authorization: `Bearer ${this.token}`, accept: "application/json" },
        signal: controller.signal,
      });
      let payload;
      try {
        payload = await response.json();
      } catch {
        throw Object.assign(new Error("Work Projection returned invalid JSON"), { statusCode: 502 });
      }
      if (!response.ok) throw Object.assign(new Error(String(payload?.error || `Work Projection HTTP ${response.status}`).slice(0, 500)), { statusCode: response.status });
      if (!payload || typeof payload.key !== "string" || !/^[0-9a-f]{64}$/.test(String(payload.projectionVersion || ""))) {
        throw Object.assign(new Error("Work Projection returned an invalid work item"), { statusCode: 502 });
      }
      return payload;
    } catch (error) {
      if (error?.name === "AbortError") throw Object.assign(new Error("Work Projection request timed out"), { statusCode: 504 });
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}
