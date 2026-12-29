import { english } from "./en-GB";
import { locale } from "./locale";
import {
  type CatalogShape,
  createTranslator,
  type MessageKey as GenericMessageKey,
} from "./translator";

export { locale };
export type MessageKey = GenericMessageKey<typeof english>;
const catalogs = { "en-GB": english } satisfies Record<string, CatalogShape<typeof english>>;
export const { t, messageFormat } = createTranslator<typeof english>(locale, catalogs[locale]);
