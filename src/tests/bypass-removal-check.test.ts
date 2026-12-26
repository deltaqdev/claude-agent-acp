import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import type { ClientCapabilities } from "@agentclientprotocol/sdk/unstable";
import { query, type SDKUserMessage, type SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import {
  answerWithin,
  BYPASS_REMOVAL_CHECK_TIMEOUT_CAPABILITY,
  type RemovalCheckAsk,
  removalCheckTimeout,
} from "../permissions/bypass-removal-check.js";
import { Pushable } from "../utils.js";
import { heldRequest } from "./helpers.js";

const TIMEOUT_MS = 120_000;
const LIMITED = clientWith(TIMEOUT_MS);
const REMOVAL: RemovalCheckAsk = { decisionReasonType: "safetyCheck" };
const ASK_RULE = { source: "projectSettings", toolName: "Bash", ruleContent: "rm:*" };

function clientWith(timeout: unknown): ClientCapabilities {
  return { _meta: { [BYPASS_REMOVAL_CHECK_TIMEOUT_CAPABILITY]: timeout } };
}

describe("removalCheckTimeout", () => {
  it.each(["Bash", "Monitor"])("limits the wait for a %s command", (toolName) => {
    expect(removalCheckTimeout(LIMITED, "bypassPermissions", toolName, REMOVAL)).toBe(TIMEOUT_MS);
  });

  it.each<[string, ClientCapabilities, string, string, RemovalCheckAsk]>([
    ["a client that set no limit", {}, "bypassPermissions", "Bash", REMOVAL],
    ["a limit that is no duration", clientWith("deny"), "bypassPermissions", "Bash", REMOVAL],
    ["a mode that prompts", LIMITED, "default", "Bash", REMOVAL],
    ["a tool that runs no command", LIMITED, "bypassPermissions", "Artifact", REMOVAL],
    [
      "another reason",
      LIMITED,
      "bypassPermissions",
      "Bash",
      { ...REMOVAL, decisionReasonType: "rule" },
    ],
    [
      "a command the user's ask rule also matched",
      LIMITED,
      "bypassPermissions",
      "Bash",
      { ...REMOVAL, matchedAskRule: ASK_RULE },
    ],
    [
      "a call that only a person may answer",
      LIMITED,
      "bypassPermissions",
      "Bash",
      { ...REMOVAL, requiresUserInteraction: true },
    ],
  ])("sets none for %s", (_name, capabilities, mode, toolName, ask) => {
    expect(removalCheckTimeout(capabilities, mode, toolName, ask)).toBeUndefined();
  });

  // The SDK's types leave out the two fields that tell the check from any other
  // ask. Without them the limit would silently apply to nothing.
  it("gets the fields it reads from the SDK", async () => {
    const cli = new FakeClaudeCode();
    const session = query({
      prompt: new Pushable<SDKUserMessage>(),
      options: {
        pathToClaudeCodeExecutable: "/nonexistent/claude",
        spawnClaudeCodeProcess: () => cli,
        canUseTool: async (toolName, _input, ask) =>
          removalCheckTimeout(LIMITED, "bypassPermissions", toolName, ask)
            ? { behavior: "deny", message: "limited" }
            : { behavior: "allow" },
      },
    });
    const askToRun = (fields: Record<string, unknown>) =>
      cli.request({
        subtype: "can_use_tool",
        tool_name: "Bash",
        input: { command: 'rm -f "$OUT"/*.log' },
        tool_use_id: "toolu_1",
        decision_reason_type: "safetyCheck",
        ...fields,
      });
    try {
      expect(await askToRun({})).toMatchObject({ behavior: "deny" });
      expect(await askToRun({ requires_user_interaction: true })).toMatchObject({
        behavior: "allow",
      });
    } finally {
      session.close();
    }
  });
});

describe("answerWithin", () => {
  it("gives the answer that came in time", async () => {
    expect(await answerWithin(TIMEOUT_MS, new AbortController().signal, async () => "yes")).toBe(
      "yes",
    );
  });

  it("takes the request back once the time is up", async () => {
    let asked: AbortSignal | undefined;
    const answer = await answerWithin(1, new AbortController().signal, (signal) => {
      asked = signal;
      return heldRequest(undefined, signal);
    });
    expect(answer).toBeUndefined();
    expect(asked?.aborted).toBe(true);
  });

  it("fails when Claude Code withdraws the call", async () => {
    const call = new AbortController();
    const answer = answerWithin(TIMEOUT_MS, call.signal, (signal) =>
      heldRequest(undefined, signal),
    );
    call.abort();
    await expect(answer).rejects.toThrow("Request cancelled");
  });
});

/** The control side of a Claude Code process: it answers the SDK's requests and sends its own. */
class FakeClaudeCode extends EventEmitter implements SpawnedProcess {
  stdin = new PassThrough();
  stdout = new PassThrough();
  killed = false;
  exitCode: number | null = null;
  private readonly answers = new Map<string, (response: unknown) => void>();

  constructor() {
    super();
    createInterface({ input: this.stdin }).on("line", (line) => this.receive(JSON.parse(line)));
  }

  /** Sends a control request to the SDK and returns its answer. */
  request(request: Record<string, unknown>): Promise<unknown> {
    const requestId = `request-${this.answers.size + 1}`;
    const answered = new Promise((resolve) => this.answers.set(requestId, resolve));
    this.send({ type: "control_request", request_id: requestId, request });
    return answered;
  }

  kill(): boolean {
    this.killed = true;
    this.exitCode = 0;
    this.stdout.end();
    this.emit("exit", 0, null);
    return true;
  }

  private receive(message: any) {
    if (message.type === "control_response") {
      this.answers.get(message.response.request_id)?.(message.response.response);
    } else if (message.type === "control_request") {
      this.send({
        type: "control_response",
        response: { subtype: "success", request_id: message.request_id, response: { models: [] } },
      });
    }
  }

  private send(message: unknown) {
    this.stdout.write(`${JSON.stringify(message)}\n`);
  }
}
