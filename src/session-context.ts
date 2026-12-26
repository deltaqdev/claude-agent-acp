import { RequestError } from "@agentclientprotocol/sdk/unstable";
import { resolveSettings, type Query, type Settings } from "@anthropic-ai/claude-agent-sdk";
import { modelWindowOf } from "./context-window.js";
import { DEFAULT_CONTEXT_WINDOW } from "./session-usage.js";
import { parseSessionIdParams, raceTimeoutAndAbort } from "./utils.js";

/**
 * Rexa's vendor method that says what fills a session's context: `{ sessionId }`
 * answers the parts Claude Code counts now, where it compacts on its own, and
 * the sizes `/autocompact` takes instead. It is read on request, because only
 * an open popup shows the parts: a push would cost a control request on every
 * reply. The contract is Rexa's `docs/acp-adapter-forks.md`.
 */
export const SESSION_CONTEXT_METHOD = "_sh.rexa/session/context";

/** The `agentCapabilities._meta` key that advertises {@link SESSION_CONTEXT_METHOD}. */
const SESSION_CONTEXT_CAPABILITY = "sh.rexa/sessionContext";

/** The local summary takes milliseconds; an older CLI can hold it until its next turn. */
const CONTEXT_TIMEOUT_MS = 5_000;

/** The windows offered beside `auto`, up to the model's own. `/autocompact` takes 100k to 1m. */
const OFFERED_WINDOWS = [200_000, 600_000, 800_000, 1_000_000];

const AUTO_COMPACT_WINDOW_ENV = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";

export type SessionContextRequest = { sessionId: string };

export type SessionContextPart = {
  /** As Claude Code names it, e.g. `Messages`. */
  name: string;
  tokens: number;
  /** `buffer` is the room Claude Code keeps free to compact in. */
  kind: "used" | "buffer";
};

export type SessionContextChoice = {
  /** Where Claude Code compacts with this choice. Absent for `auto` while another
   *  size is set: Claude Code says what `auto` stands for only once it is on. */
  at?: number;
  /** The prompt that makes the choice. */
  prompt: string;
  auto?: true;
  current?: true;
};

export type SessionContextResponse = {
  /** The window the parts fill: the model's, or the smaller one that `auto` or `/autocompact` sets. */
  window: number;
  parts: SessionContextPart[];
  /** Absent while automatic compaction is off, and while its limit is not known yet. */
  autoCompact?: {
    /** The used tokens at which Claude Code compacts. */
    at: number;
    /** Absent when the model takes only one size. */
    choices?: SessionContextChoice[];
    /** `/autocompact` saves a choice as the model's default, for every session. */
    savedFor?: "model";
  };
};

type ContextUsage = Awaited<ReturnType<Query["getContextUsage"]>>;

/** What the read needs of a session. */
export type ContextSession = {
  query: Pick<Query, "getContextUsage">;
  cwd: string;
  contextWindowSize: number;
  contextUsedTokens?: number;
  hasReplied?: boolean;
  freedContext?: FreedContext;
  effortSettingsOverride?: Settings;
};

/** The context from a compaction or a `/clear` to the next reply. */
export type FreedContext = {
  /** The messages a compaction kept, which is all it reports: not the prompt and the tools.
   *  0 for a `/clear`, which reports nothing. */
  kept: number;
  /** The whole context, once a read counted it. */
  whole?: number;
};

/** `agentCapabilities._meta` entries that advertise the context read. */
export function sessionContextCapability(): Record<string, object> {
  return { [SESSION_CONTEXT_CAPABILITY]: {} };
}

export function parseSessionContextRequest(value: unknown): SessionContextRequest {
  return parseSessionIdParams("context", value);
}

/**
 * Reads the session's context through the SDK control API. The settings files
 * are read again each time: Claude Code answers a `/autocompact` before a
 * settings watcher reports what it saved. The first read after a compaction or
 * a `/clear` also passes `reportUsed` the tokens in use, because neither of the
 * two reports them (see {@link FreedContext}).
 */
