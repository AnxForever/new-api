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
import { api } from '@/lib/api'
import { requireServerSuccess } from '@/lib/server-error-message'

import type {
  AssistantTranscriptFilters,
  AssistantTranscriptListResponse,
  AssistantTranscriptPage,
  KnowledgeDraft,
  SupportTicket,
  SupportTicketListResponse,
  SupportTicketPage,
  SupportTicketStatus,
} from './types'

const DEFAULT_PAGE_SIZE = 20

export type ListSupportTicketsParams = {
  status?: SupportTicketStatus | ''
  page?: number
  pageSize?: number
}

export async function listSupportTickets(
  params: ListSupportTicketsParams = {}
): Promise<SupportTicketPage> {
  const page = params.page ?? 1
  const pageSize = params.pageSize ?? DEFAULT_PAGE_SIZE
  const res = await api.get('/api/assistant/support/tickets', {
    params: {
      ...(params.status ? { status: params.status } : {}),
      p: page,
      page_size: pageSize,
    },
  })
  const body = requireServerSuccess(res.data) as SupportTicketListResponse
  const data = body.data ?? {}
  return {
    items: Array.isArray(data.items) ? data.items : [],
    total: typeof data.total === 'number' ? data.total : 0,
    page: typeof data.page === 'number' ? data.page : page,
    page_size: typeof data.page_size === 'number' ? data.page_size : pageSize,
  }
}

export async function resolveSupportTicket(
  id: string,
  resolution: string
): Promise<void> {
  const res = await api.post(
    `/api/assistant/support/tickets/${encodeURIComponent(id)}/resolve`,
    { resolution }
  )
  requireServerSuccess(res.data)
}

/**
 * Admin-only attachment path. The dashboard authenticates with a Bearer token,
 * so this URL must be fetched through the shared client (see TicketAttachment)
 * rather than used directly as an image src.
 */
export function supportTicketAttachmentUrl(
  ticketId: string,
  index: number
): string {
  return `/api/assistant/support/tickets/${encodeURIComponent(ticketId)}/attachments/${index}`
}

function newKnowledgeDraftId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `kb_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`
  }
  return `kb_${Math.random().toString(36).slice(2, 14)}`
}

/**
 * Builds a knowledge draft for the clipboard only. The operator pastes it into
 * the knowledge editor and reviews it there; nothing is written automatically
 * and no `reviewed_at` / `reviewed_hash` is included.
 */
export function buildKnowledgeDraft(
  ticket: SupportTicket,
  resolution: string
): KnowledgeDraft {
  return {
    id: newKnowledgeDraftId(),
    title: ticket.question.trim().slice(0, 40),
    content: resolution,
    kind: 'troubleshooting',
    source_url: '',
    revision: 1,
    keywords: [],
  }
}

export type ListAssistantTranscriptsParams = {
  page?: number
  pageSize?: number
  filters?: AssistantTranscriptFilters
}

/**
 * Admin-only conversation records. Keys are sent as Unix seconds, matching the
 * usage-log and audit-log filters.
 */
export async function listAssistantTranscripts(
  params: ListAssistantTranscriptsParams = {}
): Promise<AssistantTranscriptPage> {
  const page = params.page ?? 1
  const pageSize = params.pageSize ?? DEFAULT_PAGE_SIZE
  const filters = params.filters ?? {}
  const res = await api.get('/api/assistant/support/transcripts', {
    params: {
      p: page,
      page_size: pageSize,
      ...(filters.userId ? { user_id: filters.userId } : {}),
      ...(filters.conversationId
        ? { conversation_id: filters.conversationId }
        : {}),
      ...(filters.finishReason
        ? { finish_reason: filters.finishReason }
        : {}),
      ...(filters.verdict ? { verdict: filters.verdict } : {}),
      ...(filters.keyword ? { keyword: filters.keyword } : {}),
      ...(filters.startTimestamp
        ? { start_timestamp: filters.startTimestamp }
        : {}),
      ...(filters.endTimestamp
        ? { end_timestamp: filters.endTimestamp }
        : {}),
    },
  })
  const body = requireServerSuccess(
    res.data
  ) as AssistantTranscriptListResponse
  const data = body.data ?? {}
  return {
    items: Array.isArray(data.items) ? data.items : [],
    total: typeof data.total === 'number' ? data.total : 0,
    page: typeof data.page === 'number' ? data.page : page,
    page_size:
      typeof data.page_size === 'number' ? data.page_size : pageSize,
  }
}
