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
import type { TFunction } from 'i18next'

/**
 * Upstream voice labels are machine tokens ("young", "american",
 * "narrative_story"). Rendering them raw leaks English across every locale, so
 * map the values we know to translated display strings and prettify the rest.
 */
const GENDER: Record<string, string> = {
  female: 'Female',
  male: 'Male',
  neutral: 'Neutral',
}

const AGE: Record<string, string> = {
  young: 'Young',
  middle_aged: 'Middle-aged',
  old: 'Old',
}

const ACCENT: Record<string, string> = {
  american: 'American accent',
  british: 'British accent',
  australian: 'Australian accent',
  canadian: 'Canadian accent',
  indian: 'Indian accent',
  irish: 'Irish accent',
  new_zealand: 'New Zealand accent',
  south_african: 'South African accent',
  scottish: 'Scottish accent',
  welsh: 'Welsh accent',
  transatlantic: 'Transatlantic accent',
  middle_eastern: 'Middle Eastern accent',
  european: 'European accent',
  italian: 'Italian accent',
  german: 'German accent',
  french: 'French accent',
  spanish: 'Spanish accent',
  dutch: 'Dutch accent',
  scandinavian: 'Scandinavian accent',
  polish: 'Polish accent',
  russian: 'Russian accent',
  portuguese: 'Portuguese accent',
  latin_american: 'Latin American accent',
  asian_american: 'Asian American accent',
  african_american: 'African American accent',
  nigerian: 'Nigerian accent',
  kenyan: 'Kenyan accent',
}

const LANGUAGE: Record<string, string> = {
  // Library voices carry ISO codes ("en", "zh"); prettify() would print "En".
  en: 'English',
  zh: 'Chinese',
  yue: 'Cantonese',
  ja: 'Japanese',
  ko: 'Korean',
  es: 'Spanish',
  fr: 'French',
  de: 'German',
  it: 'Italian',
  pt: 'Portuguese',
  ru: 'Russian',
  ar: 'Arabic',
  hi: 'Hindi',
  vi: 'Vietnamese',
  th: 'Thai',
  id: 'Indonesian',
  ms: 'Malay',
  tr: 'Turkish',
  nl: 'Dutch',
  pl: 'Polish',
  english: 'English',
  chinese: 'Chinese',
  japanese: 'Japanese',
  korean: 'Korean',
  spanish: 'Spanish',
  french: 'French',
  german: 'German',
  italian: 'Italian',
  portuguese: 'Portuguese',
  russian: 'Russian',
  arabic: 'Arabic',
  hindi: 'Hindi',
  dutch: 'Dutch',
  polish: 'Polish',
  turkish: 'Turkish',
  swedish: 'Swedish',
  danish: 'Danish',
  finnish: 'Finnish',
  norwegian: 'Norwegian',
  vietnamese: 'Vietnamese',
  thai: 'Thai',
  indonesian: 'Indonesian',
  ukrainian: 'Ukrainian',
  czech: 'Czech',
  greek: 'Greek',
  hebrew: 'Hebrew',
  malay: 'Malay',
  filipino: 'Filipino',
  romanian: 'Romanian',
  hungarian: 'Hungarian',
  bulgarian: 'Bulgarian',
  croatian: 'Croatian',
  slovak: 'Slovak',
  tamil: 'Tamil',
}

const USE_CASE: Record<string, string> = {
  narration: 'Narration',
  narrative_story: 'Narration',
  conversational: 'Conversational',
  audiobook: 'Audiobook',
  video_games: 'Video games',
  social_media: 'Social media',
  advertisement: 'Advertisement',
  education: 'Educational',
  educational: 'Educational',
  entertainment: 'Entertainment',
  news: 'News',
  podcast: 'Podcast',
  characters: 'Characters',
  animation: 'Animation',
  corporate: 'Corporate',
  meditation: 'Meditation',
  // The shared library pairs a category with a sub-type.
  informative_educational: 'Educational',
  entertainment_tv: 'Entertainment',
  characters_animation: 'Characters',
  advertisement_commercial: 'Advertisement',
  conversational_assistant: 'Conversational',
  asmr: 'ASMR',
}

/** Lowercase and unify separators so "middle-aged" and "Middle Aged" match. */
function normalize(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replaceAll(/[\s-]+/g, '_')
}

function prettify(value: string): string {
  return value
    .split(/[_\s]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
}

function translate(
  map: Record<string, string>,
  value: string | undefined,
  t: TFunction
): string {
  if (!value) return ''
  const display = map[normalize(value)] ?? prettify(value)
  return t(display)
}

export function translateVoiceGender(
  value: string | undefined,
  t: TFunction
): string {
  return translate(GENDER, value, t)
}

export function translateVoiceAge(
  value: string | undefined,
  t: TFunction
): string {
  return translate(AGE, value, t)
}

export function translateVoiceAccent(
  value: string | undefined,
  t: TFunction
): string {
  return translate(ACCENT, value, t)
}

export function translateVoiceLanguage(
  value: string | undefined,
  t: TFunction
): string {
  return translate(LANGUAGE, value, t)
}

export function translateVoiceUseCase(
  value: string | undefined,
  t: TFunction
): string {
  return translate(USE_CASE, value, t)
}

export interface VoiceLabels {
  gender?: string
  language?: string
  accent?: string
  age?: string
  use_case?: string
}

/** One compact line: 女声 · 青年 · 美式 · 英语 · 旁白 */
export function formatVoiceLabels(
  labels: VoiceLabels | undefined,
  t: TFunction
): string {
  if (!labels) return ''
  return [
    translateVoiceGender(labels.gender, t),
    translateVoiceAge(labels.age, t),
    translateVoiceAccent(labels.accent, t),
    translateVoiceLanguage(labels.language, t),
    translateVoiceUseCase(labels.use_case, t),
  ]
    .filter(Boolean)
    .join(' · ')
}
