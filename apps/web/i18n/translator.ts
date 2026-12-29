import { IntlMessageFormat, type PrimitiveType } from "intl-messageformat";

export type MessageCatalog = Record<string, Record<string, string>>;

export type CatalogShape<Catalog extends MessageCatalog> = {
  [Area in keyof Catalog]: Record<keyof Catalog[Area], string>;
};

export type MessageKey<Catalog extends MessageCatalog> = {
  [Area in keyof Catalog]: `${Area & string}.${keyof Catalog[Area] & string}`;
}[keyof Catalog];

export function createTranslator<Catalog extends MessageCatalog>(
  locale: string,
  catalog: CatalogShape<Catalog>,
) {
  const messages = new Map<string, string>();
  for (const [area, entries] of Object.entries(catalog as MessageCatalog)) {
    for (const [key, message] of Object.entries(entries)) messages.set(`${area}.${key}`, message);
  }
  const compiled = new Map<MessageKey<Catalog>, IntlMessageFormat>();

  function messageFormat(key: MessageKey<Catalog>): IntlMessageFormat {
    const cached = compiled.get(key);
    if (cached) return cached;
    const message = messages.get(key);
    if (message === undefined) throw new Error(`Missing translation: ${key}`);
    const result = new IntlMessageFormat(message, locale, undefined, { ignoreTag: true });
    compiled.set(key, result);
    return result;
  }

  function t(key: MessageKey<Catalog>, values?: Record<string, PrimitiveType>): string {
    return messageFormat(key)
      .formatToParts<string>(values)
      .map((part) => part.value)
      .join("");
  }

  return { t, messageFormat };
}
