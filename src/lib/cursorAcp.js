import { spawn } from "child_process";

/**
 * Validate a Cursor Dashboard API key via the `agent` CLI ACP handshake.
 *
 * `initialize` is pre-auth; `session/new` is the auth gate — rejects bad keys
 * with -32603 "Failed to initialize session services". Skips session/prompt to
 * keep validation cheap. The `agent` binary must be resolvable (CURSOR_AGENT_BIN
 * env, else PATH `agent`).
 *
 * @param {string} apiKey - Cursor Dashboard API key (crsr_...)
 * @param {object} [opts]
 * @param {number} [opts.timeoutMs=20000] - overall deadline.
 * @param {string} [opts.bin] - override the agent binary (else CURSOR_AGENT_BIN||"agent").
 * @returns {Promise<{valid:boolean, error:string|null, availableModels?:string[]}>}
 */
export function validateCursorApiKey(apiKey, { timeoutMs = 20000, bin } = {}) {
  return new Promise((resolve) => {
    const curBin = bin || process.env.CURSOR_AGENT_BIN || "agent";
    let id = 0;
    let settled = false;
    let lineBuf = "";
    const pending = new Map();

    const send = (method, params) => {
      const cid = ++id;
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: cid, method, params }) + "\n");
      return new Promise((res, rej) => pending.set(cid, { res, rej, method }));
    };

    const finish = (valid, error, availableModels) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill("SIGKILL"); } catch {}
      const out = { valid: !!valid, error: error ?? null };
      if (Array.isArray(availableModels)) out.availableModels = availableModels;
      resolve(out);
    };

    let child;
    try {
      child = spawn(curBin, ["acp"], {
        env: { ...process.env, CURSOR_API_KEY: apiKey, CURSOR_INVOKED_AS: "cli" },
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (e) {
      resolve({ valid: false, error: `Failed to spawn agent: ${e.message}` });
      return;
    }

    const timer = setTimeout(() => finish(false, "Cursor API key validation timed out"), timeoutMs);
    child.stderr.on("data", () => {});
    child.on("error", () => finish(false, "`agent` CLI not found (is it installed?)"));
    child.on("close", () => { if (!settled) finish(false, "Cursor session closed before auth completed"); });

    child.stdout.setEncoding("utf8");
    // Line-buffer: large session/new responses (~6KB, incl. availableModels) arrive
    // fragmented across `data` events — per-chunk split("\n") breaks mid-line JSON.
    child.stdout.on("data", (chunk) => {
      lineBuf += chunk;
      let nl;
      while ((nl = lineBuf.indexOf("\n")) !== -1) {
        const line = lineBuf.slice(0, nl);
        lineBuf = lineBuf.slice(nl + 1);
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id == null || !pending.has(msg.id)) continue;
        const w = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) {
          finish(false, `Cursor API key rejected (${msg.error.message || msg.error.code || "session services"})`);
        } else if (w.method === "initialize") {
          // initialize ok → session/new is the auth gate (rejects bad keys).
          send("session/new", { cwd: "/tmp", mcpServers: [] })
            .then((res) => {
              const models = res?.models?.availableModels?.map?.((m) => m?.id).filter(Boolean);
              finish(true, null, models);
            })
            .catch((e) => finish(false, `session/new failed: ${e.message || e}`));
        }
      }
    });

    send("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "9router-validate", version: "1.0.0" },
    }).catch((e) => finish(false, `initialize failed: ${e.message || e}`));
  });
}
