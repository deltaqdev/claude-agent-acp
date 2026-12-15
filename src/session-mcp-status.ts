import { RequestError } from "@agentclientprotocol/sdk/unstable";
import type { McpServerStatus, Query } from "@anthropic-ai/claude-agent-sdk";
import { readMcpServerStatus } from "./mcp-command.js";

/**
 * Rexa's vendor method that lists the MCP servers a session runs: `{ sessionId }`
 * answers `{ servers }`, each with the status Claude Code reports now. It
 * names servers no config file holds, such as the claude.ai connectors. The
 * contract is Rexa's `docs/acp-adapter-forks.md`.
 */
export const SESSION_MCP_STATUS_METHOD = "_sh.rexa/session/mcp_status";

/** The `agentCapabilities._meta` key that advertises {@link SESSION_MCP_STATUS_METHOD}. */
const SESSION_MCP_STATUS_CAPABILITY = "sh.rexa/sessionMcpStatus";

export type SessionMcpStatusRequest = { sessionId: string };

export type SessionMcpStatusServer = {
  name: string;
  status: McpServerStatus["status"];
  /** Where Claude Code read it from: `user`, `project`, `local`, `claudeai`, `plugin`, … */
  scope?: string;
  /** `stdio`, `http`, `sse`, `claudeai-proxy`, … */
  transport?: string;
  /** An HTTP or SSE server's address, without credentials, query or fragment. */
  url?: string;
  command?: string;
  error?: string;
};

export type SessionMcpStatusResponse = { servers: SessionMcpStatusServer[] };

/** `agentCapabilities._meta` entries that advertise the status read. */
export function sessionMcpStatusCapability(): Record<string, object> {
  return { [SESSION_MCP_STATUS_CAPABILITY]: {} };
}

export function parseSessionMcpStatusRequest(value: unknown): SessionMcpStatusRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw RequestError.invalidParams(undefined, "mcp_status params must be an object");
  }
  const { sessionId } = value as Record<string, unknown>;
  if (typeof sessionId !== "string" || sessionId.length === 0) {
    throw RequestError.invalidParams(undefined, "mcp_status params require a non-empty sessionId");
  }
  return { sessionId };
}

/** Reads the session's servers through the SDK control API. */
export async function sessionMcpStatus(
  query: Pick<Query, "mcpServerStatus"> | undefined,
  sessionId: string,
  signal: AbortSignal,
  logError: (message: string) => void,
): Promise<SessionMcpStatusResponse> {
  if (!query) throw RequestError.sessionNotFound(sessionId);
  const statuses = await readMcpServerStatus(query, signal, logError);
  if (!statuses) {
    throw RequestError.internalError(undefined, "Claude Code did not report its MCP servers");
  }
  return { servers: statuses.map(sessionMcpServer) };
}

export function sessionMcpServer(status: McpServerStatus): SessionMcpStatusServer {
  const config = status.config as Record<string, unknown> | undefined;
  const transport = typeof config?.type === "string" ? config.type : config ? "stdio" : undefined;
  const url = transport === "http" || transport === "sse" ? redactedUrl(config?.url) : undefined;
  const command = typeof config?.command === "string" ? config.command : undefined;
  const scope = status.scope ?? status.source;
  return {
    name: status.name,
    status: status.status,
    ...(scope ? { scope } : {}),
    ...(transport ? { transport } : {}),
    ...(url ? { url } : {}),
    ...(command ? { command } : {}),
    ...(status.error ? { error: status.error } : {}),
  };
}

/** The address without what may hold a secret: its user, password, query and fragment. */
function redactedUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}
