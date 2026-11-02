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
export type SpeechSegmentationMode = 'auto' | 'line'

export interface PronunciationRule {
  from: string
  to: string
}

export const SEGMENTATION_MODES: SpeechSegmentationMode[] = ['auto', 'line']

export const DEFAULT_SEGMENT_CHARS = 1000
export const SEGMENT_CHAR_OPTIONS = [500, 1000, 2000] as const
export const MAX_PRONUNCIATION_RULES = 30
export const MAX_PRONUNCIATION_LENGTH = 100

export function isSpeechSegmentationMode(
  value: unknown
): value is SpeechSegmentationMode {
  return (
    typeof value === 'string' &&
    (SEGMENTATION_MODES as string[]).includes(value)
  )
}

/**
 * Apply literal replacements before synthesis. TTS engines read acronyms and
 * names inconsistently, so users can spell them out ("GPT" → "G P T") without
 * changing the text they keep in the editor.
 */
export function applyPronunciations(
  text: string,
  rules: PronunciationRule[]
): string {
  let output = text
  // Longer sources first so "GPT-4" is not partially consumed by "GPT".
  const sorted = [...rules].sort((a, b) => b.from.length - a.from.length)
  for (const rule of sorted) {
    const from = rule.from.trim()
    if (!from) continue
    output = output.replaceAll(from, rule.to)
  }
  return output
}

export function normalizePronunciationRules(raw: unknown): PronunciationRule[] {
  if (!Array.isArray(raw)) return []
  const rules: PronunciationRule[] = []
  for (const item of raw.slice(0, MAX_PRONUNCIATION_RULES)) {
    if (!item || typeof item !== 'object') continue
    const input = item as Partial<PronunciationRule>
    const from = typeof input.from === 'string' ? input.from.trim() : ''
    const to = typeof input.to === 'string' ? input.to.trim() : ''
    if (!from || from.length > MAX_PRONUNCIATION_LENGTH) continue
    rules.push({ from, to: to.slice(0, MAX_PRONUNCIATION_LENGTH) })
  }
  return rules
}

// Sentence terminators used by Chinese and Latin scripts. A closing quote or
// bracket after the terminator stays with the sentence.
const SENTENCE_END_RE = /[。！？!?；;…]+[”’"」』）)]*/g

function splitSentences(paragraph: string): string[] {
  const pieces: string[] = []
  let start = 0
  for (const match of paragraph.matchAll(SENTENCE_END_RE)) {
    const end = (match.index ?? 0) + match[0].length
    const piece = paragraph.slice(start, end).trim()
    if (piece) pieces.push(piece)
    start = end
  }
  const tail = paragraph.slice(start).trim()
  if (tail) pieces.push(tail)
  return pieces.length > 0 ? pieces : [paragraph.trim()].filter(Boolean)
}

function hardSplit(piece: string, maxChars: number): string[] {
  if (piece.length <= maxChars) return [piece]
  const chunks: string[] = []
  let rest = piece
  while (rest.length > maxChars) {
    // Prefer a whitespace boundary in the second half of the window.
    const window = rest.slice(0, maxChars)
    const breakAt = window.lastIndexOf(' ')
    const cut = breakAt > maxChars / 2 ? breakAt : maxChars
    chunks.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest) chunks.push(rest)
  return chunks
}

/**
 * Split a script into TTS-sized segments.
 *
 * `auto` packs whole sentences into segments near maxChars, keeps paragraph
 * boundaries from merging, and hard-splits a single overlong sentence.
 * `line` turns every non-empty line into one segment, which suits dialogue or
 * one-line-per-shot scripts.
 */
export function segmentSpeechText(
  text: string,
  maxChars: number,
  mode: SpeechSegmentationMode = 'auto'
): string[] {
  const cleaned = text.replaceAll('\r\n', '\n').trim()
  if (!cleaned) return []
  const limit = Math.max(1, Math.floor(maxChars) || DEFAULT_SEGMENT_CHARS)

  if (mode === 'line') {
    return cleaned
      .split('\n')
      .map((line) => line.replaceAll(/\s+/g, ' ').trim())
      .filter(Boolean)
      .flatMap((line) => hardSplit(line, limit))
  }

  const segments: string[] = []
  const paragraphs = cleaned
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.replaceAll(/\s+/g, ' ').trim())
    .filter(Boolean)

  for (const paragraph of paragraphs) {
    const pieces = splitSentences(paragraph).flatMap((piece) =>
      hardSplit(piece, limit)
    )
    let current = ''
    for (const piece of pieces) {
      if (!current) {
        current = piece
        continue
      }
      if (current.length + 1 + piece.length <= limit) {
        current = `${current} ${piece}`
        continue
      }
      segments.push(current)
      current = piece
    }
    if (current) segments.push(current)
  }

  return segments
}
