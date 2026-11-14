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
import { Check, Copy, ThumbsDown, ThumbsUp } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

import type {
  AssistantFeedbackVerdict,
  AssistantSource,
  AssistantSupportState,
} from '../types'
import { AssistantSupportForm } from './assistant-support-form'

/** How long the transient confirmations stay before fading back. */
const NOTICE_MS = 2000

/**
 * Per-answer actions, modelled on the feedback row in mainstream assistants:
 * a quiet prompt with icon-only verdict buttons, a copy action, and a short
 * confirmation. The selected verdict stays visible so it can be changed later;
 * "not solved" also opens the inline handoff form.
 */
export function AssistantFeedback(props: {
  assistantId: string
  question: string
  answer: string
  sources?: readonly AssistantSource[]
  feedback?: AssistantFeedbackVerdict
  support?: AssistantSupportState
  onFeedback: (
    assistantId: string,
    verdict: AssistantFeedbackVerdict
  ) => Promise<boolean>
  onSubmitSupport: (assistantId: string, formData: FormData) => Promise<unknown>
  onViewSupport?: (ticketId: string) => void
}) {
  const { t } = useTranslation()
  const [formOpen, setFormOpen] = useState(false)
  const [feedbackError, setFeedbackError] = useState<string | null>(null)
  const [pending, setPending] = useState<AssistantFeedbackVerdict | null>(null)
  const [justSolved, setJustSolved] = useState(false)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!justSolved) return
    const timer = window.setTimeout(() => setJustSolved(false), NOTICE_MS)
    return () => window.clearTimeout(timer)
  }, [justSolved])

  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), NOTICE_MS)
    return () => window.clearTimeout(timer)
  }, [copied])

  if (props.support) {
    const support = props.support
    return (
      <div
        role='status'
        className='bg-muted/40 mt-2 rounded-md border p-2.5 text-xs'
      >
        <p className='font-medium'>{t('Transferred to a human')}</p>
        <p className='text-muted-foreground mt-0.5'>
          {t('The site owner will see your question and screenshots.')}
        </p>
        <p className='mt-1 break-all'>
          {t('Ticket number')}: {support.ticketId}
        </p>
        {props.onViewSupport && (
          <Button
            type='button'
            variant='outline'
            size='sm'
            className='mt-2'
            onClick={() => props.onViewSupport?.(support.ticketId)}
          >
            {t('View ticket')}
          </Button>
        )}
      </div>
    )
  }

  const rate = async (verdict: AssistantFeedbackVerdict) => {
    if (verdict === 'unsolved') setFormOpen(true)
    else setFormOpen(false)
    if (props.feedback === verdict) return
    setPending(verdict)
    setFeedbackError(null)
    const ok = await props.onFeedback(props.assistantId, verdict)
    setPending(null)
    if (!ok) {
      setFeedbackError(t('Could not save your feedback. Please try again.'))
      return
    }
    if (verdict === 'solved') setJustSolved(true)
  }

  const copyAnswer = async () => {
    try {
      await navigator.clipboard.writeText(props.answer)
      setCopied(true)
    } catch {
      // Clipboard access can be blocked; the answer stays selectable.
    }
  }

  const selected = props.feedback
  const solved = selected === 'solved'
  const unsolved = selected === 'unsolved'

  return (
    <div className='mt-2 space-y-2'>
      <div className='flex flex-wrap items-center gap-0.5'>
        <span className='text-muted-foreground mr-1 text-xs'>
          {t('Was this helpful?')}
        </span>
        <Button
          type='button'
          size='icon-xs'
          variant='ghost'
          className={cn(
            'text-muted-foreground size-7 rounded-full hover:bg-emerald-500/10 hover:text-emerald-600 dark:hover:text-emerald-400',
            solved &&
              'bg-emerald-500/10 text-emerald-600 hover:bg-emerald-500/15 hover:text-emerald-700 dark:bg-emerald-400/10 dark:text-emerald-400 dark:hover:text-emerald-300'
          )}
          aria-label={t('Solved')}
          aria-pressed={solved}
          title={t('Solved')}
          disabled={pending !== null}
          onClick={() => void rate('solved')}
        >
          <ThumbsUp className='size-3.5' aria-hidden='true' />
        </Button>
        <Button
          type='button'
          size='icon-xs'
          variant='ghost'
          className={cn(
            'text-muted-foreground size-7 rounded-full hover:bg-rose-500/10 hover:text-rose-600 dark:hover:text-rose-400',
            unsolved &&
              'bg-rose-500/10 text-rose-600 hover:bg-rose-500/15 hover:text-rose-700 dark:bg-rose-400/10 dark:text-rose-400 dark:hover:text-rose-300'
          )}
          aria-label={t('Not solved')}
          aria-pressed={unsolved}
          title={t('Not solved')}
          disabled={pending !== null}
          onClick={() => void rate('unsolved')}
        >
          <ThumbsDown className='size-3.5' aria-hidden='true' />
        </Button>
        <span className='bg-border mx-1 h-3.5 w-px' aria-hidden='true' />
        <Button
          type='button'
          size='icon-xs'
          variant='ghost'
          className='text-muted-foreground hover:text-foreground size-7 rounded-full'
          aria-label={t('Copy')}
          title={t('Copy')}
          onClick={() => void copyAnswer()}
        >
          {copied ? (
            <Check
              className='size-3.5 text-emerald-600 dark:text-emerald-400'
              aria-hidden='true'
            />
          ) : (
            <Copy className='size-3.5' aria-hidden='true' />
          )}
        </Button>
        {copied && (
          <span
            role='status'
            className='text-muted-foreground animate-in fade-in text-xs duration-300'
          >
            {t('Copied')}
          </span>
        )}
        {justSolved && (
          <span
            role='status'
            className='text-muted-foreground animate-in fade-in ml-1 flex items-center gap-1 text-xs duration-300'
          >
            <Check
              className='size-3 text-emerald-600 dark:text-emerald-400'
              aria-hidden='true'
            />
            {t('Thanks — marked as solved')}
          </span>
        )}
      </div>

      {feedbackError && (
        <p role='alert' className='text-destructive text-xs'>
          {feedbackError}
        </p>
      )}

      {formOpen && (
        <AssistantSupportForm
          defaultQuestion={props.question}
          answer={props.answer}
          sources={props.sources}
          onSubmit={(formData) =>
            props.onSubmitSupport(props.assistantId, formData)
          }
          onCancel={() => setFormOpen(false)}
        />
      )}
    </div>
  )
}
