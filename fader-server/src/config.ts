/** Настройки через переменные окружения. Пример: PORT=9000 LATENCY_MS=50 npm run dev */

import { fileURLToPath } from 'node:url'

export const presetsFile = process.env.PRESETS_FILE || fileURLToPath(new URL('../data/presets.json', import.meta.url))

function num(name: string, def: number): number {
  const v = Number(process.env[name])
  return Number.isFinite(v) && process.env[name] !== '' && process.env[name] !== undefined ? v : def
}

function bool(name: string, def: boolean): boolean {
  const v = process.env[name]
  if (v === undefined) return def
  return !['0', 'false', 'no', 'off'].includes(v.toLowerCase())
}

const simFaderIds = (process.env.SIM_HW_IDS || process.env.SIM_HW_ID || '')
  .split(',')
  .filter((id) => id.trim() !== '')
  .map(Number)
  .filter((id) => Number.isInteger(id) && id >= 0 && id <= 127)
const heartbeatMs = num('WS_HEARTBEAT_MS', 5000)

export const config = {
  /** Порт HTTP и WebSocket (общий). Фронт по умолчанию стучится в ws://localhost:8765 */
  port: num('PORT', 8765),
  /** Хост: 0.0.0.0 — доступно из локальной сети (телефон, другой ноут). */
  host: process.env.HOST ?? '0.0.0.0',
  /** Отвечать ли клиенту подтверждением на каждое сообщение. */
  ack: bool('ACK', true),
  /** Искусственная задержка ответа, мс — проверить, как фронт ведёт себя на «медленном» сервере. */
  latencyMs: num('LATENCY_MS', 0),
  /** Интервал ping; если к следующей проверке нет pong, закрываем соединение. */
  wsHeartbeatMs: heartbeatMs >= 1 && heartbeatMs <= 2_147_483_647 ? heartbeatMs : 5000,
  /** Печатать в консоль каждое сообщение (при 0 — только сводку раз в секунду). */
  logEach: bool('LOG_EACH', true),
  /** Сколько последних сообщений хранить для GET /api/history. */
  historySize: num('HISTORY_SIZE', 500),
  /**
   * Устройство, к которому подключиться при запуске: 'serial:COM3', 'midi:Arduino Leonardo', 'sim'.
   * Пусто — ждать выбора в интерфейсе. SIM_HW_MS > 0 без HW_DEVICE — как раньше, сразу имитация.
   */
  hwDevice: process.env.HW_DEVICE || (num('SIM_HW_MS', 0) > 0 ? 'sim' : ''),
  /** Скорость COM-порта — как в Serial.begin() прошивки. */
  hwBaud: num('HW_BAUD', 115200),
  /** MIDI-канал платы, 1..16. */
  midiChannel: Math.min(16, Math.max(1, num('MIDI_CHANNEL', 1))),
  /** Имитация физического фейдера: раз в столько мс «рука» двигает его в случайное положение. */
  simHwMs: num('SIM_HW_MS', 0) > 0 ? num('SIM_HW_MS', 0) : 3000,
  /**
   * Короткий захват, мс: кнопки и клавиатура (а также физический фейдер) занимают фейдер на это время
   * после последнего изменения. Захват ручкой (grab) держится, пока её не отпустят.
   */
  lockMs: num('LOCK_MS', 500),
  /** Номера MIDI CC фейдеров, которые двигает имитация. */
  simHwIds: simFaderIds.length > 0 ? [...new Set(simFaderIds)] : Array.from({ length: 9 }, (_, index) => index + 1),
}
