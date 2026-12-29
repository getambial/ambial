import {
  type CountryPack,
  type CountryPackRegistry,
  createCountryPackRegistry,
} from "@ambial/core/country";
import { gbCountryPack } from "./gb/index.ts";

export { gbCountryPack };

export const allCountryPacks: readonly CountryPack[] = Object.freeze([gbCountryPack]);

export function createDefaultCountryPackRegistry(): CountryPackRegistry {
  return createCountryPackRegistry(allCountryPacks);
}
