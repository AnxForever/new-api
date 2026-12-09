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
import { useTranslation } from 'react-i18next'

import { cn } from '@/lib/utils'

import {
  AudioPlayerButton,
  AudioPlayerDuration,
  AudioPlayerMedia,
  AudioPlayerProgress,
  AudioPlayerProvider,
  AudioPlayerSpeed,
  AudioPlayerTime,
} from './audio-player'

interface CreatorAudioPlayerProps {
  src: string
  title?: string
  className?: string
}

export function CreatorAudioPlayer(props: CreatorAudioPlayerProps) {
  const { t } = useTranslation()

  return (
    <AudioPlayerProvider key={props.src}>
      <div
        role='group'
        aria-label={props.title || t('Audio')}
        className={cn('rounded-xl border p-3', props.className)}
      >
        {props.title && (
          <p className='mb-2 truncate text-sm font-medium'>{props.title}</p>
        )}
        <div className='flex min-w-0 items-center gap-2 sm:gap-3'>
          <AudioPlayerButton size='icon' disabled={!props.src} />
          <AudioPlayerTime className='shrink-0 text-xs' />
          <AudioPlayerProgress className='min-w-0 flex-1' />
          <AudioPlayerDuration className='shrink-0 text-xs' />
          <AudioPlayerSpeed size='icon-sm' disabled={!props.src} />
        </div>
        <AudioPlayerMedia src={props.src} />
      </div>
    </AudioPlayerProvider>
  )
}
