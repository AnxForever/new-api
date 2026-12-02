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
import type { TFunction } from 'i18next'
import type { ReactNode } from 'react'

/**
 * Section definition for settings pages
 */
export type SectionDefinition<TSettings, TExtraArgs extends unknown[] = []> = {
  id: string
  titleKey: string
  build: (settings: TSettings, ...extraArgs: TExtraArgs) => ReactNode
}

type SectionNavDefinition<TSectionId extends string> = {
  id: TSectionId
  titleKey: string
}

type SectionNavConfig<TSectionId extends string> = {
  sections: readonly SectionNavDefinition<TSectionId>[]
  defaultSection: NoInfer<TSectionId>
  basePath: string
  /** 'query' = `${basePath}?section=${id}`, 'path' = `${basePath}/${id}` */
  urlStyle?: 'query' | 'path'
}

/**
 * Section registry configuration
 */
export type SectionRegistryConfig<
  TSectionId extends string,
  TSettings,
  TExtraArgs extends unknown[] = [],
> = Omit<SectionNavConfig<TSectionId>, 'sections'> & {
  sections: readonly SectionDefinition<TSettings, TExtraArgs>[]
}

export type SectionBuilders<
  TSectionId extends string,
  TSettings,
  TExtraArgs extends unknown[] = [],
> = Record<
  TSectionId,
  (settings: TSettings, ...extraArgs: TExtraArgs) => ReactNode
>

/**
 * Create the navigation half of a section registry: ids, default section and
 * sidebar items. It holds no page components, so routes and the sidebar can
 * import it without pulling every settings page into the startup bundle.
 */
export function createSectionNav<TSectionId extends string>(
  config: SectionNavConfig<TSectionId>
) {
  const { sections, defaultSection, basePath, urlStyle = 'query' } = config

  const sectionIds = sections.map((section) => section.id) as [
    TSectionId,
    ...TSectionId[],
  ]

  /**
   * Get navigation items for sidebar, with an optional badge per section
   */
  function getSectionNavItems(
    t: TFunction,
    badges?: Partial<Record<TSectionId, string>>
  ) {
    return sections.map((section) => ({
      title: t(section.titleKey),
      url:
        urlStyle === 'path'
          ? `${basePath}/${section.id}`
          : `${basePath}?section=${section.id}`,
      badge: badges?.[section.id],
    }))
  }

  return {
    sections,
    sectionIds,
    defaultSection,
    getSectionNavItems,
  }
}

/**
 * Attach page builders to a section nav. Every section id needs a builder.
 */
export function attachSectionBuilders<
  TSectionId extends string,
  TSettings,
  TExtraArgs extends unknown[] = [],
>(
  nav: ReturnType<typeof createSectionNav<TSectionId>>,
  builders: SectionBuilders<TSectionId, TSettings, TExtraArgs>
) {
  function getSectionMeta(sectionId: TSectionId) {
    const section =
      nav.sections.find((item) => item.id === sectionId) ?? nav.sections[0]
    return { ...section, build: builders[section.id] }
  }

  /**
   * Get section content by section ID
   */
  function getSectionContent(
    sectionId: TSectionId,
    settings: TSettings,
    ...extraArgs: TExtraArgs
  ) {
    return getSectionMeta(sectionId).build(settings, ...extraArgs)
  }

  return { getSectionContent, getSectionMeta }
}

/**
 * Create a section registry with helper functions
 */
export function createSectionRegistry<
  TSectionId extends string,
  TSettings,
  TExtraArgs extends unknown[] = [],
>(config: SectionRegistryConfig<TSectionId, TSettings, TExtraArgs>) {
  const sections = config.sections as readonly (SectionDefinition<
    TSettings,
    TExtraArgs
  > & { id: TSectionId })[]
  const nav = createSectionNav<TSectionId>({ ...config, sections })
  const builders = Object.fromEntries(
    sections.map((section) => [section.id, section.build])
  ) as SectionBuilders<TSectionId, TSettings, TExtraArgs>
  const { getSectionContent, getSectionMeta } = attachSectionBuilders(
    nav,
    builders
  )

  return {
    sectionIds: nav.sectionIds,
    defaultSection: nav.defaultSection,
    getSectionNavItems: nav.getSectionNavItems,
    getSectionContent,
    getSectionMeta,
  }
}
