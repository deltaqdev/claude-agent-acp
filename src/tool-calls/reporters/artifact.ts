import { resultText, structuredResult } from "../content.js";
import type { PublishedArtifact, ToolResultContext, ToolResultFacts } from "../facts.js";
import { GenericReporter } from "./interaction.js";

/** The fields of Claude Code's Artifact publish result that name the page. */
interface ArtifactPublishOutput {
  artifact_id?: unknown;
  url?: unknown;
  path?: unknown;
  title?: unknown;
}

/**
 * Claude Code's Artifact tool. A publish result names the page in its
 * structured output: `artifact_id`, `url`, the local `path` it sent and the
 * page `title`. The id holds across publishes of different files (a typed
 * Artifact sends a data file each time), so a client keys the page by it.
 * The result text stays the result to show.
 */
export class ArtifactReporter extends GenericReporter {
  constructor() {
    super("Artifact");
  }

  toolResult({ result, structured }: ToolResultContext): ToolResultFacts {
    const artifact = publishedArtifact(structured);
    return { ...resultText(result), ...(artifact ? { artifact } : {}) };
  }
}

/** The MCP server that publishes pages as the Artifact tool does. */
export const ARTIFACTS_MCP_SERVER = "claude-artifacts";

/** The fields of an artifacts server's answer that name the page. */
interface ArtifactSaveOutput {
  slug?: unknown;
  url?: unknown;
  title?: unknown;
  history?: unknown;
}

/**
 * A tool of the `claude-artifacts` MCP server. It answers with JSON in the
 * first text of its result. A save names the page as the Artifact tool does,
 * with the same id as `slug`, and lists the page's versions in `history`. A
 * read names a page too, but lists no `history`, so it publishes none.
 */
export class ArtifactsServerReporter extends GenericReporter {
  toolResult({ result }: ToolResultContext): ToolResultFacts {
    const artifact = savedArtifact(result.content);
    return { ...resultText(result), ...(artifact ? { artifact } : {}) };
  }
}

function savedArtifact(content: unknown): PublishedArtifact | undefined {
  const answer = Array.isArray(content) ? content[0]?.text : content;
  if (typeof answer !== "string") return undefined;
  let output: ArtifactSaveOutput | undefined;
  try {
    output = structuredResult<ArtifactSaveOutput>(JSON.parse(answer));
  } catch {
    // A guide or a refusal answers in prose.
    return undefined;
  }
  if (!Array.isArray(output?.history)) return undefined;
  const id = text(output.slug);
  const url = text(output.url);
  if (!id || !url) return undefined;
  const title = text(output.title);
  return { id, url, ...(title ? { title } : {}) };
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** The page of a publish result; none for a quickstart, a read or a list, which name no `artifact_id`. */
function publishedArtifact(toolUseResult: unknown): PublishedArtifact | undefined {
  const output = structuredResult<ArtifactPublishOutput>(toolUseResult);
  const id = text(output?.artifact_id);
  const url = text(output?.url);
  if (!id || !url) return undefined;
  const path = text(output?.path);
  const title = text(output?.title);
  return { id, url, ...(path ? { path } : {}), ...(title ? { title } : {}) };
}
