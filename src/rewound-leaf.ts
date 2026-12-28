import { visitLinesFromEnd } from "./transcript-lines.js";

type TranscriptRecord = {
  type?: unknown;
  isSidechain?: unknown;
  leafUuid?: unknown;
  explicit?: unknown;
};

/**
 * Finds the leaf that a rewind of Claude Code left in a transcript, reading
 * its records from the newest.
 *
 * Claude Code's `rewind_conversation` (and the terminal's `/rewind`) keeps the
 * discarded messages in the transcript and appends a `last-prompt` checkpoint
 * `{ leafUuid, explicit: true, rewound: true }` naming the last message kept.
 * Its resume continues from that leaf, while the SDK's `getSessionMessages`
 * still ends at the newest message, the discarded one. A later checkpoint of
 * the same leaf keeps it explicit, as Claude Code reads it; a message written
 * after the checkpoint (the next prompt) means the conversation went on from
 * the leaf, and the newest message is current again.
 */
export class RewoundLeafScan {
  private latest: string | undefined;
  /** The leaf, once the scan found the explicit checkpoint. */
  leaf: string | undefined;

  /** Visits the previous record. Returns true when the scan has its answer. */
  visit(record: TranscriptRecord): boolean {
    if ((record.type === "user" || record.type === "assistant") && record.isSidechain !== true) {
      return true;
    }
    if (record.type !== "last-prompt") return false;
    if (typeof record.leafUuid !== "string") return true;
    this.latest ??= record.leafUuid;
    if (record.leafUuid !== this.latest) return true;
    if (record.explicit !== true) return false;
    this.leaf = this.latest;
    return true;
  }
}

/** The leaf a rewind left in the JSONL transcript at `filePath`, if any (see {@link RewoundLeafScan}). */
export async function rewoundLeafOfTranscript(filePath: string): Promise<string | undefined> {
  const scan = new RewoundLeafScan();
  await visitLinesFromEnd(filePath, (line) => visitLine(scan, line));
  return scan.leaf;
}

/** `messages` up to and including `leaf`, or all of them when `leaf` is not among them. */
export function endAtLeaf<M extends { uuid?: string | null }>(messages: M[], leaf: string): M[] {
  const end = messages.findIndex((message) => message.uuid === leaf);
  return end < 0 ? messages : messages.slice(0, end + 1);
}

/** Parses only the lines whose type the scan reads: most lines are large and of no interest. */
function visitLine(scan: RewoundLeafScan, line: Buffer): boolean {
  if (
    line.indexOf('"last-prompt"') < 0 &&
    line.indexOf('"user"') < 0 &&
    line.indexOf('"assistant"') < 0
  ) {
    return false;
  }
  let record: unknown;
  try {
    record = JSON.parse(line.toString("utf8"));
  } catch {
    return false;
  }
  return record !== null && typeof record === "object" && scan.visit(record as TranscriptRecord);
}
