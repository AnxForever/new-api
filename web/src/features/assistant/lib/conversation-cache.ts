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

import type { ChatItem } from '../types'
import { sanitizeAssistantText } from './history'
import { parseAssistantSources } from './sources'

/**
 * Per-account conversation cache.
 *
 * The panel unmounts when it is closed, so without a cache an accidental close,
 * a refresh or a navigation loses the answer the user was reading. Only the
 * user/assistant text needed to resume the conversation is kept:
 *
 * - Keys are namespaced by user id, so one account never restores another's chat.
 * - Confirmation cards carry single-use nonces and are never written to storage.
 * - Entries expire after seven days and are deleted by "clear conversation".
 * - Text is re-sanitized on read; malformed or tampered payloads are ignored.
 */
const STORAGE_PREFIX = 'assistant-conversation:v1:'
const STORAGE_VERSION = 1
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const MAX_ITEMS = 120
const MAX_CONTENT_CHARS = 65_536
const MAX_SERIALIZED_CHARS = 180_000

const textSchema = z
  .string()
  .max(MAX_CONTENT_CHARS)
  .transform((value) => sanitizeAssistantText(value))

const itemSchema = z.discriminatedUnion('kind', [
  z.object({
    id: z.string().min(1).max(128),
    kind: z.literal('user'),
    content: textSchema,
    // Screenshot data URLs are never persisted; only how many were sent.
    imageCount: z.number().int().min(0).max(2).optional(),
  }),
  z.object({
    id: z.string().min(1).max(128),
    kind: z.literal('assistant'),
    content: textSchema,
    sources: z.array(z.unknown()).max(3).optional(),
    feedback: z.enum(['solved', 'unsolved']).optional(),
    support: z
      .object({
        ticketId: z.string().min(1).max(64),
        cooldownUntil: z.number().int().positive(),
      })
      .optional(),
  }),
])

const envelopeSchema = z.object({
  version: z.literal(STORAGE_VERSION),
  conversationId: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/),
  updatedAt: z.number().int().positive(),
  pendingTurnId: z.string().min(1).max(64).optional(),
  items: z.array(z.unknown()).max(MAX_ITEMS),
})

export type StoredConversation = {
  conversationId: string
  items: ChatItem[]
  /** Set until an unfinished or interrupted answer is completed or reset. */
  pendingTurnId: string | null
}

export function conversationStorageKey(userId: number): string {
  return `${STORAGE_PREFIX}${userId}`
}

/** Only conversation turns survive a reload; tool rows and errors are transient. */
function isPersistable(
  item: ChatItem
): item is Extract<ChatItem, { kind: 'user' | 'assistant' }> {
  return item.kind === 'user' || item.kind === 'assistant'
}

export function loadConversation(
  userId: number | null
): StoredConversation | null {
  if (!userId || typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(conversationStorageKey(userId))
    if (!raw || raw.length > MAX_SERIALIZED_CHARS * 2) return null
    const envelope = envelopeSchema.safeParse(JSON.parse(raw))
    if (!envelope.success) return null
    if (Date.now() - envelope.data.updatedAt > MAX_AGE_MS) {
      clearConversation(userId)
      return null
    }
    const items: ChatItem[] = []
    for (const candidate of envelope.data.items) {
      const parsed = itemSchema.safeParse(candidate)
      if (!parsed.success) continue
      if (parsed.data.kind === 'user') {
        items.push({
          id: parsed.data.id,
          kind: 'user',
          content: parsed.data.content,
          ...(parsed.data.imageCount
            ? { imageCount: parsed.data.imageCount }
            : {}),
        })
        continue
      }
      const sources = parseAssistantSources({
        sources: parsed.data.sources ?? [],
      })
      items.push({
        id: parsed.data.id,
        kind: 'assistant',
        content: parsed.data.content,
        ...(sources.length > 0 ? { sources } : {}),
        ...(parsed.data.feedback ? { feedback: parsed.data.feedback } : {}),
        ...(parsed.data.support ? { support: parsed.data.support } : {}),
      })
    }
    if (!items.some(isPersistable)) return null
    return {
      conversationId: envelope.data.conversationId,
      items,
      pendingTurnId: envelope.data.pendingTurnId ?? null,
    }
  } catch {
    return null
  }
}

export function saveConversation(
  userId: number | null,
  conversationId: string,
  items: readonly ChatItem[],
  pendingTurnId: string | null
): void {
  if (!userId || typeof window === 'undefined') return
  try {
    const turns = items.filter(isPersistable)
    const kept: ChatItem[] = []
    let size = 0
    for (let index = turns.length - 1; index >= 0; index -= 1) {
      const item = turns[index]
      // Always keep the newest turn even when it alone exceeds the budget.
      const chunk = JSON.stringify(item).length + 1
      if (kept.length >= 2 && size + chunk > MAX_SERIALIZED_CHARS) break
      kept.push(item)
      size += chunk
      if (kept.length >= MAX_ITEMS) break
    }
    kept.reverse()
    if (!kept.some(isPersistable)) {
      clearConversation(userId)
      return
    }
    // Screenshot data URLs would blow the quota and are not needed to resume
    // the conversation; keep a count so the restored turn still shows one.
    const persisted = kept.map((item) =>
      item.kind === 'user' && item.images?.length
        ? {
            id: item.id,
            kind: 'user' as const,
            content: item.content,
            imageCount: item.images.length,
          }
        : item
    )
    const raw = JSON.stringify({
      version: STORAGE_VERSION,
      conversationId,
      updatedAt: Date.now(),
      ...(pendingTurnId ? { pendingTurnId } : {}),
      items: persisted,
    })
    if (raw.length > MAX_SERIALIZED_CHARS * 1.5) return
    window.localStorage.setItem(conversationStorageKey(userId), raw)
  } catch {
    // Storage can be unavailable (private mode, quota). The in-memory chat
    // still works; only cross-close restore is lost.
  }
}

export function clearConversation(userId: number | null): void {
  if (!userId || typeof window === 'undefined') return
  try {
    window.localStorage.removeItem(conversationStorageKey(userId))
  } catch {
    // Nothing else to do when storage is blocked.
  }
}
