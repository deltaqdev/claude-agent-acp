import { open } from "node:fs/promises";

/** The size of one backward read of a transcript. */
const TAIL_CHUNK_BYTES = 64 * 1024;

/** Visits the lines of the file at `filePath`, the last one first, until `visit` returns true. */
export async function visitLinesFromEnd(
  filePath: string,
  visit: (line: Buffer) => boolean,
): Promise<void> {
  const handle = await open(filePath, "r");
  try {
    let end = (await handle.stat()).size;
    // The bytes of the line whose start is not read yet, in file order.
    let pending: Buffer[] = [];
    while (end > 0) {
      const start = Math.max(0, end - TAIL_CHUNK_BYTES);
      let chunk = Buffer.alloc(end - start);
      await handle.read(chunk, 0, chunk.length, start);
      for (let at = chunk.lastIndexOf(0x0a); at >= 0; at = chunk.lastIndexOf(0x0a)) {
        if (visit(Buffer.concat([chunk.subarray(at + 1), ...pending]))) return;
        pending = [];
        chunk = chunk.subarray(0, at);
      }
      pending.unshift(chunk);
      end = start;
    }
    visit(Buffer.concat(pending));
  } finally {
    await handle.close();
  }
}
