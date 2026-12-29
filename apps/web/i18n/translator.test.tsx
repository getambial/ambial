import { renderToStaticMarkup } from "react-dom/server";
import { IntlMessageFormat } from "intl-messageformat";
import { expect, it } from "vitest";
import { english } from "./en-GB";
import { t } from "./index";
import { rich } from "./rich";
import { serverEnglish } from "./server";
import { createTranslator } from "./translator";

it("parses every English message using the same ICU options as the application", () => {
  for (const catalog of [english, serverEnglish] as Record<string, Record<string, string>>[]) {
    for (const [area, entries] of Object.entries(catalog)) {
      for (const [key, message] of Object.entries(entries)) {
        expect(
          () => new IntlMessageFormat(message, "en-GB", undefined, { ignoreTag: true }),
          `${area}.${key}`,
        ).not.toThrow();
      }
    }
  }
});

it("uses the supplied locale's plural rules without changing the app's translator", () => {
  const test = createTranslator("fr", {
    ...english,
    company: {
      ...english.company,
      transactionsImported: "{count, plural, one {singular} other {plural}}",
    },
  });
  expect(test.t("company.transactionsImported", { count: 0 })).toBe("singular");
  expect(t("company.transactionsImported", { count: 0 })).toBe("0 transactions imported");
  expect(t("company.transactionsImported", { count: 1 })).toBe("1 transaction imported");
});

it("keeps inserted values literal and preserves markup provided by the caller", () => {
  expect(t("app.currencyAmount", { amount: "{total}", currency: "<GBP>" })).toBe("{total} <GBP>");
  const output = rich("app.currencyAmount", { amount: <strong>100</strong>, currency: "<GBP>" });
  expect(renderToStaticMarkup(<p>{output}</p>)).toBe("<p><strong>100</strong> &lt;GBP&gt;</p>");
});
