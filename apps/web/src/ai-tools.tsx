// "Connect your AI tool": pick a tool, see its exact steps. The commands and menu paths come from each tool's own documentation
// (read 2026-12-20); the same list is the table in the site's agent guide (apps/site/src/content/docs/<l>/agents.md): change
// both together. Menu names stay in English as the tools show them.
import { useState } from "react";
import { CopyButton } from "./copy.tsx";
import { Select } from "./select.tsx";
import { useT, type Dict } from "./i18n/index.ts";

type Tool = {
  name: string;
  /** One of: a terminal command, a menu path, or a config file that gets the JSON entry. */
  cmd?: (url: string) => string;
  path?: string | ((t: Dict) => string);
  file?: string;
  /** How to start the sign-in when it doesn't open by itself. `code` = typed, otherwise a button's name. */
  signIn?: { text: string; code?: boolean };
};

const run = (text: string) => ({ text, code: true });

export const AI_TOOLS: Tool[] = [
  { name: "Claude", path: (t) => t.apps.claudeAi },
  { name: "Claude Code", cmd: (u) => `claude mcp add --transport http allotr ${u}`, signIn: run("/mcp") },
  { name: "ChatGPT (web)", path: "chatgpt.com/plugins → + → Add custom MCP server → OAuth → Create as a plugin" },
  { name: "ChatGPT (desktop)", path: "Plugins → Add → Connect to a custom MCP", signIn: { text: "Authenticate" } },
  { name: "Codex", cmd: (u) => `codex mcp add allotr --url ${u}`, signIn: run("codex mcp login allotr") },
  { name: "Gemini", path: (t) => t.apps.geminiApp },
  { name: "Google Antigravity", path: "Plugins → Installed → MCP Servers → + → Custom", signIn: { text: "Authenticate" } },
  { name: "Antigravity CLI", cmd: (u) => `agy mcp add --type http allotr ${u}`, signIn: run("/mcp") },
  { name: "Hermes Agent", cmd: (u) => `hermes mcp add allotr --url ${u} --auth oauth`, signIn: run("hermes mcp login allotr") },
  { name: "OpenClaw", cmd: (u) => `openclaw mcp set allotr '${JSON.stringify({ url: u, transport: "streamable-http", auth: "oauth" })}'`, signIn: run("openclaw mcp login allotr") },
  { name: "Cursor", file: "~/.cursor/mcp.json" },
  { name: "Grok Build", cmd: (u) => `grok mcp add --transport http allotr ${u}`, signIn: run("/mcps → i") },
  { name: "VS Code (GitHub Copilot)", path: "Chat: Open Customizations → MCP Servers → Add Server → HTTP", signIn: { text: "Authenticate" } },
  { name: "GitHub Copilot CLI", cmd: (u) => `copilot mcp add --transport http allotr ${u}` },
  { name: "OpenCode", cmd: (u) => `opencode mcp add allotr --url ${u}`, signIn: run("opencode mcp auth allotr") },
  { name: "Goose", path: "goose configure → Add Extension → Remote Extension (Streamable HTTP)" },
  { name: "Kiro", file: "~/.kiro/settings/mcp.json" },
  { name: "Devin (Windsurf)", cmd: (u) => `devin mcp add allotr ${u}`, signIn: run("devin mcp login allotr") },
  { name: "Zed", path: "Settings → AI → MCP Servers → Add Server → Add Remote Server" },
  { name: "Perplexity", path: "perplexity.ai/computer/plugins → Add custom → Add MCP connector → Remote", signIn: { text: "Connect" } },
];

const OPTIONS = AI_TOOLS.map((x) => ({ value: x.name, label: x.name }));

const Code = ({ value }: { value: string }) => (
  <div className="code-copy"><pre>{value}</pre><CopyButton value={value} /></div>
);

export function ToolSteps({ url }: { url: string }) {
  const t = useT();
  const a = t.apps;
  const [name, setName] = useState(AI_TOOLS[0].name);
  const tool = AI_TOOLS.find((x) => x.name === name)!;
  return (
    <div className="set-row tool-row">
      <div><b>{a.pickTool}</b></div>
      <div><Select ariaLabel={a.pickTool} value={name} onChange={setName} options={OPTIONS} /></div>
      <div className="tool-steps">
        {tool.cmd && <><p>{a.runThis}</p><Code value={tool.cmd(url)} /></>}
        {tool.path && <><p>{a.inTool}</p><p className="path">{typeof tool.path === "string" ? tool.path : tool.path(t)}</p></>}
        {tool.file && <><p>{a.inFile(tool.file)}</p><Code value={JSON.stringify({ mcpServers: { allotr: { url } } }, null, 2)} /></>}
        <p>{tool.signIn ? <>{a.thenSignIn} {tool.signIn.code ? <code>{tool.signIn.text}</code> : <strong>{tool.signIn.text}</strong>}</> : a.signInAuto}</p>
      </div>
    </div>
  );
}
