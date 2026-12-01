#!/usr/bin/env node
// ACP fixture for CYV-960 tests: reports a sha256 digest of one env var (never
// the raw value, so the transcript cannot leak it) and supports session/load
// so a fresh runtime can reconnect to a persisted session record.
import { createHash, randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

const ENV_KEY = "PAPERCLIP_ACPX_ENV_HASH_PROBE";

function writeMessage(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function envDigest() {
  const value = process.env[ENV_KEY];
  if (value === undefined) return "env-missing";
  return `env-sha256:${createHash("sha256").update(value).digest("hex")}`;
}

async function handleRequest(request) {
  if (request.method === "initialize") {
    return {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
      agentInfo: { name: "paperclip-acp-env-hash-agent", version: "1.0.0" },
    };
  }
  if (request.method === "session/new") return { sessionId: randomUUID() };
  if (request.method === "session/load") return {};
  if (request.method === "session/prompt") {
    writeMessage({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: request.params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: envDigest() } },
      },
    });
    return { stopReason: "end_turn" };
  }
  if (request.method === "session/close" || request.method === "session/set_mode" || request.method === "session/set_config_option") return {};
  if (request.method === "session/cancel") return null;
  throw new Error(`Unsupported ACP method: ${request.method}`);
}

const lines = createInterface({ input: process.stdin });
lines.on("line", async (line) => {
  let request;
  try {
    request = JSON.parse(line);
    const result = await handleRequest(request);
    if (request.id !== undefined && result !== null) writeMessage({ jsonrpc: "2.0", id: request.id, result });
  } catch (error) {
    if (request?.id !== undefined) {
      writeMessage({ jsonrpc: "2.0", id: request.id, error: { code: -32603, message: String(error?.message ?? error) } });
    }
  }
});
