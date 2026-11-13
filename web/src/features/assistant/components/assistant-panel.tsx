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
import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import {
  ArrowUp,
  KeyRound,
  LockKeyhole,
  MessageCircle,
  RotateCcw,
  Square,
  X,
} from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'

import { Message, MessageContent } from '@/components/ai-elements/message'
import { Response } from '@/components/ai-elements/response'
import { Dialog } from '@/components/dialog'
import { EmptyState } from '@/components/empty-state'
import { FloatingWindow } from '@/components/floating-window'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { useIsMobile } from '@/hooks/use-mobile'
import { statusQueryOptions } from '@/lib/status-query'
import { useAuthStore } from '@/stores/auth-store'

import { useAssistantChat } from '../hooks/use-assistant-chat'
import type { AssistantFeedbackVerdict, ChatItem } from '../types'
import { AssistantConfirmationCard } from './assistant-confirmation-card'
import { AssistantFeedback } from './assistant-feedback'
import { AssistantSources } from './assistant-sources'

/** Starter questions; asking one fills the composer so it can be edited. */
const ASSISTANT_SUGGESTIONS = [
  'How do I create an API key?',
  'Why do I keep getting 429?',
  'How long does a top-up take?',
  'How do I use a custom voice?',
]

function turnIdOf(itemId: string): string {
  return itemId.endsWith(':assistant')
    ? itemId.slice(0, -':assistant'.length)
    : ''
}

function findTurnQuestion(items: ChatItem[], turnId: string): string {
  if (!turnId) return ''
  const question = items.find(
    (item) => item.kind === 'user' && item.id === `${turnId}:user`
  )
  return question?.kind === 'user' ? question.content : ''
}

function AssistantChatItem(props: {
  item: ChatItem
  writeEnabled: boolean
  supportEnabled: boolean
  streaming: boolean
  question: string
  onFeedback: (
    assistantId: string,
    verdict: AssistantFeedbackVerdict
  ) => Promise<boolean>
  onSubmitSupport: (assistantId: string, formData: FormData) => Promise<unknown>
}) {
  const { t } = useTranslation()
  const item = props.item
  if (item.kind === 'confirmation') {
    return (
      <AssistantConfirmationCard
        item={item}
        writeEnabled={props.writeEnabled}
      />
    )
  }
  if (item.kind === 'error') {
    return (
      <p
        role='alert'
        className='text-destructive bg-destructive/5 rounded-md p-3 text-sm'
      >
        {t(item.messageKey)}
      </p>
    )
  }
  if (item.kind === 'tool') {
    let label = t('Checking account information')
    if (item.name === 'get_model_price') label = t('Checking model pricing')
    if (item.name === 'generate_api_call_example') {
      label = t('Preparing an API example')
    }
    if (item.name === 'propose_create_api_key') {
      label = t('Preparing a key confirmation')
    }
    let status = t('Running')
    if (item.status === 'completed') status = t('Completed')
    if (item.status === 'failed') status = t('Failed')
    return (
      <p
        className='text-muted-foreground flex items-center gap-2 text-xs'
        role='status'
      >
        <KeyRound className='size-3.5 shrink-0' aria-hidden='true' />
        {label} · {status}
      </p>
    )
  }
  if (!item.content && !(item.kind === 'assistant' && item.support)) return null
  return (
    <Message from={item.kind}>
      <MessageContent
        variant={item.kind === 'user' ? 'contained' : 'flat'}
        className='min-w-0 py-2 break-words'
      >
        {item.kind === 'assistant' ? (
          <>
            <Response final>{item.content}</Response>
            <AssistantSources sources={item.sources} />
            {props.supportEnabled && !props.streaming && (
              <AssistantFeedback
                assistantId={item.id}
                question={props.question}
                answer={item.content}
                sources={item.sources}
                feedback={item.feedback}
                support={item.support}
                onFeedback={props.onFeedback}
                onSubmitSupport={props.onSubmitSupport}
              />
            )}
          </>
        ) : (
          <p className='whitespace-pre-wrap'>{item.content}</p>
        )}
      </MessageContent>
    </Message>
  )
}

