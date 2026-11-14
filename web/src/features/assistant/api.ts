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
import { isAxiosError, isCancel } from 'axios'
import { z } from 'zod'

import { api } from '@/lib/api'
import { getFreshAuthHeaders } from '@/lib/auth-session'
import { requireServerSuccess } from '@/lib/server-error-message'

import { parseAssistantSources } from './lib/sources'
import type {
  AssistantFeedbackVerdict,
  CreatedAssistantKey,
  MySupportTicket,
  MySupportTicketPage,
} from './types'

const errorMessageKeys: Record<string, string> = {
  login_required: 'Sign in to chat',
  account_unavailable: 'Your account is unavailable',
  assistant_disabled: 'AI Assistant is currently unavailable',
  invalid_request: 'Please enter a valid question',
  daily_limit_reached: 'Daily limit reached',
  assistant_busy: 'Assistant is busy, please retry',
  assistant_timeout: 'Request timed out',
  model_unavailable: 'Assistant could not respond. Please try again.',
  invalid_response: 'Assistant could not respond. Please try again.',
  action_not_found: 'This action is no longer available',
  action_already_used: 'This action has been processed',
  action_expired: 'This action expired',
  action_forbidden: 'This action could not be verified',
  action_failed: 'The action failed. Please try again.',
  support_limit_reached: 'Daily support request limit reached',
}

const errorResponseSchema = z.object({
  code: z.string().optional(),
  reset_at: z.number().int().positive().optional(),
  limit: z.number().int().nonnegative().optional(),
})

const assistantClarificationKeys = new Set([
  "On this site, open Voice Studio at /voice-studio. If you mean a third-party client's voice settings, tell me the client name and the page you are on.",
  "I do not have verified setup steps for this client protocol on this site. Tell support the client name and selected protocol. Do not copy another protocol's settings or send API keys.",
  "I can explain the voice rules, but I cannot verify a specific clone's current completion or synthesis permission. Check its status in Voice Studio or ask support; do not send API keys or recordings.",
  'More verified information is needed. Which page or client are you using, and where are you stuck? Account credits and permissions need support to verify them. Do not send API keys or recordings.',
  'What would you like to customize: adjust speech settings, clone your own voice, or choose an existing voice?',
  'Which TTS client and protocol are you using: OpenAI-compatible TTS or an ElevenLabs-compatible interface? The settings differ.',
  'Which voice do you mean: your own clone, a public clone on this site, an external community voice, or a preset? Visibility and previews do not verify synthesis access.',
  'Transferred to a human. The assistant will resume shortly.',
])

const supportStateSchema = z.object({
  ticket_id: z.string().min(1).max(64),
  cooldown_until: z.number().int().positive(),
})

export class AssistantRequestError extends Error {
  readonly code: string
  readonly messageKey: string
  readonly status?: number
  readonly resetAt?: number
  readonly limit?: number

  constructor(code: string, status?: number, resetAt?: number, limit?: number) {
    const safeCode = Object.hasOwn(errorMessageKeys, code)
      ? code
      : 'model_unavailable'
    super(errorMessageKeys[safeCode])
    this.name = 'AssistantRequestError'
    this.code = safeCode
    this.messageKey = errorMessageKeys[safeCode]
    this.status = status
    this.resetAt = resetAt
    this.limit = limit
  }
}

/** Keep untrusted response text and Axios request credentials out of errors. */
export function parseAssistantError(
  payload: unknown,
  status?: number
): AssistantRequestError {
  const parsed = errorResponseSchema.safeParse(payload)
  let code = parsed.success ? parsed.data.code : undefined
  if (!code) {
    if (status === 401) code = 'login_required'
    else if (status === 429) code = 'assistant_busy'
    else code = 'model_unavailable'
  }
  return new AssistantRequestError(
    code,
    status,
    parsed.success ? parsed.data.reset_at : undefined,
    parsed.success ? parsed.data.limit : undefined
  )
}

const assistantEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('meta'),
    data: z.object({
      remaining: z.number().int().nonnegative(),
      limit: z.number().int().nonnegative(),
      reset_at: z.number().int().positive(),
    }),
  }),
  z.object({
    type: z.literal('delta'),
    data: z
      .object({
        text: z.string().max(65536).optional(),
        message_key: z
          .unknown()
          .optional()
          .transform((value) =>
            typeof value === 'string' && assistantClarificationKeys.has(value)
              ? value
              : undefined
          ),
        support: supportStateSchema.optional(),
      })
      .refine(
        (data) =>
          data.text !== undefined ||
          data.message_key !== undefined ||
          data.support !== undefined,
        { message: 'Empty delta' }
      ),
  }),
  z.object({
    type: z.literal('tool'),
    data: z.object({
      name: z.enum([
        'get_my_balance',
        'list_my_api_keys',
        'get_model_price',
        'generate_api_call_example',
        'diagnose_api_access',
        'recent_request_errors',
        'lookup_payment_order',
        'propose_create_api_key',
        'request_human_support',
      ]),
      status: z.enum(['running', 'completed', 'failed']),
    }),
  }),
  z.object({
    type: z.literal('confirmation'),
    data: z.object({
      action_id: z.string().min(1).max(128),
      nonce: z.string().min(1).max(512),
      kind: z.literal('create_api_key'),
      summary: z.object({
        kind: z.literal('create_api_key'),
        name: z
          .string()
          .min(1)
          .refine((name) => [...name].length <= 50),
        unlimited_quota: z.boolean(),
        expired_days: z.number().int().positive().nullable(),
      }),
      expires_at: z.number().int().positive(),
    }),
  }),
  z.object({
    type: z.literal('done'),
    data: z.object({
      finish_reason: z.enum([
        'stop',
        'confirmation',
        'tool_round_limit',
        'support_cooldown',
      ]),
    }),
  }),
  z.object({
    type: z.literal('assistant_error'),
    data: errorResponseSchema,
  }),
])

export function parseAssistantEvent(type: string, data: unknown) {
  if (type === 'sources') {
    try {
      const payload =
        typeof data === 'string' && data.length <= 262144
          ? JSON.parse(data)
          : undefined
      return {
        type: 'sources' as const,
        data: { sources: parseAssistantSources(payload) },
      }
    } catch {
      return { type: 'sources' as const, data: { sources: [] } }
    }
  }
  if (typeof data !== 'string' || data.length > 262144) {
    throw new AssistantRequestError('invalid_response')
  }
  try {
    return assistantEventSchema.parse({ type, data: JSON.parse(data) })
  } catch {
    throw new AssistantRequestError('invalid_response')
  }
}

const createdKeyResponseSchema = z.object({
  success: z.literal(true),
  data: z.object({
    token_id: z.number().int().positive(),
    name: z.string(),
    key: z.string().min(1),
    created_time: z.number().int(),
    expired_time: z.number().int(),
  }),
})

export async function confirmAssistantAction(
  actionId: string,
  nonce: string,
  signal?: AbortSignal
): Promise<CreatedAssistantKey> {
  try {
    const response = await api.post(
      `/api/assistant/actions/${encodeURIComponent(actionId)}/confirm`,
      { nonce },
      { signal, singleUseAuthorization: true, skipErrorHandler: true }
    )
    const parsed = createdKeyResponseSchema.safeParse(response.data)
    if (!parsed.success) {
      throw parseAssistantError(response.data, response.status)
    }
    return parsed.data.data
  } catch (error) {
    if (isCancel(error) || signal?.aborted) {
      throw new DOMException('Request cancelled', 'AbortError')
    }
    if (error instanceof AssistantRequestError) throw error
    if (isAxiosError(error)) {
      throw parseAssistantError(error.response?.data, error.response?.status)
    }
    throw new AssistantRequestError('action_failed')
  }
}

export async function cancelAssistantAction(
  actionId: string,
  signal?: AbortSignal
): Promise<void> {
  try {
    const response = await api.post(
      `/api/assistant/actions/${encodeURIComponent(actionId)}/cancel`,
      undefined,
      { signal, singleUseAuthorization: true, skipErrorHandler: true }
    )
    if (response.data?.success !== true) {
      throw parseAssistantError(response.data, response.status)
    }
  } catch (error) {
    if (isCancel(error) || signal?.aborted) {
      throw new DOMException('Request cancelled', 'AbortError')
    }
    if (error instanceof AssistantRequestError) throw error
    if (isAxiosError(error)) {
      throw parseAssistantError(error.response?.data, error.response?.status)
    }
    throw new AssistantRequestError('action_failed')
  }
}

const feedbackResponseSchema = z.object({ success: z.literal(true) })

