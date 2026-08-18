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
import type { Row } from '@tanstack/react-table'
import { Ban, CircleCheck, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip'

import { updateInvitationCodeStatus } from '../api'
import {
  ERROR_MESSAGES,
  INVITATION_CODE_STATUS,
  SUCCESS_MESSAGES,
} from '../constants'
import { invitationCodeSchema } from '../types'
import { useInvitationCodes } from './invitation-codes-provider'

interface DataTableRowActionsProps<TData> {
  row: Row<TData>
}

export function DataTableRowActions<TData>({
  row,
}: DataTableRowActionsProps<TData>) {
  const { t } = useTranslation()
  const invitationCode = invitationCodeSchema.parse(row.original)
  const { setCurrentRow, setOpen, triggerRefresh } = useInvitationCodes()
  const [isUpdating, setIsUpdating] = useState(false)

  // 已核销的码不能再切换状态——后端也会拒绝，这里同步隐藏按钮避免无效点击。
  const isUsed = invitationCode.status === INVITATION_CODE_STATUS.USED
  const isDisabled = invitationCode.status === INVITATION_CODE_STATUS.DISABLED
  const nextStatus = isDisabled
    ? INVITATION_CODE_STATUS.VALID
    : INVITATION_CODE_STATUS.DISABLED
  const toggleLabel = isDisabled ? t('Enable') : t('Disable')

  async function handleToggleStatus() {
    setIsUpdating(true)
    try {
      const res = await updateInvitationCodeStatus(
        invitationCode.id,
        nextStatus
      )
      if (res?.success) {
        toast.success(t(SUCCESS_MESSAGES.INVITATION_CODE_STATUS_UPDATED))
        triggerRefresh()
        return
      }
      toast.error(res?.message || t(ERROR_MESSAGES.STATUS_UPDATE_FAILED))
    } catch {
      toast.error(t(ERROR_MESSAGES.STATUS_UPDATE_FAILED))
    } finally {
      setIsUpdating(false)
    }
  }

  return (
    <div className='-ml-1.5 flex items-center gap-1'>
      {!isUsed && (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant='ghost'
                size='icon-sm'
                onClick={handleToggleStatus}
                disabled={isUpdating}
                aria-label={toggleLabel}
              />
            }
          >
            {isDisabled ? <CircleCheck /> : <Ban />}
          </TooltipTrigger>
          <TooltipContent>{toggleLabel}</TooltipContent>
        </Tooltip>
      )}

      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant='ghost'
              size='icon-sm'
              onClick={() => {
                setCurrentRow(invitationCode)
                setOpen('delete')
              }}
              aria-label={t('Delete')}
            />
          }
        >
          <Trash2 className='text-destructive' />
        </TooltipTrigger>
        <TooltipContent>{t('Delete')}</TooltipContent>
      </Tooltip>
    </div>
  )
}
