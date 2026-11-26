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
import { Globe } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { CopyButton } from '@/components/copy-button'
import { Button } from '@/components/ui/button'
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from '@/components/ui/popover'

import { useApiAddresses } from '../hooks/use-api-addresses'

/**
 * Always-visible base URL above the key list. The address used to be reachable
 * only inside the "API Addresses" popover, which most users never opened, so
 * they had to guess what to paste into their client.
 */
export function ApiBaseUrlBar() {
  const { t } = useTranslation()
  const { addresses } = useApiAddresses()
  const primary = addresses[0]
  const others = addresses.slice(1)

  return (
    <div className='bg-muted/40 flex min-w-0 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border px-2.5 py-1.5'>
      <Globe
        className='text-muted-foreground size-3.5 shrink-0'
        aria-hidden='true'
      />
      <span className='text-muted-foreground shrink-0 text-xs font-medium'>
        {t('API Base URL')}
      </span>
      <code
        className='min-w-0 flex-1 truncate text-xs select-text'
        title={primary.url}
      >
        {primary.url}
      </code>
      <CopyButton
        value={primary.url}
        size='sm'
        className='size-6'
        tooltip={t('Copy API URL')}
        aria-label={`${t('Copy API URL')}: ${primary.url}`}
      />
      {others.length > 0 && (
        <Popover>
          <PopoverTrigger
            render={
              <Button
                variant='ghost'
                size='sm'
                className='text-muted-foreground h-6 shrink-0 px-1.5 text-xs'
              />
            }
          >
            {t('{{count}} more addresses', { count: others.length })}
          </PopoverTrigger>
          <PopoverContent
            align='end'
            className='w-80 max-w-[calc(100vw-2rem)] space-y-2'
          >
            <PopoverTitle>{t('API Addresses')}</PopoverTitle>
            <ul className='space-y-2'>
              {others.map((address) => (
                <li
                  key={address.url}
                  className='flex items-start gap-2 rounded-md border p-2'
                >
                  <div className='min-w-0 flex-1'>
                    <p className='text-xs font-medium'>{address.route}</p>
                    <code className='text-muted-foreground block text-xs break-all'>
                      {address.url}
                    </code>
                    {address.description && (
                      <p className='text-muted-foreground mt-0.5 text-xs break-words'>
                        {address.description}
                      </p>
                    )}
                  </div>
                  <CopyButton
                    value={address.url}
                    size='sm'
                    className='size-6'
                    tooltip={t('Copy API URL')}
                    aria-label={`${t('Copy API URL')}: ${address.url}`}
                  />
                </li>
              ))}
            </ul>
          </PopoverContent>
        </Popover>
      )}
    </div>
  )
}
