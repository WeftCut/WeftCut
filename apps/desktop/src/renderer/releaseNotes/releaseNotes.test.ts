import { describe, expect, it } from "vitest";

import { bundledReleaseNotes, launchOriginVersion, launchReleaseNotes, parseReleaseNotes, releaseHistory, releaseSummary } from "./releaseNotes";

describe("bundled release notes", () => {
  it("bundles docs/release-notes by version", () => {
    expect([...bundledReleaseNotes().keys()]).toContain("0.9.0");
  });

  // The dialog renders only what the parser reads; a construct it does not
  // know fails here rather than showing garbled in the app.
  it.each([...bundledReleaseNotes()])("%s parses with the supported markdown", (_version, markdown) => {
    expect(parseReleaseNotes(markdown).length).toBeGreaterThan(0);
  });
});

describe("release history", () => {
  const notes = new Map([["0.9.1", "second"], ["0.10.0", "future"], ["0.9.0", "first"], ["0.9.2", "third"]]);
  const history = releaseHistory("0.9.2", notes);
  const versions = (seen?: string, previous?: string) =>
    launchReleaseNotes(history, seen, previous).map(entry => entry.version);

  it("lists only shipped versions in descending numeric order", () => {
    expect(history.map(entry => entry.version)).toEqual(["0.9.2", "0.9.1", "0.9.0"]);
    expect(releaseHistory("0.10.0", notes)[0]?.version).toBe("0.10.0");
    expect(releaseHistory("0.8.1", notes)).toEqual([]);
  });

  it("shows one summary on first install and all missed summaries after an upgrade", () => {
    expect(launchOriginVersion(undefined, undefined)).toBeUndefined();
    expect(launchOriginVersion("0.9.0", "0.9.1")).toBe("0.9.0");
    expect(launchOriginVersion(undefined, "0.8.1")).toBe("0.8.1");
    expect(versions()).toEqual(["0.9.2"]);
    expect(versions("0.9.1")).toEqual(["0.9.2"]);
    expect(versions("0.9.0", "0.9.1")).toEqual(["0.9.2", "0.9.1"]);
    expect(versions(undefined, "0.8.1")).toEqual(["0.9.2", "0.9.1", "0.9.0"]);
  });

  it("keeps quiet after dismissal, on downgrade and on a patch without new notes", () => {
    expect(versions("0.9.2")).toEqual([]);
    expect(versions("0.10.0")).toEqual([]);
    expect(launchReleaseNotes(releaseHistory("0.9.3", notes), "0.9.2")).toEqual([]);
    expect(launchReleaseNotes(releaseHistory("0.9.3", notes), "0.9.1")).toEqual([history[0]]);
  });

  it("separates the summary title and advice from the collapsible content", () => {
    const note = releaseSummary({version: "1.0.0", markdown: "## Editing\n\n- New tools\n\n## Good to know\n\nKeep a copy."});
    expect(note.title).toEqual([{ kind: "text", text: "Editing" }]);
    expect(note.blocks).toEqual(parseReleaseNotes("- New tools"));
    expect(note.advice).toEqual(parseReleaseNotes("Keep a copy."));
  });
});

describe("parseReleaseNotes", () => {
  it("reads headings, wrapped paragraphs and inline marks", () => {
    expect(parseReleaseNotes("## Upgrading\n\n**Bold** then *em*\nand `code`.")).toEqual([
      { kind: "heading", inlines: [{ kind: "text", text: "Upgrading" }] },
      {
        kind: "paragraph",
        inlines: [
          { kind: "strong", text: "Bold" },
          { kind: "text", text: " then " },
          { kind: "em", text: "em" },
          { kind: "text", text: " and " },
          { kind: "code", text: "code" },
          { kind: "text", text: "." },
        ],
      },
    ]);
  });

  it("nests list items by indent and joins their wrapped lines", () => {
    const blocks = parseReleaseNotes(
      ["- one", "  wrapped", "  - child", "    wrapped too", "- two", "", "After."].join("\n"),
    );
    const text = (s: string) => [{ kind: "text", text: s }];
    expect(blocks).toEqual([
      {
        kind: "list",
        items: [
          { inlines: text("one wrapped"), children: [{ inlines: text("child wrapped too"), children: [] }] },
          { inlines: text("two"), children: [] },
        ],
      },
      { kind: "paragraph", inlines: text("After.") },
    ]);
  });

  it.each([
    ["a top-level heading", "# Title"],
    ["a link", "See [the docs](https://example.com)."],
    ["a numbered list", "1. first"],
    ["a quote", "> quoted"],
    ["a star bullet", "* item"],
    ["an unbalanced mark", "a **bold"],
    ["code inside bold", "**open `x`**"],
  ])("refuses %s", (_name, markdown) => {
    expect(() => parseReleaseNotes(markdown)).toThrow();
  });
});
