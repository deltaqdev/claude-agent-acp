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

/** The page of a publish result; none for a quickstart, a read or a list, which name no `artifact_id`. */
function publishedArtifact(toolUseResult: unknown): PublishedArtifact | undefined {
  const output = structuredResult<ArtifactPublishOutput>(toolUseResult);
  const text = (value: unknown) =>
    typeof value === "string" && value.length > 0 ? value : undefined;
  const id = text(output?.artifact_id);
  const url = text(output?.url);
  if (!id || !url) return undefined;
  const path = text(output?.path);
  const title = text(output?.title);
  return { id, url, ...(path ? { path } : {}), ...(title ? { title } : {}) };
}
