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
import { useNavigate } from '@tanstack/react-router'
import { ArrowRight } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command'
import { useSearch } from '@/context/search-provider'

type CreatorCommandMenuProps = {
  groups: readonly {
    id: string
    label: string
    links: readonly { label: string; href: string; external?: boolean }[]
  }[]
}

export function CreatorCommandMenu(props: CreatorCommandMenuProps) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { open, setOpen } = useSearch()
  const searchLabel = t('Search')
  const placeholder = t('Type a command or search...')

  return (
    <CommandDialog
      modal
      open={open}
      onOpenChange={setOpen}
      title={searchLabel}
      description={placeholder}
    >
      <Command label={searchLabel}>
        <CommandInput placeholder={placeholder} />
        <CommandList>
          <CommandEmpty>{t('No results found.')}</CommandEmpty>
          {props.groups
            .filter((group) => group.links.length > 0)
            .map((group) => (
              <CommandGroup key={group.id} heading={group.label}>
                {group.links.map((link) => (
                  <CommandItem
                    key={link.href}
                    value={`${group.id}:${link.href}`}
                    keywords={[link.label]}
                    onSelect={() => {
                      setOpen(false)
                      void navigate({
                        href: link.href,
                        reloadDocument: link.external,
                      })
                    }}
                  >
                    <ArrowRight
                      aria-hidden='true'
                      className='text-muted-foreground size-3'
                    />
                    {link.label}
                  </CommandItem>
                ))}
              </CommandGroup>
            ))}
        </CommandList>
      </Command>
    </CommandDialog>
  )
}
