import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Settings } from "@anthropic-ai/claude-agent-sdk";
import {
  parseSessionContextRequest,
  sessionContext,
  wholeContextTokens,
  type ContextSession,
} from "../session-context.js";

type Usage = Awaited<ReturnType<ContextSession["query"]["getContextUsage"]>>;

/** A 1M model on `auto`, as Claude Code 2.1.358 reports it after a reply. */
const AUTO_USAGE = {
  categories: [
    { id: "system_prompt", name: "System prompt", tokens: 3_100, color: "gray", kind: "used" },
    { id: "messages", name: "Messages", tokens: 120_000, color: "purple", kind: "used" },
    { id: "skills", name: "Skills", tokens: 0, color: "yellow", kind: "used" },
    {
      id: "mcp_tools_deferred",
      name: "MCP tools (deferred)",
      tokens: 41_000,
      color: "gray",
      isDeferred: true,
      kind: "deferred",
    },
    {
      id: "autocompact_buffer",
      name: "Autocompact buffer",
      tokens: 33_000,
      color: "gray",
      kind: "buffer",
    },
    { id: "free_space", name: "Free space", tokens: 243_900, color: "gray", kind: "free" },
  ],
  model: "claude-sonnet-5-6",
  rawMaxTokens: 400_000,
  autoCompactThreshold: 367_000,
  isAutoCompactEnabled: true,
} as unknown as Usage;

function sessionWith(usage: Partial<Usage>, more: Partial<ContextSession> = {}): ContextSession {
  return {
    query: { getContextUsage: async () => ({ ...AUTO_USAGE, ...usage }) },
    cwd: process.cwd(),
    contextWindowSize: 200_000,
    hasReplied: true,
    ...more,
  };
}

function read(session: ContextSession | undefined, reportUsed = async (_tokens: number) => {}) {
  return sessionContext(session, "s-1", new AbortController().signal, reportUsed);
}

function saveUserSettings(settings: Settings) {
  writeFileSync(
    path.join(process.env.CLAUDE_CONFIG_DIR!, "settings.json"),
    JSON.stringify(settings),
  );
}

