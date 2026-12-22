import csCZ from "./advisor-translations/cs-CZ/grafana-advisor.json" with { type: "json" };
import deDE from "./advisor-translations/de-DE/grafana-advisor.json" with { type: "json" };
import enUS from "./advisor-translations/en-US/grafana-advisor.json" with { type: "json" };
import esES from "./advisor-translations/es-ES/grafana-advisor.json" with { type: "json" };
import frFR from "./advisor-translations/fr-FR/grafana-advisor.json" with { type: "json" };
import huHU from "./advisor-translations/hu-HU/grafana-advisor.json" with { type: "json" };
import idID from "./advisor-translations/id-ID/grafana-advisor.json" with { type: "json" };
import itIT from "./advisor-translations/it-IT/grafana-advisor.json" with { type: "json" };
import jaJP from "./advisor-translations/ja-JP/grafana-advisor.json" with { type: "json" };
import koKR from "./advisor-translations/ko-KR/grafana-advisor.json" with { type: "json" };
import nlNL from "./advisor-translations/nl-NL/grafana-advisor.json" with { type: "json" };
import plPL from "./advisor-translations/pl-PL/grafana-advisor.json" with { type: "json" };
import ptBR from "./advisor-translations/pt-BR/grafana-advisor.json" with { type: "json" };
import ptPT from "./advisor-translations/pt-PT/grafana-advisor.json" with { type: "json" };
import ruRU from "./advisor-translations/ru-RU/grafana-advisor.json" with { type: "json" };
import svSE from "./advisor-translations/sv-SE/grafana-advisor.json" with { type: "json" };
import trTR from "./advisor-translations/tr-TR/grafana-advisor.json" with { type: "json" };
import zhHans from "./advisor-translations/zh-Hans/grafana-advisor.json" with { type: "json" };
import zhHant from "./advisor-translations/zh-Hant/grafana-advisor.json" with { type: "json" };

import { ResourceStoreError } from "./resource-store.js";

const translations: Record<string, Record<string, string>> = {
  "cs-CZ": csCZ,
  "de-DE": deDE,
  "en-US": enUS,
  "es-ES": esES,
  "fr-FR": frFR,
  "hu-HU": huHU,
  "id-ID": idID,
  "it-IT": itIT,
  "ja-JP": jaJP,
  "ko-KR": koKR,
  "nl-NL": nlNL,
  "pl-PL": plPL,
  "pt-BR": ptBR,
  "pt-PT": ptPT,
  "ru-RU": ruRU,
  "sv-SE": svSE,
  "tr-TR": trTR,
  "zh-Hans": zhHans,
  "zh-Hant": zhHant,
};

const localePattern = /^[a-z]{2,3}(?:-[A-Za-z]{2,8})?$/;

export function getAdvisorTranslations(locale: string): Record<string, string> {
  if (!localePattern.test(locale)) {
    throw new ResourceStoreError(400, "BadRequest", `invalid locale: ${locale}`);
  }
  return translations[locale] ?? {};
}
