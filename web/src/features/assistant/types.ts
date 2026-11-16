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
export type AssistantHistoryMessage = {
  role: 'user' | 'assistant'
  content: string
  /** Data URLs; only the newest user message forwards them to the server. */
  images?: string[]
}

/** A screenshot the user attached to the question being composed. */
export type AssistantImageAttachment = {
  id: string
  dataUrl: string
}

export type AssistantQuota = {
  remaining: number
  limit: number
  resetAt: number
}

export type AssistantSource = {
  id: string
  title: string
  url?: string
  revision: number
  reviewed_at: string
}

export type AssistantFeedbackVerdict = 'solved' | 'unsolved'

/** Set once a turn has been handed to a human; the panel shows a small card. */
export type AssistantSupportState = {
  ticketId: string
  cooldownUntil: number
}

/** User-visible ticket data. Operator-only fields have no representation here. */
export type MySupportTicket = {
  id: string
  status: 'open' | 'resolved'
  question: string
  resolution: string
  created_at: number
  updated_at: number
  resolved_at: number
}

export type MySupportTicketPage = {
  items: MySupportTicket[]
  total: number
  page: number
  page_size: number
}

export type AssistantToolName =
  | 'get_my_balance'
  | 'list_my_api_keys'
  | 'get_model_price'
  | 'generate_api_call_example'
  | 'diagnose_api_access'
  | 'recent_request_errors'
  | 'lookup_payment_order'
  | 'propose_create_api_key'
  | 'request_human_support'

export type AssistantToolStatus = 'running' | 'completed' | 'failed'

export type AssistantActionSummary = {
  kind: 'create_api_key'
  name: string
  unlimited_quota: boolean
  expired_days: number | null
}

export type AssistantConfirmation = {
  id: string
  kind: 'confirmation'
  actionId: string
  nonce: string
  summary: AssistantActionSummary
  expiresAt: number
}

// A created credential deliberately has no representation in chat history.
// Only the confirmation card may keep this response in its component state.
export type CreatedAssistantKey = {
  token_id: number
  name: string
  key: string
  created_time: number
  expired_time: number
}

export type ChatItem =
  | {
      id: string
      kind: 'user'
      content: string
      /** Present on the turn that is still in memory; never persisted. */
      images?: AssistantImageAttachment[]
      /** Restored turns keep only how many screenshots were sent. */
      imageCount?: number
    }
  | {
      id: string
      kind: 'assistant'
      content: string
      sources?: AssistantSource[]
      feedback?: AssistantFeedbackVerdict
      support?: AssistantSupportState
    }
  | {
      id: string
      kind: 'tool'
      name: AssistantToolName
      status: AssistantToolStatus
    }
  | AssistantConfirmation
  | { id: string; kind: 'error'; code: string; messageKey: string }
