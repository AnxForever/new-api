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
import { z } from 'zod'

import type { AssistantSource } from '../types'
import { sanitizeAssistantText } from './history'

/** Sources may navigate only within this site, without query parameters. */
export function isSafeAssistantSourceUrl(value: string): boolean {
  if (value === '') return true
  let decoded = value
  for (let depth = 0; depth < 6; depth++) {
    if (
      !decoded.startsWith('/') ||
      decoded.startsWith('//') ||
      decoded.includes('\\') ||
      decoded.includes('?') ||
      /\p{Cc}/u.test(decoded) ||
      sanitizeAssistantText(decoded) !== decoded
    ) {
      return false
    }
    try {
      const next = decodeURIComponent(decoded)
      if (next === decoded) return true
      decoded = next
    } catch {
      // Keep literal percentages only after all valid escapes were checked.
      // A malformed segment must not hide other encoded credentials or hosts.
      return depth > 0 && !/%[0-9a-f]{2}/i.test(decoded)
    }
  }
  return false
}

const sourceSchema = z.object({
  id: z
    .string()
    .min(1)
    .refine(
      (value) =>
        [...value].length <= 64 && sanitizeAssistantText(value) === value
    ),
  title: z
    .string()
    .trim()
    .min(1)
    .refine((value) => [...value].length <= 160)
    .transform(sanitizeAssistantText),
  url: z
    .string()
    .refine((value) => [...value].length <= 500)
    .refine(isSafeAssistantSourceUrl)
    .optional(),
  revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  reviewed_at: z.iso.datetime({ offset: true }),
})

const sourcesEnvelopeSchema = z.object({ sources: z.array(z.unknown()).max(3) })

/** Optional provenance must not turn a valid assistant answer into a failure. */
export function parseAssistantSources(payload: unknown): AssistantSource[] {
  const envelope = sourcesEnvelopeSchema.safeParse(payload)
  if (!envelope.success) return []
  const sources: AssistantSource[] = []
  const seen = new Set<string>()
  for (const candidate of envelope.data.sources) {
    const parsed = sourceSchema.safeParse(candidate)
    if (!parsed.success || seen.has(parsed.data.id)) continue
    seen.add(parsed.data.id)
    sources.push(parsed.data)
  }
  return sources
}
