import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll } from "vitest";

// Each test file starts on an empty Claude config directory. Without one, the
// agent reads the developer's `~/.claude`: a load looks the transcript up with
// one `access` per project directory, in turn, so with hundreds of them a
// replay took 0.6 s on an idle machine and past `vi.waitFor`'s 1 s under load.
// A test that needs a config sets CLAUDE_CONFIG_DIR itself.
const configDir = path.join(tmpdir(), `claude-acp-config-${randomUUID()}`);
process.env.CLAUDE_CONFIG_DIR = configDir;

// Made in a hook, not here: a file whose tests are all skipped runs no
// `afterAll`, and would leave the directory behind.
beforeAll(() => {
  mkdirSync(configDir, { recursive: true });
});

afterAll(() => rmSync(configDir, { recursive: true, force: true }));
