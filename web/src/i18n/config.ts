/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import i18n from 'i18next'
import LanguageDetector from 'i18next-browser-languagedetector'
import { initReactI18next } from 'react-i18next'

import { convertDetectedLanguage } from './languages'

type LocaleCode = 'en' | 'zhCN' | 'fr' | 'ru' | 'ja' | 'vi' | 'zhTW'

// Every locale used to be a static import, so the entry chunk carried all
// seven JSON files (~5 MB raw, ~1.4 MB gzip) while a visitor only ever reads
// one language. They are async chunks now, loaded on demand by the backend
// below: `init` waits for the detected language, and `changeLanguage` waits
// for the next one instead of flashing keys or the fallback language.
const LOCALE_LOADERS: Record<LocaleCode, () => Promise<{ default: unknown }>> =
  {
    en: () => import('./locales/en.json'),
    zhCN: () => import('./locales/zh.json'),
    fr: () => import('./locales/fr.json'),
    ru: () => import('./locales/ru.json'),
    ja: () => import('./locales/ja.json'),
    vi: () => import('./locales/vi.json'),
    zhTW: () => import('./locales/zh-TW.json'),
  }

const SUPPORTED: LocaleCode[] = ['en', 'zhCN', 'fr', 'ru', 'ja', 'vi', 'zhTW']

const loadedLocales = new Map<LocaleCode, unknown>()

/**
 * i18next normalises what the detector hands it (`zhCN` reaches a backend as
 * `zh-CN`), so every lookup goes through this instead of comparing raw codes.
 */
function toLocaleCode(language: string): LocaleCode {
  if (SUPPORTED.includes(language as LocaleCode)) return language as LocaleCode
  const converted = convertDetectedLanguage(language)
  if (SUPPORTED.includes(converted as LocaleCode)) {
    return converted as LocaleCode
  }
  const base = language.toLowerCase().split('-')[0]
  return SUPPORTED.find((code) => code.toLowerCase() === base) ?? 'en'
}

async function loadLocale(code: LocaleCode): Promise<unknown> {
  const cached = loadedLocales.get(code)
  if (cached) return cached
  const module = await LOCALE_LOADERS[code]()
  // The JSON files are already namespace-wrapped (`{ translation: {...} }`),
  // which is what `resources` wants but one level too deep for a backend: a
  // backend returns the namespace content itself.
  const bundle =
    (module.default as { translation?: unknown } | undefined)?.translation ??
    module.default
  loadedLocales.set(code, bundle)
  return bundle
}

/**
 * i18next backend that resolves a language to its own chunk. Registering it
 * (instead of preloading every locale) is what lets `changeLanguage()` return
 * only once the new translations are in the store.
 */
const localesBackend = {
  type: 'backend' as const,
  init() {},
  async read(
    language: string,
    _namespace: string,
    callback: (error: Error | null, data?: unknown) => void
  ) {
    try {
      const data = await loadLocale(toLocaleCode(language))
      callback(null, data)
    } catch (error) {
      callback(error as Error)
    }
  },
}

/**
 * Resolves once the first screen has its translations. Render the app after
 * this, otherwise the first paint shows raw keys.
 */
export const i18nReady = i18n
  .use(LanguageDetector)
  .use(localesBackend)
  .use(initReactI18next)
  .init({
    // Locale keys are the English source strings, so a missing translation
    // already falls back to readable English without downloading the full
    // English bundle alongside every visitor's selected language.
    fallbackLng: false,
    supportedLngs: SUPPORTED,
    load: 'currentOnly',
    nsSeparator: false, // Allow literal colons in keys (e.g., URLs, labels)
    debug: import.meta.env.DEV,
    interpolation: {
      escapeValue: false, // not needed for react as it escapes by default
    },
    detection: {
      order: ['localStorage', 'navigator'],
      caches: ['localStorage'],
      // Browsers report `zh-CN`/`zh-TW`/`zh`; map them onto our `zhCN`/`zhTW`
      // codes (non-Chinese codes pass through for normal supportedLngs matching).
      convertDetectedLanguage,
    },
  })

export default i18n
