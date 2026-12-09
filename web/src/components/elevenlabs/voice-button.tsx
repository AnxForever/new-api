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
'use client'

import { CheckIcon, XIcon } from 'lucide-react'
import * as React from 'react'

import { BarVisualizer } from '@/components/ui/bar-visualizer'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

import { LiveWaveform } from './live-waveform'

export type VoiceButtonState =
  | 'idle'
  | 'recording'
  | 'processing'
  | 'success'
  | 'error'

export interface VoiceButtonProps extends Omit<
  React.ButtonHTMLAttributes<HTMLButtonElement>,
  'onError'
> {
  state?: VoiceButtonState
  onPress?: () => void
  label?: React.ReactNode
  trailing?: React.ReactNode
  icon?: React.ReactNode
  variant?: React.ComponentProps<typeof Button>['variant']
  size?: 'default' | 'sm' | 'lg' | 'icon'
  waveformClassName?: string
  feedbackDuration?: number
  focusableWhenDisabled?: boolean
  /** The caller's existing microphone stream powers the live waveform. */
  stream?: MediaStream | null
}

export const VoiceButton = React.forwardRef<
  HTMLButtonElement,
  VoiceButtonProps
>(
  (
    {
      state = 'idle',
      onPress,
      label,
      trailing,
      icon,
      variant = 'outline',
      size = 'default',
      className,
      waveformClassName,
      feedbackDuration = 1500,
      disabled,
      onClick,
      stream,
      ...props
    },
    ref
  ) => {
    const [showFeedback, setShowFeedback] = React.useState(false)
    const isRecording = state === 'recording'
    const isProcessing = state === 'processing'
    const isSuccess = state === 'success'
    const isError = state === 'error'

    React.useEffect(() => {
      if (isSuccess || isError) {
        setShowFeedback(true)
        const timeout = setTimeout(
          () => setShowFeedback(false),
          feedbackDuration
        )
        return () => clearTimeout(timeout)
      }
      setShowFeedback(false)
    }, [feedbackDuration, isError, isSuccess])

    const handleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
      onClick?.(event)
      onPress?.()
    }
    const shouldShowWaveform = isRecording || isProcessing || showFeedback
    const shouldShowTrailing = !shouldShowWaveform && trailing

    return (
      <Button
        ref={ref}
        type='button'
        variant={variant}
        size={size}
        onClick={handleClick}
        disabled={disabled || isProcessing}
        className={cn(
          'gap-2 transition-all duration-200',
          size === 'icon' && 'relative',
          className
        )}
        {...props}
      >
        {size !== 'icon' && label && (
          <span className='inline-flex min-w-0 items-center justify-start text-start'>
            {label}
          </span>
        )}

        <span
          aria-hidden='true'
          className={cn(
            'relative box-content flex shrink-0 items-center justify-center overflow-hidden transition-all duration-300',
            size === 'icon'
              ? 'absolute inset-0 rounded-sm'
              : 'border-border h-5 w-24 rounded-sm border',
            isRecording ? 'bg-primary/10 dark:bg-primary/5' : 'bg-muted/50',
            waveformClassName
          )}
        >
          {isRecording ? (
            <LiveWaveform
              active
              stream={stream ?? null}
              height={20}
              barWidth={2}
              barGap={1}
              className='animate-in fade-in absolute inset-0 h-full w-full duration-300 motion-reduce:animate-none'
            />
          ) : null}
          {shouldShowWaveform && !isRecording ? (
            <BarVisualizer
              state='thinking'
              barCount={8}
              centerAlign
              className='absolute inset-0 h-full rounded-none bg-transparent p-0.5'
            />
          ) : null}
          {shouldShowTrailing && (
            <span className='animate-in fade-in absolute inset-0 flex items-center justify-center duration-300 motion-reduce:animate-none'>
              {typeof trailing === 'string' ? (
                <span className='text-muted-foreground px-1.5 font-mono text-[10px] font-medium select-none'>
                  {trailing}
                </span>
              ) : (
                trailing
              )}
            </span>
          )}
          {!shouldShowWaveform &&
            !shouldShowTrailing &&
            icon &&
            size === 'icon' && (
              <span className='animate-in fade-in absolute inset-0 flex items-center justify-center duration-300 motion-reduce:animate-none'>
                {icon}
              </span>
            )}
          {isSuccess && showFeedback && (
            <span className='animate-in fade-in bg-background/80 text-primary absolute inset-0 flex items-center justify-center duration-300 motion-reduce:animate-none'>
              <CheckIcon className='size-3.5' />
            </span>
          )}
          {isError && showFeedback && (
            <span className='animate-in fade-in bg-background/80 text-destructive absolute inset-0 flex items-center justify-center duration-300 motion-reduce:animate-none'>
              <XIcon className='size-3.5' />
            </span>
          )}
        </span>
      </Button>
    )
  }
)

VoiceButton.displayName = 'VoiceButton'
