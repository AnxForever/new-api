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
import { useTranslation } from 'react-i18next'

import { CopyButton } from '@/components/copy-button'
import { Card, CardContent } from '@/components/ui/card'

// Temporary WeChat-only path: the aggregated gateway has no WeChat channel
// yet, so a caller who can only use WeChat pays the owner's reward code and
// the quota is credited by hand. The image ships in web/public.
const REWARD_QR = '/wechat-reward.png'
const SUPPORT_GROUP = '1061510738'

export function WechatRewardCard(props: { userId?: number }) {
  const { t } = useTranslation()
  const idText = props.userId ? String(props.userId) : ''
  return (
    <Card
      id='wallet-wechat-reward'
      data-card-hover='false'
      className='bg-muted/20 scroll-mt-4 py-0'
    >
      <CardContent className='grid gap-4 p-3 sm:p-4 lg:grid-cols-[220px_minmax(0,1fr)] lg:items-center'>
        <img
          alt={t('WeChat reward QR code')}
          className='mx-auto w-full max-w-[220px] rounded-lg border bg-white'
          src={REWARD_QR}
        />
        <div className='space-y-3'>
          <div>
            <h3 className='text-base font-medium'>
              {t('WeChat reward QR top-up')}
            </h3>
            <p className='text-muted-foreground text-sm'>
              {t(
                'Only have WeChat Pay? Until the WeChat channel is approved, scan the reward code and the owner credits you by hand.'
              )}
            </p>
          </div>
          {idText ? (
            <div className='flex flex-wrap items-center gap-2 text-sm'>
              <span className='text-muted-foreground'>{t('Your user ID')}</span>
              <span className='font-mono text-base font-medium'>{idText}</span>
              <CopyButton
                aria-label={t('Copy user ID')}
                size='sm'
                tooltip={t('Copy user ID')}
                value={idText}
                variant='outline'
              >
                {t('Copy user ID')}
              </CopyButton>
            </div>
          ) : null}
          <ol className='list-decimal space-y-1 pl-4 text-sm'>
            <li>{t('Scan the code and pay any amount.')}</li>
            <li>
              {t(
                'Put your user ID in the payment note (the number at the top of your profile).'
              )}
            </li>
            <li>{t('The owner checks it and adds the quota by hand.')}</li>
          </ol>
          <p className='flex flex-wrap items-center gap-2 text-sm'>
            <span>{t('After-sales QQ group')}:</span>
            <span className='font-mono font-medium'>{SUPPORT_GROUP}</span>
            <CopyButton
              aria-label={t('Copy QQ group number')}
              size='sm'
              tooltip={t('Copy QQ group number')}
              value={SUPPORT_GROUP}
              variant='outline'
            >
              {t('Copy QQ group number')}
            </CopyButton>
          </p>
          <p className='text-muted-foreground text-xs'>
            {t(
              'Manual credit usually takes a few minutes to a few hours. Use Alipay when you need it right away.'
            )}
          </p>
        </div>
      </CardContent>
    </Card>
  )
}
