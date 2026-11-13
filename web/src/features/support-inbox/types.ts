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
export type SupportTicketStatus = 'open' | 'resolved'

export type SupportTicketSource = {
  id: string
  title: string
}

/**
 * Admin view of one assistant support ticket. `sources` and `attachments` are
 * JSON strings in the database; use the parse helpers below before rendering.
 */
export type SupportTicket = {
  id: string
  user_id: number
  status: SupportTicketStatus
  question: string
  answer_snapshot: string
  sources: string
  attachments: string
  resolution: string
  resolved_by: number
  created_at: number
  updated_at: number
  resolved_at: number
}

/** Shape of `common.PageInfo` after JSON serialization. */
export type SupportTicketPage = {
  items: SupportTicket[]
  total: number
  page: number
  page_size: number
}

export type SupportTicketListResponse = {
  success: boolean
  message?: string
  data?: Partial<SupportTicketPage>
}

export type KnowledgeDraft = {
  id: string
  title: string
  content: string
  kind: 'troubleshooting'
  source_url: string
  revision: number
  keywords: string[]
}

export function parseTicketSources(raw: string): SupportTicketSource[] {
  if (!raw || !raw.trim().startsWith('[')) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter(
        (item): item is SupportTicketSource =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as SupportTicketSource).id === 'string' &&
          typeof (item as SupportTicketSource).title === 'string'
      )
      .map((item) => ({ id: item.id, title: item.title }))
  } catch {
    return []
  }
}

export function parseTicketAttachments(raw: string): string[] {
  if (!raw || !raw.trim().startsWith('[')) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === 'string')
  } catch {
    return []
  }
}

export type TranscriptVerdict = '' | 'solved' | 'unsolved' | 'none'

/**
 * One stored assistant turn. `sources` and `tools` are JSON string arrays, not
 * the `{id,title}` objects used by support tickets.
 */
export type AssistantTranscript = {
  id: number
  user_id: number
  username: string
  turn_id: string
  conversation_id: string
  question: string
  answer: string
  sources: string
  tools: string
  finish_reason: string
  latency_ms: number
  created_at: number
  feedback_verdict: '' | 'solved' | 'unsolved'
}

export type AssistantTranscriptPage = {
  items: AssistantTranscript[]
  total: number
  page: number
  page_size: number
}

export type AssistantTranscriptListResponse = {
  success: boolean
  message?: string
  data?: Partial<AssistantTranscriptPage>
}

export type AssistantTranscriptFilters = {
  keyword?: string
  userId?: number
  conversationId?: string
  finishReason?: string
  verdict?: TranscriptVerdict
  startTimestamp?: number
  endTimestamp?: number
}

export function parseStringList(raw: string): string[] {
  if (!raw || !raw.trim().startsWith('[')) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === 'string')
  } catch {
    return []
  }
}
