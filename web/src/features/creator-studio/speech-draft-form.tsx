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
import { Link, useNavigate } from '@tanstack/react-router'
import { ArrowUp, Plus } from 'lucide-react'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'

type CreatorSpeechDraftFormProps = {
  className?: string
  // Translated example scripts offered as chips under the composer.
  suggestions?: readonly { label: string; text: string }[]
}

export function CreatorSpeechDraftForm(props: CreatorSpeechDraftFormProps) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [draft, setDraft] = useState('')
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const canOpenEditor = Boolean(draft.trim())

  const form = (
    <form
      className={cn(
        'flex w-full max-w-[650px] items-end gap-1 rounded-[26px] p-1.5',
        props.className
      )}
      onSubmit={(event) => {
        event.preventDefault()
        if (!canOpenEditor) return
        void navigate({
          to: '/voice-studio',
          search: { tool: 'single' },
          state: { creatorSpeechDraft: draft },
        })
      }}
    >
      <Button
        variant='ghost'
        size='icon'
        className='text-muted-foreground hover:text-foreground mb-0.5 size-9 shrink-0 rounded-full'
        render={<Link to='/voice-studio' search={{ tool: 'tts' }} />}
        aria-label={t('Long speech')}
        title={t('Long speech')}
      >
        <Plus aria-hidden='true' />
      </Button>
      <Textarea
        ref={textareaRef}
        aria-label={t('Text to speech')}
        placeholder={t('Enter the text you want to hear...')}
        rows={1}
        maxLength={10_000}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (
            event.key !== 'Enter' ||
            event.shiftKey ||
            event.nativeEvent.isComposing
          ) {
            return
          }
          event.preventDefault()
          if (canOpenEditor) event.currentTarget.form?.requestSubmit()
        }}
        className='max-h-32 min-h-10 min-w-0 flex-1 resize-none border-0 bg-transparent px-2 py-2.5 text-[15px] shadow-none focus-visible:ring-0 md:text-[15px] dark:bg-transparent'
      />
      <Button
        type='submit'
        size='icon'
        className='size-10 shrink-0 rounded-full disabled:opacity-30'
        aria-label={t('Edit in speech editor')}
        title={t('Edit in speech editor')}
        disabled={!canOpenEditor}
      >
        <ArrowUp aria-hidden='true' className='size-[18px]' />
      </Button>
    </form>
  )

  if (!props.suggestions?.length) return form
  return (
    <div className='flex w-full flex-col items-center gap-3'>
      {form}
      <div
        role='group'
        aria-label={t('Try an example')}
        className='flex flex-wrap justify-center gap-2'
      >
        {props.suggestions.map((suggestion) => (
          <Button
            key={suggestion.label}
            type='button'
            variant='outline'
            size='sm'
            className='text-muted-foreground hover:text-foreground rounded-full font-normal'
            onClick={() => {
              setDraft(suggestion.text)
              textareaRef.current?.focus()
            }}
          >
            {suggestion.label}
          </Button>
        ))}
      </div>
    </div>
  )
}
