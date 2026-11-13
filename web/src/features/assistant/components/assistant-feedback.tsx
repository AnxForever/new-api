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
import { Check } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'

import type {
  AssistantFeedbackVerdict,
  AssistantSource,
  AssistantSupportState,
} from '../types'
import { AssistantSupportForm } from './assistant-support-form'

/** How long the "thanks" line stays before the whole row disappears. */
const SOLVED_NOTICE_MS = 1600

/**
 * Per-answer rating row. "Solved" thanks the user briefly and then removes the
 * row for good; "Not solved" reveals the inline handoff form, and the first
 * submitted ticket replaces both with a small card.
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
}) {
  const { t } = useTranslation()
  const [formOpen, setFormOpen] = useState(false)
  const [feedbackError, setFeedbackError] = useState<string | null>(null)
  const [pending, setPending] = useState<AssistantFeedbackVerdict | null>(null)
  // A second visit (or a remount) starts hidden when the answer is solved.
  const [solvedNotice, setSolvedNotice] = useState(false)
  const [dismissed, setDismissed] = useState(
    () => props.feedback === 'solved' && !props.support
  )

  useEffect(() => {
    if (!solvedNotice) return
    const timer = window.setTimeout(() => setDismissed(true), SOLVED_NOTICE_MS)
    return () => window.clearTimeout(timer)
  }, [solvedNotice])

  if (props.support) {
    return (
      <div
        role='status'
        className='bg-muted/40 mt-2 rounded-md border p-2.5 text-xs'
      >
        <p className='font-medium'>{t('Transferred to a human')}</p>
        <p className='text-muted-foreground mt-0.5'>
          {t('The site owner will see your question and screenshots.')}
        </p>
      </div>
    )
  }

  if (dismissed) return null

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
    if (verdict === 'solved') setSolvedNotice(true)
  }

  const selected = props.feedback

  return (
    <div className='mt-2 space-y-2'>
      {solvedNotice ? (
        <p
          role='status'
          className='text-muted-foreground animate-in fade-in flex items-center gap-1.5 text-xs duration-300'
        >
          <Check
            className='size-3.5 text-emerald-600 dark:text-emerald-400'
            aria-hidden='true'
          />
          {t('Thanks — marked as solved')}
        </p>
      ) : (
        <div className='flex flex-wrap items-center gap-1.5'>
          <Button
            type='button'
            size='xs'
            variant={selected === 'solved' ? 'secondary' : 'ghost'}
            aria-pressed={selected === 'solved'}
            disabled={pending !== null}
            onClick={() => void rate('solved')}
          >
            {t('Solved')}
          </Button>
          <Button
            type='button'
            size='xs'
            variant={selected === 'unsolved' ? 'secondary' : 'ghost'}
            aria-pressed={selected === 'unsolved'}
            disabled={pending !== null}
            onClick={() => void rate('unsolved')}
          >
            {t('Not solved')}
          </Button>
        </div>
      )}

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
