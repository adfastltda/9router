import { spawn } from "child_process";
import { BaseExecutor } from "./base.js";
import { PROVIDERS } from "../config/providers.js";
import { HTTP_STATUS } from "../config/runtimeConfig.js";
import { FORMATS } from "../translator/formats.js";
import { chatChunkSse } from "../utils/sse.js";
import { SSE_DONE, SSE_HEADERS } from "../utils/sseConstants.js";
import { estimateUsage } from "../utils/usageTracking.js";

// CursorApiExecutor — Dashboard API key (cursor.com/dashboard/integrations) via
// the official `agent` CLI's ACP (Agent Client Protocol, JSON-RPC over stdio).
//
// Unlike the IDE reverse-engineered protobuf path, this uses a real, persistent
// API key with no machineId/checksum and no token refresh — the key is long-lived.
// Each request spawns a fresh `agent acp` child (stateless), authenticated by
// CURSOR_API_KEY in the child env. Rotation is per-connection: every saved
// key is a distinct account; auth.js round-robin/fill-first picks one per request.

// Resolve the `agent` binary. Honor CURSOR_AGENT_BIN, then PATH `agent`.
function resolveAgentBin() {
  if (process.env.CURSOR_AGENT_BIN) return process.env.CURSOR_AGENT_BIN;
  return "agent";
}

const REQUEST_TIMEOUT_MS = 120_000; // ACP session/prompt can take a while

// ponytail: multi-message history is flattened into a single ACP prompt text,
// since each request is a fresh stateless session. If Cursor's ACP gains native
// multi-turn session reuse across requests, switch to a long-lived session
// pool keyed by connectionId and feed messages one-by-one.
function messagesToPrompt(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const system = messages
    .filter((m) => m?.role === "system")
    .map((m) => textOf(m?.content))
    .filter(Boolean);
  const turns = messages
    .filter((m) => m?.role !== "system");

  // Single user turn, nothing to narrate — send just the text.
  if (turns.length <= 1) {
    return textOf(turns[0]?.content) || "";
  }

  const lines = [];
  if (system.length) lines.push(system.join("\n\n"));
  for (const m of turns) {
    const text = textOf(m?.content);
    if (!text) continue;
    const role = m?.role === "assistant" ? "Assistant" : "User";
    lines.push(`${role}: ${text}`);
  }
  // ACP expects the final user message; the model sees the prior turns as text.
  return lines.join("\n\n");
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p) => p?.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n");
}

/**
 * Run one ACP turn: initialize → session/new → optional model set → session/prompt.
 * `onChunk(text, isThinking)` receives assistant_message / thought chunks.
 * Returns the ACP child exit code (0 = normal end).
 */
