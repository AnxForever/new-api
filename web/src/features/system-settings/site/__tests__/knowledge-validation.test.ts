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
import { webcrypto } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  editKnowledgeEntry,
  importPublicFAQs,
  importVoiceHelpDrafts,
  knowledgeContentSchema,
  knowledgeReviewHash,
  parseKnowledgeEntries,
  validateKnowledgeReviews,
  validKnowledgeSourceURL,
  type AssistantKnowledgeEntry,
} from '../assistant-knowledge'
import voiceHelpDrafts from '../assistant-voice-help-drafts.json'

const reviewed: AssistantKnowledgeEntry = {
  id: 'help-studio',
  title: '生图工作台 <指南>',
  content: '第一行\nSecond line < > & 🎨',
  source_url: '/studio/',
  revision: 2,
  reviewed_at: '2026-11-11T00:00:00.000Z',
  keywords: ['生图', 'image generation'],
  reviewed_hash:
    '86dd6364ed59afc55263a69ddd5b94731a3a42959b54757cb459003c0689de59',
}
const draft = {
  id: 'help',
  title: 'Public help',
  content: 'A public guide.',
  revision: 1,
}
const reviewedV2: AssistantKnowledgeEntry = {
  id: 'voice-setup',
  title: '音色配置 <指南>',
  content: '先确认客户端协议。\nKeep < > & 🎨',
  source_url: '/voices',
  revision: 3,
  reviewed_at: '2026-11-11T00:00:00.000Z',
  kind: 'procedure',
  scope: {
    surfaces: ['site', 'third_party'],
    tasks: ['voice_clone', 'voice_client'],
    protocols: ['openai_tts'],
    voice_origins: ['own_clone'],
  },
  requires: ['client_protocol', 'voice_origin'],
  keywords: ['音色', 'voice setup'],
  reviewed_hash:
    '78dbe5956d9f87d228b68ae8d1c8e7ff03e181ae23448324f6740b888f4d247c',
}

beforeEach(() => vi.stubGlobal('crypto', webcrypto))
afterEach(() => vi.unstubAllGlobals())

