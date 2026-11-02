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
import { Plus, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

import {
  MAX_PRONUNCIATION_LENGTH,
  MAX_PRONUNCIATION_RULES,
  type PronunciationRule,
} from '../../lib/voice/speech-segments'

interface PronunciationEditorProps {
  rules: PronunciationRule[]
  onChange: (rules: PronunciationRule[]) => void
}

interface DraftRule extends PronunciationRule {
  id: number
}

let nextRuleId = 0

function toDraft(rules: PronunciationRule[]): DraftRule[] {
  return rules.map((rule) => ({ id: ++nextRuleId, ...rule }))
}

function toRules(draft: DraftRule[]): PronunciationRule[] {
  return draft.map(({ from, to }) => ({ from, to }))
}

/**
 * Editable list of literal replacements. Rules keep a local draft with stable
 * ids so typing in one row does not remount the inputs.
 */
export function PronunciationEditor({
  rules,
  onChange,
}: PronunciationEditorProps) {
  const { t } = useTranslation()
  const [draft, setDraft] = useState<DraftRule[]>(() => toDraft(rules))
  const lastEmittedRef = useRef(JSON.stringify(rules))

  useEffect(() => {
    const incoming = JSON.stringify(rules)
    // Ignore the echo of our own change; only resync when config changed
    // somewhere else (for example when persisted settings finish loading).
    if (incoming === lastEmittedRef.current) return
    lastEmittedRef.current = incoming
    setDraft(toDraft(rules))
  }, [rules])

  const commit = (next: DraftRule[]) => {
    setDraft(next)
    const nextRules = toRules(next)
    lastEmittedRef.current = JSON.stringify(nextRules)
    onChange(nextRules)
  }

  const updateRule = (id: number, patch: Partial<PronunciationRule>) => {
    commit(draft.map((rule) => (rule.id === id ? { ...rule, ...patch } : rule)))
  }

  return (
    <div className='space-y-2 border-t pt-3'>
      <div className='flex flex-wrap items-center justify-between gap-2'>
        <div>
          <p className='text-xs font-medium'>{t('Pronunciation dictionary')}</p>
          <p className='text-muted-foreground text-[11px]'>
            {t(
              'Replace words just before synthesis, for example GPT → G P T. The editor text is not changed.'
            )}
          </p>
        </div>
        <Button
          size='sm'
          variant='outline'
          disabled={draft.length >= MAX_PRONUNCIATION_RULES}
          onClick={() =>
            commit([...draft, { id: ++nextRuleId, from: '', to: '' }])
          }
        >
          <Plus className='size-4' />
          {t('Add rule')}
        </Button>
      </div>

      {draft.length === 0 ? (
        <p className='text-muted-foreground rounded-lg border border-dashed px-3 py-2 text-xs'>
          {t('No custom pronunciation yet.')}
        </p>
      ) : (
        <div className='space-y-2'>
          {draft.map((rule) => (
            <div className='flex items-center gap-2' key={rule.id}>
              <Input
                aria-label={t('Text to replace')}
                className='h-8 flex-1'
                maxLength={MAX_PRONUNCIATION_LENGTH}
                placeholder={t('Text to replace')}
                value={rule.from}
                onChange={(event) =>
                  updateRule(rule.id, { from: event.target.value })
                }
              />
              <span className='text-muted-foreground text-xs'>→</span>
              <Input
                aria-label={t('Say instead')}
                className='h-8 flex-1'
                maxLength={MAX_PRONUNCIATION_LENGTH}
                placeholder={t('Say instead')}
                value={rule.to}
                onChange={(event) =>
                  updateRule(rule.id, { to: event.target.value })
                }
              />
              <Button
                aria-label={t('Remove rule')}
                size='icon'
                variant='ghost'
                onClick={() =>
                  commit(draft.filter((item) => item.id !== rule.id))
                }
              >
                <Trash2 className='size-4' />
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
