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
import type { ComponentProps } from 'react'

import type { CreatorDestination } from './catalog'

type CreatorToolLinkProps = Omit<ComponentProps<'a'>, 'href'> & {
  destination: CreatorDestination
  preload?: false
}

export function CreatorToolLink({
  destination,
  preload,
  ...props
}: CreatorToolLinkProps) {
  if ('tool' in destination) {
    return (
      <Link
        {...props}
        to='/voice-studio'
        search={{ tool: destination.tool }}
        preload={preload}
      />
    )
  }

  return <Link {...props} to={destination.path} preload={preload} />
}
