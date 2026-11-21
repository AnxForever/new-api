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
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import {
  ArrowUp,
  ImagePlus,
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { useIsMobile } from '@/hooks/use-mobile'
import { statusQueryOptions } from '@/lib/status-query'
import { useAuthStore } from '@/stores/auth-store'

import { mySupportQueryKey } from '../api'
import { useAssistantChat } from '../hooks/use-assistant-chat'
import {
  AssistantImageError,
  MAX_ASSISTANT_IMAGES,
  type AssistantImageErrorCode,
} from '../lib/images'
import { useVisibleViewport } from '../lib/visible-viewport'
import type { AssistantFeedbackVerdict, ChatItem } from '../types'
import { AssistantConfirmationCard } from './assistant-confirmation-card'
import { AssistantFeedback } from './assistant-feedback'
import { MySupportTickets } from './my-support-tickets'

/** Starter questions; asking one fills the composer so it can be edited. */
const ASSISTANT_SUGGESTIONS = [
  'How do I create an API key?',
  'Why do I keep getting 429?',
  'How long does a top-up take?',
  'How do I use a custom voice?',
]
/** Only offered when the handoff tool is actually available. */
const ASSISTANT_SUPPORT_SUGGESTION = 'Report a problem to the site owner'

/** Localized explanations for rejected screenshots. */
const IMAGE_ERROR_KEYS: Record<AssistantImageErrorCode, string> = {
  unsupported_type: 'Only PNG, JPEG or WebP images are supported.',
  too_large: 'Each screenshot must be under 2 MB.',
  too_many: 'You can attach up to 2 screenshots.',
  read_failed: 'This image could not be read. Try another screenshot.',
}

/**
 * A phone screenshot of a settings page or an error popup answers in one tap
 * what takes several typed sentences to describe — and most users here don't
 * know what to call the field they're looking at. The hint disappears once
 * they attach one.
 */
const SCREENSHOT_HINT = 'Stuck on a page or an error? Send me a screenshot.'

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
  onViewSupport: (ticketId: string) => void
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
    if (item.name === 'request_human_support') {
      label = t('Transferring to support')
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
  if (
    !item.content &&
    !(item.kind === 'assistant' && item.support) &&
    !(item.kind === 'user' && (item.images?.length || item.imageCount))
  ) {
    return null
  }
  return (
    <Message from={item.kind}>
      <MessageContent
        variant={item.kind === 'user' ? 'contained' : 'flat'}
        className='min-w-0 py-2 break-words'
      >
        {item.kind === 'assistant' ? (
          <>
            <Response final>{item.content}</Response>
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
                onViewSupport={props.onViewSupport}
              />
            )}
          </>
        ) : (
          <>
            {item.images && item.images.length > 0 && (
              <div className='mb-2 flex flex-wrap gap-2'>
                {item.images.map((image) => (
                  <img
                    key={image.id}
                    src={image.dataUrl}
                    alt={t('Screenshot')}
                    className='border-border h-20 w-20 rounded-lg border object-cover'
                  />
                ))}
              </div>
            )}
            {item.imageCount && !item.images?.length ? (
              <p className='text-muted-foreground text-xs'>
                {t('{{count}} screenshot(s) sent', { count: item.imageCount })}
              </p>
            ) : null}
            {item.content && (
              <p className='whitespace-pre-wrap'>{item.content}</p>
            )}
          </>
        )}
      </MessageContent>
    </Message>
  )
}

