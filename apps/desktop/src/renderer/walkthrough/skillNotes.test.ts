// The Skill's `ui/` notes name commands and panels as walkthrough anchors. An
// agent copies those names into `show_walkthrough`, so each must be one the
// editor resolves: a renamed command fails here, not as a refused step.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PANEL_KINDS } from "../../shared/panelKinds";
import { COMMAND_IDS } from "./anchors";

const UI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../../skills/weftcut/ui");
const notes = readdirSync(UI_DIR)
  .filter((f) => f.endsWith(".md"))
  .sort()
  .map((f) => ({ file: f, text: readFileSync(path.join(UI_DIR, f), "utf8") }));

/// A backticked camelCase word is a command id by the notes' own convention
/// (tasks.md, first paragraph); a one-word id is written as its anchor.
const CAMEL_CASE = /`([a-z]+[A-Z][A-Za-z]*)`/g;
const COMMAND_ANCHOR = /"command":\s*"([^"]+)"/g;
const PANEL_ANCHOR = /"panel":\s*"([^"]+)"/g;

function named(pattern: RegExp): { file: string; name: string }[] {
  return notes.flatMap(({ file, text }) => [...text.matchAll(pattern)].map((m) => ({ file, name: m[1]! })));
}

describe("the Skill's ui notes", () => {
  it("name only commands the editor has", () => {
    const commands = [...named(CAMEL_CASE), ...named(COMMAND_ANCHOR)];
    expect(commands.filter(({ name }) => !COMMAND_IDS.includes(name))).toEqual([]);
  });

  it("name only panels the editor has", () => {
    const kinds: readonly string[] = PANEL_KINDS;
    expect(named(PANEL_ANCHOR).filter(({ name }) => !kinds.includes(name))).toEqual([]);
  });

  it("are read: the notes still name commands and panels", () => {
    expect(named(CAMEL_CASE).length).toBeGreaterThan(0);
    expect(named(PANEL_ANCHOR).length).toBeGreaterThan(0);
  });
});
