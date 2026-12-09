/*!
 * Adapted from ElevenLabs UI at 1909af6b522dc97f2ec8f49230be2e9a1a7f6e7e.
 * Source: apps/www/registry/elevenlabs-ui/ui/conversation-bar.tsx (text composer).
 * MIT License
 * Copyright (c) 2025 Eleven Labs Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

'use client'

import { ArrowUpIcon, Square } from 'lucide-react'
import type { ComponentProps, FormEventHandler } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Textarea } from '@/components/ui/textarea'

type ConversationBarProps = {
  input: ComponentProps<typeof Textarea>
  canSend: boolean
  onSubmit: FormEventHandler<HTMLFormElement>
  onStop?: () => void
}

export function ConversationBar(props: ConversationBarProps) {
  const { t } = useTranslation()
  const label = props.onStop ? t('Stop') : t('Send message')

  return (
    <Card className='m-0 w-full gap-0 rounded-2xl border p-0 shadow-lg ring-0 focus-within:ring-1'>
      <form onSubmit={props.onSubmit} className='relative p-2'>
        <Textarea
          {...props.input}
          aria-label={t('Send message')}
          placeholder={t('Send message')}
          className='max-h-[min(9rem,24dvh)] min-h-11 resize-none border-0 pr-12 shadow-none focus-visible:ring-0'
          rows={1}
          enterKeyHint='send'
          onKeyDown={(event) => {
            if (
              event.key !== 'Enter' ||
              event.shiftKey ||
              event.nativeEvent.isComposing
            ) {
              return
            }
            event.preventDefault()
            if (props.canSend) event.currentTarget.form?.requestSubmit()
          }}
        />
        <Button
          type={props.onStop ? 'button' : 'submit'}
          onClick={props.onStop}
          size='icon'
          variant='ghost'
          aria-label={label}
          title={label}
          disabled={!props.onStop && !props.canSend}
          className='absolute end-3 bottom-3 size-8 rounded-full max-sm:size-9'
        >
          {props.onStop ? (
            <Square className='size-4' aria-hidden='true' />
          ) : (
            <ArrowUpIcon className='size-4' aria-hidden='true' />
          )}
        </Button>
      </form>
    </Card>
  )
}
