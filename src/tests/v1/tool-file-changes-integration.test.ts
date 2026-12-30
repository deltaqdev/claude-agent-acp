import type { HookInput, Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ClientCapabilities, SessionNotification } from "@agentclientprotocol/sdk/unstable";
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AcpClient } from "../../acp-client.js";
import type { ClaudeAcpAgent as ClaudeAcpAgentType } from "../../v1/acp-agent.js";
import type { Pushable } from "../../utils.js";

const PROMPT_ID = "11111111-1111-4111-8111-111111111111";
const AIR = { version: 1, capabilities: ["agentFileChangeReport"] };

let options: Options | undefined;
let sentUuids: (string | undefined)[] = [];

vi.mock("@anthropic-ai/claude-agent-sdk", async () => ({
  ...(await vi.importActual<object>("@anthropic-ai/claude-agent-sdk")),
  query: (request: { prompt: Pushable<SDKUserMessage>; options: Options }) => {
    options = request.options;
    return Object.assign(runTurns(request.prompt, request.options), {
      initializationResult: async () => ({
        models: [{ value: "claude-sonnet-4-6", displayName: "Claude Sonnet", description: "Fast" }],
      }),
      setModel: vi.fn(async () => {}),
      setPermissionMode: vi.fn(async () => {}),
      supportedAgents: vi.fn(async () => []),
      supportedCommands: vi.fn(async () => []),
      getContextUsage: vi.fn(async () => ({ totalTokens: 0, rawMaxTokens: 200000 })),
      interrupt: vi.fn(async () => undefined),
      close: vi.fn(),
    });
  },
}));

/** Each prompt's turn writes one file, and Claude Code runs its hooks. */
async function* runTurns(input: Pushable<SDKUserMessage>, { hooks }: Options) {
  for await (const { uuid, message } of input) {
    sentUuids.push(uuid);
    const base = { session_id: "sdk-session", uuid: randomUUID(), parent_tool_use_id: null };
    yield { ...base, type: "user" as const, message, uuid, isReplay: true };
    const written = {
      hook_event_name: "PostToolUse",
      cwd: "/repo",
      tool_name: "Write",
      tool_input: {},
      tool_use_id: `toolu_${sentUuids.length}`,
      tool_response: { type: "create", filePath: "/repo/a.txt", content: "x\n" },
    } as unknown as HookInput;
    const signal = new AbortController().signal;
    for (const { hooks: callbacks } of hooks?.PostToolUse ?? []) {
      for (const callback of callbacks) await callback(written, undefined, { signal });
    }
    const usage = {
      input_tokens: 1,
      output_tokens: 1,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    };
    yield {
      ...base,
      type: "result" as const,
      subtype: "success" as const,
      stop_reason: "end_turn",
      is_error: false,
      result: "",
      errors: [],
      duration_ms: 0,
      duration_api_ms: 0,
      num_turns: 1,
      total_cost_usd: 0,
      usage,
      modelUsage: {},
      permission_denials: [],
    };
  }
}

async function start(clientCapabilities: ClientCapabilities) {
  const updates: SessionNotification[] = [];
  const client = {
    sessionUpdate: async (notification: SessionNotification) => void updates.push(notification),
  } as unknown as AcpClient;
  const { ClaudeAcpAgent } = await import("../../v1/acp-agent.js");
  const agent: ClaudeAcpAgentType = new ClaudeAcpAgent(client, { log: () => {}, error: () => {} });
  await agent.initialize({ protocolVersion: 1, clientCapabilities });
  const { sessionId } = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
  const prompt = (text: string, _meta?: Record<string, unknown>) =>
    agent.prompt({ sessionId, prompt: [{ type: "text", text }], _meta });
  const changes = () =>
    updates.flatMap(({ update }) => {
      const change = update._meta?.["sh.rexa/fileChange"];
      return change ? [change] : [];
    });
  return { agent, sessionId, prompt, changes };
}

describe("a client that takes each call's files", () => {
  beforeEach(() => {
    options = undefined;
    sentUuids = [];
  });

  it("gets them under the id it gave the prompt, and no report or checkpoint", async () => {
    const { agent, sessionId, prompt, changes } = await start({
      _meta: { "sh.rexa/fileChanges": {}, jetbrains: { air: AIR } },
    });
    await prompt("Write a file", { "sh.rexa/promptId": PROMPT_ID });
    await prompt("Again");

    expect(options?.settings).toMatchObject({ bashEditDiffEnabled: true });
    expect(options?.enableFileCheckpointing).toBeUndefined();
    expect(sentUuids[0]).toBe(PROMPT_ID);
    expect(changes()).toMatchObject([
      { promptId: PROMPT_ID, callId: "toolu_1", files: [{ path: "/repo/a.txt", additions: 1 }] },
      { promptId: sentUuids[1], callId: "toolu_2" },
    ]);
    expect(agent.sessions[sessionId].fileChangeReporter).toBeUndefined();
    await agent.dispose();
  });

  it("changes nothing for any other client", async () => {
    const { agent, prompt, changes } = await start({ _meta: { jetbrains: { air: AIR } } });
    await prompt("Write a file");

    expect(options?.settings ?? {}).not.toHaveProperty("bashEditDiffEnabled");
    expect(options?.enableFileCheckpointing).toBe(true);
    expect(changes()).toEqual([]);
    await agent.dispose();
  });
});
