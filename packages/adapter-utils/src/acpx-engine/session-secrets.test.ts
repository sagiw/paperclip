// CYV-960: the patched acpx runtime must never persist resolved session env
// values (API tokens, PATs) to its session record files, while reconnects
// still hand the agent the full live env that the caller supplied.
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAcpRuntime, createAgentRegistry, createRuntimeStore, type AcpRuntime } from "acpx/runtime";
import { afterEach, describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../../../..", import.meta.url));
const fixturePath = path.join(repoRoot, "scripts", "mcp-fixtures", "servers", "acp-env-hash-agent.mjs");
const agentCommand = `${JSON.stringify(process.execPath.replaceAll("\\", "/"))} ${JSON.stringify(fixturePath.replaceAll("\\", "/"))}`;
const ENV_KEY = "PAPERCLIP_ACPX_ENV_HASH_PROBE";
const SESSION_KEY = "cyv-960-session";

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

function digest(value: string) {
  return `env-sha256:${createHash("sha256").update(value).digest("hex")}`;
}

async function makeStateDir() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-acpx-cyv960-"));
  tempRoots.push(root);
  return path.join(root, "state");
}

function makeRuntime(stateDir: string) {
  const runtime = createAcpRuntime({
    cwd: repoRoot,
    sessionStore: createRuntimeStore({ stateDir }),
    agentRegistry: createAgentRegistry({ overrides: { custom: agentCommand } }),
    permissionMode: "approve-all",
  });
  return runtime;
}

async function expectNoEnvValuesOnDisk(stateDir: string, values: string[]) {
  for (const { text } of await readAllFiles(stateDir)) {
    for (const value of values) expect(text).not.toContain(value);
  }
}

async function promptOnce(
  runtime: AcpRuntime,
  stateDir: string,
  env: Record<string, string> | undefined,
  requestId: string,
) {
  const handle = await runtime.ensureSession({
    sessionKey: SESSION_KEY,
    agent: "custom",
    mode: "persistent",
    cwd: repoRoot,
    ...(env ? { sessionOptions: { env } } : {}),
  });
  // The record saved by ensureSession itself must already be clean.
  await expectNoEnvValuesOnDisk(stateDir, Object.values(env ?? {}));
  const events: unknown[] = [];
  for await (const event of runtime.runTurn({ handle, text: "hi", mode: "prompt", requestId })) {
    events.push(event);
  }
  await runtime.close({ handle, reason: "turn done" });
  return { handle, output: JSON.stringify(events) };
}

async function readAllFiles(dir: string): Promise<Array<{ file: string; text: string }>> {
  const out: Array<{ file: string; text: string }> = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await readAllFiles(full));
    else out.push({ file: full, text: await fs.readFile(full, "utf8") });
  }
  return out;
}

async function sessionRecordFiles(stateDir: string) {
  const files = await readAllFiles(stateDir);
  return files.filter(({ text }) => {
    try {
      return typeof JSON.parse(text)?.acpx_record_id === "string";
    } catch {
      return false;
    }
  });
}

describe("acpx session records (CYV-960)", () => {
  it("never writes env values to disk and re-supplies the live env on reconnect", async () => {
    const stateDir = await makeStateDir();
    const firstSecret = "cyv960-first-secret-value";
    const secondSecret = "cyv960-rotated-secret-value";

    const first = await promptOnce(makeRuntime(stateDir), stateDir, { [ENV_KEY]: firstSecret }, "req-1");
    expect(first.output).toContain(digest(firstSecret));

    const records = await sessionRecordFiles(stateDir);
    expect(records.length).toBeGreaterThan(0);
    for (const { text } of await readAllFiles(stateDir)) {
      expect(text).not.toContain(firstSecret);
    }
    for (const { text } of records) {
      expect(JSON.parse(text).acpx?.session_options?.env).toBeUndefined();
    }

    // Reconnect from a fresh runtime (as after a server restart): the reused
    // record carries no env, so the agent must get the caller's live env.
    const second = await promptOnce(makeRuntime(stateDir), stateDir, { [ENV_KEY]: secondSecret }, "req-2");
    expect(second.handle.acpxRecordId).toBe(first.handle.acpxRecordId);
    expect(second.output).toContain(digest(secondSecret));
    for (const { text } of await readAllFiles(stateDir)) {
      expect(text).not.toContain(firstSecret);
      expect(text).not.toContain(secondSecret);
    }
  });

  it("ignores and scrubs env values left in records written before the fix", async () => {
    const stateDir = await makeStateDir();
    const staleSecret = "cyv960-stale-leaked-value";

    await promptOnce(makeRuntime(stateDir), stateDir, { [ENV_KEY]: "initial" }, "req-1");
    const [record] = await sessionRecordFiles(stateDir);
    expect(record).toBeDefined();
    const legacy = JSON.parse(record!.text);
    legacy.acpx = {
      ...legacy.acpx,
      session_options: { ...legacy.acpx?.session_options, env: { [ENV_KEY]: staleSecret } },
    };
    await fs.writeFile(record!.file, `${JSON.stringify(legacy, null, 2)}\n`, "utf8");

    // No env from the caller: the stale on-disk value must not reach the agent.
    const reconnect = await promptOnce(makeRuntime(stateDir), stateDir, undefined, "req-2");
    expect(reconnect.output).not.toContain(digest(staleSecret));
    expect(reconnect.output).toContain("env-missing");

    // The next save rewrote the record without the leaked value.
    for (const { text } of await readAllFiles(stateDir)) {
      expect(text).not.toContain(staleSecret);
    }
  });
});
