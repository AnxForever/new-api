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
import {
  clearConversation,
  loadConversation,
  saveConversation,
} from '../lib/conversation-cache'
import { sanitizeAssistantText, selectHistory } from '../lib/history'
import {
  MAX_ASSISTANT_IMAGES,
  prepareAssistantImage,
  type AssistantImageErrorCode,
} from '../lib/images'
import type {
  AssistantFeedbackVerdict,
  AssistantImageAttachment,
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

/**
 * Conversation state for the floating panel. The conversation is restored from
 * a per-account cache so closing the panel, refreshing or reopening the browser
 * does not discard the answer the user was reading.
 */
export function useAssistantChat() {
  // Read the cache once, before the first render, so restored messages appear
  // immediately instead of flashing the empty state.
  const [initial] = useState(() =>
    loadConversation(useAuthStore.getState().auth.user?.id ?? null)
  )
  const [items, setItems] = useState<ChatItem[]>(initial?.items ?? [])
  const [quota, setQuota] = useState<AssistantQuota | null>(null)
  const [isStreaming, setIsStreaming] = useState(false)
  // Only the answer that is actively streaming is blocked from rating.
  const [streamingTurnId, setStreamingTurnId] = useState<string | null>(null)
  // True when the restored answer did not reach a successful terminal event.
  const [restoredIncomplete, setRestoredIncomplete] = useState(
    Boolean(initial?.pendingTurnId)
  )
  const itemsRef = useRef<ChatItem[]>(initial?.items ?? [])
  const requestRef = useRef<ActiveRequest | null>(null)
  const generationRef = useRef(0)
  // Feedback and support calls outlive individual streaming turns, but must
  // never update a cleared, switched, or unmounted conversation.
  const lifecycleRef = useRef(0)
  const actionControllersRef = useRef(new Set<AbortController>())
  // Groups every turn of one panel session for the operator's nightly review.
  // A new conversation starts when the user clears the chat or switches account.
  const conversationIdRef = useRef(
    initial?.conversationId ?? crypto.randomUUID()
  )
  // The account that owns the messages in `itemsRef`; storage is keyed by it.
  const ownerIdRef = useRef<number | null>(
    useAuthStore.getState().auth.user?.id ?? null
  )
  // Unlike the active stream state, this survives an interrupted request and
  // repeated panel remounts until a successful answer or an explicit reset.
  const pendingTurnIdRef = useRef<string | null>(initial?.pendingTurnId ?? null)
  const lastPersistRef = useRef(0)
  // Screenshots waiting to be sent with the next question. They live in
  // memory only; the conversation cache stores a count instead of data URLs.
  const attachmentsRef = useRef<AssistantImageAttachment[]>([])
  const [attachments, setAttachments] = useState<AssistantImageAttachment[]>(
    []
  )

  const replaceAttachments = useCallback(
    (next: AssistantImageAttachment[]) => {
      attachmentsRef.current = next
      setAttachments(next)
    },
    []
  )

  const persistNow = useCallback(() => {
    const ownerId = ownerIdRef.current
    if (!ownerId) return
    saveConversation(
      ownerId,
      conversationIdRef.current,
      itemsRef.current,
      pendingTurnIdRef.current
    )
  }, [])

  const updateItems = useCallback(
    (update: (previous: ChatItem[]) => ChatItem[]) => {
      const next = update(itemsRef.current)
      itemsRef.current = next
      setItems(next)
      // Streaming deltas arrive many times a second. Throttle the write so a
      // long answer still survives a close without writing on every token.
      const now = Date.now()
      if (now - lastPersistRef.current >= 750) {
        lastPersistRef.current = now
        persistNow()
      }
    },
    [persistNow]
  )

  const closeRequest = useCallback(() => {
    generationRef.current += 1
    const request = requestRef.current
    // close() can synchronously emit abort/CLOSED, so invalidate it first.
    requestRef.current = null
    if (request?.timer) clearTimeout(request.timer)
    request?.source?.close()
  }, [])

  const invalidatePendingActions = useCallback(() => {
    lifecycleRef.current += 1
    for (const controller of actionControllersRef.current) controller.abort()
    actionControllersRef.current.clear()
  }, [])

  // A closed tab or a hidden page must flush immediately; the throttled write
  // may still be up to 750ms behind.
  useEffect(() => {
    const flush = () => persistNow()
    const flushWhenHidden = () => {
      if (document.visibilityState === 'hidden') flush()
    }
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', flushWhenHidden)
    return () => {
      window.removeEventListener('pagehide', flush)
      document.removeEventListener('visibilitychange', flushWhenHidden)
      flush()
    }
  }, [persistNow])

  const stop = useCallback(() => {
    closeRequest()
    pendingTurnIdRef.current = null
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
    persistNow()
  }, [closeRequest, persistNow, updateItems])

  const clear = useCallback(() => {
    invalidatePendingActions()
    stop()
    clearConversation(ownerIdRef.current)
    conversationIdRef.current = crypto.randomUUID()
    replaceAttachments([])
    updateItems(() => [])
    setQuota(null)
    setRestoredIncomplete(false)
  }, [invalidatePendingActions, replaceAttachments, stop, updateItems])

  const adoptUser = useCallback(
    (userId: number | null) => {
      const stored = userId ? loadConversation(userId) : null
      itemsRef.current = stored?.items ?? []
      conversationIdRef.current = stored?.conversationId ?? crypto.randomUUID()
      ownerIdRef.current = userId
      pendingTurnIdRef.current = stored?.pendingTurnId ?? null
      replaceAttachments([])
      setItems(itemsRef.current)
      setStreamingTurnId(null)
      setIsStreaming(false)
      setRestoredIncomplete(Boolean(stored?.pendingTurnId))
    },
    [replaceAttachments]
  )

  useEffect(() => {
    const unsubscribe = useAuthStore.subscribe((state, previous) => {
      if (
        state.auth.user?.id === previous.auth.user?.id &&
        state.auth.session?.sid === previous.auth.session?.sid
      ) {
        return
      }
      // Save the outgoing account's chat under its own key before switching.
      if (ownerIdRef.current) {
        saveConversation(
          ownerIdRef.current,
          conversationIdRef.current,
          itemsRef.current,
          pendingTurnIdRef.current
        )
      }
      invalidatePendingActions()
      closeRequest()
      setQuota(null)
      adoptUser(state.auth.user?.id ?? null)
    })
    return () => {
      unsubscribe()
      invalidatePendingActions()
      closeRequest()
    }
  }, [adoptUser, closeRequest, invalidatePendingActions])

  const addImages = useCallback(
    async (files: File[]): Promise<AssistantImageErrorCode | null> => {
      const room = MAX_ASSISTANT_IMAGES - attachmentsRef.current.length
      if (room <= 0) return 'too_many'
      const prepared: AssistantImageAttachment[] = []
      for (const file of files.slice(0, room)) {
        prepared.push(await prepareAssistantImage(file))
      }
      replaceAttachments([...attachmentsRef.current, ...prepared])
      return files.length > room ? 'too_many' : null
    },
    [replaceAttachments]
  )

  const removeImage = useCallback(
    (id: string) => {
      replaceAttachments(
        attachmentsRef.current.filter((image) => image.id !== id)
      )
    },
    [replaceAttachments]
  )

  const sendMessage = useCallback(
    async (input: string): Promise<boolean> => {
      const images = attachmentsRef.current
      const content = sanitizeAssistantText(input.trim())
      if (
        (!content && images.length === 0) ||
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
        {
          id: `${turnId}:user`,
          kind: 'user',
          content,
          ...(images.length ? { images } : {}),
        },
      ]
      updateItems(() => conversation)
      replaceAttachments([])
      pendingTurnIdRef.current = turnId
      setIsStreaming(true)
      setStreamingTurnId(turnId)
      setRestoredIncomplete(false)
      persistNow()

      const isCurrent = () =>
        requestRef.current === request &&
        generationRef.current === request.generation

      const finish = (outcome: 'complete' | 'interrupted') => {
        if (!isCurrent()) return
        closeRequest()
        if (outcome === 'complete') pendingTurnIdRef.current = null
        setIsStreaming(false)
        setStreamingTurnId(null)
        persistNow()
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
        finish('interrupted')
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
                finish('complete')
                break
              }
              case 'assistant_error':
                fail(parseAssistantError(data))
                break
              case 'done':
                finish('complete')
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
    [closeRequest, persistNow, replaceAttachments, updateItems]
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
      const lifecycle = lifecycleRef.current
      const controller = new AbortController()
      actionControllersRef.current.add(controller)
      updateItems((previousItems) =>
        previousItems.map((item) =>
          item.id === assistantId && item.kind === 'assistant'
            ? { ...item, feedback: verdict }
            : item
        )
      )
      try {
        await submitAssistantFeedback(
          { turnId, verdict, question, answer },
          controller.signal
        )
        return lifecycleRef.current === lifecycle
      } catch {
        if (lifecycleRef.current !== lifecycle) return false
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
      } finally {
        actionControllersRef.current.delete(controller)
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
      const lifecycle = lifecycleRef.current
      const controller = new AbortController()
      actionControllersRef.current.add(controller)
      try {
        const result = await submitAssistantSupportTicket(
          formData,
          controller.signal
        )
        // A ticket may have reached the server before cancellation. Preserve
        // its result, but let only the owning live conversation update its UI.
        if (lifecycleRef.current !== lifecycle) return result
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
      } finally {
        actionControllersRef.current.delete(controller)
      }
    },
    [updateItems]
  )

  return {
    items,
    isStreaming,
    streamingTurnId,
    quota,
    restoredIncomplete,
    sendMessage,
    stop,
    clear,
    submitFeedback,
    submitSupportTicket,
    attachments,
    addImages,
    removeImage,
  }
}
