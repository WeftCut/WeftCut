// The catalogs' UI vocabulary (CONTEXT.md, Layer): a placed item is a clip /
// 片段 in copy, never a layer / 图层. Swept over every string value, so a key
// added anywhere is covered the moment it lands; key names, `{{layer}}`
// placeholders and the files' comments are not copy.
import { expect, it } from "vitest";
import en from "./en-US";
import zh from "./zh-CN";

function strings(value: unknown, at: string, out: Array<[string, string]>): Array<[string, string]> {
  if (typeof value === "string") out.push([at, value]);
  else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) strings(child, at ? `${at}.${key}` : key, out);
  }
  return out;
}

it("no zh-CN string calls a placed item 图层", () => {
  const offenders = strings(zh, "", []).filter(([, text]) => text.includes("图层")).map(([key]) => key);
  expect(offenders).toEqual([]);
});

// No allow-list: the glossary keeps no "layer" for the screen (a Group layer
// is the Group clip there), and no en-US string uses the word in another sense.
it("no en-US string calls a placed item a layer", () => {
  const offenders = strings(en, "", [])
    .filter(([, text]) => /\blayers?\b/i.test(text.replace(/\{\{[^}]*\}\}/g, "")))
    .map(([key]) => key);
  expect(offenders).toEqual([]);
});
