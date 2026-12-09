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
import i18next from 'i18next'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest'

import zh from '@/i18n/locales/zh.json'

import {
  cloneOfficialVoice,
  describeSpeechError,
  explainSpeechError,
  synthesizeSpeech,
  synthesizeSpeechStream,
} from '../api'
import { API_ENDPOINTS } from '../constants'

const { post, getCommonHeaders, refreshAuthentication } = vi.hoisted(() => ({
  post: vi.fn(),
  getCommonHeaders: vi.fn(),
  refreshAuthentication: vi.fn(),
}))

vi.mock('@/lib/api', () => ({
  api: { post },
  getCommonHeaders,
  refreshAuthentication,
}))

beforeAll(async () => {
  i18next.addResourceBundle('zh', 'translation', zh.translation, true, true)
  await i18next.changeLanguage('zh')
})

afterAll(async () => {
  await i18next.changeLanguage('en')
})

describe('synthesizeSpeech', () => {
  beforeEach(() => {
    post.mockReset()
    post.mockResolvedValue({ data: new Blob(['audio']) })
  })

  test('sends the selected group in the payload so the channel routes there', async () => {
    await synthesizeSpeech(
      'eleven-v4',
      'hello',
      'voice-1',
      undefined,
      undefined,
      'elevenlabs',
      '语音'
    )

    expect(post).toHaveBeenCalledWith(
      API_ENDPOINTS.SPEECH,
      expect.objectContaining({
        model: 'eleven-v4',
        group: '语音',
        metadata: { provider: 'elevenlabs' },
      }),
      expect.objectContaining({ responseType: 'blob' })
    )
  })

  test('omits the group when the caller has none', async () => {
    await synthesizeSpeech('eleven-v4', 'hello', 'voice-1')

    expect(post.mock.calls[0][1]).not.toHaveProperty('group')
  })
})

describe('cloneOfficialVoice', () => {
  beforeEach(() => {
    post.mockReset()
    post.mockResolvedValue({ data: { success: true, data: { voice_id: 'voice-1' } } })
  })

  test('uploads the sample bytes without a multipart envelope on mobile browsers', async () => {
    const file = new File(['RIFF-sample'], 'wz-ele_v4.mp3', { type: 'audio/mpeg' })
    const form = new FormData()
    form.set('file', file)
    form.set('name', 'WZ')
    form.set('visibility', 'private')
    form.set('language_tag', 'Chinese')
    form.set('gender', 'Male')
    form.set('accent', 'American')

    await expect(cloneOfficialVoice('eleven-v4', '语音-官方', form)).resolves.toEqual({ id: 'voice-1' })

    const [url, body, config] = post.mock.calls[0]
    expect(url).toBe(API_ENDPOINTS.USER_VOICE_OFFICIAL)
    expect(body).toBeInstanceOf(Blob)
    expect(await (body as Blob).text()).toBe('RIFF-sample')
    expect(config).toMatchObject({
      params: {
        model: 'eleven-v4',
        group: '语音-官方',
        name: 'WZ',
        visibility: 'private',
        language_tag: 'Chinese',
        gender: 'Male',
        accent: 'American',
        filename: 'wz-ele_v4.mp3',
      },
      headers: { 'Content-Type': 'audio/mpeg' },
    })
  })
})

type SpeechError = Error & { response?: { status?: number; data?: unknown } }

const failureOf = async (promise: Promise<unknown>): Promise<SpeechError> => {
  try {
    await promise
  } catch (cause) {
    return cause as SpeechError
  }
  throw new Error('expected the request to fail')
}

type FakeResponse = {
  ok: boolean
  status: number
  headers: { get: (name: string) => string | null }
  text: () => Promise<string>
  blob: () => Promise<Blob>
}

const audioResponse = (): FakeResponse => ({
  ok: true,
  status: 200,
  headers: { get: () => 'audio/mpeg' },
  text: async () => '',
  blob: async () => new Blob(['audio'], { type: 'audio/mpeg' }),
})

const errorResponse = (status: number, body = ''): FakeResponse => ({
  ok: false,
  status,
  headers: { get: () => 'application/json' },
  text: async () => body,
  blob: async () => new Blob([body]),
})

