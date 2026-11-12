import { webcrypto } from 'node:crypto'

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
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { AxiosResponse } from 'axios'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'

import {
  knowledgeReviewHash,
  type AssistantKnowledgeEntry,
} from '../assistant-knowledge'
import { AssistantKnowledgeEditor } from '../assistant-knowledge-editor'
import { AssistantKnowledgeEntryDialog } from '../assistant-knowledge-entry-dialog'
import voiceHelpDrafts from '../assistant-voice-help-drafts.json'

const approvalLabel =
  'I checked that this content is public and may be used by the assistant'
const draft: AssistantKnowledgeEntry = {
  id: 'public-help',
  title: 'Guide',
  content: 'Public instructions.',
  revision: 1,
}

function renderEditor(raw = '[]', disabled = false) {
  const changed = vi.fn<(value: string) => void>()
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  function Fixture() {
    const [value, setValue] = useState(raw)
    return (
      <AssistantKnowledgeEditor
        value={value}
        disabled={disabled}
        onChange={(next) => {
          changed(next)
          setValue(next)
        }}
      />
    )
  }
  render(
    <QueryClientProvider client={client}>
      <Fixture />
    </QueryClientProvider>
  )
  return { changed, user: userEvent.setup() }
}

async function addPublicDraft(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Add knowledge entry' }))
  const dialog = within(screen.getByRole('dialog'))
  await user.type(
    dialog.getByRole('textbox', { name: 'Knowledge title' }),
    'Public guide'
  )
  await user.type(
    dialog.getByRole('textbox', { name: 'Public help content' }),
    'Read the public documentation.'
  )
  return dialog
}

beforeEach(() => vi.stubGlobal('crypto', webcrypto))
afterEach(() => vi.unstubAllGlobals())

