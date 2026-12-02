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
import { createFileRoute, redirect, useLocation } from '@tanstack/react-router'
import { z } from 'zod'

import { Main } from '@/components/layout'
import { VoiceStudio } from '@/features/voice-studio'
import { isCreatorStudio } from '@/lib/creator-studio'
import { isSidebarModuleEnabled } from '@/lib/nav-modules'

export const Route = createFileRoute('/_authenticated/voice-studio/')({
  validateSearch: z.object({
    tool: z
      .enum([
        'single',
        'works',
        'tts',
        'dialogue',
        'sfx',
        'isolation',
        'stt',
        'changer',
        'dubbing',
      ])
      .optional()
      .catch(undefined),
  }),
  beforeLoad: () => {
    if (!isSidebarModuleEnabled('chat', 'voice')) {
      throw redirect({ to: isCreatorStudio ? '/' : '/dashboard' })
    }
  },
  component: VoiceStudioPage,
})

function VoiceStudioPage() {
  const { tool } = Route.useSearch()
  const creatorState = useLocation({
    select: ({ state }) => (isCreatorStudio ? state : undefined),
  })

  return (
    <Main className='p-0'>
      <VoiceStudio
        tool={tool}
        requestedVoiceId={creatorState?.creatorVoiceId}
        requestedVoiceSelection={creatorState?.creatorVoiceSelection}
        initialDraft={creatorState?.creatorSpeechDraft}
      />
    </Main>
  )
}