describe("_sh.rexa/session/context", () => {
  afterEach(() => {
    saveUserSettings({});
    vi.unstubAllEnvs();
  });

  it("answers the parts in use, the buffer and the sizes /autocompact takes", async () => {
    expect(await read(sessionWith({}))).toEqual({
      window: 400_000,
      parts: [
        { name: "System prompt", tokens: 3_100, kind: "used" },
        { name: "Messages", tokens: 120_000, kind: "used" },
        { name: "Autocompact buffer", tokens: 33_000, kind: "buffer" },
      ],
      autoCompact: {
        at: 367_000,
        savedFor: "model",
        choices: [
          { at: 167_000, prompt: "/autocompact 200k" },
          { at: 367_000, prompt: "/autocompact auto", auto: true, current: true },
          { at: 567_000, prompt: "/autocompact 600k" },
          { at: 767_000, prompt: "/autocompact 800k" },
          { at: 967_000, prompt: "/autocompact 1m" },
        ],
      },
    });
  });

  it.each<[string, () => Partial<ContextSession>]>([
    [
      "saved for the model",
      () => {
        saveUserSettings({
          modelSettings: { "claude-sonnet-5-6": { autoCompactWindow: 600_000 } },
        });
        return {};
      },
    ],
    [
      "saved for every model",
      () => {
        saveUserSettings({ autoCompactWindow: 600_000 });
        return {};
      },
    ],
    [
      "set in the environment",
      () => {
        vi.stubEnv("CLAUDE_CODE_AUTO_COMPACT_WINDOW", "600000");
        return {};
      },
    ],
    ["set by the client", () => ({ effortSettingsOverride: { autoCompactWindow: 600_000 } })],
  ])("marks a size %s, and leaves out what auto stands for", async (_name, set) => {
    const usage = { rawMaxTokens: 600_000, autoCompactThreshold: 567_000 };
    const answer = await read(sessionWith(usage, set()));
    expect(answer.autoCompact?.choices).toEqual([
      { prompt: "/autocompact auto", auto: true },
      { at: 167_000, prompt: "/autocompact 200k" },
      { at: 567_000, prompt: "/autocompact 600k", current: true },
      { at: 767_000, prompt: "/autocompact 800k" },
      { at: 967_000, prompt: "/autocompact 1m" },
    ]);
  });

  it("lists a size Rexa does not offer when it is the one set", async () => {
    saveUserSettings({ modelSettings: { "claude-sonnet-5-6": { autoCompactWindow: 450_500 } } });
    const usage = { rawMaxTokens: 450_500, autoCompactThreshold: 417_500 };
    const answer = await read(sessionWith(usage));
    expect(answer.autoCompact?.choices).toContainEqual({
      at: 417_500,
      prompt: "/autocompact 450500",
      current: true,
    });
  });

  it("ignores a size saved for another model", async () => {
    saveUserSettings({ modelSettings: { "claude-opus-5-6": { autoCompactWindow: 400_000 } } });
    const answer = await read(sessionWith({}));
    expect(answer.autoCompact?.choices?.[1]).toMatchObject({ auto: true, current: true });
  });

  it("offers no choice on a 200k model, and no larger size than the model has", async () => {
    const usage = { rawMaxTokens: 200_000, autoCompactThreshold: 167_000 };
    expect((await read(sessionWith(usage))).autoCompact).toEqual({ at: 167_000 });
    saveUserSettings({ autoCompactWindow: 200_000 });
    const limited = await read(sessionWith(usage, { contextWindowSize: 1_000_000 }));
    expect(limited.autoCompact?.choices?.map(({ at }) => at)).toEqual([
      undefined,
      167_000,
      567_000,
      767_000,
      967_000,
    ]);
  });

  it("answers no limit on auto before the first reply, which Claude Code reports wrong", async () => {
    const usage = { rawMaxTokens: 1_000_000, autoCompactThreshold: 967_000 };
    expect(await read(sessionWith(usage, { hasReplied: false }))).toEqual({
      window: 1_000_000,
      parts: [
        { name: "System prompt", tokens: 3_100, kind: "used" },
        { name: "Messages", tokens: 120_000, kind: "used" },
      ],
    });
  });

  it.each([
    ["a saved size", 600_000, { autoCompactWindow: 600_000 }],
    ["a 200k model", 200_000, {}],
  ])("answers the limit of %s before the first reply", async (_name, rawMaxTokens, settings) => {
    saveUserSettings(settings);
    const usage = { rawMaxTokens, autoCompactThreshold: rawMaxTokens - 33_000 };
    const answer = await read(sessionWith(usage, { hasReplied: false }));
    expect(answer.autoCompact?.at).toBe(rawMaxTokens - 33_000);
  });

  it("reports the whole context once over what a compaction kept", async () => {
    const reportUsed = vi.fn(async (_tokens: number) => {});
    const session = sessionWith({}, { contextUsedTokens: 2_600, freedContext: { kept: 2_600 } });
    expect(wholeContextTokens(session, 2_600)).toBe(2_600);
    await read(session, reportUsed);
    await read(session, reportUsed);
    expect(reportUsed.mock.calls).toEqual([[123_100]]);
    expect(session.contextUsedTokens).toBe(123_100);
    expect(wholeContextTokens(session, 2_600)).toBe(123_100);
  });

  it("keeps the count of a reply that comes during the read", async () => {
    const reportUsed = vi.fn(async (_tokens: number) => {});
    const session = sessionWith({}, { freedContext: { kept: 2_600 } });
    session.query.getContextUsage = async () => {
      session.freedContext = undefined;
      session.contextUsedTokens = 20_000;
      return AUTO_USAGE;
    };
    await read(session, reportUsed);
    expect(reportUsed).not.toHaveBeenCalled();
    expect(session.contextUsedTokens).toBe(20_000);
  });

  it("answers no limit while automatic compaction is off", async () => {
    const answer = await read(sessionWith({ isAutoCompactEnabled: false }));
    expect(answer).not.toHaveProperty("autoCompact");
    expect(answer.window).toBe(400_000);
  });

  it("refuses an unknown session and a report that never comes", async () => {
    await expect(read(undefined)).rejects.toThrow();
    const silent = sessionWith({}, { query: { getContextUsage: () => new Promise(() => {}) } });
    const aborted = sessionContext(silent, "s-1", AbortSignal.abort(), async () => {});
    await expect(aborted).rejects.toThrow("Claude Code did not report its context");
  });

  it.each([null, [], {}, { sessionId: "" }, { sessionId: 7 }])("refuses params %j", (params) => {
    expect(() => parseSessionContextRequest(params)).toThrow("context params");
  });
});
