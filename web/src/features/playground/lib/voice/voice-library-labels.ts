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
  // Chinese voices in the community library.
  standard: 'Standard accent',
  mandarin: 'Mandarin',
  beijing: 'Beijing accent',
  taiwanese: 'Taiwanese accent',
  cantonese: 'Cantonese',
  sichuan: 'Sichuan accent',
  northeastern: 'Northeastern accent',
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

// Accent and use-case tags in the community library are free text the voice
// author typed ("raspy late-night radio"). An unknown one would surface as raw
// English, so those two drop it instead of prettifying it.
function translate(
  map: Record<string, string>,
  value: string | undefined,
  t: TFunction,
  keepUnknown = true
): string {
  if (!value) return ''
  const known = map[normalize(value)]
  if (known) return t(known)
  if (/[\u4e00-\u9fff]/.test(value)) return value.trim()
  return keepUnknown ? t(prettify(value)) : ''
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
  return translate(ACCENT, value, t, false)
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
  return translate(USE_CASE, value, t, false)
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

/** Community names are "Danyu Zhao - Clear, Calm and Pleasant": the part
 * after the dash is the author's English pitch, which the label line already
 * says in Chinese. Keep the name, drop the pitch; a Chinese tail stays. */
export function shortVoiceName(name: string): string {
  if (name.includes(' · ')) return name
  const match = /^(.+?)\s+[-–—|]\s+(.+)$/.exec(name.trim())
  if (!match || /[\u4e00-\u9fff]/.test(match[2])) return name
  const head = match[1].trim()
  return head.length >= 2 ? head : name
}

// Voice-card labels are display metadata only: they never reach the TTS
// request. They are set after cloning, the way the provider's own console
// works.
export const VOICE_LABEL_LANGUAGES = [
  'Chinese',
  'English',
  'Japanese',
  'Korean',
  'Vietnamese',
  'Spanish',
  'French',
  'German',
  'Portuguese',
  'Russian',
]
export const VOICE_LABEL_ACCENTS = [
  'mandarin',
  'cantonese',
  'standard',
  'beijing',
  'taiwanese',
  'sichuan',
  'northeastern',
  'american',
  'british',
  'australian',
  'canadian',
  'indian',
  'irish',
  'scottish',
  'new_zealand',
  'south_african',
  'transatlantic',
  'european',
  'italian',
  'german',
  'french',
  'spanish',
  'russian',
]
