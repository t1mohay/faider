import assert from 'node:assert/strict'
import { on, once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import WebSocket from 'ws'
import { HwManager } from './hw/manager.js'
import type { LockOwner, ServerMessage } from './protocol.js'
import { state } from './state.js'
import { attachWebSocket } from './ws.js'

async function waitForLock(ws: WebSocket, id: number, matches: (owner: LockOwner) => boolean) {
  for await (const [data] of on(ws, 'message', { signal: AbortSignal.timeout(4000) })) {
    const message = JSON.parse(data.toString()) as ServerMessage
    if (message.type === 'lock' && message.id === id && matches(message.owner)) return message.owner
  }
  throw new Error('Ожидаемый захват не получен')
}

test('клиент без pong теряет свои захваты, второй клиент продолжает работать', async (t) => {
  const server = createServer()
  const hw = new HwManager([], {
    onValue: () => {}, onTouch: () => {}, onStatus: () => {}, currentValues: () => [],
  }, { channel: 1 })
  const wss = attachWebSocket(server, hw, 150)
  t.after(async () => {
    for (const ws of wss.clients) ws.terminate()
    await Promise.all([
      new Promise<void>((resolve) => wss.close(() => resolve())),
      new Promise<void>((resolve) => server.close(() => resolve())),
    ])
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const url = `ws://127.0.0.1:${address.port}`
  const peer = new WebSocket(url)
  const stale = new WebSocket(url, { autoPong: false })
  let replyToPing = true
  stale.on('ping', (data) => { if (replyToPing) stale.pong(data) })
  await Promise.all([once(peer, 'open'), once(stale, 'open')])

  const grab = (ws: WebSocket, id: number) => ws.send(JSON.stringify({ type: 'grab', id }))
  const held = (id: number) => waitForLock(peer, id, (owner) => typeof owner === 'number')
  const ready = Promise.all([held(1), held(2), held(3)])
  grab(stale, 1)
  grab(stale, 2)
  grab(peer, 3)
  const [staleId, secondOwner, peerId] = await ready
  assert.equal(staleId, secondOwner)
  assert.notEqual(staleId, peerId)

  const released = Promise.all([
    waitForLock(peer, 1, (owner) => owner === null),
    waitForLock(peer, 2, (owner) => owner === null),
    once(stale, 'close', { signal: AbortSignal.timeout(4000) }),
  ])
  replyToPing = false
  await released

  assert.equal(state.clients.size, 1)
  assert.equal(state.locks.has(2), false)
  assert.equal(state.locks.get(3)?.owner, peerId)
  const acquired = waitForLock(peer, 1, (owner) => owner === peerId)
  grab(peer, 1)
  await acquired
})
