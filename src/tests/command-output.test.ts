import { afterEach, describe, expect, it, vi } from "vitest";
import {
  COMMAND_OUTPUT_POLL_MS,
  type TaskOutputTail,
  SessionCommandOutputs,
  commandOutputUpdate,
  outputGrowth,
} from "../command-output.js";

const tail = (output: string, totalBytes = Buffer.byteLength(output), truncated = false) =>
  ({ output, total_bytes: totalBytes, truncated }) satisfies TaskOutputTail;

describe("outputGrowth", () => {
  it.each([
    ["nothing new", tail("line-1\n"), 7, ""],
    ["the bytes it grew by", tail("line-1\nline-2\n"), 7, "line-2\n"],
    ["a multi-byte character whole", tail("é\nü\n"), 3, "ü\n"],
    [
      "a gap past the tail, marked",
      tail("line-9\n", 100, true),
      10,
      "\n… 83 bytes not shown\nline-9\n",
    ],
    ["output that shrank, whole", tail("new\n"), 50, "new\n"],
  ])("returns %s", (_name, read, sentBytes, expected) => {
    expect(outputGrowth(read, sentBytes)).toBe(expected);
  });
});

describe("SessionCommandOutputs", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("publishes each poll's growth until the result finishes the stream", async () => {
    vi.useFakeTimers();
    const reads = [
      tail(""),
      tail("line-1\n"),
      tail("line-1\nline-2\n"),
      tail("line-1\nline-2\nline-3\n"),
    ];
    const read = vi.fn(async () => reads.shift() ?? tail(""));
    const published: string[] = [];
    const outputs = new SessionCommandOutputs();
    outputs.start("toolu_1", "b1", read, async (text) => void published.push(text));

    await vi.advanceTimersByTimeAsync(COMMAND_OUTPUT_POLL_MS * 3);
    const streamed = await outputs.finish(["toolu_1", "toolu_other"]);
    await vi.advanceTimersByTimeAsync(COMMAND_OUTPUT_POLL_MS * 2);

    expect(read).toHaveBeenCalledWith("b1");
    expect(published).toEqual(["line-1\n", "line-2\n"]);
    expect(streamed).toEqual(new Set(["toolu_1"]));
  });

  it("replaces a background command's placeholder, then reads once more when its task ends", async () => {
    vi.useFakeTimers();
    const reads = [
      tail("Compiling\n"),
      tail("Compiling\nFinished\n"),
      tail("Compiling\nFinished\nok\n"),
    ];
    const read = vi.fn(async () => reads.shift() ?? tail(""));
    const published: Array<[string, boolean]> = [];
    const outputs = new SessionCommandOutputs();
    outputs.startBackground(
      "b2",
      read,
      async (text, replaces) => void published.push([text, replaces]),
    );

    await vi.advanceTimersByTimeAsync(COMMAND_OUTPUT_POLL_MS * 2);
    await outputs.finishTask("b2");
    await vi.advanceTimersByTimeAsync(COMMAND_OUTPUT_POLL_MS * 2);

    expect(published).toEqual([
      ["Compiling\n", true],
      ["Finished\n", false],
      ["ok\n", false],
    ]);
    expect(commandOutputUpdate("toolu_2", "ok\n", true)._meta).toEqual({
      terminal_output: { terminal_id: "toolu_2", data: "ok\n" },
    });
  });

  it("names no call whose command printed nothing, and retries a failed read", async () => {
    vi.useFakeTimers();
    const read = vi
      .fn<(taskId: string) => Promise<TaskOutputTail>>()
      .mockRejectedValueOnce(new Error("Query closed"))
      .mockResolvedValue(tail(""));
    const outputs = new SessionCommandOutputs();
    outputs.start("toolu_1", "b1", read, async () => {});

    await vi.advanceTimersByTimeAsync(COMMAND_OUTPUT_POLL_MS * 2);

    expect(read).toHaveBeenCalledTimes(2);
    expect(await outputs.finish(["toolu_1"])).toEqual(new Set());
  });
});