describe('knowledge authoring', () => {
  it('keeps nonempty knowledge tables in a width-bounded scroll area while toolbar actions wrap', () => {
    renderEditor(
      JSON.stringify([{ ...draft, title: 'Detailed public guide '.repeat(7) }])
    )
    const add = screen.getByRole('button', { name: 'Add knowledge entry' })
    const fieldset = add.closest('fieldset')
    expect(fieldset).toHaveClass('min-w-0', 'w-full', 'max-w-full')
    expect(fieldset?.parentElement).toHaveClass(
      'min-w-0',
      'w-full',
      'max-w-full'
    )
    expect(add.parentElement).toHaveClass('min-w-0', 'max-w-full', 'flex-wrap')
    expect(add).toHaveClass('max-w-full', 'whitespace-normal')
    const table = screen.getByRole('table', {
      name: 'Assistant knowledge entries',
    })
    const scrollArea = table.closest('[data-slot=table-container]')
    expect(scrollArea).toHaveClass('overflow-x-auto')
    expect(scrollArea?.parentElement).toHaveClass(
      'min-w-0',
      'w-full',
      'max-w-full'
    )
  })

  it('preserves malformed catalog data and disables actions instead of replacing it with an empty list', () => {
    const { changed } = renderEditor('{broken catalog}')
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Existing knowledge data has been preserved.'
    )
    expect(
      screen.getByRole('button', { name: 'Add knowledge entry' })
    ).toBeDisabled()
    expect(
      screen.getByRole('button', { name: 'Import public FAQ as drafts' })
    ).toBeDisabled()
    expect(
      screen.getByRole('button', { name: 'Load Chinese voice help drafts' })
    ).toBeDisabled()
    expect(changed).not.toHaveBeenCalled()
  })

  it('adds an unreviewed draft without any API write', async () => {
    const put = vi.spyOn(api, 'put')
    const { changed, user } = renderEditor()
    const dialog = await addPublicDraft(user)
    expect(
      dialog.getByRole('checkbox', { name: approvalLabel })
    ).toHaveAttribute('aria-checked', 'false')
    await user.click(dialog.getByRole('button', { name: 'Apply entry' }))

    await screen.findByText('Public guide')
    expect(screen.getByText('Draft')).toBeVisible()
    const entry = JSON.parse(
      changed.mock.lastCall?.[0] ?? ''
    )[0] as AssistantKnowledgeEntry
    expect(entry).toMatchObject({ revision: 1, title: 'Public guide' })
    expect(entry.reviewed_hash).toBeUndefined()
    expect(entry.kind).toBeUndefined()
    expect(entry.scope).toBeUndefined()
    expect(entry.requires).toBeUndefined()
    expect(put).not.toHaveBeenCalled()
  })

  it('authors routing metadata with shared controls and withdraws review after a metadata edit', async () => {
    const { changed, user } = renderEditor()
    const dialog = await addPublicDraft(user)
    await user.selectOptions(
      dialog.getByRole('combobox', { name: 'Knowledge type' }),
      'procedure'
    )
    for (const [label, option] of [
      ['Applicable surfaces', 'Third-party client'],
      ['Applicable voice tasks', 'Use a voice in a client'],
      ['Applicable protocols', 'OpenAI-compatible TTS'],
      ['Applicable voice origins', 'Own cloned voice'],
      ['Clarify before answering', 'Client protocol'],
    ]) {
      await user.click(dialog.getByRole('combobox', { name: label }))
      await user.click(await screen.findByRole('option', { name: option }))
      await user.keyboard('{Escape}')
    }
    await user.click(dialog.getByRole('checkbox', { name: approvalLabel }))
    await user.click(dialog.getByRole('button', { name: 'Apply entry' }))
    await screen.findByText('Reviewed')
    const original = JSON.parse(
      changed.mock.lastCall?.[0] ?? ''
    )[0] as AssistantKnowledgeEntry
    expect(original).toMatchObject({
      kind: 'procedure',
      scope: {
        surfaces: ['third_party'],
        tasks: ['voice_client'],
        protocols: ['openai_tts'],
        voice_origins: ['own_clone'],
      },
      requires: ['client_protocol'],
    })
    expect(original.reviewed_hash).toBe(await knowledgeReviewHash(original))
    await user.click(
      screen.getByRole('button', { name: 'Edit knowledge entry' })
    )
    const editDialog = within(screen.getByRole('dialog'))
    await user.selectOptions(
      editDialog.getByRole('combobox', { name: 'Knowledge type' }),
      'conditions'
    )
    expect(
      editDialog.getByRole('checkbox', { name: approvalLabel })
    ).toHaveAttribute('aria-checked', 'false')
    await user.click(editDialog.getByRole('button', { name: 'Apply entry' }))
    await screen.findByText('Draft')
    const updated = JSON.parse(
      changed.mock.lastCall?.[0] ?? ''
    )[0] as AssistantKnowledgeEntry
    expect(updated).toMatchObject({
      id: original.id,
      revision: 2,
      kind: 'conditions',
      scope: original.scope,
      requires: original.requires,
    })
    expect(updated.reviewed_hash).toBeUndefined()
  })

  it('disables every metadata control while the entry is busy', () => {
    render(
      <AssistantKnowledgeEntryDialog
        entry={draft}
        disabled
        onSave={vi.fn()}
        onClose={vi.fn()}
      />
    )
    const dialog = within(screen.getByRole('dialog'))
    for (const control of dialog.getAllByRole('combobox')) {
      expect(control).toBeDisabled()
    }
  })

  it('returns a typed entry to general guidance by omitting cleared metadata fields', async () => {
    const accepted: AssistantKnowledgeEntry = {
      ...draft,
      kind: 'answer',
      reviewed_at: '2026-11-11T00:00:00.000Z',
    }
    accepted.reviewed_hash = await knowledgeReviewHash(accepted)
    const { changed, user } = renderEditor(JSON.stringify([accepted]))
    await screen.findByText('Reviewed')
    await user.click(
      screen.getByRole('button', { name: 'Edit knowledge entry' })
    )
    const dialog = within(screen.getByRole('dialog'))
    await user.selectOptions(
      dialog.getByRole('combobox', { name: 'Knowledge type' }),
      ''
    )
    await user.click(dialog.getByRole('button', { name: 'Apply entry' }))
    await screen.findByText('Draft')
    const entry = JSON.parse(
      changed.mock.lastCall?.[0] ?? ''
    )[0] as AssistantKnowledgeEntry
    expect(entry).toMatchObject({ id: accepted.id, revision: 2 })
    expect(entry.kind).toBeUndefined()
    expect(entry.scope).toBeUndefined()
    expect(entry.requires).toBeUndefined()
    expect(entry.reviewed_hash).toBeUndefined()
  })

  it('creates a verified review only after the author explicitly approves the current content', async () => {
    const { changed, user } = renderEditor()
    const dialog = await addPublicDraft(user)
    await user.click(dialog.getByRole('checkbox', { name: approvalLabel }))
    await user.click(dialog.getByRole('button', { name: 'Apply entry' }))

    await screen.findByText('Reviewed')
    const entry = JSON.parse(
      changed.mock.lastCall?.[0] ?? ''
    )[0] as AssistantKnowledgeEntry
    expect(entry.reviewed_hash).toBe(await knowledgeReviewHash(entry))
  })

  it('clears the approval checkbox after text edits and increments the entry version when applied', async () => {
    const accepted = { ...draft, reviewed_at: '2026-11-11T00:00:00.000Z' }
    const entry = {
      ...accepted,
      reviewed_hash: await knowledgeReviewHash(accepted),
    }
    const { changed, user } = renderEditor(JSON.stringify([entry]))
    await screen.findByText('Reviewed')
    await user.click(
      screen.getByRole('button', { name: 'Edit knowledge entry' })
    )
    const dialog = within(screen.getByRole('dialog'))
    expect(
      dialog.getByRole('checkbox', { name: approvalLabel })
    ).toHaveAttribute('aria-checked', 'true')
    await user.type(
      dialog.getByRole('textbox', { name: 'Public help content' }),
      ' Updated.'
    )
    expect(
      dialog.getByRole('checkbox', { name: approvalLabel })
    ).toHaveAttribute('aria-checked', 'false')
    await user.click(dialog.getByRole('button', { name: 'Apply entry' }))

    await screen.findByText('Draft')
    const changedEntry = JSON.parse(
      changed.mock.lastCall?.[0] ?? ''
    )[0] as AssistantKnowledgeEntry
    expect(changedEntry).toMatchObject({ id: draft.id, revision: 2 })
    expect(changedEntry.reviewed_at).toBeUndefined()
    expect(changedEntry.reviewed_hash).toBeUndefined()
  })

  it('lets the author withdraw approval without editing the text', async () => {
    const accepted = { ...draft, reviewed_at: '2026-11-11T00:00:00.000Z' }
    const entry = {
      ...accepted,
      reviewed_hash: await knowledgeReviewHash(accepted),
    }
    const { changed, user } = renderEditor(JSON.stringify([entry]))
    await screen.findByText('Reviewed')
    await user.click(
      screen.getByRole('button', { name: 'Edit knowledge entry' })
    )
    const dialog = within(screen.getByRole('dialog'))
    await user.click(dialog.getByRole('checkbox', { name: approvalLabel }))
    await user.click(dialog.getByRole('button', { name: 'Apply entry' }))

    await screen.findByText('Draft')
    expect(JSON.parse(changed.mock.lastCall?.[0] ?? '')[0]).toMatchObject({
      id: draft.id,
      revision: 1,
    })
    expect(
      JSON.parse(changed.mock.lastCall?.[0] ?? '')[0].reviewed_hash
    ).toBeUndefined()
  })

  it('shows a secure-context error and keeps the draft open when review hashing is unavailable', async () => {
    vi.stubGlobal('crypto', {
      getRandomValues: webcrypto.getRandomValues.bind(webcrypto),
    })
    const { changed, user } = renderEditor()
    const dialog = await addPublicDraft(user)
    await user.click(dialog.getByRole('checkbox', { name: approvalLabel }))
    await user.click(dialog.getByRole('button', { name: 'Apply entry' }))

    expect(await dialog.findByRole('alert')).toHaveTextContent(
      'Knowledge review requires HTTPS or a trusted local browser connection'
    )
    expect(changed).not.toHaveBeenCalled()
    expect(
      dialog.getByRole('textbox', { name: 'Knowledge title' })
    ).toHaveValue('Public guide')
  })

  it('rejects a stored review when its content has changed outside the editor', async () => {
    const accepted = { ...draft, reviewed_at: '2026-11-11T00:00:00.000Z' }
    const entry = {
      ...accepted,
      reviewed_hash: await knowledgeReviewHash(accepted),
      content: 'A changed document.',
    }
    const { changed } = renderEditor(JSON.stringify([entry]))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Assistant knowledge changes require a new review'
    )
    expect(
      screen.getByRole('button', { name: 'Add knowledge entry' })
    ).toBeDisabled()
    expect(changed).not.toHaveBeenCalled()
  })

  it('imports the current public FAQ as drafts with no fabricated source link', async () => {
    const get = vi.spyOn(api, 'get').mockResolvedValue({
      data: {
        success: true,
        data: {
          faq: [{ question: 'How do I start?', answer: 'Read the guide.' }],
        },
      },
    })
    const { changed, user } = renderEditor()
    await user.click(
      screen.getByRole('button', { name: 'Import public FAQ as drafts' })
    )

    await screen.findByText('How do I start?')
    expect(get).toHaveBeenCalledWith('/api/status')
    expect(screen.getByText('Draft')).toBeVisible()
    const entry = JSON.parse(
      changed.mock.lastCall?.[0] ?? ''
    )[0] as AssistantKnowledgeEntry
    expect(entry.source_url).toBeUndefined()
    expect(entry.reviewed_hash).toBeUndefined()
  })

  it('loads Chinese voice help into the local draft without API requests or automatic review', async () => {
    const get = vi.spyOn(api, 'get')
    const put = vi.spyOn(api, 'put')
    const { changed, user } = renderEditor()
    await user.click(
      screen.getByRole('button', { name: 'Load Chinese voice help drafts' })
    )

    await screen.findByText(voiceHelpDrafts[0].title)
    const entries = JSON.parse(
      changed.mock.lastCall?.[0] ?? ''
    ) as AssistantKnowledgeEntry[]
    expect(entries).toHaveLength(voiceHelpDrafts.length)
    expect(new Set(entries.map((entry) => entry.id)).size).toBe(entries.length)
    for (const entry of entries) {
      expect(entry.revision).toBe(1)
      expect(entry.reviewed_at).toBeUndefined()
      expect(entry.reviewed_hash).toBeUndefined()
    }
    expect(get).not.toHaveBeenCalled()
    expect(put).not.toHaveBeenCalled()
    await user.click(
      screen.getByRole('button', { name: 'Load Chinese voice help drafts' })
    )
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it('discards a late FAQ response after the catalog has changed', async () => {
    let release: (response: AxiosResponse) => void = () => undefined
    const get = vi.spyOn(api, 'get').mockImplementationOnce(
      () =>
        new Promise<AxiosResponse>((resolve) => {
          release = resolve
        })
    )
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const changed = vi.fn()
    const tree = (value: string) => (
      <QueryClientProvider client={client}>
        <AssistantKnowledgeEditor value={value} onChange={changed} />
      </QueryClientProvider>
    )
    const view = render(tree('[]'))
    const user = userEvent.setup()
    await user.click(
      screen.getByRole('button', { name: 'Import public FAQ as drafts' })
    )
    await waitFor(() => expect(get).toHaveBeenCalled())
    view.rerender(tree(JSON.stringify([draft])))
    await act(async () =>
      release({
        data: {
          success: true,
          data: { faq: [{ question: 'Late question', answer: 'Late answer' }] },
        },
      } as AxiosResponse)
    )

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Knowledge changed while editing'
    )
    expect(screen.getByText(draft.title)).toBeVisible()
    expect(changed).not.toHaveBeenCalled()
  })

  it('requires confirmation before deleting an entry from the draft', async () => {
    const { changed, user } = renderEditor(JSON.stringify([draft]))
    await user.click(
      screen.getByRole('button', { name: 'Knowledge entry actions' })
    )
    await user.click(
      screen.getByRole('menuitem', { name: 'Delete knowledge entry' })
    )
    expect(
      screen.getByRole('alertdialog', { name: 'Delete knowledge entry?' })
    ).toBeVisible()
    expect(changed).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Delete' }))

    await waitFor(() => expect(changed).toHaveBeenCalledWith('[]'))
    expect(screen.getByText('No assistant knowledge yet')).toBeVisible()
  })

  it('disables toolbar and row actions while the settings are being saved', () => {
    renderEditor(JSON.stringify([draft]), true)
    for (const button of screen.getAllByRole('button')) {
      expect(button).toBeDisabled()
    }
  })
})
