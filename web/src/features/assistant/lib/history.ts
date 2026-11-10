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
import type { AssistantHistoryMessage, ChatItem } from '../types'

/** Client-side defense in depth; the server repeats credential redaction. */
export function sanitizeAssistantText(content: string): string {
  return content
    .replaceAll(/sk-[A-Za-z0-9_-]{16,}/g, '[REDACTED]')
    .replaceAll(/bearer\s+[A-Za-z0-9._-]{12,}/gi, '[REDACTED]')
    .replaceAll(/[A-Za-z0-9]{48,}/g, '[REDACTED]')
}

/** Confirmation nonces, tool results and errors can never become model input. */
export function selectHistory(
  items: readonly ChatItem[]
): AssistantHistoryMessage[] {
  return items
    .flatMap((item): AssistantHistoryMessage[] => {
      if (item.kind !== 'user' && item.kind !== 'assistant') return []
      const content = sanitizeAssistantText(item.content.trim())
      if (!content) return []
      return [{ role: item.kind, content }]
    })
    .slice(-10)
}
