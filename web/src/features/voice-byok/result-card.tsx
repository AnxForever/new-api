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
import { Download, Mic, Users } from 'lucide-react'
import { useTranslation } from 'react-i18next'

export type VoiceResult = {
  id: string
  mode: 'single' | 'dialogue'
  text: string
  meta: string
  audioUrl: string
  downloadName: string
}

/**
 * One finished generation in the conversation. Audio URLs are created and
 * revoked by the page; this only renders them.
 */
export function ResultCard({
  result,
  autoPlay,
}: {
  result: VoiceResult
  autoPlay: boolean
}) {
  const { t } = useTranslation()
  const Icon = result.mode === 'single' ? Mic : Users

  return (
    <div className='bg-card ring-foreground/5 rounded-xl border p-3 text-sm ring-1'>
      <div className='text-muted-foreground flex flex-wrap items-center gap-2 text-xs'>
        <span className='bg-muted text-foreground inline-flex items-center gap-1 rounded-md px-1.5 py-0.5'>
          <Icon aria-hidden='true' className='size-3.5' />
          {result.mode === 'single'
            ? t('Single line')
            : t('Multi-speaker dialogue')}
        </span>
        <span className='min-w-0 truncate'>{result.meta}</span>
      </div>
      <p className='mt-2 line-clamp-4 whitespace-pre-wrap'>{result.text}</p>
      <audio
        autoPlay={autoPlay}
        className='mt-2 h-9 w-full'
        controls
        src={result.audioUrl}
      />
      <a
        className='text-primary mt-1 inline-flex items-center gap-1 text-xs underline'
        download={result.downloadName}
        href={result.audioUrl}
      >
        <Download aria-hidden='true' className='size-3.5' />
        {t('Download audio')}
      </a>
    </div>
  )
}
