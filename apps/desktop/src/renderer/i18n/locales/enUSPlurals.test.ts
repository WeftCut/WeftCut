// A counted noun in en-US copy takes the number its count gives it: the string
// is split into i18next `_one` / `_other` forms keyed on `count`, never written
// as "clip(s)". Swept over every string value, so a key added anywhere is
// covered the moment it lands. A unit in parentheses ("Frame at (s)") is not a
// plural and is set off by a space.
import i18next from "i18next";
import { expect, it } from "vitest";
import en from "./en-US";

function strings(value: unknown, at: string, out: Array<[string, string]>): Array<[string, string]> {
  if (typeof value === "string") out.push([at, value]);
  else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) strings(child, at ? `${at}.${key}` : key, out);
  }
  return out;
}

it("no en-US string writes a plural as noun(s)", () => {
  const offenders = strings(en, "", []).filter(([, text]) => /[a-z]\(s\)/i.test(text)).map(([key]) => key);
  expect(offenders).toEqual([]);
});

it("the export dialog counts one source from originals in the singular", async () => {
  const i18n = i18next.createInstance();
  await i18n.init({ resources: { "en-US": { translation: en } }, lng: "en-US", interpolation: { escapeValue: false } });
  expect(i18n.t("export_dialog.decode_summary", { count: 1, proxy: 0 })).toBe("Decode: 1 source from originals, 0 from lossy proxy");
  expect(i18n.t("export_dialog.decode_summary", { count: 2, proxy: 1 })).toBe("Decode: 2 sources from originals, 1 from lossy proxy");
});