const supportTicketResponseSchema = z.object({
  success: z.literal(true),
  data: z.object({
    ticket_id: z.string().min(1).max(64),
    deduped: z.boolean(),
    cooldown_until: z.number().int().positive(),
  }),
})

export type AssistantSupportTicketResult = {
  ticketId: string
  deduped: boolean
  cooldownUntil: number
}

async function readResponsePayload(response: Response): Promise<unknown> {
  try {
    const text = await response.text()
    if (!text || text.length > 65536) return undefined
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/**
 * Shared transport for the feedback and human-support endpoints. Both rely on
 * session cookies (`credentials: include`); multipart bodies must not carry a
 * caller-set Content-Type or the browser cannot add the boundary.
 */
async function postAssistantEndpoint(
  path: string,
  body: BodyInit,
  multipart: boolean,
  signal?: AbortSignal
): Promise<{ response: Response; payload: unknown }> {
  let headers: Record<string, string>
  try {
    headers = await getFreshAuthHeaders()
  } catch {
    throw new AssistantRequestError('login_required')
  }
  if (multipart) delete headers['Content-Type']

  let response: Response
  try {
    response = await fetch(path, {
      method: 'POST',
      credentials: 'include',
      headers,
      body,
      signal,
    })
  } catch (error) {
    if (
      signal?.aborted ||
      (error instanceof DOMException && error.name === 'AbortError')
    ) {
      throw new DOMException('Request cancelled', 'AbortError')
    }
    throw new AssistantRequestError('model_unavailable')
  }

  return { response, payload: await readResponsePayload(response) }
}

export async function submitAssistantFeedback(
  input: {
    turnId: string
    verdict: AssistantFeedbackVerdict
    question: string
    answer: string
  },
  signal?: AbortSignal
): Promise<void> {
  const { response, payload } = await postAssistantEndpoint(
    '/api/assistant/feedback',
    JSON.stringify({
      turn_id: input.turnId,
      verdict: input.verdict,
      question: input.question,
      answer: input.answer,
    }),
    false,
    signal
  )
  if (!response.ok || !feedbackResponseSchema.safeParse(payload).success) {
    throw parseAssistantError(payload, response.status)
  }
}

export async function submitAssistantSupportTicket(
  formData: FormData,
  signal?: AbortSignal
): Promise<AssistantSupportTicketResult> {
  const { response, payload } = await postAssistantEndpoint(
    '/api/assistant/support/tickets',
    formData,
    true,
    signal
  )
  const parsed = supportTicketResponseSchema.safeParse(payload)
  if (!response.ok || !parsed.success) {
    throw parseAssistantError(payload, response.status)
  }
  return {
    ticketId: parsed.data.data.ticket_id,
    deduped: parsed.data.data.deduped,
    cooldownUntil: parsed.data.data.cooldown_until,
  }
}

const mySupportTicketSchema = z.object({
  id: z.string().min(1).max(64),
  status: z.enum(['open', 'resolved']),
  question: z.string(),
  resolution: z.string(),
  created_at: z.number().int().nonnegative(),
  updated_at: z.number().int().nonnegative(),
  resolved_at: z.number().int().nonnegative(),
})

const mySupportTicketPageSchema = z.object({
  items: z.array(mySupportTicketSchema),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  page_size: z.number().int().positive(),
})

export function mySupportQueryKey(userId: number, sessionId: string) {
  return ['assistant', 'my-support', userId, sessionId] as const
}

export async function getMySupportTickets(
  params: {
    page?: number
    pageSize?: number
    status?: MySupportTicket['status']
  } = {},
  signal?: AbortSignal
): Promise<MySupportTicketPage> {
  const response = await api.get('/api/assistant/support/my-tickets', {
    params: {
      p: params.page ?? 1,
      page_size: params.pageSize ?? 10,
      ...(params.status ? { status: params.status } : {}),
    },
    signal,
    ...(signal ? { disableDuplicate: true } : {}),
  })
  const result = requireServerSuccess(response.data)
  return mySupportTicketPageSchema.parse(result.data)
}

export async function getMySupportTicket(
  id: string,
  signal?: AbortSignal
): Promise<MySupportTicket> {
  const response = await api.get(
    `/api/assistant/support/my-tickets/${encodeURIComponent(id)}`,
    { signal, ...(signal ? { disableDuplicate: true } : {}) }
  )
  const result = requireServerSuccess(response.data)
  return mySupportTicketSchema.parse(result.data)
}
