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
import type { VoiceLibraryItem } from '../../types'

/**
 * A quick category in the voice gallery ("温柔", "睡前故事"). The library API
 * filters only by gender, language and free text, so a style or use case
 * reaches the server-side libraries as one search keyword the upstream matches
 * against names, descriptions and labels. Tabs filtered in the browser match
 * any of `terms` instead, which also catches the curated Chinese names such as
 * "婷婷 · 温柔甜美".
 */
export interface VoiceCategory {
  id: string
  labelKey: string
  /** Sent as the `search` keyword to the server-side libraries. */
  query: string
  /** Lowercase fragments matched against a voice filtered in the browser. */
  terms: readonly string[]
}

export const VOICE_STYLE_CATEGORIES: readonly VoiceCategory[] = [
  {
    id: 'gentle',
    labelKey: 'Gentle',
    query: 'soft',
    terms: [
      'soft',
      'gentle',
      'calm',
      'soothing',
      'tender',
      '温柔',
      '轻柔',
      '柔和',
      '治愈',
    ],
  },
  {
    id: 'youthful',
    labelKey: 'Youthful',
    query: 'young',
    terms: ['young', 'youthful', '少年', '少女', '青年', '元气'],
  },
  {
    id: 'mature',
    labelKey: 'Mature & steady',
    query: 'mature',
    terms: [
      'mature',
      'middle_aged',
      'middle-aged',
      'middle aged',
      'confident',
      'authoritative',
      '成熟',
      '沉稳',
      '稳重',
      '御姐',
    ],
  },
  {
    id: 'deep',
    labelKey: 'Deep & magnetic',
    query: 'deep',
    terms: [
      'deep',
      'husky',
      'raspy',
      'resonant',
      'baritone',
      '低沉',
      '磁性',
      '烟嗓',
    ],
  },
  {
    id: 'sweet',
    labelKey: 'Sweet',
    query: 'sweet',
    terms: ['sweet', 'cute', 'bubbly', '甜', '可爱', '软萌'],
  },
  {
    id: 'cool',
    labelKey: 'Cool & aloof',
    query: 'cool',
    terms: ['cool', 'cold', 'crisp', 'aloof', '清冷', '高冷', '冷艳'],
  },
]

export const VOICE_USE_CASE_CATEGORIES: readonly VoiceCategory[] = [
  {
    id: 'companion',
    labelKey: 'Companion chat',
    query: 'conversational',
    terms: [
      'conversational',
      'conversation',
      'chat',
      'companion',
      'girlfriend',
      'boyfriend',
      '陪伴',
      '聊天',
      '女友',
      '男友',
      '恋人',
    ],
  },
  {
    id: 'bedtime',
    labelKey: 'Bedtime stories',
    query: 'story',
    terms: ['story', 'bedtime', 'narrative', '故事', '睡前', '哄睡', '晚安'],
  },
  {
    id: 'roleplay',
    labelKey: 'Role-play',
    query: 'character',
    terms: [
      'character',
      'animation',
      'anime',
      'cartoon',
      'game',
      '角色',
      '动漫',
      '二次元',
    ],
  },
  {
    id: 'audiobook',
    labelKey: 'Audiobook',
    query: 'audiobook',
    terms: [
      'audiobook',
      'narration',
      'narrator',
      '有声书',
      '旁白',
      '播音',
      '朗读',
    ],
  },
  {
    id: 'asmr',
    labelKey: 'ASMR',
    query: 'asmr',
    terms: ['asmr', 'whisper', '耳语', '助眠'],
  },
]

/** Everything a person can search a voice by: name, blurb and label values. */
export function voiceSearchText(item: VoiceLibraryItem): string {
  return [item.name, item.description, ...Object.values(item.labels ?? {})]
    .filter(Boolean)
    .join(' ')
    .toLocaleLowerCase()
}

export function matchesVoiceCategory(
  item: VoiceLibraryItem,
  category: VoiceCategory | undefined
): boolean {
  if (!category) return true
  const text = voiceSearchText(item)
  return category.terms.some((term) => text.includes(term))
}
