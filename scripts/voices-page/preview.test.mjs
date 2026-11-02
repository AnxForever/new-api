import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

const require = createRequire(new URL('../../web/package.json', import.meta.url))
const { JSDOM } = await import(pathToFileURL(require.resolve('jsdom')))
const html = await readFile(new URL('./index.html', import.meta.url), 'utf8')

async function page(voices, ok = true) {
  const dom = new JSDOM(html, {
    url: 'https://relay.example.test/voices',
    runScripts: 'dangerously',
    beforeParse(window) {
      window.fetch = async () => ({ ok, status: ok ? 200 : 503, json: async () => ({ voices }) })
    },
  })
  await new Promise((resolve) => dom.window.addEventListener('load', resolve, { once: true }))
  return dom
}

test('a voice without a real preview does not create a broken fallback audio URL', async () => {
  const dom = await page([
    { voice_id: 'preset', name: 'Preset', preview_url: '/voices/previews/preset.mp3?v=2' },
    { voice_id: 'clone', name: 'Clone', source: 'cloned' },
  ])
  try {
    const cards = dom.window.document.querySelectorAll('.card')
    assert.equal(cards.length, 2)
    assert.equal(cards[0].querySelector('audio').getAttribute('src'), '/voices/previews/preset.mp3?v=2')
    assert.equal(cards[1].querySelector('audio'), null)
    assert.match(cards[1].textContent, /暂无试听音频/)
  } finally { dom.window.close() }
})

test('an existing public preview remains playable for a cloned voice', async () => {
  const dom = await page([{ voice_id: 'clone', name: 'Clone', preview_url: 'https://audio.example.test/clone.mp3' }])
  try {
    assert.equal(dom.window.document.querySelector('audio').src, 'https://audio.example.test/clone.mp3')
  } finally { dom.window.close() }
})

test('voice names and aliases are rendered as text rather than executable markup', async () => {
  const dom = await page([{ voice_id: 'fixture', name: '<img src=x onerror=alert(1)>', aliases: ['<script>alert(1)</script>'] }])
  try {
    const card = dom.window.document.querySelector('.card')
    assert.equal(card.querySelector('img'), null)
    assert.equal(card.querySelector('script'), null)
    assert.match(card.textContent, /<img src=x/)
  } finally { dom.window.close() }
})

test('unsafe preview URL schemes do not create a player', async () => {
  const dom = await page([{ voice_id: 'fixture', name: 'Fixture', preview_url: 'javascript:alert(1)' }])
  try {
    assert.equal(dom.window.document.querySelector('audio'), null)
  } finally { dom.window.close() }
})

test('a failed catalog request shows a readable error', async () => {
  const dom = await page([], false)
  try {
    assert.match(dom.window.document.querySelector('#grid').textContent, /音色加载失败.*503/)
  } finally { dom.window.close() }
})
