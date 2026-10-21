import { timingSafeEqual } from "node:crypto";

export function requiredGatewayKey(env = process.env) {
  const key = String(env.PROVIDER_GATEWAY_API_KEY || "").trim();
  if (!key) throw new Error("PROVIDER_GATEWAY_API_KEY is required");
  return key;
}

export function bearerAuthorized(header, expected) {
  const supplied = Buffer.from(String(header || ""));
  const wanted = Buffer.from(`Bearer ${expected}`);
  return supplied.length === wanted.length && timingSafeEqual(supplied, wanted);
}

export function isToolCapableCliModel(model) {
  return model === "claude-cli"
    || model === "claude-cli-chat"
    || String(model || "").startsWith("claude-cli-chat/")
    || model === "codex-cli"
    || String(model || "").startsWith("codex-cli/")
    || model === "gemini-cli";
}

export function assertPurposeAllowed(purpose, model) {
  if (purpose === "automation" && isToolCapableCliModel(model)) {
    throw Object.assign(
      new Error("automation requests cannot invoke a tool-capable CLI provider"),
      { statusCode: 403 },
    );
  }
}
