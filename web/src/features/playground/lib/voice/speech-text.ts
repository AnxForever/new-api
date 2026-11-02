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
/**
 * Narration filters for chat read-aloud. Roleplay replies mix spoken
 * dialogue with `*action*` prose; reading the action text wastes characters
 * and sounds unnatural, so the reader can narrow what gets synthesized.
 */
export type SpeechFilter = 'all' | 'quotes' | 'no-actions' | 'quotes-no-actions'

export const SPEECH_FILTERS: SpeechFilter[] = [
  'all',
  'quotes',
  'no-actions',
  'quotes-no-actions',
]

export function isSpeechFilter(value: unknown): value is SpeechFilter {
  return (
    typeof value === 'string' && (SPEECH_FILTERS as string[]).includes(value)
  )
}

const QUOTE_RE = /"([^"\n]+)"|“([^”\n]+)”|「([^」\n]+)」|『([^』\n]+)』/g
// Only single-asterisk emphasis; `**bold**` must survive untouched.
const ACTION_RE = /(?<!\*)\*(?!\*)[^*\n]+\*(?!\*)/g

function extractQuotes(text: string): string {
  const parts: string[] = []
  for (const match of text.matchAll(QUOTE_RE)) {
    const body = match[1] ?? match[2] ?? match[3] ?? match[4]
    if (body?.trim()) parts.push(body.trim())
  }
  return parts.join(' ')
}

export function filterSpeechText(text: string, filter: SpeechFilter): string {
  let output = text
  if (filter === 'quotes' || filter === 'quotes-no-actions') {
    output = extractQuotes(output)
  }
  if (filter === 'no-actions' || filter === 'quotes-no-actions') {
    output = output.replaceAll(ACTION_RE, ' ')
  }
  return output.replaceAll(/\s+/g, ' ').trim()
}