describe('synthesizeSpeechStream authentication', () => {
  const fetchMock = vi.fn()
  const refreshedToken = 'fresh-access-token'

  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
    getCommonHeaders.mockReset()
    getCommonHeaders.mockReturnValue({
      'Content-Type': 'application/json',
      Authorization: 'Bearer access-token-1',
    })
    refreshAuthentication.mockReset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const stream = () => synthesizeSpeechStream('eleven-v4', 'hello', 'voice-1')
  const initAt = (index: number) =>
    fetchMock.mock.calls[index][1] as RequestInit & {
      headers: Record<string, string>
    }

  test('sends the access token the dashboard authenticates with', async () => {
    fetchMock.mockResolvedValue(audioResponse())

    await stream()

    expect(initAt(0).headers.Authorization).toBe('Bearer access-token-1')
    expect(initAt(0).credentials).toBe('include')
  })

  test('refreshes once and replays with the new token after a 401', async () => {
    fetchMock
      .mockResolvedValueOnce(errorResponse(401))
      .mockResolvedValueOnce(audioResponse())
    refreshAuthentication.mockResolvedValue({
      kind: 'authenticated',
      bundle: { access_token: refreshedToken },
    })

    await stream()

    expect(refreshAuthentication).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(initAt(1).headers.Authorization).toBe(`Bearer ${refreshedToken}`)
  })

  test('surfaces the signed-out wording only when the refresh finds no session', async () => {
    fetchMock.mockResolvedValue(
      errorResponse(
        401,
        '{"success":false,"message":"Unauthorized, invalid access token"}'
      )
    )
    refreshAuthentication.mockResolvedValue({ kind: 'anonymous' })

    const error = await failureOf(stream())

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(error?.response?.status).toBe(401)
    expect(await describeSpeechError(error)).toBe(
      zh.translation['You are signed out. Sign in again and retry.']
    )
  })

  test('does not refresh when the failure is not a sign-in problem', async () => {
    fetchMock.mockResolvedValue(
      errorResponse(502, '{"error":{"message":"ElevenLabs HTTP 502"}}')
    )

    const error = await failureOf(stream())

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(refreshAuthentication).not.toHaveBeenCalled()
    expect(error?.response?.status).toBe(502)
  })

  test('reports a rate-limited refresh as too many requests, not a sign-out', async () => {
    fetchMock.mockResolvedValue(errorResponse(401))
    refreshAuthentication.mockResolvedValue({
      kind: 'transient_error',
      status: 429,
      error: new Error('Authentication refresh is rate limited'),
    })

    const error = await failureOf(stream())

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(error?.response?.status).toBe(429)
    expect(await describeSpeechError(error)).toBe(
      zh.translation[
        'Too many requests right now. Wait about 10 seconds and try again.'
      ]
    )
  })
})

describe('describeSpeechError', () => {
  const failed = (status: number, data: unknown) => ({
    response: { status, data },
  })
  const han = /[一-鿿]/

  test('keeps a message the server already wrote in Chinese', async () => {
    const message = '官方语音这会儿太忙了（ElevenLabs HTTP 429）'
    const blob = new Blob([JSON.stringify({ error: { message } })])
    expect(await describeSpeechError(failed(429, blob))).toBe(message)
  })

  test.each([
    [
      failed(502, new Blob(['{"error":{"message":"ElevenLabs HTTP 502"}}'])),
      'ElevenLabs',
    ],
    [failed(400, '{"message":"invalid voice settings blob"}'), 'blob'],
    [failed(502, '<html><title>502 Bad Gateway</title></html>'), 'Bad Gateway'],
    [failed(429, { error: 'Too Many Requests' }), 'Too Many'],
    [
      { code: 'ECONNABORTED', message: 'timeout of 180000ms exceeded' },
      'timeout',
    ],
    [{ message: 'Network Error' }, 'Network'],
  ])('never shows upstream English: %#', async (error, english) => {
    const text = await describeSpeechError(error)
    expect(text).toMatch(han)
    expect(text).not.toContain(english)
  })
})

describe('explainSpeechError', () => {
  test('asks for a top-up when the relay balance ran out', async () => {
    const message = '余额不够这次调用：现在剩 ¥0.01，这次大约需要 ¥0.30'
    const body = new Blob([
      JSON.stringify({ error: { message, code: 'insufficient_user_quota' } }),
    ])
    expect(
      await explainSpeechError({ response: { status: 403, data: body } })
    ).toEqual({ message, needsTopUp: true })
  })

  test('does not mistake a permission error for an empty wallet', async () => {
    const body =
      '{"error":{"message":"该分组无权访问","code":"model_not_found"}}'
    const result = await explainSpeechError({
      response: { status: 403, data: body },
    })
    expect(result.needsTopUp).toBe(false)
  })
})
