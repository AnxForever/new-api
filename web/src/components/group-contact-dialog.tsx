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
import { Copy01Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useMatches } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

// The QQ group newcomers are pointed at. The dialog opens once after the page
// settles. "Got it" keeps it away for good, which is what most people mean by
// dismissing it; the X, Esc and clicking outside only close it for this visit.
const GROUP_ID = '1061510738'
const GROUP_QR =
  'https://img.anxforever.cn/announcements/qq-group-1061510738-v3.webp'
const HIDDEN_KEY = 'anx-group-dialog-hidden'
const CLOSED_KEY = 'anx-group-dialog-closed'
const OPEN_DELAY_MS = 1200

function readFlag(store: 'local' | 'session', key: string): boolean {
  const target = store === 'local' ? window.localStorage : window.sessionStorage
  try {
    return target.getItem(key) === '1'
  } catch {
    // Private mode or blocked storage: treat it as not set.
    return false
  }
}

function writeFlag(store: 'local' | 'session', key: string) {
  const target = store === 'local' ? window.localStorage : window.sessionStorage
  try {
    target.setItem(key, '1')
  } catch {
    // The dialog simply comes back next time.
  }
}

function shouldOpen(): boolean {
  return !readFlag('local', HIDDEN_KEY) && !readFlag('session', CLOSED_KEY)
}

export function GroupContactDialog() {
  const isAuthRoute = useMatches({
    select: (matches) => matches.some((match) => match.routeId === '/(auth)'),
  })
  return isAuthRoute ? null : <GroupContactPrompt />
}

function GroupContactPrompt() {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (!shouldOpen()) return
    const timer = window.setTimeout(() => setOpen(true), OPEN_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [])

  // Dismissing with the X, Esc or a click outside is "not now"; the single
  // "got it" button below records the permanent opt-out before closing.
  const closeForVisit = () => {
    writeFlag('session', CLOSED_KEY)
    setOpen(false)
  }

  const hideForGood = () => {
    writeFlag('local', HIDDEN_KEY)
    setOpen(false)
  }

  const copyGroupId = async () => {
    try {
      await navigator.clipboard.writeText(GROUP_ID)
      toast.success(t('Group number copied'))
    } catch {
      toast.error(t('Copy failed, copy it manually'))
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) setOpen(true)
        else closeForVisit()
      }}
    >
      <DialogContent className='sm:max-w-sm'>
        <DialogHeader>
          <DialogTitle>{t('Join our QQ group')}</DialogTitle>
          <DialogDescription>
            {t(
              'Channel, model, top-up and client questions all go in the group; the site owner is there too.'
            )}
          </DialogDescription>
        </DialogHeader>
        <div className='flex flex-col items-center gap-3'>
          <img
            src={GROUP_QR}
            alt={t('QQ group QR code')}
            className='w-52 rounded-lg border'
            loading='lazy'
          />
          <p className='text-muted-foreground text-xs'>
            {t('Scan with QQ or search the number to join')}
          </p>
          <div className='flex items-baseline gap-2'>
            <span className='text-muted-foreground text-sm'>
              {t('Group number')}
            </span>
            <span className='font-mono text-base font-semibold tracking-wide'>
              {GROUP_ID}
            </span>
          </div>
        </div>
        <DialogFooter>
          <Button variant='outline' onClick={copyGroupId}>
            <HugeiconsIcon icon={Copy01Icon} strokeWidth={2} />
            {t('Copy group number')}
          </Button>
          <Button onClick={hideForGood}>{t('Got it')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