function runAcp({ apiKey, cwd, model, prompt, signal, onChunk, rawDebug }) {
  const _dbg = (m) => { if (rawDebug || process.env.CURSOR_API_DEBUG) console.error(`[cursor-api] ${m}`); };
  return new Promise((resolve, reject) => {
    const bin = resolveAgentBin();
    _dbg(`spawn bin=${bin} model=${model} cwd=${cwd}`);
    const child = spawn(bin, ["acp"], {
      cwd,
      env: { ...process.env, CURSOR_API_KEY: apiKey, CURSOR_INVOKED_AS: "cli" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    _dbg("spawned pid=" + child.pid);

    let stderr = "";
    let resolved = false;
    const pending = new Map();
    let nextId = 1;

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (c) => { stderr += c; _dbg("stderr: " + c.toString().slice(0, 200)); });

    const finish = (code) => {
      if (resolved) return;
      _dbg("finish code=" + code + " stderr=" + stderr.slice(0, 200));
      resolved = true;
      for (const [, w] of pending) { if (w.timer) clearTimeout(w.timer); w.reject(new Error(`ACP exited (${code})`)); }
      pending.clear();
      try { child.stdin?.end(); } catch {}
      try { child.kill("SIGKILL"); } catch {}
      resolve({ code, stderr: stderr.trim() });
    };

    const hard = setTimeout(() => { _dbg("HARD TIMEOUT firing SIGTERM"); try { child.kill("SIGTERM"); } catch {} }, REQUEST_TIMEOUT_MS);

    const onAbort = () => { try { child.kill("SIGTERM"); } catch {} };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }

    const send = (method, params) => {
      const id = nextId++;
      const line = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
      child.stdin.write(line, "utf8");
      return new Promise((res, rej) => {
        const timer = setTimeout(() => { pending.delete(id); rej(new Error(`ACP ${method} timed out`)); }, REQUEST_TIMEOUT_MS);
        pending.set(id, { res, rej, timer });
      });
    };

    child.stdout.setEncoding("utf8");
    let _lineBuf = "";
    child.stdout.on("data", (chunk) => {
      _lineBuf += chunk;
      _dbg("stdout chunk len=" + chunk.length + " buf=" + _lineBuf.length);
      let nl;
      while ((nl = _lineBuf.indexOf("\n")) !== -1) {
        const line = _lineBuf.slice(0, nl);
        _lineBuf = _lineBuf.slice(nl + 1);
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); } catch (e) { _dbg("stdout PARSEFAIL len=" + line.length + " '" + line.slice(0,80) + "...'"); continue; }
        if (rawDebug) console.error("[cursor-api:acp] raw:", line);
        _dbg("stdout id=" + msg.id + " method=" + (msg.method || (msg.result !== undefined ? "result" : "")));

        if (msg.id != null && (msg.result !== undefined || msg.error !== undefined)) {
          const w = pending.get(msg.id);
          if (!w) continue;
          pending.delete(msg.id);
          if (w.timer) clearTimeout(w.timer);
          if (msg.error) w.rej(new Error(msg.error.message || `ACP ${msg.method || ""} error`));
          else w.res(msg.result);
          continue;
        }

        // Notification
        if (msg.method === "session/update") {
          const u = msg.params?.update ?? msg.params;
          const su = u?.sessionUpdate;
          const txt = extractAcpText(u?.content);
          if (!txt) continue;
          if (su === "agent_message_chunk") onChunk(txt, false);
          else if (su === "agent_thought_chunk") onChunk(txt, true);
        } else if (msg.method === "session/request_permission") {
          // Least-privilege: reject any tool/file permission (chat-only proxy).
          if (msg.id != null) {
            child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "selected", optionId: "reject-once" } } }) + "\n", "utf8");
          }
        }
      }
    });

    child.on("error", (err) => {
      _dbg("child.on(error) " + err.message);
      clearTimeout(hard);
      if (!resolved) { resolved = true; reject(err); }
    });
    child.on("close", (code) => { _dbg("child.on(close) code=" + code); clearTimeout(hard); finish(code ?? 1); });

    const run = async () => {
      try {
        _dbg("run: sending initialize");
        await send("initialize", {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: "9router", version: "1.0.0" },
        });
        // Pre-authenticated via CURSOR_API_KEY — skip the `authenticate` step.
        _dbg("init ok, sending session/new");
        const session = await send("session/new", { cwd, mcpServers: [] });
        const sessionId = session?.sessionId;
        _dbg("session/new ok sid=" + (sessionId || "").slice(0, 8) + " ui=" + process.env.CURSOR_API_KEY?.slice(0,8));
        if (!sessionId) throw new Error("ACP session/new returned no sessionId");

        if (model && model !== "default") {
          const modelId = resolveAcpModelId(model, session?.models?.availableModels);
          _dbg("set_config_option model=" + model + " -> " + modelId);
          if (modelId && modelId !== "default" && modelId !== "default[]") {
            await send("session/set_config_option", { sessionId, configId: "model", value: modelId });
          }
        }

        _dbg("sending session/prompt len=" + (prompt?.length || 0));
        await send("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] });
        _dbg("session/prompt resolved (end_turn)");
        // `agent acp` is a long-lived JSON-RPC shell: it does NOT exit after end_turn,
        // it waits for more RPC. finish() SIGKILLs the child + resolves runAcp's Promise
        // so execute() can return the Response. Without this, await runAcp() never resolves.
        finish(0);
      } catch (err) {
        if (!resolved) { resolved = true; reject(err); }
      }
    };
    run();
  });
}