export async function sessionContext(
  session: ContextSession | undefined,
  sessionId: string,
  signal: AbortSignal,
  reportUsed: (tokens: number) => Promise<void>,
): Promise<SessionContextResponse> {
  if (!session) throw RequestError.sessionNotFound(sessionId);
  const { freedContext } = session;
  const [read, { effective }] = await Promise.all([
    raceTimeoutAndAbort(
      session.query.getContextUsage({ detail: "summary" }),
      CONTEXT_TIMEOUT_MS,
      signal,
    ),
    resolveSettings({ cwd: session.cwd }),
  ]);
  if (read.type !== "done") {
    throw RequestError.internalError(undefined, "Claude Code did not report its context");
  }
  const usage = read.value;
  const chosen = [effective, session.effortSettingsOverride ?? {}].flatMap((settings) =>
    chosenWindows(settings, usage.model),
  );
  const parts = contextParts(usage);
  await noteWholeContext(session, freedContext, parts, reportUsed);
  const modelWindow = Math.max(session.contextWindowSize, modelWindowOf(usage.rawMaxTokens));
  const auto = !chosen.includes(usage.rawMaxTokens);
  // Until its first reply a process reports a 1M model's whole window for `auto`, also in a chat
  // opened again: 967k where that reply makes it 367k (Claude Code 2.1.358).
  if (auto && !session.hasReplied && modelWindow > DEFAULT_CONTEXT_WINDOW) {
    return { window: modelWindow, parts: parts.filter(({ kind }) => kind === "used") };
  }
  const at = usage.isAutoCompactEnabled ? usage.autoCompactThreshold : undefined;
  if (at === undefined) return { window: usage.rawMaxTokens, parts };
  const choices = compactChoices(usage.rawMaxTokens, at, modelWindow, auto);
  return {
    window: usage.rawMaxTokens,
    parts,
    autoCompact: { at, ...(choices.length > 1 && { choices, savedFor: "model" }) },
  };
}

/** `kept`, the tokens a compaction reported, or the whole context once a read counted it. */
export function wholeContextTokens(
  { freedContext }: Pick<ContextSession, "freedContext">,
  kept: number,
): number {
  return freedContext?.kept === kept ? (freedContext.whole ?? kept) : kept;
}

/** Keeps the first count of a freed context. The read started with `freed`: a reply or another
 *  compaction that came since replaced it, and reported tokens of its own. */
async function noteWholeContext(
  session: ContextSession,
  freed: FreedContext | undefined,
  parts: SessionContextPart[],
  reportUsed: (tokens: number) => Promise<void>,
): Promise<void> {
  if (!freed || freed.whole !== undefined || session.freedContext !== freed) return;
  const used = parts.reduce((sum, { kind, tokens }) => (kind === "used" ? sum + tokens : sum), 0);
  if (used <= freed.kept) return;
  freed.whole = used;
  session.contextUsedTokens = used;
  await reportUsed(used);
}

function contextParts({ categories }: ContextUsage): SessionContextPart[] {
  return categories.flatMap(({ name, tokens, kind }): SessionContextPart[] =>
    tokens > 0 && (kind === "used" || kind === "buffer") ? [{ name, tokens, kind }] : [],
  );
}

/** The offered sizes and the current one, smallest first. `auto` says that no
 *  setting names the current one; an `auto` that is off leads them, as its size
 *  is not known. */
function compactChoices(
  window: number,
  at: number,
  modelWindow: number,
  auto: boolean,
): SessionContextChoice[] {
  const buffer = window - at;
  const offered = OFFERED_WINDOWS.filter((size) => size <= modelWindow && size !== window);
  const sized = [...offered, window]
    .sort((first, second) => first - second)
    .map((size): SessionContextChoice => {
      if (size !== window) return { at: size - buffer, prompt: `/autocompact ${words(size)}` };
      return auto
        ? { at, prompt: "/autocompact auto", auto: true, current: true }
        : { at, prompt: `/autocompact ${words(size)}`, current: true };
    });
  return auto ? sized : [{ prompt: "/autocompact auto", auto: true }, ...sized];
}

/** The auto-compact windows that `settings` or the environment name for `model`.
 *  A `modelSettings` key is the canonical model name, which its dated, `[1m]`,
 *  Bedrock and Vertex spellings contain. */
function chosenWindows(settings: Settings, model: string): number[] {
  const perModel = Object.entries(settings.modelSettings ?? {})
    .filter(([name]) => model.includes(name))
    .map(([, entry]) => entry.autoCompactWindow);
  const variable = settings.env?.[AUTO_COMPACT_WINDOW_ENV] ?? process.env[AUTO_COMPACT_WINDOW_ENV];
  return [...perModel, settings.autoCompactWindow, variable && Number(variable)].filter(
    (window): window is number => typeof window === "number",
  );
}

/** A window as `/autocompact` takes it: `600k`, `1m`. */
function words(window: number): string {
  if (window % 1_000_000 === 0) return `${window / 1_000_000}m`;
  return window % 1_000 === 0 ? `${window / 1_000}k` : String(window);
}
