import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import { BlockedStops, unmetGoalCheck } from "../goal-checks.js";
import { promptsOfRun, recordedRun } from "./helpers.js";

/** The first unmet check of a recorded run, with `text` as what the check says. */
async function checkSaying(text: string): Promise<SDKMessage> {
  const check = (await recordedRun("resumed")).find((message) => message.goal_not_met)!;
  check.message.content[0].text = `Stop hook feedback:\n${text}`;
  return check as SDKMessage;
}

describe("unmetGoalCheck", () => {
  it.each([
    ["the goal of the session", "Fix a[0]: then b", "Fix a[0]: then b", "Not yet: b is left."],
    ["no goal, as after a resume", undefined, "Fix a[0", "then b]: Not yet: b is left."],
    ["another goal", "Ship it", "Fix a[0", "then b]: Not yet: b is left."],
  ])("splits the check by %s", async (_, objective, condition, reason) => {
    // Claude Code sends the two in one text, so a goal with "]: " in it can only
    // be told from the reason when the session knows the goal.
    const check = await checkSaying("[Fix a[0]: then b]: Not yet: b is left.");

    expect(unmetGoalCheck(check, objective)).toEqual({ condition, reason });
  });

  it("reads a long goal, which Claude Code shortens in every check but the first", async () => {
    const run = await recordedRun("long");
    const goal = promptsOfRun(run)[0].slice("/goal ".length);
    const checks = run.filter((message) => message.goal_not_met) as SDKMessage[];

    expect(checks.map((check) => unmetGoalCheck(check, goal)?.condition)).toEqual([goal, goal]);
    expect(checks.map((check) => unmetGoalCheck(check, undefined)?.condition)).toEqual([
      goal,
      `${goal.slice(0, 500)}… [+${goal.length - 500} chars]`,
    ]);
    for (const check of checks) {
      expect(unmetGoalCheck(check, undefined)?.reason).toBe(unmetGoalCheck(check, goal)?.reason);
    }
  });

  it("reads no check in a text of another form", async () => {
    expect(unmetGoalCheck(await checkSaying("The goal is not met."), "Ship it")).toBeUndefined();
  });
});

describe("BlockedStops", () => {
  it.each(["capped-twice", "long", "resumed", "tool-between"])(
    "counts the checks as Claude Code does, in %s",
    async (name) => {
      // Claude Code starts its count again when Claude uses a tool.
      const run = (await recordedRun(name)) as SDKMessage[];
      const stops = new BlockedStops("test-session", console);
      let warnings = 0;
      for (const message of run) {
        const next = stops.next(message);
        if (message.type !== "system" || message.subtype !== "informational") {
          // The message itself, not a promise of it: see `BlockedStops.next`.
          expect(next).toBe(message);
          continue;
        }
        warnings++;
        const count = /(\d+) consecutive times/.exec(message.content)![1];
        expect(await next).toEqual({
          ...message,
          content: expect.stringMatching(`^Goal still unmet after ${count} checks in a row\n`),
        });
      }
      expect(warnings).toBeGreaterThan(0);
    },
  );
});
