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
import { ImagePlus, X } from 'lucide-react'
import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'

import type { AssistantSource } from '../types'

export const SUPPORT_IMAGE_MAX_COUNT = 3
export const SUPPORT_IMAGE_MAX_BYTES = 5 * 1024 * 1024
const SUPPORT_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp'])

type SelectedImage = {
  id: string
  file: File
  url: string | null
}

function createPreviewUrl(file: File): string | null {
  if (typeof URL.createObjectURL !== 'function') return null
  try {
    return URL.createObjectURL(file)
  } catch {
    return null
  }
}

function revokePreviewUrl(url: string | null): void {
  if (url && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url)
  }
}

function errorMessageKey(error: unknown, fallback: string): string {
  if (
    error &&
    typeof error === 'object' &&
    'messageKey' in error &&
    typeof (error as { messageKey?: unknown }).messageKey === 'string'
  ) {
    return (error as { messageKey: string }).messageKey
  }
  return fallback
}

/**
 * Inline handoff form: the user's question, optional screenshots and a submit
 * button. Unsupported or oversized files are rejected before any request.
 */
export function AssistantSupportForm(props: {
  defaultQuestion: string
  answer?: string
  sources?: readonly AssistantSource[]
  onSubmit: (formData: FormData) => Promise<unknown>
  onCancel?: () => void
}) {
  const { t } = useTranslation()
  const inputRef = useRef<HTMLInputElement>(null)
  const [question, setQuestion] = useState(props.defaultQuestion)
  const [images, setImages] = useState<SelectedImage[]>([])
  const [error, setError] = useState<string | null>(null)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [submitted, setSubmitted] = useState(false)
  const imagesRef = useRef<SelectedImage[]>([])

  useEffect(() => {
    imagesRef.current = images
  }, [images])

  // Object URLs outlive React renders; release every preview on unmount.
  useEffect(
    () => () => {
      imagesRef.current.forEach((image) => revokePreviewUrl(image.url))
    },
    []
  )

  const addImages = (event: ChangeEvent<HTMLInputElement>) => {
    const incoming = [...(event.currentTarget.files ?? [])]
    event.currentTarget.value = ''
    if (!incoming.length) return
    const accepted: SelectedImage[] = []
    let nextError: string | null = null
    for (const file of incoming) {
      if (images.length + accepted.length >= SUPPORT_IMAGE_MAX_COUNT) {
        nextError = t('You can attach up to 3 screenshots.')
        break
      }
      if (!SUPPORT_IMAGE_TYPES.has(file.type)) {
        nextError = t('Only PNG, JPEG or WebP screenshots are supported.')
        continue
      }
      if (file.size > SUPPORT_IMAGE_MAX_BYTES) {
        nextError = t('Each screenshot must be under 5 MB.')
        continue
      }
      accepted.push({
        id:
          typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID()
            : `${file.name}-${accepted.length}-${Date.now()}`,
        file,
        url: createPreviewUrl(file),
      })
    }
    if (accepted.length) setImages((previous) => [...previous, ...accepted])
    setError(nextError)
  }

  const removeImage = (index: number) => {
    setImages((previous) => {
      const target = previous[index]
      if (target) revokePreviewUrl(target.url)
      return previous.filter((_, current) => current !== index)
    })
  }

  const submit = async () => {
    const trimmed = question.trim()
    if (!trimmed) {
      setError(t('Describe your question before sending it.'))
      return
    }
    setError(null)
    setIsSubmitting(true)
    const formData = new FormData()
    formData.append('question', trimmed)
    if (props.answer?.trim()) formData.append('answer', props.answer.trim())
    const sources = (props.sources ?? [])
      .slice(0, 3)
      .map((source) => ({ id: source.id, title: source.title }))
    if (sources.length) formData.append('sources', JSON.stringify(sources))
    for (const image of images) {
      formData.append('images', image.file, image.file.name)
    }
    try {
      await props.onSubmit(formData)
      images.forEach((image) => revokePreviewUrl(image.url))
      setImages([])
      setSubmitted(true)
    } catch (submitError) {
      setError(
        t(
          errorMessageKey(
            submitError,
            'Could not send your question. Please try again.'
          )
        )
      )
    } finally {
      setIsSubmitting(false)
    }
  }

  if (submitted) {
    return (
      <p
        role='status'
        className='bg-muted/40 text-muted-foreground rounded-md border p-3 text-xs'
      >
        {t('Sent to a human. The site owner will see your question.')}
      </p>
    )
  }

  return (
    <div className='space-y-3 rounded-lg border p-3'>
      <div className='space-y-1.5'>
        <Label htmlFor='assistant-support-question'>
          {t('Describe your question')}
        </Label>
        <Textarea
          id='assistant-support-question'
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
          rows={3}
          maxLength={2000}
          placeholder={t('What went wrong, and what did you expect?')}
        />
      </div>

      <div className='space-y-1.5'>
        <Label htmlFor='assistant-support-images'>
          {t('Screenshots (optional)')}
        </Label>
        <input
          id='assistant-support-images'
          ref={inputRef}
          type='file'
          accept='image/png,image/jpeg,image/webp'
          multiple
          className='hidden'
          onChange={addImages}
        />
        <div className='flex flex-wrap items-center gap-2'>
          <Button
            type='button'
            size='sm'
            variant='outline'
            onClick={() => inputRef.current?.click()}
            disabled={images.length >= SUPPORT_IMAGE_MAX_COUNT}
          >
            <ImagePlus className='size-3.5' aria-hidden='true' />
            {t('Add screenshots')}
          </Button>
          <span className='text-muted-foreground text-xs'>
            {t('Up to 3 images, each under 5 MB.')}
          </span>
        </div>
        {images.length > 0 && (
          <ul className='flex flex-wrap gap-2'>
            {images.map((image, index) => (
              <li key={image.id} className='relative'>
                {image.url ? (
                  <img
                    src={image.url}
                    alt={t('Screenshot preview')}
                    className='size-16 rounded border object-cover'
                  />
                ) : (
                  <span className='bg-muted flex size-16 items-center justify-center rounded border p-1 text-center text-[10px] break-all'>
                    {image.file.name}
                  </span>
                )}
                <button
                  type='button'
                  aria-label={t('Remove screenshot')}
                  className='bg-background absolute -top-1.5 -right-1.5 rounded-full border p-0.5 shadow-sm'
                  onClick={() => removeImage(index)}
                >
                  <X className='size-3' aria-hidden='true' />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {error && (
        <p role='alert' className='text-destructive text-xs'>
          {error}
        </p>
      )}

      <div className='flex items-center justify-end gap-2'>
        {props.onCancel && (
          <Button
            type='button'
            size='sm'
            variant='ghost'
            onClick={props.onCancel}
            disabled={isSubmitting}
          >
            {t('Cancel')}
          </Button>
        )}
        <Button
          type='button'
          size='sm'
          onClick={() => void submit()}
          disabled={isSubmitting || !question.trim()}
        >
          {isSubmitting ? t('Sending…') : t('Send to support')}
        </Button>
      </div>
    </div>
  )
}
