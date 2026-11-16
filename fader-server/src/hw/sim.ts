import { FADER_MAX, FADER_MIN } from '../protocol.js'
import { MidiParser, controlChange, touchNote } from './midi.js'
import type { HwHandlers, HwTransport } from './transport.js'

const STEP_MS = 20
const MOVE_MS = 600

export interface SimOptions {
  /** Интервал между попытками движения каждого фейдера, мс. */
  everyMs: number
  /** Номера фейдеров (CC и ноты касания). */
  faderIds: readonly number[]
  channel: number
}

function simulateFader(id: number, { channel, everyMs }: SimOptions, offsetMs: number, onBytes: HwHandlers['onBytes']) {
  let position = FADER_MIN
  let moveTimer: NodeJS.Timeout | null = null
  let nextMove = setTimeout(move, everyMs + offsetMs)

  function move() {
    nextMove = setTimeout(move, everyMs)
    if (moveTimer) return
    const from = position
    const target = FADER_MIN + Math.floor(Math.random() * (FADER_MAX - FADER_MIN))
    const to = target >= from ? target + 1 : target
    const started = Date.now()
    const timer = setInterval(() => {
      const t = Math.min(1, (Date.now() - started) / MOVE_MS)
      const eased = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2
      const value = Math.round(from + (to - from) * eased)
      if (value !== position) {
        position = value
        onBytes(controlChange(channel, id, value))
      }
      if (t >= 1) {
        clearInterval(timer)
        moveTimer = null
        onBytes(touchNote(channel, id, false))
      }
    }, STEP_MS)
    moveTimer = timer
    onBytes(touchNote(channel, id, true))
  }

  return {
    setPosition(value: number) {
      // «Мотор» встаёт в присланное положение, пока рука не держит этот фейдер.
      if (!moveTimer) position = value
    },
    close() {
      clearTimeout(nextMove)
      if (moveTimer) clearInterval(moveTimer)
    },
  }
}

/**
 * Имитация платы (пока нет железа): ведёт себя как прошивка из firmware/ — касание (Note On),
 * плавное движение (CC), отпускание (Note Off). Присланные CC «мотор» отрабатывает молча, не отвечая эхом.
 */
export function simTransport(opts: SimOptions): HwTransport {
  return {
    kind: 'sim',

    async list() {
      return [
        {
          id: 'sim',
          kind: 'sim',
          name: 'Имитация физических фейдеров',
          detail: `${opts.faderIds.map((id) => `#${id}`).join(', ')}, раз в ${opts.everyMs} мс на фейдер`,
        },
      ]
    },

    async open(_device, { onBytes }) {
      const { faderIds, channel } = opts
      const parser = new MidiParser()
      const faders = new Map(faderIds.map((id, index) => {
        const offset = Math.floor(opts.everyMs * index / faderIds.length)
        return [id, simulateFader(id, opts, offset, onBytes)]
      }))

      return {
        send: (bytes) => {
          for (const ev of parser.feed(bytes)) {
            if (ev.type === 'cc' && ev.channel === channel) faders.get(ev.controller)?.setPosition(ev.value)
          }
        },
        close: async () => {
          for (const fader of faders.values()) fader.close()
        },
      }
    },
  }
}
