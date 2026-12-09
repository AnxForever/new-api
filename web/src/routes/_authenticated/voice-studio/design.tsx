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
import { createFileRoute, redirect } from '@tanstack/react-router'
import { z } from 'zod'

import { Main } from '@/components/layout'
import { VoiceDesignWorkspace } from '@/features/voice-studio/design'
import { isCreatorStudio } from '@/lib/creator-studio'
import { isSidebarModuleEnabled } from '@/lib/nav-modules'

export const Route = createFileRoute('/_authenticated/voice-studio/design')({
  validateSearch: z.object({
    mode: z.enum(['design', 'remix']).optional().catch(undefined),
  }),
  beforeLoad: () => {
    if (!isSidebarModuleEnabled('chat', 'voice')) {
      throw redirect({ to: isCreatorStudio ? '/' : '/dashboard' })
    }
    if (!isCreatorStudio) {
      throw redirect({ to: '/voice-studio' })
    }
  },
  component: VoiceDesignRoute,
})

function VoiceDesignRoute() {
  const { mode } = Route.useSearch()
  return (
    <Main className='p-0'>
      <VoiceDesignWorkspace mode={mode} />
    </Main>
  )
}
