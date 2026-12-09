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
import { Layers, Loader2, Upload } from 'lucide-react'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { Dialog } from '@/components/dialog'
import { Button } from '@/components/ui/button'
import {
  separateMusicStems,
  type MusicStemVariation,
} from '@/features/voice-tools/api'
import { isCreatorStudio } from '@/lib/creator-studio'
import { getServerErrorMessage } from '@/lib/server-error-message'
import { cn } from '@/lib/utils'

const MAX_STEM_FILE_BYTES = 64 * 1024 * 1024

function triggerZipDownload(
  blob: Blob,
  baseName: string,
  variation: MusicStemVariation
) {
  const cleanBase = baseName.replace(/\.[^.]+$/, '') || 'track'
  const suffix = variation === 'two_stems_v1' ? '2stems' : '6stems'
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = `${cleanBase}-${suffix}.zip`
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function StemSeparationDialog() {
  const { t } = useTranslation()
  const inputRef = useRef<HTMLInputElement>(null)
  const [open, setOpen] = useState(false)
  const [file, setFile] = useState<File | null>(null)
  const [variation, setVariation] = useState<MusicStemVariation>('two_stems_v1')
  const [busy, setBusy] = useState(false)

  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const picked = event.target.files?.[0] ?? null
    if (!picked) {
      setFile(null)
      return
    }
    if (picked.size > MAX_STEM_FILE_BYTES) {
      toast.error(t('Audio file cannot exceed 64 MB'))
      event.target.value = ''
      setFile(null)
      return
    }
    setFile(picked)
  }

  const handleSubmit = async () => {
    if (!file || busy) return
    setBusy(true)
    try {
      const zipBlob = await separateMusicStems({
        file,
        filename: file.name,
        stem_variation_id: variation,
      })
      triggerZipDownload(zipBlob, file.name, variation)
      toast.success(t('Stems archive ready'))
      setOpen(false)
      setFile(null)
      if (inputRef.current) inputRef.current.value = ''
    } catch (error) {
      toast.error(getServerErrorMessage(error, t('Stem separation failed')))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      contentClassName='sm:max-w-md'
      description={t(
        'Upload an audio file (1s to 10m, up to 64 MB) to split it into individual stems as a ZIP archive.'
      )}
      footer={
        <>
          <Button
            disabled={busy}
            onClick={() => setOpen(false)}
            type='button'
            variant='outline'
          >
            {t('Cancel')}
          </Button>
          <Button
            disabled={!file || busy}
            onClick={() => void handleSubmit()}
            type='button'
          >
            {busy ? (
              <Loader2 className='size-4 animate-spin' aria-hidden='true' />
            ) : (
              <Layers className='size-4' aria-hidden='true' />
            )}
            {t('Separate stems')}
          </Button>
        </>
      }
      onOpenChange={(next) => {
        if (!busy) setOpen(next)
      }}
      open={open}
      title={t('Separate stems')}
      trigger={
        <Button
          aria-label={t('Separate stems')}
          className={cn('shrink-0', isCreatorStudio && 'h-8 sm:h-7')}
          size='sm'
          type='button'
          variant='outline'
        >
          <Layers className='size-4' aria-hidden='true' />
          <span className={isCreatorStudio ? undefined : 'hidden sm:inline'}>
            {t('Separate stems')}
          </span>
        </Button>
      }
    >
      <div className='space-y-4'>
        <div className='space-y-1.5'>
          <span className='text-xs font-medium'>{t('Audio file')}</span>
          <input
            ref={inputRef}
            accept='audio/*'
            aria-label={t('Audio file')}
            className='hidden'
            disabled={busy}
            onChange={handleFileChange}
            type='file'
          />
          <Button
            className='w-full justify-start gap-2'
            disabled={busy}
            onClick={() => inputRef.current?.click()}
            type='button'
            variant='outline'
          >
            <Upload
              className='text-muted-foreground size-4 shrink-0'
              aria-hidden='true'
            />
            <span className='truncate'>
              {file ? file.name : t('Choose an audio file...')}
            </span>
          </Button>
        </div>

        <div className='space-y-1.5'>
          <span className='text-xs font-medium'>{t('Stem mode')}</span>
          <div className='grid grid-cols-1 gap-2'>
            <Button
              className='h-auto justify-start px-3 py-2 text-left whitespace-normal'
              disabled={busy}
              onClick={() => setVariation('two_stems_v1')}
              type='button'
              variant={variation === 'two_stems_v1' ? 'default' : 'outline'}
            >
              {t('2 stems (Vocals + Instrumental)')}
            </Button>
            <Button
              className='h-auto justify-start px-3 py-2 text-left whitespace-normal'
              disabled={busy}
              onClick={() => setVariation('six_stems_v1')}
              type='button'
              variant={variation === 'six_stems_v1' ? 'default' : 'outline'}
            >
              {t('6 stems (Vocals, Drums, Bass, Guitar, Keys, Other)')}
            </Button>
          </div>
        </div>
      </div>
    </Dialog>
  )
}
