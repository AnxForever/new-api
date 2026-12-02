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
import { zodResolver } from '@hookform/resolvers/zod'
import { useMutation } from '@tanstack/react-query'
import {
  LoaderCircle,
  MessageSquare,
  RotateCcw,
  Volume2,
  X,
} from 'lucide-react'
import { nanoid } from 'nanoid'
import { type ComponentProps, useEffect, useId, useRef, useState } from 'react'
import { useForm, useWatch } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { CopyButton } from '@/components/copy-button'
import {
  sideDrawerContentClassName,
  sideDrawerHeaderClassName,
} from '@/components/drawer-layout'
import {
  Conversation,
  ConversationContent,
  ConversationEmptyState,
  ConversationScrollButton,
} from '@/components/elevenlabs/conversation'
import { ConversationBar } from '@/components/elevenlabs/conversation-bar'
import { CreatorAudioPlayer } from '@/components/elevenlabs/creator-audio-player'
import { Message, MessageContent } from '@/components/elevenlabs/message'
import { Response } from '@/components/elevenlabs/response'
import { Button } from '@/components/ui/button'
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet'
import { ShimmeringText } from '@/components/ui/shimmering-text'
import { useVisibleViewport } from '@/features/assistant/lib/visible-viewport'
import { sendChatCompletion, synthesizeSpeech } from '@/features/playground/api'
import { toastSpeechError } from '@/features/playground/lib/speech-error-toast'
import type {
  ChatCompletionRequest,
  VoiceOption,
} from '@/features/playground/types'
import { useIsMobile } from '@/hooks/use-mobile'
import { markServerErrorHandled } from '@/lib/handle-server-error'
import {
  getServerErrorMessage,
  isServerErrorCancelled,
} from '@/lib/server-error-message'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'

import { AgentSettings } from './components/agent-settings'
import { useAgentOptions } from './hooks/use-agent-options'
import { agentMessageSchema, readAgentDraft, saveAgentDraft } from './lib/draft'

interface Turn {
  id: string
  role: 'user' | 'assistant'
  content: string
}

interface SpokenReply {
  turnId: string
  url: string
  voiceName: string
}

const previewResponseElements: ComponentProps<typeof Response>['components'] = {
  a: ({ children }) => children,
  img: () => null,
  pre: 'pre',
  code: 'code',
}

export function VoiceAgent() {
  const user = useAuthStore((state) => state.auth.user)
  return (
    <AgentWorkbench key={user?.id} userId={user?.id} ownGroup={user?.group} />
  )
}

