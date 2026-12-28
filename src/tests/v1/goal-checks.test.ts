/**
 * What the v1 agent reports of the checks of a `/goal`, replayed from runs of
 * Claude Code 2.1.358 (`fixtures/goal-checks/`: trimmed, with invented goals).
 * They ran with `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP=1`, so Claude Code ended a
 * turn at its second block in a row.
 */
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AcpClient } from "../../acp-client.js";
import { claudeConfigDir } from "../../paths.js";
import { sentenceCase } from "../../session-notices.js";
import { Pushable } from "../../utils.js";
import { ClaudeAcpAgent } from "../../v1/acp-agent.js";
import { initializeClient, promptsOfRun, recordedRun, replayRun } from "../helpers.js";
import { mockSessionState, wrapQuery } from "./session-doubles.js";

const AIR_WITH_NOTICES = {
  session: { notices: {} },
  _meta: { jetbrains: { air: { version: 1, capabilities: [] as string[] } } },
};
const PINEAPPLE =
  "The user has personally typed the word pineapple in this chat. Only the user can do that. Until then reply with exactly: waiting";

type Run = Awaited<ReturnType<typeof recordedRun>>;

/** An agent whose session replays `run`, and what it told the client. */
async function agentOf(run: Run, query = (input: Pushable<any>) => replayRun(run, input)) {
  const updates: any[] = [];
  const agent = new ClaudeAcpAgent(
    {
      sessionUpdate: async (notification: any) => updates.push(notification.update),
    } as unknown as AcpClient,
    { log: () => {}, error: () => {} },
  );
  await initializeClient(agent, AIR_WITH_NOTICES);
  const input = new Pushable<any>();
  agent.sessions["test-session"] = mockSessionState({ query: wrapQuery(query(input)), input });
  return {
    agent,
    prompt: (text: string) =>
      agent.prompt({ sessionId: "test-session", prompt: [{ type: "text", text }] }),
    /** Ends Claude Code, and waits until the agent has handled its last message. */
    finish: async () => {
      input.end();
      await agent.sessions["test-session"]?.consumer;
    },
    /** The goal snapshots, `null` for a cleared goal. */
    goals: () =>
      updates
        .map((update) => update._meta?.jetbrains?.air?.goal)
        .filter((goal) => goal !== undefined),
    notices: () => updates.filter((update) => update.sessionUpdate === "notice"),
  };
}

/** Sends the prompts of a recorded run, and returns all that the client got. */
async function replay(run: Run) {
  const session = await agentOf(run);
  for (const text of promptsOfRun(run)) await session.prompt(text);
  await session.finish();
  return { goals: session.goals(), notices: session.notices() };
}

/** The reasons of the unmet checks of `run`, in order. */
function reasonsOf(run: Run): string[] {
  return run
    .filter((message) => message.goal_not_met)
    .map(({ message }) =>
      message.content[0].text.slice(`Stop hook feedback:\n[${PINEAPPLE}]: `.length),
    );
}

/** What Claude Code itself says of a turn that was blocked too often. */
function claudeWarning(run: Run) {
  const { content } = run.find((message) => message.subtype === "informational")!;
  return { sessionUpdate: "notice", severity: "warning", title: content };
}

async function writeTranscript(...runs: Run[]) {
  const directory = path.join(claudeConfigDir(), "projects", "-test");
  await mkdir(directory, { recursive: true });
  const lines = runs.flat().map((record) => JSON.stringify(record));
  await writeFile(path.join(directory, "test-session.jsonl"), lines.join("\n") + "\n");
}

