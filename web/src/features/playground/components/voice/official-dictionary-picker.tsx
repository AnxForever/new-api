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
import { Loader2, Pencil, Plus, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { Dialog } from '@/components/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { toastSpeechError } from '@/features/playground/lib/speech-error-toast'

import {
  deletePronunciationDictionary,
  describeSpeechError,
  listPronunciationDictionaries,
  savePronunciationDictionary,
} from '../../api'
import type {
  OfficialPronunciationRule,
  PronunciationDictionary,
} from '../../types'

const MAX_RULES = 100
const MAX_NAME = 40

interface DraftRule {
  id: number
  word: string
  type: 'alias' | 'phoneme'
  value: string
}

interface Draft {
  id?: number
  name: string
  rules: DraftRule[]
}

interface OfficialDictionaryPickerProps {
  model: string
  group: string
  value?: string
  onChange: (dictId: string | undefined) => void
}

let nextDraftId = 0

function blankRule(): DraftRule {
  return { id: ++nextDraftId, word: '', type: 'alias', value: '' }
}

function toDraft(dictionary: PronunciationDictionary): Draft {
  return {
    id: dictionary.id,
    name: dictionary.name,
    rules: (dictionary.rules ?? []).map((rule) => ({
      id: ++nextDraftId,
      word: rule.string_to_replace ?? '',
      type: rule.type === 'phoneme' ? 'phoneme' : 'alias',
      value:
        rule.type === 'phoneme' ? (rule.phoneme ?? '') : (rule.alias ?? ''),
    })),
  }
}

function toRules(rules: DraftRule[]): OfficialPronunciationRule[] {
  return rules.map((rule) => {
    const word = rule.word.trim()
    const value = rule.value.trim()
    if (rule.type === 'phoneme') {
      return {
        string_to_replace: word,
        type: 'phoneme',
        phoneme: value,
        alphabet: 'ipa',
      }
    }
    return { string_to_replace: word, type: 'alias', alias: value }
  })
}

/**
 * Saved pronunciation dictionaries. Unlike the local replacement list above,
 * these live on the official account: the same rules apply on every device,
 * and phoneme rules can say a word exactly as IPA describes it.
 */
export function OfficialDictionaryPicker({
  model,
  group,
  value,
  onChange,
}: OfficialDictionaryPickerProps) {
  const { t } = useTranslation()
  const [items, setItems] = useState<PronunciationDictionary[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [draft, setDraft] = useState<Draft | null>(null)
  const [saving, setSaving] = useState(false)
  const [pendingDelete, setPendingDelete] =
    useState<PronunciationDictionary | null>(null)
  const [deleting, setDeleting] = useState(false)

  // The parent passes inline callbacks; keep them out of the fetch dependency
  // so loading the list cannot trigger itself.
  const selectedRef = useRef(value)
  selectedRef.current = value
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const list = await listPronunciationDictionaries(model, group)
      setItems(list)
      setError('')
      if (
        selectedRef.current &&
        !list.some((item) => item.dict_id === selectedRef.current)
      ) {
        onChangeRef.current(undefined)
      }
    } catch (err) {
      setError(await describeSpeechError(err))
    } finally {
      setLoading(false)
    }
  }, [model, group])

  useEffect(() => {
    void load()
  }, [load])

  const selected = items.find((item) => item.dict_id === value)

  const updateDraftRule = (id: number, patch: Partial<DraftRule>) => {
    setDraft((current) =>
      current
        ? {
            ...current,
            rules: current.rules.map((rule) =>
              rule.id === id ? { ...rule, ...patch } : rule
            ),
          }
        : current
    )
  }

  const draftUsable = Boolean(
    draft &&
    draft.name.trim() &&
    draft.rules.length > 0 &&
    draft.rules.every((rule) => rule.word.trim() && rule.value.trim())
  )

  const save = async () => {
    if (!draft || !draftUsable) return
    setSaving(true)
    try {
      const saved = await savePronunciationDictionary(model, group, {
        id: draft.id,
        name: draft.name.trim(),
        rules: toRules(draft.rules),
      })
      toast.success(draft.id ? t('Dictionary saved') : t('Dictionary created'))
      setDraft(null)
      await load()
      if (saved?.dict_id) onChangeRef.current(saved.dict_id)
    } catch (err) {
      await toastSpeechError(err)
    } finally {
      setSaving(false)
    }
  }

  const remove = async () => {
    if (!pendingDelete) return
    setDeleting(true)
    try {
      await deletePronunciationDictionary(model, group, pendingDelete.id)
      toast.success(t('Dictionary deleted'))
      if (pendingDelete.dict_id === value) onChangeRef.current(undefined)
      setPendingDelete(null)
      await load()
    } catch (err) {
      await toastSpeechError(err)
    } finally {
      setDeleting(false)
    }
  }

  const selectItems = [
    { label: t('Not using a dictionary'), value: '__none__' },
    ...items.map((item) => ({
      label: `${item.name}（${item.rule_count}）`,
      value: item.dict_id,
    })),
  ]

  return (
    <div className='space-y-2 border-t pt-3'>
      <div className='flex flex-wrap items-center justify-between gap-2'>
        <div>
          <p className='text-xs font-medium'>
            {t('Official pronunciation dictionary')}
          </p>
          <p className='text-muted-foreground text-[11px]'>
            {t(
              'Saved on the official account, so it works on every device. Only the 语音-官方 group can use it.'
            )}
          </p>
        </div>
        <Button
          size='sm'
          variant='outline'
          disabled={items.length >= 10}
          onClick={() => setDraft({ name: '', rules: [blankRule()] })}
        >
          <Plus className='size-4' />
          {t('New dictionary')}
        </Button>
      </div>

      {error ? <p className='text-destructive text-xs'>{error}</p> : null}

      {loading ? (
        <p className='text-muted-foreground flex items-center gap-2 text-xs'>
          <Loader2 className='size-3 animate-spin' />
          {t('Loading…')}
        </p>
      ) : (
        <div className='flex flex-wrap items-center gap-2'>
          <Select
            items={selectItems}
            value={value ?? '__none__'}
            onValueChange={(next) =>
              onChangeRef.current(
                !next || next === '__none__' ? undefined : next
              )
            }
          >
            <SelectTrigger size='sm' className='min-w-40 flex-1'>
              <SelectValue placeholder={t('Not using a dictionary')} />
            </SelectTrigger>
            <SelectContent>
              {selectItems.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {selected ? (
            <Button
              size='icon'
              variant='ghost'
              className='size-7 shrink-0'
              aria-label={t('Edit dictionary')}
              title={t('Edit dictionary')}
              onClick={() => setDraft(toDraft(selected))}
            >
              <Pencil className='size-4' />
            </Button>
          ) : null}
          {selected ? (
            <Button
              size='icon'
              variant='ghost'
              className='size-7 shrink-0'
              aria-label={t('Delete dictionary')}
              title={t('Delete dictionary')}
              onClick={() => setPendingDelete(selected)}
            >
              <Trash2 className='size-4' />
            </Button>
          ) : null}
        </div>
      )}

      <Dialog
        open={draft !== null}
        onOpenChange={(open) => {
          if (!open && !saving) setDraft(null)
        }}
        title={draft?.id ? t('Edit dictionary') : t('New dictionary')}
        description={t(
          'One rule per line: write the word and how it should be said, or give it IPA. Rules apply to the text you generate, not to the editor.'
        )}
        contentClassName='sm:max-w-lg'
        bodyClassName='space-y-3'
        footer={
          <>
            <Button variant='outline' onClick={() => setDraft(null)}>
              {t('Cancel')}
            </Button>
            <Button
              disabled={!draftUsable || saving}
              onClick={() => void save()}
            >
              {saving ? <Loader2 className='size-4 animate-spin' /> : null}
              {t('Save')}
            </Button>
          </>
        }
      >
        <Input
          aria-label={t('Dictionary name')}
          maxLength={MAX_NAME}
          placeholder={t('Dictionary name')}
          value={draft?.name ?? ''}
          onChange={(event) =>
            setDraft((current) =>
              current ? { ...current, name: event.target.value } : current
            )
          }
        />
        <div className='space-y-2'>
          {(draft?.rules ?? []).map((rule) => (
            <div className='flex flex-wrap items-center gap-2' key={rule.id}>
              <Input
                aria-label={t('Text to replace')}
                className='h-8 min-w-24 flex-1'
                maxLength={64}
                placeholder={t('Text to replace')}
                value={rule.word}
                onChange={(event) =>
                  updateDraftRule(rule.id, { word: event.target.value })
                }
              />
              <Select
                items={[
                  { label: t('Say instead'), value: 'alias' },
                  { label: t('IPA'), value: 'phoneme' },
                ]}
                value={rule.type}
                onValueChange={(next) =>
                  updateDraftRule(rule.id, {
                    type: next === 'phoneme' ? 'phoneme' : 'alias',
                  })
                }
              >
                <SelectTrigger size='sm' className='w-28'>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value='alias'>{t('Say instead')}</SelectItem>
                  <SelectItem value='phoneme'>{t('IPA')}</SelectItem>
                </SelectContent>
              </Select>
              <Input
                aria-label={
                  rule.type === 'phoneme' ? t('IPA') : t('Say instead')
                }
                className='h-8 min-w-28 flex-1'
                maxLength={200}
                placeholder={
                  rule.type === 'phoneme' ? 'təˈmɑːtoʊ' : t('Say instead')
                }
                value={rule.value}
                onChange={(event) =>
                  updateDraftRule(rule.id, { value: event.target.value })
                }
              />
              <Button
                size='icon'
                variant='ghost'
                aria-label={t('Remove rule')}
                disabled={(draft?.rules.length ?? 0) <= 1}
                onClick={() =>
                  setDraft((current) =>
                    current
                      ? {
                          ...current,
                          rules: current.rules.filter(
                            (item) => item.id !== rule.id
                          ),
                        }
                      : current
                  )
                }
              >
                <Trash2 className='size-4' />
              </Button>
            </div>
          ))}
          <Button
            size='sm'
            variant='outline'
            disabled={(draft?.rules.length ?? 0) >= MAX_RULES}
            onClick={() =>
              setDraft((current) =>
                current
                  ? { ...current, rules: [...current.rules, blankRule()] }
                  : current
              )
            }
          >
            <Plus className='size-4' />
            {t('Add rule')}
          </Button>
        </div>
      </Dialog>

      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null)
        }}
        title={t('Delete this dictionary?')}
        desc={t(
          'The rules are removed from the official account. Text you generated before is not affected.'
        )}
        destructive
        confirmText={t('Delete')}
        isLoading={deleting}
        handleConfirm={() => void remove()}
      />
    </div>
  )
}
