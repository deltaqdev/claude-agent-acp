import type { ClientCapabilities } from "@agentclientprotocol/sdk/unstable";
import { describe, expect, it } from "vitest";
import { subagentForm } from "../acp-subagents.js";

const air = (capabilities: string[], meta: Record<string, unknown> = {}) => ({
  _meta: { ...meta, jetbrains: { air: { version: 1, capabilities } } },
});

describe("subagentForm", () => {
  it.each([
    ["the RFD alone", { subagents: {} }, "rfd"],
    ["the RFD beside AIR's extensions", { subagents: {}, ...air(["asyncTasks"]) }, "air"],
    [
      "the RFD beside AIR's extensions, asked for",
      { subagents: {}, ...air(["asyncTasks"], { "sh.rexa/subagentForm": "rfd" }) },
      "rfd",
    ],
    ["AIR's own field", air(["nativeSubagentSessions"]), "air"],
    ["AIR's extensions only", air(["asyncTasks"]), undefined],
    ["nothing", {}, undefined],
  ])("%s", (_name, capabilities, form) => {
    expect(subagentForm(capabilities as ClientCapabilities)).toBe(form);
  });
});
