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
import i18next from 'i18next'
import { useCallback, useEffect, useRef, useState } from 'react'
import { SSE } from 'sse.js'

import { getFreshAuthHeaders } from '@/lib/api'
import { useAuthStore } from '@/stores/auth-store'

import {
  AssistantRequestError,
  parseAssistantError,
  parseAssistantEvent,
  submitAssistantFeedback,
  submitAssistantSupportTicket,
  type AssistantSupportTicketResult,
} from '../api'
import { sanitizeAssistantText, selectHistory } from '../lib/history'
import type {
  AssistantFeedbackVerdict,
  AssistantQuota,
  AssistantSource,
  ChatItem,
} from '../types'

type ActiveRequest = {
  generation: number
  source: InstanceType<typeof SSE> | null
  references: AssistantSource[]
  timer?: ReturnType<typeof setTimeout>
}

/** Memory-only conversation; the confirmation component owns created keys. */
export function useAssistantChat() {
  const [items, setItems] = useState<ChatItem[]>([])
  const [quota, setQuota] = useState<AssistantQuota | null>(null)
  const [isStreaming, setIsStreaming] = useState(false)
  // Only the answer that is actively streaming is blocked from rating.
  const [streamingTurnId, setStreamingTurnId] = useState<string | null>(null)
  const itemsRef = useRef<ChatItem[]>([])
  const requestRef = useRef<ActiveRequest | null>(null)
  const generationRef = useRef(0)
  // Groups every turn of one panel session for the operator's nightly review.
  // A new conversation starts when the user clears the chat or switches account.
  const conversationIdRef = useRef(crypto.randomUUID())

  const updateItems = useCallback(
    (update: (previous: ChatItem[]) => ChatItem[]) => {
      const next = update(itemsRef.current)
      itemsRef.current = next
      setItems(next)
    },
    []
  )

  const closeRequest = useCallback(() => {
    generationRef.current += 1
    const request = requestRef.current
    // close() can synchronously emit abort/CLOSED, so invalidate it first.
    requestRef.current = null
    if (request?.timer) clearTimeout(request.timer)
    request?.source?.close()
  }, [])

  const stop = useCallback(() => {
    closeRequest()
    setIsStreaming(false)
    setStreamingTurnId(null)
    updateItems((previous) =>
      previous.map((item) => {
        if (item.kind === 'tool' && item.status === 'running') {
          return { ...item, status: 'failed' }
        }
        return item
      })
    )
  }, [closeRequest, updateItems])

  const clear = useCallback(() => {
    stop()
    conversationIdRef.current = crypto.randomUUID()
    updateItems(() => [])
    setQuota(null)
  }, [stop, updateItems])

  useEffect(() => {
    const unsubscribe = useAuthStore.subscribe((state, previous) => {
      if (
        state.auth.user?.id !== previous.auth.user?.id ||
        state.auth.session?.sid !== previous.auth.session?.sid
      ) {
        clear()
      }
    })
    return () => {
      unsubscribe()
      closeRequest()
    }
  }, [clear, closeRequest])

  const sendMessage = useCallback(
    async (input: string): Promise<boolean> => {
      const content = sanitizeAssistantText(input.trim())
      if (
        !content ||
        requestRef.current ||
        !useAuthStore.getState().auth.user
      ) {
        return false
      }
      if ([...content].length > 8000) {
        const error = new AssistantRequestError('invalid_request')
        updateItems((previous) => [
          ...previous,
          {
            id: crypto.randomUUID(),
            kind: 'error',
            code: error.code,
            messageKey: error.messageKey,
          },
        ])
        return false
      }

      const request: ActiveRequest = {
        generation: ++generationRef.current,
        source: null,
        references: [],
      }
      requestRef.current = request
      const turnId = crypto.randomUUID()
      const assistantId = `${turnId}:assistant`
      const conversation: ChatItem[] = [
        ...itemsRef.current,
        { id: `${turnId}:user`, kind: 'user', content },
      ]
      updateItems(() => conversation)
      setIsStreaming(true)
      setStreamingTurnId(turnId)

      const isCurrent = () =>
        requestRef.current === request &&
        generationRef.current === request.generation

      const finish = () => {
        if (!isCurrent()) return
        closeRequest()
        setIsStreaming(false)
        setStreamingTurnId(null)
      }

      const fail = (error: AssistantRequestError) => {
        if (!isCurrent()) return
        updateItems((previous) => [
          ...previous.map((item): ChatItem => {
            if (item.kind === 'tool' && item.status === 'running') {
              return { ...item, status: 'failed' }
            }
            return item
          }),
          {
            id: `${turnId}:error`,
            kind: 'error',
            code: error.code,
            messageKey: error.messageKey,
          },
        ])
        if (
          error.code === 'daily_limit_reached' &&
          error.resetAt &&
          error.limit !== undefined
        ) {
          setQuota({ remaining: 0, limit: error.limit, resetAt: error.resetAt })
        }
        finish()
      }

      // The configurable server timeout tops out at 300s. Also stop if a proxy
      // leaves the connection open without forwarding a terminal event.
      request.timer = setTimeout(
        () => fail(new AssistantRequestError('assistant_timeout')),
        310_000
      )

      try {
        const headers = await getFreshAuthHeaders()
        if (!isCurrent()) return true
        const source = new SSE('/api/assistant/chat', {
          start: false,
          autoReconnect: false,
          withCredentials: true,
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          payload: JSON.stringify({
            messages: selectHistory(conversation),
            conversation_id: conversationIdRef.current,
            turn_id: turnId,
          }),
        })
        request.source = source

        const onEvent = (event: Event & { data?: unknown }) => {
          if (!isCurrent()) return
          try {
            const parsed = parseAssistantEvent(event.type, event.data)
            const data = parsed.data
            switch (parsed.type) {
              case 'sources':
                request.references = parsed.data.sources
                updateItems((previous) =>
                  previous.map((item) => {
                    if (item.id !== assistantId || item.kind !== 'assistant') {
                      return item
                    }
                    return { ...item, sources: request.references }
                  })
                )
                break
              case 'meta':
                setQuota({
                  remaining: parsed.data.remaining,
                  limit: parsed.data.limit,
                  resetAt: parsed.data.reset_at,
                })
                break
              case 'delta': {
                const text = parsed.data.message_key
                  ? i18next.t(parsed.data.message_key)
                  : (parsed.data.text ?? '')
                const current = itemsRef.current.find(
                  (item) => item.id === assistantId
                )
                const previousText =
                  current?.kind === 'assistant' && !parsed.data.message_key
                    ? current.content
                    : ''
                if (previousText.length + text.length > 65536) {
                  fail(new AssistantRequestError('invalid_response'))
                  return
                }
                const keep = current?.kind === 'assistant' ? current : undefined
                const support = parsed.data.support
                  ? {
                      ticketId: parsed.data.support.ticket_id,
                      cooldownUntil: parsed.data.support.cooldown_until,
                    }
                  : keep?.support
                const next: ChatItem = {
                  id: assistantId,
                  kind: 'assistant',
                  content: sanitizeAssistantText(previousText + text),
                  sources: request.references,
                  ...(keep?.feedback ? { feedback: keep.feedback } : {}),
                  ...(support ? { support } : {}),
                }
                updateItems((previous) =>
                  current
                    ? previous.map((item) =>
                        item.id === assistantId ? next : item
                      )
                    : [...previous, next]
                )
                break
              }
              case 'tool': {
                const tool = parsed.data
                const id = `${turnId}:tool:${tool.name}`
                const next: ChatItem = {
                  id,
                  kind: 'tool',
                  name: tool.name,
                  status: tool.status,
                }
                updateItems((previous) =>
                  previous.some((item) => item.id === id)
                    ? previous.map((item) => (item.id === id ? next : item))
                    : [...previous, next]
                )
                break
              }
              case 'confirmation': {
                const proposal = parsed.data
                updateItems((previous) => [
                  ...previous,
                  {
                    id: `${turnId}:confirmation`,
                    kind: 'confirmation',
                    actionId: proposal.action_id,
                    nonce: proposal.nonce,
                    summary: proposal.summary,
                    expiresAt: proposal.expires_at,
                  },
                ])
                finish()
                break
              }
              case 'assistant_error':
                fail(parseAssistantError(data))
                break
              case 'done':
                finish()
                break
            }
          } catch {
            fail(new AssistantRequestError('invalid_response'))
          }
        }

        for (const event of [
          'meta',
          'delta',
          'tool',
          'confirmation',
          'done',
          'assistant_error',
          'sources',
        ]) {
          source.addEventListener(event, onEvent)
        }
        source.addEventListener(
          'error',
          (event: Event & { data?: unknown; responseCode?: number }) => {
            if (!isCurrent()) return
            let payload: unknown
            try {
              if (
                typeof event.data === 'string' &&
                event.data.length < 262144
              ) {
                payload = JSON.parse(event.data)
              }
            } catch {
              // Never display untrusted network/proxy error bodies.
            }
            fail(parseAssistantError(payload, event.responseCode))
          }
        )
        source.addEventListener(
          'readystatechange',
          (event: Event & { readyState?: number }) => {
            if (event.readyState === 2 && isCurrent()) {
              fail(new AssistantRequestError('invalid_response'))
            }
          }
        )
        source.stream()
      } catch {
        if (isCurrent()) {
          const code = useAuthStore.getState().auth.user
            ? 'model_unavailable'
            : 'login_required'
          fail(new AssistantRequestError(code))
        }
      }
      return true
    },
    [closeRequest, updateItems]
  )

  const turnContext = useCallback((assistantId: string) => {
    const turnId = assistantId.endsWith(':assistant')
      ? assistantId.slice(0, -':assistant'.length)
      : assistantId
    const items = itemsRef.current
    const questionItem = items.find(
      (item) => item.kind === 'user' && item.id === `${turnId}:user`
    )
    const answerItem = items.find(
      (item) => item.kind === 'assistant' && item.id === assistantId
    )
    return {
      turnId,
      question: questionItem?.kind === 'user' ? questionItem.content : '',
      answer: answerItem?.kind === 'assistant' ? answerItem.content : '',
      sources:
        answerItem?.kind === 'assistant' ? answerItem.sources : undefined,
    }
  }, [])

  /** Optimistically select a verdict, then persist it. Returns false on failure. */
  const submitFeedback = useCallback(
    async (
      assistantId: string,
      verdict: AssistantFeedbackVerdict
    ): Promise<boolean> => {
      const target = itemsRef.current.find((item) => item.id === assistantId)
      if (target?.kind !== 'assistant') return false
      const previous = target.feedback
      const { turnId, question, answer } = turnContext(assistantId)
      updateItems((previousItems) =>
        previousItems.map((item) =>
          item.id === assistantId && item.kind === 'assistant'
            ? { ...item, feedback: verdict }
            : item
        )
      )
      try {
        await submitAssistantFeedback({ turnId, verdict, question, answer })
        return true
      } catch {
        updateItems((previousItems) =>
          previousItems.map((item) =>
            item.id === assistantId &&
            item.kind === 'assistant' &&
            item.feedback === verdict
              ? { ...item, feedback: previous }
              : item
          )
        )
        return false
      }
    },
    [turnContext, updateItems]
  )

  /** Open a human-support ticket and mark this answer as transferred. */
  const submitSupportTicket = useCallback(
    async (
      assistantId: string,
      formData: FormData
    ): Promise<AssistantSupportTicketResult> => {
      const result = await submitAssistantSupportTicket(formData)
      updateItems((previousItems) =>
        previousItems.map((item) =>
          item.id === assistantId && item.kind === 'assistant'
            ? {
                ...item,
                support: {
                  ticketId: result.ticketId,
                  cooldownUntil: result.cooldownUntil,
                },
              }
            : item
        )
      )
      return result
    },
    [updateItems]
  )

  return {
    items,
    isStreaming,
    streamingTurnId,
    quota,
    sendMessage,
    stop,
    clear,
    submitFeedback,
    submitSupportTicket,
  }
}
