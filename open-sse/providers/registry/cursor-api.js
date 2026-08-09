export default {
  id: "cursor-api",
  priority: 51,
  alias: "capi",
  aliases: ["cursorapi", "cursor-api"],
  uiAlias: "capi",
  display: {
    name: "Cursor API",
    icon: "api",
    color: "#00D4AA",
    textIcon: "CA",
    website: "https://cursor.com/dashboard/integrations",
    notice: {
      apiKeyUrl: "https://cursor.com/dashboard/integrations",
      hint: "Create an API key in Cursor Dashboard → Integrations. Paste it below.",
    },
  },
  category: "apikey",
  // No transport{...}: this provider is NOT OpenAI-compatible over HTTP.
  // execute() spawns the local Cursor `agent` CLI (ACP, JSON-RPC over stdio)
  // authenticated via CURSOR_API_KEY. Requires `agent` installed on the host.
  format: "cursor-api",
  noAuth: false,
  features: {
    usage: false, // ACP does not surface Cursor billing meters
  },
  models: [
    { id: "default", name: "Auto (Server Picks)" },
    { id: "gpt-5.3-codex", name: "GPT 5.3 Codex" },
    { id: "gpt-5.2-codex", name: "GPT 5.2 Codex" },
    { id: "gpt-5.2", name: "GPT 5.2" },
    { id: "claude-4.6-opus-max", name: "Claude 4.6 Opus Max" },
    { id: "claude-4.6-sonnet-medium-thinking", name: "Claude 4.6 Sonnet Medium Thinking" },
    { id: "claude-4.5-opus-high-thinking", name: "Claude 4.5 Opus High Thinking" },
    { id: "claude-4.5-opus-high", name: "Claude 4.5 Opus High" },
    { id: "claude-4.5-sonnet-thinking", name: "Claude 4.5 Sonnet Thinking" },
    { id: "claude-4.5-sonnet", name: "Claude 4.5 Sonnet" },
    { id: "claude-4.5-haiku", name: "Claude 4.5 Haiku" },
    { id: "claude-4.5-opus", name: "Claude 4.5 Opus" },
    { id: "kimi-k2.5", name: "Kimi K2.5" },
    { id: "gemini-3-flash-preview", name: "Gemini 3 Flash Preview" },
  ],
};
