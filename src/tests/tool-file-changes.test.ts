import type { HookInput } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import {
  reportsFileChanges,
  requestedPromptId,
  ToolFileChanges,
  type FileChange,
  type FileChangeCall,
} from "../tool-file-changes.js";

const FIRST = "11111111-1111-4111-8111-111111111111";
const SECOND = "22222222-2222-4222-8222-222222222222";

function postToolUse(tool: string, response: unknown, more: object = {}): HookInput {
  return {
    hook_event_name: "PostToolUse",
    session_id: "s",
    transcript_path: "/t.jsonl",
    cwd: "/repo",
    tool_name: tool,
    tool_input: {},
    tool_response: response,
    tool_use_id: "toolu_1",
    duration_ms: 40,
    ...more,
  } as HookInput;
}

function tracker() {
  const calls: FileChangeCall[] = [];
  const changes = new ToolFileChanges((call) => calls.push(call));
  const run = (input: HookInput) =>
    changes.hook(input, undefined, { signal: new AbortController().signal });
  return { calls, changes, run };
}

async function filesOf(tool: string, response: unknown): Promise<FileChange[] | undefined> {
  const { calls, run } = tracker();
  expect(await run(postToolUse(tool, response))).toEqual({ continue: true });
  return calls[0]?.files;
}

describe("the files of a tool call", () => {
  it("counts a new file's lines, which come without a patch", async () => {
    const response = { type: "create", filePath: "/repo/a.txt", content: "x\ny\n" };
    expect(await filesOf("Write", { ...response, structuredPatch: [] })).toEqual([
      { path: "/repo/a.txt", change: "created", additions: 2, deletions: 0 },
    ]);
    expect(await filesOf("Write", { ...response, content: "" })).toEqual([
      { path: "/repo/a.txt", change: "created", additions: 0, deletions: 0 },
    ]);
  });

  it("counts an edit's lines over its hunks", async () => {
    const structuredPatch = [{ lines: [" one", "-two", "+TWO"] }, { lines: ["+ten"] }];
    expect(await filesOf("Edit", { filePath: "/repo/a.txt", structuredPatch })).toEqual([
      { path: "/repo/a.txt", change: "modified", additions: 2, deletions: 1 },
    ]);
  });

  it("names a notebook without counts, and nothing for one that failed", async () => {
    expect(await filesOf("NotebookEdit", { notebook_path: "/repo/n.ipynb", error: "" })).toEqual([
      { path: "/repo/n.ipynb", change: "modified" },
    ]);
    expect(
      await filesOf("NotebookEdit", { notebook_path: "/repo/n.ipynb", error: "No cell" }),
    ).toBeUndefined();
  });

  it("lists every file that a command's diff names", async () => {
    expect(
      await filesOf("Bash", {
        bashEditDiff: {
          files: [{ filePath: "/repo/new.txt", hunks: [{ lines: ["+n"] }], created: true }],
          moreFiles: 2,
          changedFiles: ["/repo/new.txt", "/repo/gone.txt", "/repo/many.txt"],
          changedLines: [null, { added: 0, removed: 7 }, null],
          createdFiles: ["/repo/new.txt"],
          deletedFiles: ["/repo/gone.txt"],
        },
      }),
    ).toEqual([
      { path: "/repo/new.txt", change: "created", additions: 1, deletions: 0 },
      { path: "/repo/gone.txt", change: "deleted", additions: 0, deletions: 7 },
      { path: "/repo/many.txt", change: "modified" },
    ]);
  });

  it("says nothing for a call that changed no file", async () => {
    expect(await filesOf("Bash", { stdout: "ok" })).toBeUndefined();
    expect(await filesOf("Bash", { bashEditDiff: { files: [], moreFiles: 0 } })).toBeUndefined();
    expect(await filesOf("Read", { file: { filePath: "/repo/a.txt" } })).toBeUndefined();
    expect(await filesOf("Edit", undefined)).toBeUndefined();
  });
});

describe("the turn of a tool call", () => {
  const write = { type: "create", filePath: "/repo/a.txt", content: "x\n" };

  it("times the call and names the prompt in hand", async () => {
    const { calls, changes, run } = tracker();
    changes.promptStarted(FIRST);
    await run(postToolUse("Write", write));
    expect(calls[0]).toMatchObject({ promptId: FIRST, callId: "toolu_1", tool: "edit" });
    expect(calls[0].endedAt - calls[0].startedAt).toBe(40);
    expect(calls[0]).not.toHaveProperty("agent");
  });

  it("keeps a background subagent on the prompt that started it", async () => {
    const { calls, changes, run } = tracker();
    const agent = { agent_id: "a1", agent_type: "Explore" };
    changes.promptStarted(FIRST);
    await run({ ...postToolUse("", {}), hook_event_name: "SubagentStart", ...agent } as HookInput);
    changes.promptStarted(SECOND);
    await run(postToolUse("Write", write, agent));
    await run(postToolUse("Write", write));
    expect(calls.map((call) => [call.promptId, call.agent])).toEqual([
      [FIRST, { id: "a1", type: "Explore" }],
      [SECOND, undefined],
    ]);
  });

  it("marks a command that shared its time with another", async () => {
    const { calls, run } = tracker();
    const bashEditDiff = { changedFiles: ["/repo/a.txt"], shared: true };
    await run(postToolUse("Bash", { bashEditDiff }));
    expect(calls[0]).toMatchObject({ tool: "command", shared: true });
    expect(calls[0]).not.toHaveProperty("promptId");
  });
});

describe("what the client asks for", () => {
  it("reads the capability and the prompt's id", () => {
    expect(reportsFileChanges({ _meta: { "sh.rexa/fileChanges": {} } })).toBe(true);
    expect(reportsFileChanges({ _meta: { "sh.rexa/fileChanges": false } })).toBe(false);
    expect(reportsFileChanges(undefined)).toBe(false);
    expect(requestedPromptId({ "sh.rexa/promptId": FIRST })).toBe(FIRST);
    expect(requestedPromptId({ "sh.rexa/promptId": "rexa-1" })).toBeUndefined();
    expect(requestedPromptId(undefined)).toBeUndefined();
  });
});