function AgentWorkbench(props: { userId?: number; ownGroup?: string }) {
  const { t } = useTranslation()
  const mobile = useIsMobile()
  const viewport = useVisibleViewport()
  const [draft, setDraft] = useState(() => readAgentDraft(props.userId))
  const [turns, setTurns] = useState<Turn[]>([])
  const [pendingTurn, setPendingTurn] = useState<Turn | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [spokenReply, setSpokenReply] = useState<SpokenReply | null>(null)
  const feedbackId = useId()
  const request = useRef<AbortController | null>(null)
  const options = useAgentOptions(draft, props.userId, props.ownGroup)
  const form = useForm({
    resolver: zodResolver(agentMessageSchema),
    defaultValues: { message: '' },
  })
  const message = useWatch({ control: form.control, name: 'message' })
  const chat = useMutation({
    mutationFn: (args: {
      payload: ChatCompletionRequest
      signal: AbortSignal
    }) => sendChatCompletion(args.payload, args.signal),
    retry: false,
    meta: { errorToast: false },
  })
  const speech = useMutation({
    mutationFn: (args: {
      turn: Turn
      model: string
      group: string
      voice: VoiceOption
      provider?: string
      signal: AbortSignal
    }) =>
      synthesizeSpeech(
        args.model,
        args.turn.content,
        args.voice.voice_id,
        undefined,
        args.provider === 'minimax' || args.provider === 'capcut'
          ? args.voice.labels?.language
          : undefined,
        args.provider,
        args.group,
        undefined,
        undefined,
        args.signal
      ),
    retry: false,
    meta: { errorToast: false },
  })
  const running = pendingTurn !== null || speech.isPending

  useEffect(() => () => request.current?.abort(), [])

  const audioUrl = spokenReply?.url
  useEffect(() => {
    if (audioUrl) return () => URL.revokeObjectURL(audioUrl)
  }, [audioUrl])

  const send = form.handleSubmit(async ({ message }) => {
    if (!options.chatModel || request.current) return
    const controller = new AbortController()
    request.current = controller
    const originalDraft = form.getValues('message')
    const userTurn: Turn = { id: nanoid(), role: 'user', content: message }
    const fallback = t('Assistant could not respond. Please try again.')
    setPreviewError(null)
    setPendingTurn(userTurn)
    form.setValue('message', '')
    const systemPrompt = draft.prompt.trim()
    const payload: ChatCompletionRequest = {
      model: options.chatModel,
      group: options.chatGroup,
      stream: false,
      messages: [
        ...(systemPrompt
          ? [{ role: 'system' as const, content: systemPrompt }]
          : []),
        ...turns.map(({ role, content }) => ({ role, content })),
        { role: 'user', content: message },
      ],
    }

    let answered = false
    try {
      const response = await chat.mutateAsync({
        payload,
        signal: controller.signal,
      })
      if (controller.signal.aborted) return
      const content = response?.choices?.[0]?.message?.content
      if (typeof content !== 'string' || !content.trim()) {
        setPreviewError(fallback)
        return
      }
      setTurns((current) => [
        ...current,
        userTurn,
        { id: nanoid(), role: 'assistant', content },
      ])
      answered = true
    } catch (error) {
      if (!controller.signal.aborted && !isServerErrorCancelled(error)) {
        markServerErrorHandled(error)
        setPreviewError(getServerErrorMessage(error, fallback))
      }
    } finally {
      if (!answered) form.setValue('message', originalDraft)
      setPendingTurn(null)
      request.current = null
    }
  })

  async function generateAudio(turn: Turn) {
    const voice = options.voice
    if (!voice || !options.speechModel || request.current) return
    const controller = new AbortController()
    request.current = controller
    try {
      const blob = await speech.mutateAsync({
        turn,
        model: options.speechModel,
        group: options.speechGroup,
        voice,
        provider: options.speechProvider,
        signal: controller.signal,
      })
      if (controller.signal.aborted) return
      if (
        !(blob instanceof Blob) ||
        !blob.size ||
        (blob.type &&
          !blob.type.startsWith('audio/') &&
          blob.type !== 'application/octet-stream')
      ) {
        toast.error(t('Unable to play audio'))
        return
      }
      setSpokenReply({
        turnId: turn.id,
        url: URL.createObjectURL(blob),
        voiceName: voice.name,
      })
    } catch (error) {
      if (!controller.signal.aborted) {
        await toastSpeechError(error)
      }
    } finally {
      request.current = null
    }
  }

  function save() {
    if (!props.userId) return
    try {
      saveAgentDraft(props.userId, {
        ...draft,
        chatGroup: options.chatGroup,
        chatModel: options.chatModel,
        speechGroup: options.speechGroup,
        speechModel: options.speechModel,
        voiceId: options.voice?.voice_id ?? '',
      })
      toast.success(t('Saved successfully'))
    } catch {
      toast.error(t('Failed to save'))
    }
  }

  const canSend = !running && Boolean(options.chatModel && message.trim())
  const discoveringModel =
    options.groupQuery.isLoading || options.chatQuery.isLoading
  const modelHint = discoveringModel
    ? t('Loading...')
    : t('No models available')
  const previewFeedback = previewError ?? (options.chatModel ? null : modelHint)
  const previewTurns = pendingTurn ? [...turns, pendingTurn] : turns
  const draftName = draft.name.trim()

  return (
    <Sheet>
      <div className='flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden'>
        <header className='border-border shrink-0 border-b'>
          <div className='mx-auto flex min-h-14 w-full max-w-7xl items-center justify-between gap-2 px-4 sm:px-6'>
            <h1 className='min-w-0 truncate text-base font-semibold tracking-tight sm:text-lg'>
              {draftName || t('Voice Agent')}
            </h1>
            <div className='flex shrink-0 items-center gap-2'>
              <SheetTrigger
                render={<Button type='button' variant='outline' size='sm' />}
              >
                {t('Preview')}
              </SheetTrigger>
              <Button
                type='button'
                size='sm'
                disabled={!props.userId}
                onClick={save}
              >
                {t('Save')}
              </Button>
            </div>
          </div>
        </header>
        <AgentSettings
          draft={draft}
          options={options}
          onChange={(patch) =>
            setDraft((current) => ({ ...current, ...patch }))
          }
        />
      </div>

      <SheetContent
        className={sideDrawerContentClassName('sm:max-w-lg')}
        showCloseButton={false}
        style={
          mobile && viewport
            ? {
                height: Math.round(viewport.height),
                top: Math.round(viewport.top),
              }
            : undefined
        }
      >
        <SheetHeader
          className={sideDrawerHeaderClassName(
            'min-h-14 shrink-0 flex-row items-center justify-between gap-2 px-4 py-0 sm:px-5 sm:py-0'
          )}
        >
          <div className='min-w-0'>
            <SheetTitle>{t('Preview')}</SheetTitle>
            {draftName && (
              <p className='text-muted-foreground truncate text-xs'>
                {draftName}
              </p>
            )}
            <SheetDescription className='sr-only'>
              {t(
                'Test your prompt in a conversation and listen to the replies you choose.'
              )}
            </SheetDescription>
          </div>
          <div className='flex shrink-0 items-center gap-1'>
            <Button
              variant='ghost'
              size='icon'
              type='button'
              disabled={running || turns.length === 0}
              aria-label={t('Clear conversation')}
              title={t('Clear conversation')}
              onClick={() => {
                setTurns([])
                setSpokenReply(null)
                setPreviewError(null)
              }}
            >
              <RotateCcw aria-hidden='true' />
            </Button>
            <SheetClose
              render={<Button type='button' variant='ghost' size='icon' />}
              aria-label={t('Close')}
            >
              <X aria-hidden='true' />
            </SheetClose>
          </div>
        </SheetHeader>
        <Conversation className='min-h-0 overflow-hidden'>
          <ConversationContent
            className='flex min-h-full w-full flex-col gap-3 px-2 py-4 sm:px-3'
            scrollClassName='overflow-y-auto overscroll-contain'
          >
            {previewTurns.length === 0 && (
              <ConversationEmptyState
                className='h-auto flex-1 p-4'
                title={t('No messages yet')}
                description={t('Start a conversation to see messages here')}
                icon={
                  <span className='bg-muted grid size-11 place-items-center rounded-full'>
                    <MessageSquare aria-hidden='true' className='size-5' />
                  </span>
                }
              />
            )}
            {previewTurns.map((turn) => (
              <Message key={turn.id} from={turn.role} className='py-1.5'>
                <MessageContent variant='flat' className='min-w-0 gap-2'>
                  {turn.role === 'assistant' ? (
                    <Response
                      mode='static'
                      controls={false}
                      remarkRehypeOptions={{ allowDangerousHtml: false }}
                      rehypePlugins={[]}
                      components={previewResponseElements}
                      className='wrap-anywhere whitespace-pre-wrap [&_pre]:overflow-x-auto'
                    >
                      {turn.content}
                    </Response>
                  ) : (
                    <p className='wrap-anywhere whitespace-pre-wrap'>
                      {turn.content}
                    </p>
                  )}
                  {turn.role === 'assistant' && (
                    <div className='flex flex-wrap items-center gap-1'>
                      <CopyButton value={turn.content} className='size-8' />
                      <Button
                        type='button'
                        variant='ghost'
                        size='sm'
                        disabled={running || !options.voice}
                        onClick={() => void generateAudio(turn)}
                      >
                        {speech.isPending &&
                        speech.variables?.turn.id === turn.id ? (
                          <LoaderCircle
                            className='animate-spin'
                            aria-hidden='true'
                          />
                        ) : (
                          <Volume2 aria-hidden='true' />
                        )}
                        {t('Generate speech')}
                      </Button>
                    </div>
                  )}
                  {spokenReply?.turnId === turn.id && (
                    <CreatorAudioPlayer
                      src={spokenReply.url}
                      title={spokenReply.voiceName}
                    />
                  )}
                </MessageContent>
              </Message>
            ))}
            {pendingTurn && (
              <div className='text-muted-foreground text-sm' role='status'>
                <ShimmeringText text={t('Thinking...')} />
              </div>
            )}
          </ConversationContent>
          <ConversationScrollButton aria-label={t('Scroll to bottom')} />
        </Conversation>
        <div className='border-border/60 bg-background flex shrink-0 flex-col gap-2 border-t px-3 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-5'>
          {previewFeedback && (
            <p
              id={feedbackId}
              role={previewError ? 'alert' : 'status'}
              className={cn(
                'max-h-16 overflow-y-auto px-1 text-xs wrap-anywhere',
                previewError ? 'text-destructive' : 'text-muted-foreground'
              )}
            >
              {previewFeedback}
            </p>
          )}
          <ConversationBar
            input={{
              ...form.register('message'),
              readOnly: pendingTurn !== null,
              'aria-describedby': previewFeedback ? feedbackId : undefined,
            }}
            canSend={canSend}
            onSubmit={(event) => {
              const focused = event.currentTarget.ownerDocument.activeElement
              if (!mobile && focused?.tagName === 'BUTTON') {
                form.setFocus('message')
              }
              void send(event)
            }}
            onStop={
              running
                ? () => {
                    request.current?.abort()
                    if (!mobile) form.setFocus('message')
                  }
                : undefined
            }
          />
        </div>
      </SheetContent>
    </Sheet>
  )
}
