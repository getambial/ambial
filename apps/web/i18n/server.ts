import personalStore from "./en-GB/personalStore";
import server from "./en-GB/server";
import { locale } from "./locale";
import { type CatalogShape, createTranslator, type MessageKey } from "./translator";

export const serverEnglish = {
  server,
  personalStore,
};

export type ServerMessageKey = MessageKey<typeof serverEnglish>;
const catalogs = {
  "en-GB": serverEnglish,
} satisfies Record<string, CatalogShape<typeof serverEnglish>>;

export const { t, messageFormat } = createTranslator<typeof serverEnglish>(
  locale,
  catalogs[locale],
);
