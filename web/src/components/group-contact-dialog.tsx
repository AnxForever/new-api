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
// settles and stays away for a week after it is closed, so a returning user is
// not met by it on every page.
const GROUP_ID = '1061510738'
const GROUP_QR =
  'https://img.anxforever.cn/announcements/qq-group-1061510738-v3.webp'
const STORAGE_KEY = 'anx-group-dialog-dismissed-at'
const QUIET_MS = 7 * 24 * 60 * 60 * 1000
const OPEN_DELAY_MS = 1200

function dismissedRecently(): boolean {
  try {
    const at = Number(window.localStorage.getItem(STORAGE_KEY) || 0)
    return Number.isFinite(at) && at > 0 && Date.now() - at < QUIET_MS
  } catch {
    // Private mode or blocked storage: treat it as first visit.
    return false
  }
}

function rememberDismissal() {
  try {
    window.localStorage.setItem(STORAGE_KEY, String(Date.now()))
  } catch {
    // The dialog simply comes back next visit.
  }
}

export function GroupContactDialog() {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (dismissedRecently()) return
    const timer = window.setTimeout(() => setOpen(true), OPEN_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [])

  const close = () => {
    rememberDismissal()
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
        if (!next) rememberDismissal()
        setOpen(next)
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
          <Button onClick={close}>{t('Got it')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