describe('knowledge validation and review contract', () => {
  it('matches the Go UTF-8 hash vector with Chinese, emoji, HTML characters, and newlines', async () => {
    expect(await knowledgeReviewHash(reviewed)).toBe(reviewed.reviewed_hash)
    await expect(
      validateKnowledgeReviews(
        parseKnowledgeEntries(JSON.stringify([reviewed]))
      )
    ).resolves.toBeUndefined()
  })

  it('matches the v2 metadata hash vector and keeps the legacy v1 digest unchanged', async () => {
    expect(await knowledgeReviewHash(reviewedV2)).toBe(reviewedV2.reviewed_hash)
    expect(await knowledgeReviewHash(reviewed)).toBe(reviewed.reviewed_hash)
    await expect(
      validateKnowledgeReviews(
        parseKnowledgeEntries(JSON.stringify([reviewedV2]))
      )
    ).resolves.toBeUndefined()
  })

  it.each([
    { kind: null },
    { kind: '' },
    { kind: 'unknown' },
    { scope: null },
    { scope: {} },
    { scope: { surfaces: [] } },
    { scope: { surfaces: ['site', 'site'] } },
    { scope: { tasks: ['voice_unknown'] } },
    { scope: { protocols: null } },
    { scope: { voice_origins: ['external_shared', 'external_shared'] } },
    { scope: { unknown: ['site'] } },
    { requires: null },
    { requires: [] },
    { requires: ['client_protocol', 'client_protocol'] },
    { requires: ['unknown'] },
  ])(
    'rejects malformed optional metadata rather than treating it as general guidance: %j',
    (metadata) => {
      expect(() =>
        parseKnowledgeEntries(JSON.stringify([{ ...draft, ...metadata }]))
      ).toThrow()
    }
  )

  it('binds every metadata category and its array order to the review', async () => {
    const changes: Partial<AssistantKnowledgeEntry>[] = [
      { kind: 'conditions' },
      { scope: { ...reviewedV2.scope, surfaces: ['third_party', 'site'] } },
      { scope: { ...reviewedV2.scope, tasks: ['voice_library'] } },
      { scope: { ...reviewedV2.scope, protocols: ['elevenlabs'] } },
      { scope: { ...reviewedV2.scope, voice_origins: ['external_shared'] } },
      { requires: ['voice_origin', 'client_protocol'] },
    ]
    for (const change of changes) {
      await expect(
        validateKnowledgeReviews([{ ...reviewedV2, ...change }])
      ).rejects.toThrow('new review')
    }
  })

  it('invalidates review and increments the version for metadata-only changes', async () => {
    const changed = await editKnowledgeEntry(
      reviewedV2,
      { ...reviewedV2, kind: 'conditions' },
      false
    )
    expect(changed).toMatchObject({
      id: reviewedV2.id,
      title: reviewedV2.title,
      content: reviewedV2.content,
      revision: 4,
      kind: 'conditions',
    })
    expect(changed.reviewed_at).toBeUndefined()
    expect(changed.reviewed_hash).toBeUndefined()
    const withoutMetadata = await editKnowledgeEntry(
      reviewedV2,
      {
        title: reviewedV2.title,
        content: reviewedV2.content,
        source_url: reviewedV2.source_url,
        keywords: reviewedV2.keywords,
      },
      false
    )
    expect(withoutMetadata.revision).toBe(4)
    expect(withoutMetadata.scope).toBeUndefined()
    expect(withoutMetadata.requires).toBeUndefined()
  })

  it.each([
    { title: 'Changed title' },
    { content: 'Changed content' },
    { source_url: '/docs/' },
    { revision: 3 },
    { keywords: ['image generation', '生图'] },
    { reviewed_at: '2026-11-12T00:00:00.000Z' },
  ])('rejects an old review after changing %j', async (change) => {
    await expect(
      validateKnowledgeReviews([{ ...reviewed, ...change }])
    ).rejects.toThrow('new review')
  })

  it('keeps the ID and increments the version while removing review after a content edit', async () => {
    const changed = await editKnowledgeEntry(
      reviewed,
      {
        title: reviewed.title,
        content: 'Revised public guide.',
        source_url: reviewed.source_url,
        keywords: reviewed.keywords,
      },
      false
    )
    expect(changed).toMatchObject({
      id: reviewed.id,
      revision: 3,
      content: 'Revised public guide.',
    })
    expect(changed.reviewed_at).toBeUndefined()
    expect(changed.reviewed_hash).toBeUndefined()
  })

  it('lets the author withdraw a review without changing content or version', async () => {
    const unreviewed = await editKnowledgeEntry(reviewed, reviewed, false)
    expect(unreviewed).toMatchObject({ id: reviewed.id, revision: 2 })
    expect(unreviewed.reviewed_at).toBeUndefined()
    expect(unreviewed.reviewed_hash).toBeUndefined()
  })

  it('creates a new review only after approval and retains an unchanged accepted review', async () => {
    const unchanged = await editKnowledgeEntry(reviewed, reviewed, true)
    expect(unchanged.reviewed_at).toBe(reviewed.reviewed_at)
    expect(unchanged.reviewed_hash).toBe(reviewed.reviewed_hash)
    const accepted = await editKnowledgeEntry(
      null,
      { title: draft.title, content: draft.content },
      true
    )
    expect(accepted.id).toMatch(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u)
    expect(accepted.reviewed_at).toMatch(/^\d{4}-\d{2}-\d{2}T/u)
    expect(accepted.reviewed_hash).toBe(await knowledgeReviewHash(accepted))
  })

  it.each([
    '',
    'null',
    '{bad json}',
    JSON.stringify([draft, draft]),
    JSON.stringify([{ ...draft, secret: 'extra' }]),
  ])(
    'rejects malformed stored data without substituting an empty catalog: %s',
    (raw) => {
      expect(() => parseKnowledgeEntries(raw)).toThrow()
    }
  )

  it('uses code points for text limits and independently enforces catalog count and UTF-8 size', () => {
    expect(() =>
      parseKnowledgeEntries(
        JSON.stringify([{ ...draft, title: '🎨'.repeat(160) }])
      )
    ).not.toThrow()
    expect(() =>
      parseKnowledgeEntries(
        JSON.stringify([{ ...draft, title: '🎨'.repeat(161) }])
      )
    ).toThrow()
    const entries = Array.from({ length: 50 }, (_, index) => ({
      ...draft,
      id: `help-${index}`,
    }))
    expect(parseKnowledgeEntries(JSON.stringify(entries))).toHaveLength(50)
    expect(() =>
      parseKnowledgeEntries(
        JSON.stringify([...entries, { ...draft, id: 'help-extra' }])
      )
    ).toThrow()
    expect(() =>
      parseKnowledgeEntries(
        JSON.stringify(
          entries.map((entry) => ({ ...entry, content: '汉'.repeat(2000) }))
        )
      )
    ).toThrow('too large')
  })

  it.each([
    '//other.test',
    '/%2fother.test',
    '/%252fother.test',
    '/help?key=token',
    '/help%253fkey',
    '/help%255cother',
    '/help%250aother',
  ])('refuses unsafe source paths including nested encoding: %s', (path) => {
    expect(validKnowledgeSourceURL(path)).toBe(false)
  })

  it('permits optional sources and real same-site fragments', () => {
    expect(validKnowledgeSourceURL('')).toBe(true)
    expect(validKnowledgeSourceURL('/docs/#billing')).toBe(true)
    expect(validKnowledgeSourceURL('/指南/')).toBe(true)
    expect(validKnowledgeSourceURL('/docs/50%25')).toBe(true)
  })

  it('rejects encoded credentials even when invalid percent syntax masks later encoded bytes', () => {
    const encodedSecret = `%2573%256b%252d${'%2561'.repeat(48)}`
    expect(validKnowledgeSourceURL(`/help/${encodedSecret}`)).toBe(false)
    expect(validKnowledgeSourceURL(`/help/%25ZZ/${encodedSecret}`)).toBe(false)
    expect(() =>
      parseKnowledgeEntries(
        JSON.stringify([{ ...draft, id: `sk-${'a'.repeat(48)}` }])
      )
    ).toThrow('credentials')
  })

  it('rejects likely credentials but permits documented API-key placeholders', () => {
    expect(() =>
      parseKnowledgeEntries(
        JSON.stringify([{ ...draft, content: `Bearer ${'x'.repeat(20)}` }])
      )
    ).toThrow('credentials')
    expect(() =>
      parseKnowledgeEntries(
        JSON.stringify([
          { ...draft, content: 'Authorization: Bearer YOUR_API_KEY' },
        ])
      )
    ).not.toThrow()
  })

  it('imports public FAQ as deduplicated drafts without inventing source links', () => {
    const imported = importPublicFAQs(
      [],
      [{ question: 'Question?', answer: 'Answer.' }]
    )
    expect(imported).toHaveLength(1)
    expect(imported[0]).toMatchObject({
      title: 'Question?',
      content: 'Answer.',
      revision: 1,
    })
    expect(imported[0].source_url).toBeUndefined()
    expect(imported[0].reviewed_at).toBeUndefined()
    expect(imported[0].reviewed_hash).toBeUndefined()
    expect(
      importPublicFAQs(imported, [{ question: 'Question?', answer: 'Answer.' }])
    ).toEqual(imported)
    expect(() =>
      importPublicFAQs(imported, [
        { question: 'x'.repeat(161), answer: 'Answer.' },
      ])
    ).toThrow()
  })

  it('preserves edited voice entries and stable IDs while skipping identical imported content', () => {
    const existing: AssistantKnowledgeEntry[] = [
      {
        ...knowledgeContentSchema.parse(voiceHelpDrafts[0]),
        id: 'edited-voice-help',
        revision: 7,
        content: 'My edited public voice instructions.',
      },
      {
        ...knowledgeContentSchema.parse(voiceHelpDrafts[1]),
        id: 'existing-voice-help',
        revision: 2,
      },
    ]
    const imported = importVoiceHelpDrafts(existing, voiceHelpDrafts)
    expect(imported).toHaveLength(voiceHelpDrafts.length + 1)
    expect(imported.slice(0, 2)).toEqual(existing)
    expect(importVoiceHelpDrafts(imported, voiceHelpDrafts)).toEqual(imported)
  })

  it('rejects over-budget voice imports without changing the existing catalog', () => {
    const existing = Array.from(
      { length: 51 - voiceHelpDrafts.length },
      (_, index) => ({
        ...draft,
        id: `existing-${index}`,
        title: `Existing voice guide ${index}`,
      })
    )
    const snapshot = JSON.stringify(existing)
    expect(() => importVoiceHelpDrafts(existing, voiceHelpDrafts)).toThrow()
    expect(JSON.stringify(existing)).toBe(snapshot)
    const tooLarge = Array.from({ length: 34 }, (_, index) => ({
      title: `Voice guide ${index}`,
      content: '🎨'.repeat(2000),
    }))
    expect(() => importVoiceHelpDrafts([], tooLarge)).toThrow('too large')
  })

  it('refuses credentials and approval metadata in voice draft imports', () => {
    expect(() =>
      importVoiceHelpDrafts(
        [],
        [{ title: 'Public voice guide', content: `Bearer ${'x'.repeat(20)}` }]
      )
    ).toThrow('credentials')
    expect(() =>
      importVoiceHelpDrafts(
        [],
        [
          {
            ...voiceHelpDrafts[0],
            reviewed_at: reviewed.reviewed_at,
            reviewed_hash: reviewed.reviewed_hash,
          },
        ]
      )
    ).toThrow()
  })

  it('retains optional routing metadata on imported drafts without granting review', () => {
    const metadata = {
      kind: 'conditions',
      scope: {
        surfaces: ['third_party'],
        protocols: ['elevenlabs'],
        voice_origins: ['external_shared'],
      },
      requires: ['client_protocol', 'voice_origin'],
    }
    const imported = importVoiceHelpDrafts(
      [],
      [
        {
          title: 'Community voice conditions',
          content: 'Confirm the client protocol and voice source first.',
          ...metadata,
        },
      ]
    )
    expect(imported[0]).toMatchObject({ ...metadata, revision: 1 })
    expect(imported[0].reviewed_at).toBeUndefined()
    expect(imported[0].reviewed_hash).toBeUndefined()
  })
})
