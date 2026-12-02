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
import { useNavigate } from '@tanstack/react-router'
import { CheckCircle2, Loader2 } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { CreatorAudioPlayer } from '@/components/elevenlabs/creator-audio-player'
import {
  AudioPlayerButton,
  AudioPlayerDuration,
  AudioPlayerProgress,
  AudioPlayerProvider,
  AudioPlayerSpeed,
  AudioPlayerTime,
} from '@/components/ui/audio-player'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { ShimmeringText } from '@/components/ui/shimmering-text'
import { isCreatorStudio } from '@/lib/creator-studio'
import { cn } from '@/lib/utils'

interface CloneResultPanelProps {
  name: string
  voiceId: string
  previewUrl: string
  previewLoading: boolean
  previewError: string
  onRetryPreview: () => void
  onCreateAnother: () => void
}

export function CloneResultPanel(props: CloneResultPanelProps) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  let previewBody: ReactNode = null
  if (props.previewLoading) {
    previewBody = (
      <p className='text-muted-foreground flex items-center gap-2 text-sm'>
        <Loader2 className='size-4 animate-spin' aria-hidden='true' />
        <ShimmeringText
          duration={2}
          startOnView={false}
          text={t('Generating the preview…')}
        />
      </p>
    )
  } else if (props.previewUrl && isCreatorStudio) {
    previewBody = <CreatorAudioPlayer src={props.previewUrl} />
  } else if (props.previewUrl) {
    previewBody = (
      <AudioPlayerProvider>
        <div className='bg-muted/40 flex items-center gap-2.5 rounded-2xl border px-3.5 py-2.5'>
          <AudioPlayerButton
            className='size-9 shrink-0 rounded-full'
            item={{ id: 'clone-preview', src: props.previewUrl }}
            playLabel={t('Play preview')}
            pauseLabel={t('Pause')}
          />
          <AudioPlayerProgress className='flex-1' />
          <div className='flex items-center gap-1'>
            <AudioPlayerTime />
            <span className='text-muted-foreground text-xs'>/</span>
            <AudioPlayerDuration />
          </div>
          <AudioPlayerSpeed
            label={t('Playback speed')}
            normalLabel={t('Normal')}
          />
        </div>
      </AudioPlayerProvider>
    )
  } else if (isCreatorStudio && !props.previewError) {
    previewBody = (
      <Button
        type='button'
        variant='outline'
        size='sm'
        onClick={props.onRetryPreview}
      >
        {t('Generate preview')}
      </Button>
    )
  }

  return (
    <Card size={isCreatorStudio ? 'sm' : 'default'}>
      <CardHeader>
        <CardTitle className='flex items-center gap-2'>
          <CheckCircle2 className='text-primary size-5' aria-hidden='true' />
          {t('Voice saved to the official account')}
        </CardTitle>
        <CardDescription>{props.name}</CardDescription>
      </CardHeader>
      <CardContent className={isCreatorStudio ? 'space-y-3' : 'space-y-4'}>
        <div
          className={cn(
            'space-y-2 rounded-xl border',
            isCreatorStudio ? 'p-3' : 'p-4'
          )}
        >
          <p className='text-sm font-medium'>{t('Preview the new voice')}</p>
          {previewBody}
          {props.previewError ? (
            <div className='space-y-2'>
              <p className='text-destructive text-xs'>{props.previewError}</p>
              <Button
                type='button'
                variant='outline'
                size='sm'
                onClick={props.onRetryPreview}
              >
                {t('Try the preview again')}
              </Button>
            </div>
          ) : null}
        </div>

        <p className='text-muted-foreground text-xs break-all'>
          {t('Voice ID')}: <span className='font-mono'>{props.voiceId}</span>
        </p>

        <div className='flex flex-wrap gap-2'>
          <Button
            type='button'
            onClick={() => {
              if (isCreatorStudio) {
                void navigate({
                  to: '/voice-studio',
                  search: { tool: 'single' },
                  state: { creatorVoiceId: props.voiceId },
                })
                return
              }
              void navigate({ to: '/voice-studio' })
            }}
          >
            {t('Use in the studio')}
          </Button>
          <Button
            type='button'
            variant='outline'
            disabled={isCreatorStudio && props.previewLoading}
            onClick={props.onCreateAnother}
          >
            {t('Create another')}
          </Button>
        </div>
      </CardContent>
    </Card>
  )
}
