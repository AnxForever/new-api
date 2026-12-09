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

import { ChevronsUpDown, Mic } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'

interface AudioDevice {
  deviceId: string
  label: string
}

export interface MicSelectorProps {
  value: string
  onValueChange: (deviceId: string) => void
  disabled?: boolean
  recording?: boolean
  className?: string
}

export function MicSelector({
  value,
  onValueChange,
  disabled,
  recording = false,
  className,
}: MicSelectorProps) {
  const { t } = useTranslation()
  const { devices, loadDevices } = useAudioDevices(recording)
  const audioInput = t('Audio input')
  const currentIndex =
    devices?.findIndex((device) => device.deviceId === value) ?? -1
  const currentDevice = devices?.[currentIndex]
  const currentLabel = currentDevice
    ? currentDevice.label || `${audioInput} ${currentIndex + 1}`
    : t('Default')

  useEffect(() => {
    if (value && devices && !currentDevice) onValueChange('')
  }, [currentDevice, devices, onValueChange, value])

  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (open) void loadDevices()
      }}
    >
      <DropdownMenuTrigger
        render={
          <Button
            variant='ghost'
            size='sm'
            className={cn(
              'hover:bg-accent flex w-40 max-w-full min-w-0 shrink items-center gap-1.5 sm:w-48',
              className
            )}
            disabled={disabled}
            aria-label={`${audioInput} · ${currentLabel}`}
          />
        }
      >
        <Mic className='size-4 shrink-0' aria-hidden='true' />
        <span className='min-w-0 flex-1 truncate text-start text-xs sm:text-sm'>
          {currentLabel}
        </span>
        <ChevronsUpDown className='size-3 shrink-0' aria-hidden='true' />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align='center'
        side='top'
        className='w-72 max-w-[calc(100vw-2rem)]'
      >
        <DropdownMenuRadioGroup
          value={currentDevice?.deviceId ?? ''}
          onValueChange={onValueChange}
        >
          <DropdownMenuRadioItem value=''>{t('Default')}</DropdownMenuRadioItem>
          {devices?.map((device, index) => (
            <DropdownMenuRadioItem
              key={device.deviceId}
              value={device.deviceId}
            >
              <span className='truncate'>
                {device.label || `${audioInput} ${index + 1}`}
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function useAudioDevices(recording: boolean) {
  const [devices, setDevices] = useState<AudioDevice[] | null>(null)
  const request = useRef(0)

  // Browsers disclose more devices after permission is granted. The recorder
  // owns that request and its media stream.
  const loadDevices = useCallback(async () => {
    const requestId = ++request.current
    try {
      const deviceList = await navigator.mediaDevices?.enumerateDevices?.()
      if (requestId !== request.current) return
      setDevices(
        (deviceList ?? [])
          .filter(
            (device) =>
              device.kind === 'audioinput' &&
              device.deviceId &&
              device.deviceId !== 'default'
          )
          .map((device) => ({
            deviceId: device.deviceId,
            label: device.label.replaceAll(/\s*\([^)]*\)/g, '').trim(),
          }))
      )
    } catch {
      if (requestId === request.current) setDevices((current) => current ?? [])
    }
  }, [])

  useEffect(() => {
    const mediaDevices = navigator.mediaDevices
    void loadDevices()
    mediaDevices?.addEventListener?.('devicechange', loadDevices)
    return () => {
      request.current += 1
      mediaDevices?.removeEventListener?.('devicechange', loadDevices)
    }
  }, [loadDevices, recording])

  return { devices, loadDevices }
}