export default function AssistantPanel(props: {
  onClose: () => void
  writeEnabled: boolean
}) {
  const onClose = props.onClose
  const { t } = useTranslation()
  const user = useAuthStore((state) => state.auth.user)
  const mobile = useIsMobile()
  const chat = useAssistantChat()
  const { data: status } = useQuery(statusQueryOptions)
  const supportEnabled = status?.assistant_support_enabled === true
  const [input, setInput] = useState('')
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault()
        onClose()
      }
    }
    document.addEventListener('keydown', onEscape)
    inputRef.current?.focus()
    return () => document.removeEventListener('keydown', onEscape)
  }, [onClose])
  useEffect(() => {
    contentRef.current?.scrollIntoView?.({ block: 'end' })
  }, [chat.items, chat.isStreaming])

  const submit = async () => {
    if (!user || !input.trim() || chat.isStreaming) return
    const draft = input
    setInput('')
    if (!(await chat.sendMessage(draft))) {
      setInput((current) => current || draft)
    }
  }

  // Starter questions only fill the composer: the user can adjust the wording
  // before anything is sent.
  const askSuggestion = (question: string) => {
    setInput(t(question))
    inputRef.current?.focus()
  }

  let content: ReactNode
  if (!user) {
    content = (
      <EmptyState
        icon={LockKeyhole}
        title={t('Sign in to chat')}
        description={t('Ask about pricing, API keys, or errors')}
        action={
          <Button
            nativeButton={false}
            render={
              <Link
                to='/sign-in'
                search={{
                  redirect: window.location.pathname + window.location.search,
                }}
                onClick={props.onClose}
              />
            }
          >
            {t('Sign in')}
          </Button>
        }
      />
    )
  } else {
    content = (
      <div className='space-y-4'>
        {chat.items.length === 0 && (
          <div className='space-y-4'>
            <EmptyState
              icon={MessageCircle}
              title={t('How can I help?')}
              description={t('Ask about pricing, API keys, or errors')}
              className='min-h-[150px]'
            />
            <div className='space-y-2'>
              <p className='text-muted-foreground text-center text-xs'>
                {t('Try asking')}
              </p>
              <div className='flex flex-wrap justify-center gap-2'>
                {ASSISTANT_SUGGESTIONS.map((question) => (
                  <button
                    key={question}
                    type='button'
                    onClick={() => askSuggestion(question)}
                    className='border-border bg-card text-foreground hover:bg-accent hover:text-accent-foreground rounded-full border px-3 py-1.5 text-left text-xs transition-colors'
                  >
                    {t(question)}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}
        {chat.items.map((item) => {
          const turnId = turnIdOf(item.id)
          return (
            <AssistantChatItem
              key={item.id}
              item={item}
              writeEnabled={props.writeEnabled}
              supportEnabled={supportEnabled}
              streaming={!!turnId && chat.streamingTurnId === turnId}
              question={findTurnQuestion(chat.items, turnId)}
              onFeedback={chat.submitFeedback}
              onSubmitSupport={chat.submitSupportTicket}
            />
          )
        })}
        {chat.isStreaming && (
          <p className='text-muted-foreground text-sm' role='status'>
            {t('Thinking…')}
          </p>
        )}
        <div ref={contentRef} />
      </div>
    )
  }

  const footer = user && (
    <div className='space-y-2'>
      <form
        className='flex items-end gap-2'
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <Textarea
          ref={inputRef}
          value={input}
          onChange={(event) => setInput(event.target.value)}
          rows={2}
          maxLength={8000}
          aria-label={t('Ask the assistant')}
          placeholder={t('Ask the assistant')}
          className='max-h-32 min-h-[60px] flex-1 resize-none rounded-xl'
          onKeyDown={(event) => {
            if (
              event.key === 'Enter' &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault()
              void submit()
            }
          }}
        />
        {chat.isStreaming ? (
          <Button
            type='button'
            size='icon'
            variant='outline'
            className='mb-1 size-9 shrink-0 rounded-full'
            aria-label={t('Stop response')}
            onClick={chat.stop}
          >
            <Square className='size-4' aria-hidden='true' />
          </Button>
        ) : (
          <Button
            type='submit'
            size='icon'
            className='mb-1 size-9 shrink-0 rounded-full'
            aria-label={t('Send message')}
            disabled={!input.trim()}
          >
            <ArrowUp className='size-4' aria-hidden='true' />
          </Button>
        )}
      </form>
      <div className='text-muted-foreground flex items-center justify-between gap-3 text-[11px]'>
        <p className='min-w-0'>
          {t('Do not share API keys or passwords in chat.')}
        </p>
        <Link
          to='/keys'
          className='hover:text-foreground shrink-0 underline underline-offset-2'
          onClick={props.onClose}
        >
          {t('API keys')}
        </Link>
      </div>
    </div>
  )

  if (mobile) {
    return (
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) props.onClose()
        }}
        showCloseButton={false}
        contentHeight='100%'
        contentClassName='bg-background inset-0 z-[75] h-dvh max-h-dvh max-w-none translate-x-0 translate-y-0 rounded-none pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,env(safe-area-inset-bottom))] sm:max-w-none'
        headerClassName='border-b pb-3'
        bodyClassName='space-y-4'
        footerClassName='mx-0 mb-0 block rounded-none bg-transparent p-0 pt-3 sm:mx-0 sm:mb-0 sm:block sm:p-0 sm:pt-3'
        footer={footer}
        title={
          <span className='flex items-center justify-between gap-2'>
            <span>{t('AI Assistant')}</span>
            <span className='flex items-center gap-1'>
              {chat.items.length > 0 && (
                <Button
                  variant='ghost'
                  size='icon'
                  aria-label={t('Clear conversation')}
                  onClick={chat.clear}
                >
                  <RotateCcw aria-hidden='true' />
                </Button>
              )}
              <Button
                variant='ghost'
                size='icon'
                aria-label={t('Close panel')}
                onClick={props.onClose}
              >
                <X aria-hidden='true' />
              </Button>
            </span>
          </span>
        }
      >
        {content}
      </Dialog>
    )
  }

  return createPortal(
    <FloatingWindow
      title={t('AI Assistant')}
      badge={
        <span className='flex items-center gap-1.5 text-[11px] font-normal text-emerald-600 dark:text-emerald-400'>
          <span className='size-1.5 rounded-full bg-current' aria-hidden='true' />
          {t('Online')}
        </span>
      }
      headerActions={
        chat.items.length > 0 ? (
          <Button
            type='button'
            variant='ghost'
            size='icon-xs'
            aria-label={t('Clear conversation')}
            title={t('Clear conversation')}
            onClick={chat.clear}
          >
            <RotateCcw aria-hidden='true' />
          </Button>
        ) : undefined
      }
      defaultWidth={380}
      defaultHeight={560}
      minWidth={320}
      minHeight={360}
      defaultPosition={{
        x: window.innerWidth - 404,
        y: Math.max(16, window.innerHeight - 650),
      }}
      storageKey='assistant-window'
      expandRequest={1}
      className='z-[75]'
      onClose={props.onClose}
      footer={footer}
    >
      {content}
    </FloatingWindow>,
    document.body
  )
}
