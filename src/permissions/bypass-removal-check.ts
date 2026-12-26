import type { ClientCapabilities } from "@agentclientprotocol/sdk/unstable";
import type { CanUseTool, PermissionResult } from "@anthropic-ai/claude-agent-sdk";

/**
 * The `clientCapabilities._meta` key that sets how many ms Claude Code's
 * removal check waits for an answer in `bypassPermissions` mode before it is
 * denied, as Claude Code's own terminal does after 2 minutes. Without it the
 * permission request holds the turn until a person answers. The contract is
 * Rexa's `docs/acp-adapter-forks.md`.
 */
export const BYPASS_REMOVAL_CHECK_TIMEOUT_CAPABILITY = "sh.rexa/bypassRemovalCheckTimeoutMs";

/** The tools that run a shell command, where a safety check in bypass mode is the removal check. */
const SHELL_TOOLS = new Set(["Bash", "Monitor"]);

/** The part of an ask that its time limit depends on. */
export type RemovalCheckAsk = Pick<Parameters<CanUseTool>[2], "matchedAskRule"> & {
  /** The SDK passes this and the next field and leaves them out of its types (0.3.322). */
  decisionReasonType?: string;
  requiresUserInteraction?: boolean;
};

/**
 * How many ms the removal check may wait for an answer, for an ask that it
 * raised in bypass mode. Undefined for every other ask, which waits until it
 * is answered. So does one that the user's own ask rule also matched: that
 * rule asks for a person.
 */
export function removalCheckTimeout(
  capabilities: ClientCapabilities | null | undefined,
  mode: string,
  toolName: string,
  ask: RemovalCheckAsk,
): number | undefined {
  const timeoutMs = capabilities?._meta?.[BYPASS_REMOVAL_CHECK_TIMEOUT_CAPABILITY];
  if (typeof timeoutMs !== "number" || !(timeoutMs > 0)) return undefined;
  if (mode !== "bypassPermissions" || !SHELL_TOOLS.has(toolName)) return undefined;
  if (ask.decisionReasonType !== "safetyCheck") return undefined;
  if (ask.matchedAskRule || ask.requiresUserInteraction) return undefined;
  return timeoutMs;
}

/**
 * The answer to `request`, or undefined when `timeoutMs` passes first. The
 * signal that `request` gets then aborts, which takes the request back from
 * the client.
 */
export async function answerWithin<T>(
  timeoutMs: number,
  signal: AbortSignal,
  request: (signal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), timeoutMs);
  try {
    return await request(AbortSignal.any([signal, timeout.signal]));
  } catch (error) {
    if (timeout.signal.aborted && !signal.aborted) return undefined;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** What the person reads on the request: why it asks, and how long they have. */
export function timedReason(reason: string | undefined, timeoutMs: number): string {
  const limit = `Denied if you don't answer within ${durationText(timeoutMs)}.`;
  return reason ? `${reason}\n${limit}` : limit;
}

/** The denial of a removal check that nobody answered: why, and what Claude may send instead. */
export function unansweredRemovalCheck(reason: string | undefined): PermissionResult {
  const message = [
    "Claude Code's removal check stopped this command, and nobody answered the permission request in time. The command did not run. The user may be away.",
    ...(reason ? [`What it flagged: ${reason}`] : []),
    "- If the command deletes nothing, send it again in plain syntax that bash and zsh read alike, without zsh flags such as `${(f)lines}`.",
    "- If it deletes something, send it again only with a rewrite that the reason names or, when the check could not follow a `cd`, with the whole path in the removal and no `cd`. Otherwise leave the removal out, finish the rest, and tell the user what you wanted to delete and why.",
    "Do not get the same removal past the check with another tool, a script or a split command.",
  ].join("\n");
  return { behavior: "deny", message };
}

function durationText(ms: number): string {
  const [count, unit] = ms % 60_000 === 0 ? [ms / 60_000, "minute"] : [ms / 1000, "second"];
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}
