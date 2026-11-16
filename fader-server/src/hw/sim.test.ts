import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { MidiParser, controlChange } from './midi.js'
import type { MidiEvent } from './midi.js'
import { simTransport } from './sim.js'

test('симулятор двигает фейдеры независимо и останавливает их при закрытии', async (t) => {
  t.mock.method(Math, 'random', () => 0.5)
  const ids = [2, 7]
  const transport = simTransport({ faderIds: ids, everyMs: 300, channel: 2 })
  const [device] = await transport.list()
  assert.match(device.detail ?? '', /#2, #7/)
  const parser = new MidiParser()
  const events: MidiEvent[] = []
  const finished = new Set<number>()
  const changes = new EventEmitter()
  const conn = await transport.open(device, {
    onBytes(bytes) {
      for (const event of parser.feed(bytes)) {
        events.push(event)
        if (event.type === 'note' && !event.on) {
          finished.add(event.note)
          if (finished.size === ids.length) changes.emit('finished')
        }
      }
    },
    onClose: () => {},
  })
  t.after(() => conn.close())
  conn.send(controlChange(2, 7, 127))
  conn.send(controlChange(1, 7, 0))
  assert.equal(events.length, 0)

  await once(changes, 'finished', { signal: AbortSignal.timeout(4000) })
  for (const [id, expected] of [[2, 64], [7, 63]]) {
    const relevant = events.filter((event) => (event.type === 'note' ? event.note : event.controller) === id)
    const release = relevant.findIndex((event) => event.type === 'note' && !event.on)
    assert.deepEqual(relevant[0], { type: 'note', channel: 2, note: id, on: true })
    const movement = relevant.slice(1, release)
    assert.ok(movement.length > 0)
    assert.deepEqual(movement.at(-1), { type: 'cc', channel: 2, controller: id, value: expected })
  }
  const firstRelease = events.findIndex((event) => event.type === 'note' && !event.on)
  const overlappingTouches = events.slice(0, firstRelease)
    .flatMap((event) => event.type === 'note' && event.on ? [event.note] : [])
  assert.deepEqual(overlappingTouches, ids)

  await conn.close()
  const count = events.length
  await delay(350)
  assert.equal(events.length, count)
})
