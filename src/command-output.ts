/**
 * The output of a foreground command while it runs. Claude Code streams none
 * of it: the Bash tool result carries the whole output once the command ends.
 * The SDK's `get_task_output` control request reads the end of a running
 * shell task's output (at most its last 8 KiB, and the size of the whole), so
 * a client that declares `terminal_output_delta` can watch the command run.
 *
 * Each poll sends what the output grew by as a delta. When the command ends,
 * the tool result's output goes out as a `terminal_output` snapshot that
 * replaces the deltas (see `AcpToolCallRenderer.result`), so text that a poll
 * missed, or read only in part, never stays wrong.
 */
import type { ToolCallUpdate } from "@agentclientprotocol/sdk/unstable";
import type { Query } from "@anthropic-ai/claude-agent-sdk";

/** How often a running command's output is read. */
export const COMMAND_OUTPUT_POLL_MS = 500;

/** The answer to `get_task_output`. */
export interface TaskOutputTail {
  /** The end of the output: everything, or its last 8 KiB when `truncated`. */
  output: string;
  /** The size of the whole output in bytes. */
  total_bytes: number;
  truncated: boolean;
}

export type TaskOutputReader = (taskId: string) => Promise<TaskOutputTail>;

/**
 * Sends the text that one poll read. `replaces` is set on the first text of a
 * command that went to the background: it replaces the placeholder of its Bash
 * result ("Command running in background with ID …").
 */
type CommandOutputPublish = (text: string, replaces: boolean) => Promise<void>;

/**
 * The update that gives the terminal of `toolCallId` the text `data`: a
 * `terminal_output` snapshot when it replaces the output so far, else a delta.
 */
export function commandOutputUpdate(
  toolCallId: string,
  data: string,
  replaces: boolean,
): ToolCallUpdate & { sessionUpdate: "tool_call_update" } {
  const output = { terminal_id: toolCallId, data };
  return {
    sessionUpdate: "tool_call_update",
    toolCallId,
    _meta: replaces ? { terminal_output: output } : { terminal_output_delta: output },
  };
}

/**
 * `query`'s `getTaskOutput`. SDK 0.3.322 has it at runtime but not in its
 * `Query` type; a query without it streams nothing.
 */
export function taskOutputReader(query: Query): TaskOutputReader | undefined {
  const reader = (query as Query & { getTaskOutput?: TaskOutputReader }).getTaskOutput;
  return typeof reader === "function" ? (taskId) => reader.call(query, taskId) : undefined;
}

/**
 * The new text of a read: the bytes the output grew by since `sentBytes`,
 * taken from the end of the tail. A tail too short to hold them all means a
 * poll fell behind by more than 8 KiB, and the text says so before the tail.
 * Output that shrank is a new output: its tail replaces nothing and goes out
 * whole after a marker.
 */
export function outputGrowth(tail: TaskOutputTail, sentBytes: number): string {
  const grew = tail.total_bytes - sentBytes;
  if (grew === 0) return "";
  const bytes = Buffer.from(tail.output, "utf8");
  if (grew < 0 || grew > bytes.length) {
    const skipped = grew < 0 ? tail.total_bytes - bytes.length : grew - bytes.length;
    return skipped > 0 ? `\n… ${skipped} bytes not shown\n${tail.output}` : tail.output;
  }
  return bytes.subarray(bytes.length - grew).toString("utf8");
}

/**
 * Polls one running foreground command's output and publishes what it grew
 * by, in order. Reads never overlap, and a read that fails (the task ended,
 * the query closed) is tried again at the next poll until {@link finish}.
 */
export class CommandOutputStream {
  private sentBytes = 0;
  private stopped = false;
  /** Whether the next text replaces the call's output so far. */
  private replaces: boolean;
  private reading: Promise<void> = Promise.resolve();
  private readonly timer: ReturnType<typeof setInterval>;
  /** Whether any text went out: the result's output then replaces it. */
  streamed = false;

  constructor(
    private readonly taskId: string,
    private readonly read: TaskOutputReader,
    private readonly publish: CommandOutputPublish,
    background: boolean,
  ) {
    this.replaces = background;
    this.timer = setInterval(() => void this.poll(), COMMAND_OUTPUT_POLL_MS);
    // A command that runs on must not keep the agent process alive.
    this.timer.unref();
  }

  /** Stops polling and waits for a read in flight, so no delta follows the result. */
  async finish(): Promise<void> {
    this.stop();
    await this.reading;
  }

  /**
   * Reads the output once more and stops: the task ended, and Claude Code
   * keeps a background command's output after its end.
   */
  async finishTask(): Promise<void> {
    clearInterval(this.timer);
    await this.poll();
    this.stopped = true;
  }

  /** Stops polling; a read in flight publishes nothing. */
  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
  }

  private poll(): Promise<void> {
    this.reading = this.reading.then(async () => {
      if (this.stopped) return;
      let tail: TaskOutputTail;
      try {
        tail = await this.read(this.taskId);
      } catch {
        return;
      }
      if (this.stopped) return;
      const text = outputGrowth(tail, this.sentBytes);
      this.sentBytes = tail.total_bytes;
      if (text === "") return;
      this.streamed = true;
      const replaces = this.replaces;
      this.replaces = false;
      await this.publish(text, replaces);
    });
    return this.reading;
  }
}

/**
 * The running commands of one session whose output streams, by tool call id:
 * foreground commands until their result, background ones until their task
 * ends.
 */
export class SessionCommandOutputs {
  private readonly streams = new Map<string, CommandOutputStream>();
  private readonly background = new Map<string, CommandOutputStream>();

  /** Starts streaming the foreground command of `toolCallId`, task `taskId`. */
  start(
    toolCallId: string,
    taskId: string,
    read: TaskOutputReader,
    publish: CommandOutputPublish,
  ): void {
    if (this.streams.has(toolCallId)) return;
    this.streams.set(toolCallId, new CommandOutputStream(taskId, read, publish, false));
  }

  /**
   * Streams a command on after its Bash result put it in the background,
   * until its task `taskId` ends ({@link finishTask}).
   */
  startBackground(taskId: string, read: TaskOutputReader, publish: CommandOutputPublish): void {
    if (this.background.has(taskId)) return;
    this.background.set(taskId, new CommandOutputStream(taskId, read, publish, true));
  }

  /** The background task `taskId` ended: its last output goes out. */
  async finishTask(taskId: string): Promise<void> {
    const stream = this.background.get(taskId);
    if (!stream) return;
    this.background.delete(taskId);
    await stream.finishTask();
  }

  /**
   * Stops the streams of the calls whose results came, and returns the ids of
   * those that sent output: their result's output replaces it.
   */
  async finish(toolCallIds: readonly string[]): Promise<Set<string>> {
    const streamed = new Set<string>();
    for (const toolCallId of toolCallIds) {
      const stream = this.streams.get(toolCallId);
      if (!stream) continue;
      this.streams.delete(toolCallId);
      await stream.finish();
      if (stream.streamed) streamed.add(toolCallId);
    }
    return streamed;
  }

  /** Stops every stream: the session ended. */
  stopAll(): void {
    for (const stream of [...this.streams.values(), ...this.background.values()]) stream.stop();
    this.streams.clear();
    this.background.clear();
  }
}