export default function AssistantPanel(props: {
  onClose: () => void
  writeEnabled: boolean
  /** Where to open until the user moves the window themselves. */
  defaultPosition?: { x: number; y: number }
}) {
  const onClose = props.onClose
  const { t } = useTranslation()
  const user = useAuthStore((state) => state.auth.user)
  const sessionId = useAuthStore((state) => state.auth.session?.sid)
  const queryClient = useQueryClient()
  const mobile = useIsMobile()
  const chat = useAssistantChat()
  const visualViewport = useVisibleViewport()
  const { data: status } = useQuery(statusQueryOptions)
  const supportEnabled = status?.assistant_support_enabled === true
  const [input, setInput] = useState('')
  const [view, setView] = useState<'chat' | 'tickets'>('chat')
  const [selectedTicketId, setSelectedTicketId] = useState<string | null>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [imageError, setImageError] = useState<AssistantImageErrorCode | null>(
    null
  )

  useEffect(() => {
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault()
        onClose()
      }
    }
    document.addEventListener('keydown', onEscape)
    // On a phone, focusing here pops the keyboard the moment the sheet opens
    // and covers half of what the user came to read. Desktop keeps the caret.
    if (!window.matchMedia('(max-width: 767px)').matches) {
      inputRef.current?.focus()
    }
    return () => document.removeEventListener('keydown', onEscape)
  }, [onClose])
  useEffect(() => {
    contentRef.current?.scrollIntoView?.({ block: 'end' })
    // The visible box changes when the phone keyboard opens; scrolling again
    // keeps the newest answer above the composer instead of behind the keys.
  }, [chat.items, chat.isStreaming, visualViewport?.height])

  const submit = async () => {
    if (
      !user ||
      (!input.trim() && chat.attachments.length === 0) ||
      chat.isStreaming
    ) {
      return
    }
    const draft = input
    setInput('')
    setImageError(null)
    if (!(await chat.sendMessage(draft))) {
      setInput((current) => current || draft)
    }
  }

  const attachImages = async (files: FileList | null) => {
    if (!files?.length) return
    setImageError(null)
    try {
      const blocked = await chat.addImages(Array.from(files))
      if (blocked) setImageError(blocked)
    } catch (error) {
      setImageError(
        error instanceof AssistantImageError ? error.code : 'read_failed'
      )
    }
  }

  // Starter questions only fill the composer: the user can adjust the wording
  // before anything is sent.
  const askSuggestion = (question: string) => {
    setInput(t(question))
    inputRef.current?.focus()
  }

  const openSupportTicket = (ticketId: string) => {
    setSelectedTicketId(ticketId)
    setView('tickets')
  }

  const submitSupportTicket = async (
    assistantId: string,
    formData: FormData
  ) => {
    const result = await chat.submitSupportTicket(assistantId, formData)
    if (result && user?.id && sessionId) {
      void queryClient.invalidateQueries({
        queryKey: mySupportQueryKey(user.id, sessionId),
      })
    }
    return result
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
        {chat.restoredIncomplete && chat.items.length > 0 && (
          <p
            role='status'
            className='bg-muted/40 text-muted-foreground rounded-md border p-2.5 text-xs'
          >
            {t(
              'The previous answer may be incomplete because the chat was closed.'
            )}
          </p>
        )}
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
                {(supportEnabled
                  ? [...ASSISTANT_SUGGESTIONS, ASSISTANT_SUPPORT_SUGGESTION]
                  : ASSISTANT_SUGGESTIONS
                ).map((question) => (
                  <button
                    key={question}
                    type='button'
                    onClick={() => askSuggestion(question)}
                    className='border-border bg-card text-foreground hover:bg-accent hover:text-accent-foreground rounded-full border px-3 py-1.5 text-left text-xs transition-colors max-sm:min-h-11 max-sm:px-4 max-sm:text-sm'
                  >
                    {t(question)}
                  </button>
                ))}
              </div>
            </div>
            <button
              type='button'
              onClick={() => fileInputRef.current?.click()}
              className='text-muted-foreground hover:text-foreground mx-auto flex items-center justify-center gap-1.5 text-center text-xs transition-colors max-sm:min-h-11 max-sm:text-sm'
            >
              <ImagePlus className='size-3.5 shrink-0' aria-hidden='true' />
              {t(SCREENSHOT_HINT)}
            </button>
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
              onSubmitSupport={submitSupportTicket}
              onViewSupport={openSupportTicket}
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

  const panelContent = user ? (
    <Tabs
      value={view}
      onValueChange={(value) => {
        if (value === 'chat' || value === 'tickets') setView(value)
      }}
      className='min-w-0'
    >
      <TabsList
        aria-label={t('Customer support views')}
        className='w-full max-sm:h-auto!'
      >
        <TabsTrigger value='chat' className='flex-1 max-sm:min-h-11'>
          {t('Chat')}
        </TabsTrigger>
        <TabsTrigger value='tickets' className='flex-1 max-sm:min-h-11'>
          {t('My support requests')}
        </TabsTrigger>
      </TabsList>
      <TabsContent value='chat'>{content}</TabsContent>
      <TabsContent value='tickets'>
        <MySupportTickets initialTicketId={selectedTicketId} />
      </TabsContent>
    </Tabs>
  ) : (
    content
  )

  const footer = user && view === 'chat' && (
    <div className='space-y-2'>
      {chat.attachments.length > 0 && (
        <div className='flex flex-wrap gap-2'>
          {chat.attachments.map((image) => (
            <div key={image.id} className='relative'>
              <img
                src={image.dataUrl}
                alt={t('Screenshot')}
                className='border-border h-14 w-14 rounded-lg border object-cover'
              />
              <button
                type='button'
                aria-label={t('Remove screenshot')}
                onClick={() => chat.removeImage(image.id)}
                className='bg-background/90 border-border text-muted-foreground hover:text-foreground absolute -top-1.5 -right-1.5 rounded-full border p-0.5 shadow-sm'
              >
                <X className='size-3' aria-hidden='true' />
              </button>
            </div>
          ))}
        </div>
      )}
      {imageError && (
        <p role='alert' className='text-destructive text-xs'>
          {t(IMAGE_ERROR_KEYS[imageError])}
        </p>
      )}
      <form
        className='flex items-end gap-2'
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <input
          ref={fileInputRef}
          type='file'
          accept='image/png,image/jpeg,image/webp'
          multiple
          className='hidden'
          onChange={(event) => {
            void attachImages(event.target.files)
            event.target.value = ''
          }}
        />
        <Button
          type='button'
          size='icon'
          variant='outline'
          className='bg-card/60 border-border/50 mb-1.5 size-9 shrink-0 rounded-full shadow-[inset_0_1px_0_rgba(255,255,255,0.6)] backdrop-blur-xl max-sm:size-11'
          aria-label={t('Attach screenshot')}
          title={t('Attach screenshot')}
          onClick={() => fileInputRef.current?.click()}
          disabled={
            chat.attachments.length >= MAX_ASSISTANT_IMAGES || chat.isStreaming
          }
        >
          <ImagePlus className='size-4 max-sm:size-5' aria-hidden='true' />
        </Button>
        {/*
          Liquid-glass composer: a translucent frosted pill with a bright top
          edge and a soft specular sweep, so it reads as a sheet of glass
          rather than a bordered input. Focus warms the rim instead of drawing
          a hard ring.
        */}
        <div className='relative flex-1 overflow-hidden rounded-[20px] bg-gradient-to-br from-white/95 via-sky-50/70 to-white/40 shadow-[inset_0_1px_0_rgba(255,255,255,1),inset_0_-1px_0_rgba(226,232,240,0.9),0_1px_2px_rgba(15,23,42,0.04),0_10px_26px_-16px_rgba(15,23,42,0.25)] backdrop-blur-xl transition-all duration-300 before:pointer-events-none before:absolute before:inset-0 before:bg-[radial-gradient(120%_80%_at_20%_0%,rgba(255,255,255,0.9),rgba(255,255,255,0)_55%)] focus-within:shadow-[0_0_0_1px_rgba(56,189,248,0.55),inset_0_1px_0_rgba(255,255,255,1),inset_0_-1px_0_rgba(186,230,253,0.7),0_12px_30px_-14px_rgba(14,165,233,0.55)] dark:from-white/[0.12] dark:via-sky-400/[0.06] dark:to-white/[0.02] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.14),0_1px_2px_rgba(0,0,0,0.3),0_10px_26px_-16px_rgba(0,0,0,0.7)] dark:before:bg-[radial-gradient(120%_80%_at_20%_0%,rgba(255,255,255,0.12),rgba(255,255,255,0)_55%)] dark:focus-within:shadow-[0_0_0_1px_rgba(125,211,252,0.5),inset_0_1px_0_rgba(255,255,255,0.18),0_12px_30px_-14px_rgba(14,165,233,0.45)]'>
          <Textarea
            ref={inputRef}
            value={input}
            onChange={(event) => setInput(event.target.value)}
            rows={2}
            maxLength={8000}
            aria-label={t('Ask the assistant')}
            placeholder={t('Ask the assistant')}
            // On a phone the return key reads "Send", which matches what
            // pressing it does here.
            enterKeyHint='send'
            inputMode='text'
            autoComplete='off'
            className='relative max-h-32 min-h-[64px] resize-none rounded-[20px] border-0 bg-transparent px-4 py-3 shadow-none focus-visible:border-transparent focus-visible:ring-0 dark:bg-transparent'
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
        </div>
        {chat.isStreaming ? (
          <Button
            type='button'
            size='icon'
            variant='outline'
            className='bg-card/60 border-border/50 mb-1.5 size-9 shrink-0 rounded-full shadow-[inset_0_1px_0_rgba(255,255,255,0.6)] backdrop-blur-xl max-sm:size-11'
            aria-label={t('Stop response')}
            onClick={chat.stop}
          >
            <Square className='size-4 max-sm:size-5' aria-hidden='true' />
          </Button>
        ) : (
          <Button
            type='submit'
            size='icon'
            className='mb-1.5 size-9 shrink-0 rounded-full border-0 bg-gradient-to-b from-sky-400 to-sky-500 text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.45),0_6px_16px_-8px_rgba(14,165,233,0.9)] transition-all duration-200 hover:from-sky-400 hover:to-sky-600 hover:shadow-[inset_0_1px_0_rgba(255,255,255,0.55),0_8px_20px_-8px_rgba(14,165,233,1)] disabled:from-slate-300 disabled:to-slate-300 disabled:text-white disabled:shadow-none dark:disabled:from-slate-600 dark:disabled:to-slate-600 max-sm:size-11'
            aria-label={t('Send message')}
            disabled={!input.trim() && chat.attachments.length === 0}
          >
            <ArrowUp className='size-4 max-sm:size-5' aria-hidden='true' />
          </Button>
        )}
      </form>
    </div>
  )

  if (mobile) {
    // A phone keyboard is a visual-viewport change: `100dvh` keeps the sheet
    // at full height and the composer ends up underneath the keys. Sizing the
    // sheet to the visible box (and following its offset while the page is
    // pushed up) keeps the input where the user is typing.
    return (
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) props.onClose()
        }}
        showCloseButton={false}
        contentHeight='100%'
        contentStyle={
          visualViewport
            ? {
                height: `${Math.round(visualViewport.height)}px`,
                top: `${Math.round(visualViewport.top)}px`,
              }
            : undefined
        }
        // The theme presets round and ring every dialog; a full-screen sheet
        // on a phone should sit flush against the screen edges instead.
        contentClassName='bg-background inset-0 z-[75] h-dvh max-h-dvh max-w-none translate-x-0 translate-y-0 rounded-none! border-0! shadow-none! ring-0! pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,env(safe-area-inset-bottom))] sm:max-w-none'
        headerClassName='pb-3'
        bodyWrapperClassName='flex-1'
        bodyClassName='space-y-4'
        footerClassName='mx-0 mb-0 block rounded-none border-t-0 bg-transparent p-0 pt-3 sm:mx-0 sm:mb-0 sm:block sm:border-t-0 sm:p-0 sm:pt-3'
        footer={footer}
        title={
          <span className='flex items-center justify-between gap-2'>
            <span>{t('AI Assistant')}</span>
            <span className='flex items-center gap-1'>
              {chat.items.length > 0 && (
                <Button
                  variant='ghost'
                  size='icon'
                  className='max-sm:size-11'
                  aria-label={t('Clear conversation')}
                  onClick={chat.clear}
                >
                  <RotateCcw aria-hidden='true' />
                </Button>
              )}
              <Button
                variant='ghost'
                size='icon'
                className='max-sm:size-11'
                aria-label={t('Close panel')}
                onClick={props.onClose}
              >
                <X aria-hidden='true' />
              </Button>
            </span>
          </span>
        }
      >
        {panelContent}
      </Dialog>
    )
  }

  return createPortal(
    <FloatingWindow
      title={t('AI Assistant')}
      badge={
        <span className='flex items-center gap-1.5 text-[11px] font-normal text-emerald-600 dark:text-emerald-400'>
          <span
            className='size-1.5 rounded-full bg-current'
            aria-hidden='true'
          />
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
      defaultPosition={
        props.defaultPosition ?? {
          x: window.innerWidth - 404,
          y: Math.max(16, window.innerHeight - 650),
        }
      }
      storageKey='assistant-window'
      expandRequest={1}
      className='z-[75]'
      onClose={props.onClose}
      footer={footer}
    >
      {panelContent}
    </FloatingWindow>,
    document.body
  )
}
