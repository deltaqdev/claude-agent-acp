import { describe, expect, it } from "vitest";
import type { McpServerStatus } from "@anthropic-ai/claude-agent-sdk";
import { parseSessionMcpStatusRequest, sessionMcpStatus } from "../session-mcp-status.js";

const CONNECTOR: McpServerStatus = {
  name: "claude.ai Lesson Planner",
  status: "connected",
  scope: "claudeai",
  config: { type: "claudeai-proxy", url: "https://proxy.example/v1/mcp/abc", id: "abc" },
  tools: [{ name: "list_courses" }],
};

const HTTP_SERVER: McpServerStatus = {
  name: "tracker",
  status: "needs-auth",
  scope: "user",
  config: { type: "http", url: "https://user:secret@tracker.example/mcp?token=t#x" },
};

const STDIO_SERVER: McpServerStatus = {
  name: "notes",
  status: "failed",
  scope: "project",
  config: { command: "notes-mcp", args: ["--serve"] },
  error: "spawn notes-mcp ENOENT",
};

function statusQuery(statuses: McpServerStatus[]) {
  return { mcpServerStatus: async () => statuses };
}

describe("_sh.rexa/session/mcp_status", () => {
  it("lists every server Claude Code reports, the claude.ai connectors too", async () => {
    const answer = await sessionMcpStatus(
      statusQuery([CONNECTOR, HTTP_SERVER, STDIO_SERVER]),
      "s-1",
      new AbortController().signal,
      () => {},
    );
    expect(answer.servers).toEqual([
      {
        name: "claude.ai Lesson Planner",
        status: "connected",
        scope: "claudeai",
        transport: "claudeai-proxy",
      },
      {
        name: "tracker",
        status: "needs-auth",
        scope: "user",
        transport: "http",
        url: "https://tracker.example/mcp",
      },
      {
        name: "notes",
        status: "failed",
        scope: "project",
        transport: "stdio",
        command: "notes-mcp",
        error: "spawn notes-mcp ENOENT",
      },
    ]);
  });

  it("refuses an unknown session and a failed read", async () => {
    const signal = new AbortController().signal;
    await expect(sessionMcpStatus(undefined, "gone", signal, () => {})).rejects.toThrow();
    const failing = {
      mcpServerStatus: async (): Promise<McpServerStatus[]> => {
        throw new Error("control request failed");
      },
    };
    await expect(sessionMcpStatus(failing, "s-1", signal, () => {})).rejects.toThrow(
      "Claude Code did not report its MCP servers",
    );
  });

  it.each([null, [], {}, { sessionId: "" }, { sessionId: 7 }])("refuses params %j", (params) => {
    expect(() => parseSessionMcpStatusRequest(params)).toThrow();
  });
});
