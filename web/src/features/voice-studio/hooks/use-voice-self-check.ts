/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { synthesizeSpeech } from '@/features/playground/api'

import type { VoiceTuningEffects, VoiceTuningSettings } from '../api'
import {
  fromTuningEffects,
  fromTuningSettings,
  VOICE_SELF_CHECK_TEXT,
} from '../lib/voice-tuning'

export interface VoiceSelfCheckTarget {
  id: string
  model: string
  voiceId: string
  group: string
  settings: VoiceTuningSettings
  effects: VoiceTuningEffects
  dictionaryIds: string[]
}

// One real synthesis with the saved tuning is the only proof that a profile or
// character binding actually works: the stored document is applied by the
// relay, not by this page, so a shape the relay rejects only shows up here.
export function useVoiceSelfCheck() {
  const { t } = useTranslation()
  const [checkingId, setCheckingId] = useState<string | null>(null)
  const [check, setCheck] = useState<{ id: string; url?: string } | null>(null)

  const run = async (target: VoiceSelfCheckTarget) => {
    if (check?.url) URL.revokeObjectURL(check.url)
    setCheckingId(target.id)
    setCheck(null)
    try {
      const blob = await synthesizeSpeech(
        target.model,
        VOICE_SELF_CHECK_TEXT,
        target.voiceId,
        fromTuningSettings(target.settings),
        undefined,
        undefined,
        target.group,
        target.dictionaryIds,
        fromTuningEffects(target.effects)
      )
      setCheck({ id: target.id, url: URL.createObjectURL(blob) })
      toast.success(t('Synthesis succeeded: the profile is in effect.'))
    } catch (error) {
      toast.error((error as Error).message)
    } finally {
      setCheckingId(null)
    }
  }

  return { checkingId, check, run }
}
