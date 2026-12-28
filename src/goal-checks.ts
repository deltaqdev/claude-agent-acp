import type { SDKInformationalMessage, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Logger } from "./logger.js";
import { findTranscript } from "./resumed-session.js";
import { sentenceCase } from "./session-notices.js";
import { visitLinesFromEnd } from "./transcript-lines.js";

/**
 * Claude Code checks a `/goal` each time Claude ends its turn. An unmet goal
 * keeps the turn going: Claude gets a `user` message marked `goal_not_met`,
 *
 *     Stop hook feedback:
 *     [<condition>]: <reason>
 *
 * A shell Stop hook that blocks the turn sends the same message without the
 * mark. A met goal sends nothing. The SDK's types (0.3.322) have none of the
 * fields read here.
 */
type HookFeedback = {
  goal_not_met?: boolean;
  /** The hook's event, and where its own text starts in the message. */
  hook_feedback?: { event?: string; text_at?: number };
};

export type GoalCheck = { condition: string; reason: string };

/** A goal as the last `goal_status` record of a transcript has it. */
type RecordedGoal = { condition: string; met: boolean };

/** Whether `message` reports a check that found the goal unmet. */
export function isUnmetGoalCheck(message: SDKMessage): boolean {
  return message.type === "user" && (message as HookFeedback).goal_not_met === true;
}

/**
 * What an unmet check says. The condition and the reason come in one text, so
 * only `objective`, the goal the session knows, tells for sure where the
 * condition ends. Without it, that is the first "]: ".
 *
 * Claude Code gives a goal of over 500 characters whole once, then shortened,
 * as "<its start>… [+47 chars]". The condition is then `objective` when that
 * starts the same way, else the shortened text.
 */
export function unmetGoalCheck(message: SDKMessage, objective?: string): GoalCheck | undefined {
  if (!isUnmetGoalCheck(message) || message.type !== "user") return undefined;
  const text = messageText(message.message.content).slice(
    (message as HookFeedback).hook_feedback?.text_at,
  );
  if (objective && text.startsWith(`[${objective}]: `)) {
    return { condition: objective, reason: text.slice(objective.length + 4).trim() };
  }
  const shortened = /^\[([\s\S]*?)(… \[\+\d+ chars\])\]: ([\s\S]*)$/.exec(text);
  if (shortened) {
    const [, start, rest, reason] = shortened;
    const condition = objective?.startsWith(start) ? objective : start + rest;
    return { condition, reason: reason.trim() };
  }
  const whole = /^\[([\s\S]*?)\]: ([\s\S]*)$/.exec(text);
  return whole ? { condition: whole[1].trim(), reason: whole[2].trim() } : undefined;
}

/** {@link unmetGoalCheck} for a session that may not know its goal, as after a
 *  resume: its transcript has the goal, whole. */
export async function readGoalCheck(
  message: SDKMessage,
  sessionId: string,
  objective: string | undefined,
  logger: Logger,
): Promise<GoalCheck | undefined> {
  const check = unmetGoalCheck(message, objective);
  if (!check || check.condition === objective) return check;
  const recorded = await recordedGoal(sessionId, logger);
  return recorded ? unmetGoalCheck(message, recorded.condition) : check;
}

/** The goal in the transcript of a session. Claude Code adds a `goal_status`
 *  record when a goal is set, checked or cleared (a cleared one is `met`), so
 *  the last one is current. */
export async function recordedGoal(
  sessionId: string,
  logger: Logger,
): Promise<RecordedGoal | undefined> {
  let goal: RecordedGoal | undefined;
  try {
    const transcript = await findTranscript(sessionId);
    if (!transcript) return undefined;
    await visitLinesFromEnd(transcript, (line) => {
      goal = goalOfRecord(line);
      return goal !== undefined;
    });
  } catch (error) {
    logger.error(`Failed to read the goal in the transcript of session ${sessionId}:`, error);
  }
  return goal;
}

function goalOfRecord(line: Buffer): RecordedGoal | undefined {
  // Most lines are large and of no interest: parse only those that can match.
  if (line.indexOf('"goal_status"') < 0) return undefined;
  let record: { attachment?: { type?: unknown; condition?: unknown; met?: unknown } } | null;
  try {
    record = JSON.parse(line.toString("utf8"));
  } catch {
    return undefined;
  }
  const status = record?.attachment;
  if (status?.type !== "goal_status" || typeof status.condition !== "string") return undefined;
  return { condition: status.condition.trim(), met: status.met === true };
}

/**
 * Claude Code ends a turn whose end was blocked too often in a row, with a
 * warning about hooks and `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`. A goal blocks the
 * same way, so a user who only set a goal reads of a hook they do not have.
 * This puts the goal and what it still lacks in that warning. A warning that a
 * shell hook had a part in stays as it is.
 */
export class BlockedStops {
  /** The blocks in a row. Claude Code starts its count again at a tool use. */
  private blocks: SDKMessage[] = [];

  constructor(
    private readonly sessionId: string,
    private readonly logger: Logger,
  ) {}

  /**
   * Takes the next message of the session and returns it, changed if it is
   * that warning. Only then it returns a promise: an `await` for each message
   * lets a permission request overtake the message that starts its subagent.
   */
  next(message: SDKMessage): SDKMessage | Promise<SDKMessage> {
    if (blocksTurnEnd(message)) {
      this.blocks.push(message);
    } else if (message.type === "result" || usesTool(message)) {
      this.blocks = [];
    } else if (
      message.type === "system" &&
      message.subtype === "informational" &&
      message.content.includes("CLAUDE_CODE_STOP_HOOK_BLOCK_CAP") &&
      this.blocks.length > 0 &&
      this.blocks.every(isUnmetGoalCheck)
    ) {
      return this.nameGoal(message, this.blocks);
    }
    return message;
  }

  private async nameGoal(
    warning: SDKInformationalMessage,
    checks: SDKMessage[],
  ): Promise<SDKInformationalMessage> {
    const last = checks[checks.length - 1];
    const check = await readGoalCheck(last, this.sessionId, undefined, this.logger);
    const count = checks.length === 1 ? "1 check" : `${checks.length} checks in a row`;
    const paragraphs = [
      `Goal still unmet after ${count}`,
      ...(check?.reason ? [sentenceCase(check.reason)] : []),
      "Send a message to continue, or run /goal clear to end the goal.",
    ];
    return { ...warning, content: paragraphs.join("\n\n") };
  }
}

/** Whether a Stop hook, a goal's check among them, kept the turn going. */
function blocksTurnEnd(message: SDKMessage): boolean {
  return (
    isUnmetGoalCheck(message) ||
    (message.type === "user" && (message as HookFeedback).hook_feedback?.event === "Stop")
  );
}

/** Whether the main thread, not a subagent, uses a tool in `message`. */
function usesTool(message: SDKMessage): boolean {
  return (
    message.type === "assistant" &&
    message.parent_tool_use_id === null &&
    message.message.content.some((block) => block.type === "tool_use")
  );
}

function messageText(content: string | { type: string; text?: string }[]): string {
  if (typeof content === "string") return content;
  return content.map((block) => (block.type === "text" ? block.text : "")).join("");
}
