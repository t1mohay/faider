import assert from 'node:assert/strict'
import { on, once } from 'node:events'
import { mkdtemp, rm, rmdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import WebSocket from 'ws'
import { createApp } from './http.js'
import { HwManager } from './hw/manager.js'
import { createPresetStore } from './presets.js'
import type { ServerMessage } from './protocol.js'
import { state } from './state.js'
import { attachWebSocket, setFader } from './ws.js'

async function waitForMessage(ws: WebSocket, matches: (message: ServerMessage) => boolean) {
  for await (const [data] of on(ws, 'message', { signal: AbortSignal.timeout(3000) })) {
    const message = JSON.parse(data.toString()) as ServerMessage
    if (matches(message)) return message
  }
  throw new Error('Ожидаемое WebSocket-сообщение не пришло')
}

test('API пресетов сохраняет изменения, учитывает захваты и обновляет всех клиентов', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'fader-presets-'))
  const file = join(directory, 'presets.json')
  const server = createServer(createApp(createPresetStore(file)))
  const midi: number[][] = []
  const hw = new HwManager(
    [{
      kind: 'sim',
      list: async () => [{ id: 'sim', kind: 'sim', name: 'Тестовая плата' }],
      open: async () => ({ send: (bytes) => midi.push(bytes), close: async () => {} }),
    }],
    { onValue: () => {}, onTouch: () => {}, onStatus: () => {}, currentValues: () => [] },
    { channel: 1 },
  )
  const wss = attachWebSocket(server, hw)
  t.after(async () => {
    for (const ws of wss.clients) ws.terminate()
    await Promise.all([
      new Promise<void>((resolve) => wss.close(() => resolve())),
      new Promise<void>((resolve) => server.close(() => resolve())),
    ])
    await hw.disconnect()
    await rm(file, { force: true })
    await rmdir(directory)
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}/api/presets`
  const request = (path = '', options?: RequestInit) => fetch(`${base}${path}`, {
    ...options, signal: AbortSignal.timeout(3000),
  })
  const writeName = (method: 'POST' | 'PATCH', path: string, name: string) => request(path, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }),
  })
  const save = (name: string) => writeName('POST', '', name)
  const rename = (id: string, name: string) => writeName('PATCH', `/${id}`, name)
  const remove = (id: string) => request(`/${id}`, { method: 'DELETE' })

  assert.deepEqual(await (await request()).json(), [])
  assert.equal((await save(' ')).status, 400)
  assert.equal((await save('Пустой')).status, 409)
  const positions = [{ id: 1, value: 10 }, { id: 2, value: 70 }]
  for (const { id, value } of positions) setFader(id, value, 'client')

  const [first, second] = await Promise.all([save('Первый'), save('Второй')])
  assert.equal(first.status, 201)
  assert.equal(second.status, 201)
  const preset = await first.json()
  const other = await second.json()
  assert.deepEqual(preset.faders, positions)
  const saved = await createPresetStore(file).list()
  assert.deepEqual(saved.map(({ name }) => name).sort(), ['Второй', 'Первый'])
  assert.deepEqual(await (await request()).json(), saved)
  const apply = (id: string) => request(`/${id}/apply`, { method: 'POST' })
  assert.equal((await apply('unknown')).status, 404)

  setFader(1, 30, 'client')
  setFader(2, 90, 'client')
  await hw.refresh()
  await hw.connect('sim')
  assert.equal(hw.status().state, 'connected')
  const wsUrl = `ws://127.0.0.1:${address.port}`
  const owner = new WebSocket(wsUrl)
  const peer = new WebSocket(wsUrl)
  await Promise.all([once(owner, 'open'), once(peer, 'open')])
  const held = waitForMessage(owner, (message) => message.type === 'lock' && message.id === 2 && message.held)
  owner.send(JSON.stringify({ type: 'grab', id: 2 }))
  await held

  const conflict = await apply(preset.id)
  assert.equal(conflict.status, 409)
  assert.deepEqual((await conflict.json()).lockedFaderIds, [2])
  assert.equal(state.faders.get(1)?.value, 30)
  assert.equal(state.faders.get(2)?.value, 90)
  assert.deepEqual(midi, [])

  const released = waitForMessage(owner, (message) => message.type === 'lock' && message.id === 2 && message.owner === null)
  owner.send(JSON.stringify({ type: 'release', id: 2 }))
  await released

  const updates = [owner, peer].flatMap((client) => positions.map(({ id, value }) =>
    waitForMessage(client, (message) => message.type === 'state' && message.id === id && message.value === value),
  ))
  const [applied] = await Promise.all([apply(preset.id), ...updates])
  assert.equal(applied.status, 200)
  assert.deepEqual(await applied.json(), preset)
  assert.equal(state.faders.get(1)?.value, 10)
  assert.equal(state.faders.get(2)?.value, 70)
  assert.deepEqual(midi, [[0xb0, 1, 10], [0xb0, 2, 70]])

  const preflight = await request(`/${preset.id}`, { method: 'OPTIONS' })
  assert.equal(preflight.status, 204)
  const methods = preflight.headers.get('access-control-allow-methods')?.split(',')
  assert.ok(methods?.includes('PATCH') && methods.includes('DELETE'))
  assert.equal((await rename(preset.id, ' ')).status, 400)
  assert.equal((await rename('unknown', 'Название')).status, 404)

  const [renamed, removed, created] = await Promise.all([
    rename(preset.id, '  Репетиция  '), remove(other.id), save('Новый'),
  ])
  assert.equal(renamed.status, 200)
  assert.equal(removed.status, 204)
  assert.equal(created.status, 201)
  const updated = { ...preset, name: 'Репетиция' }
  assert.deepEqual(await renamed.json(), updated)
  const newPreset = await created.json()
  assert.deepEqual(await createPresetStore(file).list(), [updated, newPreset])
  assert.equal((await remove(other.id)).status, 404)
  assert.equal((await apply(other.id)).status, 404)
})
