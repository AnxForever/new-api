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
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'

import type {
  AssistantFeedbackVerdict,
  AssistantSource,
  AssistantSupportState,
} from '../types'
import { AssistantSupportForm } from './assistant-support-form'

/**
 * Per-answer rating row. Choosing "Not solved" also reveals the inline
 * handoff form; the first submitted ticket replaces both with a small card.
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
    }
  }

  const selected = props.feedback

  return (
    <div className='mt-2 space-y-2'>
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
