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

/** Placeholder text so a screenshot-only question still reaches the model. */
export const EMPTY_QUESTION_WITH_IMAGE = 'Please look at the screenshot I attached.'

/** Confirmation nonces, tool results and errors can never become model input. */
export function selectHistory(
  items: readonly ChatItem[]
): AssistantHistoryMessage[] {
  const history: AssistantHistoryMessage[] = []
  for (const item of items) {
    if (item.kind !== 'user' && item.kind !== 'assistant') continue
    const content = sanitizeAssistantText(item.content.trim())
    const images =
      item.kind === 'user' && item.images?.length
        ? item.images.map((image) => image.dataUrl)
        : undefined
    if (!content && !images) continue
    const message: AssistantHistoryMessage = {
      role: item.kind,
      content: content || EMPTY_QUESTION_WITH_IMAGE,
    }
    if (images) message.images = images
    history.push(message)
  }
  // Older screenshots are dropped: only the newest question keeps them, which
  // matches the server-side rule and keeps a long conversation cheap.
  const windowed = history.slice(-10)
  let lastUser = -1
  for (let index = windowed.length - 1; index >= 0; index -= 1) {
    if (windowed[index].role === 'user') {
      lastUser = index
      break
    }
  }
  return windowed.map((message, index) =>
    index === lastUser
      ? message
      : { role: message.role, content: message.content }
  )
}