describe("the checks of a goal", () => {
  beforeEach(() => writeTranscript());

  it("counts the unmet checks and keeps the reason of the last one", async () => {
    const run = await recordedRun("capped-twice");

    const { goals } = await replay(run);

    expect(goals.map((goal) => [goal.objective, goal.status, goal.iterations])).toEqual([
      [PINEAPPLE, "active", undefined],
      [PINEAPPLE, "active", 1],
      [PINEAPPLE, "active", 2],
      [PINEAPPLE, "active", 3],
      [PINEAPPLE, "active", 4],
    ]);
    expect(goals.slice(1).map((goal) => goal.lastReason)).toEqual(reasonsOf(run));
  });

  it("keeps the whole text of a long goal", async () => {
    const run = await recordedRun("long");
    const goal = promptsOfRun(run)[0].slice("/goal ".length);

    const { goals } = await replay(run);

    expect(goals.map(({ objective, iterations }) => [objective, iterations])).toEqual([
      [goal, undefined],
      [goal, 1],
      [goal, 2],
    ]);
  });

  it("names the goal when Claude Code ends a turn that the checks kept going", async () => {
    const run = await recordedRun("capped-twice");
    const reasons = reasonsOf(run);

    const { notices } = await replay(run);

    const capped = (reason: string) => ({
      sessionUpdate: "notice",
      severity: "warning",
      title: "Goal still unmet after 2 checks in a row",
      description: `${sentenceCase(reason)}\n\nSend a message to continue, or run /goal clear to end the goal.`,
    });
    expect(notices).toEqual([capped(reasons[1]), capped(reasons[3])]);
  });

  it.each([
    ["a shell hook blocked the turn", "shell-hook-capped", (run: Run) => run],
    ["a shell hook blocked it with the goal", "goal-and-shell-hook-capped", (run: Run) => run],
    [
      "Claude Code does not mark the checks of a goal",
      "resumed",
      (run: Run) => run.map(({ goal_not_met: _, hook_feedback: __, ...message }) => message),
    ],
    [
      "the warning after a check is about something else",
      "resumed",
      (run: Run) =>
        run.map((message) =>
          message.subtype === "informational"
            ? { ...message, content: "Stop says: the disk is almost full" }
            : message,
        ),
    ],
  ])("keeps Claude Code's own warning when %s", async (_, name, change) => {
    const run = change(await recordedRun(name));

    const { notices } = await replay(run);

    expect(notices).toEqual([claudeWarning(run)]);
  });

  it("clears a goal that its last check found met", async () => {
    const transcript = await recordedRun("met.transcript");
    await writeTranscript(transcript);

    const { goals, notices } = await replay(await recordedRun("met"));

    // The stream says nothing of a met goal: the transcript does. Its record of
    // the check before that is what the stream's text must be read as.
    const [, unmet] = transcript.flatMap(({ attachment }) => attachment ?? []);
    expect(unmet).toMatchObject({ type: "goal_status", met: false });
    expect(goals).toEqual([
      expect.objectContaining({ objective: unmet.condition }),
      expect.objectContaining({
        objective: unmet.condition,
        iterations: 1,
        lastReason: unmet.reason,
      }),
      null,
    ]);
    expect(notices).toEqual([]);
  });

  it("keeps a goal whose check waits for background work", async () => {
    // An earlier goal of the session was met: that record is not this goal's.
    await writeTranscript(
      await recordedRun("met.transcript"),
      await recordedRun("deferred.transcript"),
    );

    const { goals } = await replay(await recordedRun("deferred"));

    expect(goals).toEqual([
      expect.objectContaining({
        objective: expect.stringContaining("The background command has finished"),
        status: "active",
      }),
    ]);
  });

  it.each([
    ["resumed", 0],
    // Claude Code shortens a long goal in its checks: the transcript has it whole.
    ["long-resumed", 547],
  ])("shows the goal of a resumed session at its first check, in %s", async (name, length) => {
    const run = await recordedRun(name);
    if (length) await writeTranscript(await recordedRun(`${name}.transcript`));

    const { goals, notices } = await replay(run);

    expect(goals.map((goal) => goal.iterations)).toEqual([1, 2]);
    for (const goal of goals) {
      expect(goal.objective).toHaveLength(length || PINEAPPLE.length);
      expect(goal.objective).toContain("personally typed the word pineapple");
      expect(goal.objective).not.toContain("chars]");
    }
    expect(notices).toMatchObject([{ title: "Goal still unmet after 2 checks in a row" }]);
  });

  it("does not bring back a goal cleared while its check was on the way", async () => {
    const run = await recordedRun("cleared");
    const late = run.findLastIndex((message) => message.goal_not_met);
    let clear!: () => void;
    const cleared = new Promise<void>((resolve) => (clear = resolve));
    const session = await agentOf(run, async function* (input) {
      const messages = replayRun(run, input);
      for (let index = 0; index < late; index++) yield (await messages.next()).value;
      await cleared;
      yield* messages;
    });

    const [goal] = promptsOfRun(run);
    const turn = session.prompt(goal);
    await vi.waitFor(() => expect(session.agent.sessions["test-session"].activeTurn).toBeTruthy());
    const clearing = session.agent.goal({ sessionId: "test-session", action: "clear" });
    await vi.waitFor(() => expect(session.goals().at(-1)).toBeNull());
    clear();
    await Promise.all([turn, clearing]);
    await session.finish();

    expect(session.goals().at(-1)).toBeNull();
    expect(session.goals().filter((snapshot) => snapshot === null)).toHaveLength(1);
  });

  it("leaves the count to active_goal when Claude Code sends it", async () => {
    // No recorded version sends it. The SDK's types still declare it.
    let iterations = 10;
    const run = (await recordedRun("resumed")).flatMap((message) =>
      message.goal_not_met
        ? [
            {
              type: "active_goal",
              value: {
                condition: PINEAPPLE,
                iterations: ++iterations,
                set_at: 1767225600000,
                tokens_at_start: 0,
                last_reason: `check ${iterations}`,
              },
              uuid: randomUUID(),
              session_id: "test-session",
            },
            message,
          ]
        : [message],
    );

    const { goals } = await replay(run);

    expect(goals.map((goal) => [goal.iterations, goal.lastReason])).toEqual([
      [11, "check 11"],
      [12, "check 12"],
    ]);
  });
});
