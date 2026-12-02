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
import { Link } from '@tanstack/react-router'
import i18next from 'i18next'
import { toast } from 'sonner'

import { explainSpeechError } from '../api'

const TOP_UP_TOAST_ID = 'speech-top-up'

/**
 * Show a failed generation. When the shared relay balance ran out, the toast
 * carries a top-up link so the user is one tap from the wallet.
 */
export async function toastSpeechError(error: unknown): Promise<void> {
  const { message, needsTopUp } = await explainSpeechError(error)
  if (!needsTopUp) {
    toast.error(message)
    return
  }
  toast.error(message, {
    id: TOP_UP_TOAST_ID,
    duration: 10_000,
    action: (
      <Link
        to='/wallet'
        data-button=''
        data-action=''
        onClick={() => toast.dismiss(TOP_UP_TOAST_ID)}
      >
        {i18next.t('Top-up')}
      </Link>
    ),
  })
}
