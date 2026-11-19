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
import { Paperclip, ShieldAlert, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { Dialog } from '@/components/dialog'
import { Button } from '@/components/ui/button'
import { FilePicker } from '@/components/ui/file-picker'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'

import {
  joinDraft,
  MAX_IMPORT_BYTES,
  MAX_IMPORT_CHARS,
  readTextImport,
  TextImportError,
  TEXT_IMPORT_ACCEPT,
} from './text-import'

type ScriptEditorProps = {
  inputId: string
  value: string
  onChange: (value: string) => void
  ariaLabel: string
  placeholder: string
  /** Characters that count toward the generation limit. */
  count: number
  maxCount: number
  /** Shown when `count` exceeds `maxCount`. */
  overLimitMessage: string
  /** Mode and voice controls rendered in the composer's top row. */
  toolbar?: React.ReactNode
  /** Primary action rendered in the composer's bottom row. */
  actions?: React.ReactNode
  /** Cmd/Ctrl+Enter. Plain Enter always inserts a newline. */
  onSubmitShortcut?: () => void
}

type PendingImport = { name: string; text: string }

/**
 * The bottom composer: an auto-growing text area that scrolls once it reaches
 * its maximum height, with mode controls, file import and the primary action.
 */
export function ScriptEditor(props: ScriptEditorProps) {
  const { t } = useTranslation()
  const [pending, setPending] = useState<PendingImport | null>(null)
  const [clearOpen, setClearOpen] = useState(false)
  const valueRef = useRef(props.value)
  const importSeq = useRef(0)
  useEffect(() => {
    valueRef.current = props.value
  }, [props.value])

  const overLimit = props.count > props.maxCount

  const importErrorMessage = (error: unknown) => {
    const code =
      error instanceof TextImportError ? error.code : ('read_failed' as const)
    switch (code) {
      case 'unsupported_type':
        return t('Only .txt and .md files can be imported.')
      case 'too_large':
        return t('The file is larger than {{size}}.', {
          size: `${MAX_IMPORT_BYTES / 1024 / 1024} MiB`,
        })
      case 'too_long':
        return t('The file has more than {{max}} characters.', {
          max: MAX_IMPORT_CHARS,
        })
      case 'empty':
        return t('The file is empty.')
      case 'binary':
        return t('That file does not look like plain text.')
      case 'decode_failed':
        return t('The file is not valid UTF-8 or UTF-16 text.')
      default:
        return t('The file could not be read.')
    }
  }

  const applyImport = (text: string, name: string) => {
    props.onChange(text)
    toast.success(t('Imported {{name}}', { name }))
  }

  const handleFile = async (file: File) => {
    const seq = ++importSeq.current
    try {
      const text = await readTextImport(file)
      // A slower read must not overwrite a newer import or the user's edits.
      if (seq !== importSeq.current) return
      if (valueRef.current.trim()) {
        setPending({ name: file.name, text })
        return
      }
      applyImport(text, file.name)
    } catch (error) {
      if (seq !== importSeq.current) return
      toast.error(importErrorMessage(error))
    }
  }

  return (
    <>
      <FilePicker
        inputId={props.inputId}
        accept={TEXT_IMPORT_ACCEPT}
        label={t('Text file')}
        onSelect={(file) => void handleFile(file)}
        activeClassName='border-primary ring-3 ring-primary/20'
        className='bg-background focus-within:border-ring focus-within:ring-ring/50 rounded-2xl border shadow-sm transition-colors focus-within:ring-3'
      >
        {({ open, isDragActive }) => (
          <>
            <div className='flex flex-wrap items-center gap-1.5 px-2 pt-2'>
              {props.toolbar}
              <div className='ms-auto flex items-center gap-1'>
                <Button
                  size='sm'
                  variant='ghost'
                  aria-label={t('Import file')}
                  onClick={open}
                >
                  <Paperclip aria-hidden='true' />
                  <span className='hidden sm:inline'>{t('Import file')}</span>
                </Button>
                {props.value ? (
                  <Button
                    size='icon-sm'
                    variant='ghost'
                    aria-label={t('Clear')}
                    onClick={() => setClearOpen(true)}
                  >
                    <Trash2 aria-hidden='true' />
                  </Button>
                ) : null}
              </div>
            </div>
            {isDragActive ? (
              <p className='bg-primary/10 text-primary mx-2 mt-1 rounded-md px-2 py-1.5 text-xs'>
                {t('Drop to import the text file')}
              </p>
            ) : null}
            <Textarea
              aria-label={props.ariaLabel}
              className='max-h-[30dvh] min-h-24 resize-none overflow-y-auto rounded-none border-0 bg-transparent px-3 py-2 focus-visible:ring-0 sm:max-h-[40dvh] dark:bg-transparent'
              placeholder={props.placeholder}
              value={props.value}
              onChange={(event) => props.onChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter') return
                if (!(event.metaKey || event.ctrlKey)) return
                event.preventDefault()
                props.onSubmitShortcut?.()
              }}
            />
            <div className='flex flex-wrap items-center justify-between gap-2 px-2 pb-2'>
              <span
                aria-live='polite'
                className={cn(
                  'text-xs',
                  overLimit ? 'text-destructive' : 'text-muted-foreground'
                )}
              >
                {props.count} / {props.maxCount}
                {overLimit ? (
                  <span className='ms-2 inline-flex items-center gap-1'>
                    <ShieldAlert aria-hidden='true' className='size-3.5' />
                    {props.overLimitMessage}
                  </span>
                ) : null}
              </span>
              <div className='flex items-center gap-2'>{props.actions}</div>
            </div>
          </>
        )}
      </FilePicker>

      <Dialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open) setPending(null)
        }}
        title={t('Import {{name}}', { name: pending?.name ?? '' })}
        description={t(
          'The editor already has text. Add the file below it, or replace everything with the file.'
        )}
        footer={
          <div className='flex flex-wrap justify-end gap-2'>
            <Button variant='outline' onClick={() => setPending(null)}>
              {t('Cancel')}
            </Button>
            <Button
              variant='destructive'
              onClick={() => {
                if (!pending) return
                applyImport(pending.text, pending.name)
                setPending(null)
              }}
            >
              {t('Replace')}
            </Button>
            <Button
              onClick={() => {
                if (!pending) return
                applyImport(
                  joinDraft(valueRef.current, pending.text),
                  pending.name
                )
                setPending(null)
              }}
            >
              {t('Add to the end')}
            </Button>
          </div>
        }
      >
        <p className='text-muted-foreground text-sm'>
          {t('{{count}} characters will be imported.', {
            count: [...(pending?.text ?? '')].length,
          })}
        </p>
      </Dialog>

      <ConfirmDialog
        open={clearOpen}
        onOpenChange={setClearOpen}
        title={t('Clear the editor?')}
        desc={t('The text in this editor will be removed.')}
        confirmText={t('Clear')}
        destructive
        handleConfirm={() => {
          props.onChange('')
          setClearOpen(false)
        }}
      />
    </>
  )
}
