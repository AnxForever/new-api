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
import { useQuery } from '@tanstack/react-query'
import { MessageCircle } from 'lucide-react'
import { lazy, Suspense, useCallback, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { LoadingState } from '@/components/loading-state'
import { Button } from '@/components/ui/button'
import { statusQueryOptions } from '@/lib/status-query'
import { useAuthStore } from '@/stores/auth-store'

const AssistantPanel = lazy(() => import('./assistant-panel'))

export function AssistantLauncher() {
  const { t } = useTranslation()
  const { data: status } = useQuery(statusQueryOptions)
  const userId = useAuthStore((state) => state.auth.user?.id)
  const sessionId = useAuthStore((state) => state.auth.session?.sid)
  const [open, setOpen] = useState(false)
  const launcher = useRef<HTMLButtonElement>(null)
  const close = useCallback(() => {
    setOpen(false)
    launcher.current?.focus()
  }, [])
  if (status?.assistant_enabled !== true) return null

  return (
    <>
      <Button
        ref={launcher}
        size='icon'
        className='fixed right-6 bottom-6 z-[70] size-12 rounded-full shadow-lg print:hidden'
        style={import.meta.env.DEV ? { bottom: '5rem' } : undefined}
        aria-label={t('AI Assistant')}
        aria-expanded={open}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <MessageCircle className='size-5' aria-hidden='true' />
      </Button>
      {open && (
        <Suspense
          fallback={
            <div
              role='status'
              className='bg-background fixed right-6 bottom-24 z-[75] rounded-lg border px-4 py-3 shadow-lg'
            >
              <LoadingState inline size='sm' message={t('Loading...')} />
            </div>
          }
        >
          <AssistantPanel
            key={`${userId ?? 'guest'}:${sessionId ?? ''}`}
            onClose={close}
            writeEnabled={status.assistant_write_enabled === true}
            dailyLimit={
              typeof status.assistant_daily_limit === 'number'
                ? status.assistant_daily_limit
                : undefined
            }
          />
        </Suspense>
      )}
    </>
  )
}
