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

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, test, vi } from 'vitest'

import * as voiceApi from '../../../api'
import { VoiceDesignDialog } from '../voice-design-dialog'

const officialGroup = '语音-官方'

// A clip only ever gets read through `arrayBuffer()`, so the stand-in only has
// to look like a File to the input and yield bytes to the reader.
function fakeRecording(bytes = 64): File {
  return {
    name: 'reference.mp3',
    size: bytes,
    type: 'audio/mpeg',
    arrayBuffer: async () => new Uint8Array(bytes).buffer,
  } as unknown as File
}

function renderDialog(options: { remixVoiceId?: string; provider?: string } = {}) {
  return render(
    <VoiceDesignDialog
      open
      model='eleven-v3'
      group={officialGroup}
      provider={options.provider}
      voices={[{ voice_id: 'voice-1', name: '我的音色' }]}
      remixVoiceId={options.remixVoiceId}
      onOpenChange={vi.fn()}
      onSaved={vi.fn()}
    />
  )
}

async function typeDescription(text: string) {
  const user = userEvent.setup()
  await user.type(
    screen.getByLabelText('What should the voice sound like?'),
    text
  )
}

function mockPreviews() {
  const spy = vi.spyOn(voiceApi, 'previewDesignVoice')
  spy.mockResolvedValue({
    previews: [
      { audio_base_64: 'AAA', generated_voice_id: 'designed-1' },
      { audio_base_64: 'BBB', generated_voice_id: 'designed-2' },
    ],
    description: '低沉温柔的深夜电台男声',
    model_id: 'eleven_ttv_v3',
    previews_left: 2,
  })
  return spy
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('one-sentence voice design options', () => {
  test('a plain description sends nothing but the description and default model', async () => {
    const spy = mockPreviews()
    renderDialog()
    await typeDescription('低沉温柔的深夜电台男声，语速偏慢')
    fireEvent.click(screen.getByRole('button', { name: 'Generate previews' }))

    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1))
    // Untouched knobs stay absent so the provider keeps its own defaults
    // instead of inheriting a value this dialog made up.
    expect(spy.mock.calls[0]).toEqual([
      'eleven-v3',
      officialGroup,
      '低沉温柔的深夜电台男声，语速偏慢',
      { model_id: 'eleven_ttv_v3' },
    ])
  })

  test('choosing a reference recording switches to v3 and carries its strength', async () => {
    const spy = mockPreviews()
    const user = userEvent.setup()
    renderDialog()
    await typeDescription('低沉温柔的深夜电台男声，语速偏慢')

    await user.click(screen.getByRole('button', { name: 'More options (optional)' }))
    const input = document.querySelector<HTMLInputElement>(
      '#voice-design-reference'
    )
    expect(input).not.toBeNull()
    fireEvent.change(input as HTMLInputElement, {
      target: { files: [fakeRecording()] },
    })
    // The clip is read asynchronously before the file name shows up.
    expect(await screen.findByText('reference.mp3')).toBeVisible()
    expect(screen.getByText('Follow the recording')).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: 'Generate previews' }))
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1))
    const options = spy.mock.calls[0][3] ?? {}
    // v2 cannot take a clip, so picking one must move the request to v3.
    expect(options.model_id).toBe('eleven_ttv_v3')
    expect(options.prompt_strength).toBe(0.5)
    expect(typeof options.reference_audio_base64).toBe('string')
    expect((options.reference_audio_base64 ?? '').length).toBeGreaterThan(0)
  })

  test('the quality knob only follows v2, and a clip pulls the model back to v3', async () => {
    const spy = mockPreviews()
    const user = userEvent.setup()
    renderDialog()
    await typeDescription('低沉温柔的深夜电台男声，语速偏慢')
    await user.click(screen.getByRole('button', { name: 'More options (optional)' }))
    // v3 is the default and has no `quality` parameter upstream.
    expect(screen.queryByText('Quality')).not.toBeInTheDocument()

    await user.click(screen.getByRole('combobox', { name: 'Generation model' }))
    await user.click(
      await screen.findByRole('option', {
        name: 'Classic v2 (has a quality knob)',
      })
    )
    expect(await screen.findByText('Quality')).toBeVisible()

    // v2 cannot take a reference clip, so choosing one has to move the model
    // back to v3 rather than let the server reject the request.
    fireEvent.change(
      document.querySelector<HTMLInputElement>('#voice-design-reference') as HTMLInputElement,
      { target: { files: [fakeRecording()] } }
    )
    expect(await screen.findByText('reference.mp3')).toBeVisible()
    expect(screen.queryByText('Quality')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Generate previews' }))
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1))
    const options = spy.mock.calls[0][3] ?? {}
    expect(options.model_id).toBe('eleven_ttv_v3')
    expect(options.quality).toBeUndefined()
  })

  test('Fish uses its design model, preview text, and candidate audio when saving', async () => {
    const previewSpy = vi.spyOn(voiceApi, 'previewDesignVoice')
    previewSpy.mockResolvedValue({
      previews: [
        {
          audio_base_64: 'AAA',
          generated_voice_id: 'fish-candidate-1',
          language: 'zh',
          text: '你好，这是我的新音色。',
          signature: 'v1:fish-signature',
          account_id: 'f12345678',
        },
      ],
      description: '温柔的中文男声',
      model_id: 'voice-design-1',
      previews_left: 2,
    })
    const createSpy = vi
      .spyOn(voiceApi, 'createDesignVoice')
      .mockResolvedValue({ id: 'fish-designed' })
    renderDialog({ provider: 'fish' })
    await typeDescription('温柔清晰的中文男声')
    expect(
      screen.queryByRole('button', { name: 'Remix my voice' })
    ).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Generate previews' }))

    await waitFor(() => expect(previewSpy).toHaveBeenCalledTimes(1))
    expect(previewSpy.mock.calls[0][3]).toEqual({
      model_id: 'voice-design-1',
      reference_text: '你好，这是我的新音色。',
      language: 'zh',
      n: 3,
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save this voice' }))
    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1))
    expect(createSpy.mock.calls[0][2]).toMatchObject({
      generated_voice_id: 'fish-candidate-1',
      language: 'zh',
      audio_base_64: 'AAA',
      reference_text: '你好，这是我的新音色。',
      design_signature: 'v1:fish-signature',
      design_account_id: 'f12345678',
    })
  })
})
