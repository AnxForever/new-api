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
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { SectionPageLayout } from '@/components/layout'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'

import { TicketList } from './components/ticket-list'
import { TranscriptsPanel } from './components/transcripts-panel'

type InboxTab = 'tickets' | 'transcripts'

export function SupportInbox() {
  const { t } = useTranslation()
  const [tab, setTab] = useState<InboxTab>('tickets')

  return (
    <SectionPageLayout>
      <SectionPageLayout.Title>{t('Support inbox')}</SectionPageLayout.Title>
      <SectionPageLayout.Content>
        <div className='flex h-full min-h-0 flex-col gap-3'>
          <Tabs
            value={tab}
            onValueChange={(value) => setTab(value as InboxTab)}
          >
            <TabsList variant='line'>
              <TabsTrigger value='tickets'>{t('Tickets')}</TabsTrigger>
              <TabsTrigger value='transcripts'>
                {t('Conversation records')}
              </TabsTrigger>
            </TabsList>
          </Tabs>
          {tab === 'tickets' ? <TicketList /> : <TranscriptsPanel />}
        </div>
      </SectionPageLayout.Content>
    </SectionPageLayout>
  )
}
