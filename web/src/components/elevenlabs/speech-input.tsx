/*!
 * Adapted from ElevenLabs UI at 1909af6b522dc97f2ec8f49230be2e9a1a7f6e7e.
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
import { MicIcon, SquareIcon, XIcon } from 'lucide-react'
import { motion } from 'motion/react'
import { createContext, useContext, type ComponentProps } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'

interface SpeechInputController {
  isConnected: boolean
  isConnecting: boolean
  transcript: string
  start: () => void | Promise<void>
  stop: () => void
  cancel: () => void
}

const SpeechInputContext = createContext<SpeechInputController | null>(null)

function useSpeechInput() {
  const context = useContext(SpeechInputContext)
  if (!context) {
    throw new Error(
      'SpeechInput compound components must be used within SpeechInput'
    )
  }
  return context
}

// The registry's recorder controls use the workbench's existing transport.
export function SpeechInput({
  controller,
  className,
  ...props
}: ComponentProps<'div'> & { controller: SpeechInputController }) {
  return (
    <SpeechInputContext.Provider value={controller}>
      <div
        data-slot='speech-input'
        className={cn(
          'relative inline-flex h-9 items-center overflow-hidden rounded-md transition-all duration-200 motion-reduce:transition-none',
          controller.isConnected &&
            'bg-background shadow-[inset_0_0_0_1px_var(--color-input)] dark:bg-muted',
          className
        )}
        {...props}
      />
    </SpeechInputContext.Provider>
  )
}

export function SpeechInputRecordButton({
  className,
  disabled,
  ...props
}: Omit<ComponentProps<typeof Button>, 'children' | 'onClick'>) {
  const { t } = useTranslation()
  const speechInput = useSpeechInput()
  let label = t('Record in the browser')
  if (speechInput.isConnecting) label = t('Loading…')
  else if (speechInput.isConnected) label = t('Stop recording')

  return (
    <Button
      data-slot='speech-input-record'
      type='button'
      variant='outline'
      size='icon'
      disabled={disabled || speechInput.isConnecting}
      aria-label={label}
      title={label}
      aria-busy={speechInput.isConnecting}
      onClick={() => {
        if (speechInput.isConnected) speechInput.stop()
        else void speechInput.start()
      }}
      className={cn(
        'relative flex h-9 w-9 items-center justify-center px-0 transition-all motion-reduce:transition-none',
        speechInput.isConnected && 'scale-[80%]',
        className
      )}
      {...props}
    >
      <Skeleton
        aria-hidden='true'
        className={cn(
          'absolute h-4 w-4 rounded-full transition-all duration-200 motion-reduce:transition-none',
          speechInput.isConnecting
            ? 'scale-90 bg-primary'
            : 'scale-[60%] bg-transparent'
        )}
      />
      <SquareIcon
        aria-hidden='true'
        className={cn(
          'text-destructive absolute h-4 w-4 fill-current transition-all duration-200 motion-reduce:transition-none',
          !speechInput.isConnecting && speechInput.isConnected
            ? 'scale-100 opacity-100'
            : 'scale-[60%] opacity-0'
        )}
      />
      <MicIcon
        aria-hidden='true'
        className={cn(
          'absolute h-4 w-4 transition-all duration-200 motion-reduce:transition-none',
          !speechInput.isConnecting && !speechInput.isConnected
            ? 'scale-100 opacity-100'
            : 'scale-[60%] opacity-0'
        )}
      />
    </Button>
  )
}

export function SpeechInputPreview({
  className,
  placeholder = '',
  ...props
}: ComponentProps<'div'> & { placeholder?: string }) {
  const speechInput = useSpeechInput()
  const displayText = speechInput.transcript || placeholder

  return (
    <div
      data-slot='speech-input-preview'
      inert={!speechInput.isConnected}
      aria-hidden='true'
      title={displayText}
      className={cn(
        'text-muted-foreground relative self-stretch text-sm transition-[opacity,transform,width] duration-200 ease-out motion-reduce:transition-none',
        !speechInput.transcript && 'italic',
        speechInput.isConnected ? 'w-28 opacity-100' : 'w-0 opacity-0',
        className
      )}
      {...props}
    >
      <div className='absolute inset-y-0 -start-1 -end-1 [mask-image:linear-gradient(to_right,transparent,black_10px,black_calc(100%-10px),transparent)]'>
        <motion.p
          layout='position'
          className='absolute end-0 top-0 bottom-0 flex h-full min-w-full items-center px-1 whitespace-nowrap'
        >
          {displayText}
        </motion.p>
      </div>
    </div>
  )
}

export function SpeechInputCancelButton() {
  const { t } = useTranslation()
  const speechInput = useSpeechInput()

  return (
    <Button
      data-slot='speech-input-cancel'
      type='button'
      variant='ghost'
      size='icon'
      inert={!speechInput.isConnected}
      aria-hidden={!speechInput.isConnected}
      aria-label={t('Cancel')}
      title={t('Cancel')}
      tabIndex={speechInput.isConnected ? undefined : -1}
      onClick={speechInput.cancel}
      className={cn(
        'h-9 overflow-hidden px-0 transition-[opacity,transform,width] duration-200 ease-out motion-reduce:transition-none',
        speechInput.isConnected
          ? 'w-9 scale-[80%] opacity-100'
          : 'pointer-events-none w-0 scale-100 border-0 opacity-0'
      )}
    >
      <XIcon aria-hidden='true' className='size-3' />
    </Button>
  )
}