function extractAcpText(content) {
  if (!content) return "";
  if (typeof content === "object" && !Array.isArray(content) && typeof content.text === "string") return content.text;
  if (Array.isArray(content)) {
    return content
      .map((c) => (typeof c?.content?.text === "string" ? c.content.text : (typeof c?.text === "string" ? c.text : "")))
      .join("");
  }
  return "";
}

// Map our model display name → ACP modelId (e.g. "composer-2" → "composer-2[fast=true]").
function resolveAcpModelId(displayName, availableModels) {
  if (!availableModels?.length) return displayName;
  const hit = availableModels.find((m) => m.name === displayName);
  if (!hit) return "default[]";
  return hit.modelId;
}

export class CursorApiExecutor extends BaseExecutor {
  constructor() {
    // config is a placeholder — this executor spawns a subprocess (ACP), not HTTP,
    // so base methods that read config.baseUrl/headers are never reached (we override
    // buildUrl/buildHeaders/transformRequest/execute).
    super("cursor-api", PROVIDERS["cursor-api"] || { baseUrl: "" });
  }

  buildUrl() {
    return "acp://cursor-agent/session/prompt";
  }

  buildHeaders() {
    return { "Content-Type": "application/json" };
  }

  transformRequest(_model, body) {
    return body; // no HTTP body translation; ACP prompt is built in execute()
  }

  async refreshCredentials() {
    return null; // Dashboard API key — no refresh
  }

  async execute({ model, body, stream, credentials, signal, log }) {
    const apiKey = credentials?.apiKey;
    const effectiveModel = String(model || "").split("/").pop();
    const prompt = messagesToPrompt(body) || "Continue.";
    const cwd = "/tmp"; // ponytail: chat-only; ACP session cwd is irrelevant
    const rawDebug = process.env.CURSOR_API_DEBUG === "1";

    const responseId = `chatcmpl-cursorapi-${Date.now()}`;
    const created = Math.floor(Date.now() / 1000);
    const url = this.buildUrl();

    const chunks = [];
    let content = "";
    let reasoning = "";

    try {
      await runAcp({
        apiKey,
        cwd,
        model: effectiveModel,
        prompt,
        signal,
        rawDebug,
        onChunk: (txt, isThinking) => {
          if (isThinking) reasoning += txt;
          else {
            content += txt;
            if (stream) {
              const delta = chunks.length === 0
                ? { role: "assistant", content: txt }
                : { content: txt };
              chunks.push(chatChunkSse({ id: responseId, created, model: effectiveModel, delta }));
            }
          }
        },
      });
    } catch (err) {
      return {
        response: new Response(JSON.stringify({
          error: { message: `Cursor ACP request failed: ${err.message}`, type: "connection_error", code: "" },
        }), { status: HTTP_STATUS.SERVER_ERROR, headers: { "Content-Type": "application/json" } }),
        url,
        headers: {},
        transformedBody: body,
        responseFormat: FORMATS.OPENAI,
      };
    }

    if (stream) {
      chunks.push(chatChunkSse({ id: responseId, created, model: effectiveModel, delta: {}, finishReason: "stop" }));
      chunks.push(SSE_DONE);
      const responseStream = new ReadableStream({
        start(controller) {
          const enc = new TextEncoder();
          for (const c of chunks) controller.enqueue(enc.encode(c));
          controller.close();
        },
      });
      return { response: new Response(responseStream, { headers: SSE_HEADERS }), url, headers: {}, transformedBody: body, responseFormat: FORMATS.OPENAI };
    }

    const completion = {
      id: responseId,
      object: "chat.completion",
      created,
      model: effectiveModel,
      choices: [{
        index: 0,
        message: {
          role: "assistant",
          content: content || null,
          ...(reasoning ? { reasoning_content: reasoning } : {}),
        },
        finish_reason: "stop",
      }],
      usage: estimateUsage(body, content.length, FORMATS.OPENAI),
    };
    return {
      response: new Response(JSON.stringify(completion), { headers: { "Content-Type": "application/json" } }),
      url,
      headers: {},
      transformedBody: body,
      responseFormat: FORMATS.OPENAI,
    };
  }
}

export default CursorApiExecutor;
