import * as path from "node:path";
import type { ClientCapabilities } from "@agentclientprotocol/sdk/unstable";
import type { HookCallback, PostToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";

/**
 * The `clientCapabilities._meta` key that asks for the files each tool call
 * changed, as Claude Code's own `PostToolUse` hook names them: what Write, Edit
 * and NotebookEdit wrote, and what changed in the checkout while a shell command
 * ran, for the main agent and its subagents. The client merges the calls into a
 * turn's list. The contract is Rexa's `docs/acp-adapter-forks.md`.
 */
const FILE_CHANGES_CAPABILITY = "sh.rexa/fileChanges";

/** The `session_info_update._meta` key that carries one {@link FileChangeCall}. */
const FILE_CHANGE_META = "sh.rexa/fileChange";

/**
 * The `_meta` key of `session/prompt` and `_session/steering` that names the
 * prompt: a UUID, which becomes the uuid of its stored user message, so a
 * client can match what it saved about a turn with the session's history.
 */
const PROMPT_ID_META = "sh.rexa/promptId";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Counts = { additions?: number; deletions?: number };

export type FileChange = Counts & {
  path: string;
  change: "created" | "modified" | "deleted";
};

export type FileChangeCall = {
  /** The prompt whose turn started the agent. Absent before the first prompt. */
  promptId?: string;
  callId: string;
  /** Absent for the main agent. */
  agent?: { id: string; type?: string };
  /** An `edit` wrote its own files. A `command` lists every file that changed while it ran. */
  tool: "edit" | "command";
  startedAt: number;
  endedAt: number;
  /** Other commands ran at the same time, and each one lists the other's files. */
  shared?: true;
  files: FileChange[];
};

type Hunk = { lines: string[] };

/** What Claude Code's `tool_response` holds, by tool. The SDK leaves it untyped (0.3.322). */
type EditResponse = {
  type?: string;
  filePath?: string;
  content?: string;
  structuredPatch?: Hunk[];
};
type NotebookResponse = { notebook_path?: string; error?: string };
type BashEditDiff = {
  /** Up to 5 files, with their lines. */
  files?: { filePath: string; hunks?: Hunk[] }[];
  /** Up to 200 files, by name. */
  changedFiles?: string[];
  /** By the index in `changedFiles`; null when Claude Code did not count. */
  changedLines?: ({ added: number; removed: number } | null)[];
  createdFiles?: string[];
  deletedFiles?: string[];
  shared?: boolean;
};

export function reportsFileChanges(capabilities: ClientCapabilities | null | undefined): boolean {
  const declared = capabilities?._meta?.[FILE_CHANGES_CAPABILITY];
  return declared !== undefined && declared !== null && declared !== false;
}

/** The uuid that the client gave a prompt, or undefined when it gave none that can be used. */
export function requestedPromptId(meta: Record<string, unknown> | null | undefined) {
  const id = meta?.[PROMPT_ID_META];
  return typeof id === "string" && UUID.test(id) ? id : undefined;
}

export function fileChangeMeta(call: FileChangeCall): Record<string, unknown> {
  return { [FILE_CHANGE_META]: call };
}

/** Reads the files of a session's tool calls, and the turn that each belongs to. */
export class ToolFileChanges {
  private promptId?: string;
  /** The prompt that started each subagent: one in the background can outlive its turn. */
  private readonly subagentPrompts = new Map<string, string | undefined>();

  constructor(private readonly publish: (call: FileChangeCall) => void) {}

  /** The main agent works on this prompt from here on. */
  promptStarted(promptId: string): void {
    this.promptId = promptId;
  }

  /** Answers without waiting for the client, because Claude Code waits for its hooks. */
  readonly hook: HookCallback = async (input) => {
    if (input.hook_event_name === "SubagentStart") {
      this.subagentPrompts.set(input.agent_id, this.promptId);
    } else if (input.hook_event_name === "PostToolUse") {
      const call = this.callOf(input, Date.now());
      if (call) this.publish(call);
    }
    return { continue: true };
  };

  private callOf(input: PostToolUseHookInput, endedAt: number): FileChangeCall | undefined {
    const files = changedFiles(input);
    if (files.length === 0) return undefined;
    const promptId = this.promptOf(input.agent_id);
    const shared = input.tool_name === "Bash" && bashDiff(input)?.shared === true;
    return {
      ...(promptId ? { promptId } : {}),
      callId: input.tool_use_id,
      ...(input.agent_id ? { agent: { id: input.agent_id, type: input.agent_type } } : {}),
      tool: input.tool_name === "Bash" ? "command" : "edit",
      startedAt: endedAt - (input.duration_ms ?? 0),
      endedAt,
      ...(shared ? { shared } : {}),
      files: files.map((file) => ({ ...file, path: path.resolve(input.cwd, file.path) })),
    };
  }

  private promptOf(agentId: string | undefined): string | undefined {
    if (agentId === undefined || !this.subagentPrompts.has(agentId)) return this.promptId;
    return this.subagentPrompts.get(agentId);
  }
}

function changedFiles(input: PostToolUseHookInput): FileChange[] {
  switch (input.tool_name) {
    case "Write":
    case "Edit":
      return editedFile(input.tool_response as EditResponse | undefined);
    case "NotebookEdit": {
      const response = input.tool_response as NotebookResponse | undefined;
      if (!response?.notebook_path || response.error) return [];
      return [{ path: response.notebook_path, change: "modified" }];
    }
    case "Bash":
      return commandFiles(bashDiff(input));
    default:
      return [];
  }
}

function editedFile(response: EditResponse | undefined): FileChange[] {
  if (!response?.filePath) return [];
  // Claude Code gives a new file's content and no patch.
  if (response.type === "create") {
    const additions = lineCount(response.content);
    return [{ path: response.filePath, change: "created", additions, deletions: 0 }];
  }
  return [{ path: response.filePath, change: "modified", ...counts(response.structuredPatch) }];
}

function commandFiles(diff: BashEditDiff | undefined): FileChange[] {
  if (!diff) return [];
  const created = new Set(diff.createdFiles);
  const deleted = new Set(diff.deletedFiles);
  const files = new Map<string, FileChange>();
  const add = (file: string, more: Omit<FileChange, "path" | "change">) => {
    const change = created.has(file) ? "created" : deleted.has(file) ? "deleted" : "modified";
    files.set(file, { path: file, change, ...more });
  };
  diff.changedFiles?.forEach((file, index) => {
    const counted = diff.changedLines?.[index];
    add(file, counted ? { additions: counted.added, deletions: counted.removed } : {});
  });
  for (const file of diff.files ?? []) {
    if (file.hunks) add(file.filePath, counts(file.hunks));
    else if (!files.has(file.filePath)) add(file.filePath, {});
  }
  return [...files.values()];
}

function bashDiff(input: PostToolUseHookInput): BashEditDiff | undefined {
  return (input.tool_response as { bashEditDiff?: BashEditDiff } | undefined)?.bashEditDiff;
}

function counts(hunks: Hunk[] | undefined): Counts {
  if (!hunks) return {};
  const lines = hunks.flatMap((hunk) => hunk.lines);
  return {
    additions: lines.filter((line) => line.startsWith("+")).length,
    deletions: lines.filter((line) => line.startsWith("-")).length,
  };
}

function lineCount(content: string | undefined): number {
  return content ? content.replace(/\n$/, "").split("\n").length : 0;
}
