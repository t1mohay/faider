import { useCallback, useEffect, useRef, useState } from 'react'
import { DevicePanel } from './components/DevicePanel'
import { PhonePanel } from './components/PhonePanel'
import { Fader } from './components/Fader'
import { LogPanel } from './components/LogPanel'
import { StatusPanel } from './components/StatusPanel'
import { useLogger } from './hooks/useLogger'
import { useWebSocket } from './hooks/useWebSocket'
import { FADER_MAX, clampFader, makeFaderMessage } from './lib/protocol'
import type { FaderSource, HwStatusMessage, LockOwner, ServerMessage, StateMessage } from './lib/protocol'
import type { RttStats } from './components/StatusPanel'
import './App.css'

interface Settings {
  url: string
  /** К какому фейдеру применяются «Тестовые действия». */
  testFader: number
  /** Минимальный интервал между отправками одного фейдера, мс. 0 — слать каждое изменение. */
  throttleMs: number
}

const SETTINGS_KEY = 'fader-ui:settings'
const PRESETS_KEY = 'fader-ui:presets'
const SERVER_PORT = 8765
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]']
const FADER_COUNT = 9
const DEFAULT_PRESET_COUNT = 4

interface Preset {
  id: string
  name: string
  values: number[]
}

function makeDefaultPresets(): Preset[] {
  return Array.from({ length: DEFAULT_PRESET_COUNT }, (_, i) => ({
    id: `preset-${i + 1}`,
    name: `Пресет ${i + 1}`,
    values: Array(FADER_COUNT).fill(0),
  }))
}

function loadPresets(): Preset[] {
  try {
    const raw = localStorage.getItem(PRESETS_KEY)
    if (!raw) return makeDefaultPresets()
    const data: unknown = JSON.parse(raw)
    if (!Array.isArray(data)) return makeDefaultPresets()
    const presets = data.flatMap((item): Preset[] => {
      if (!item || typeof item !== 'object') return []
      const p = item as Partial<Preset>
      if (typeof p.id !== 'string' || typeof p.name !== 'string' || !Array.isArray(p.values)) return []
      const values = Array.from({ length: FADER_COUNT }, (_, i) => {
        const value = p.values?.[i]
        return typeof value === 'number' && Number.isFinite(value) ? clampFader(value) : 0
      })
      return [{ id: p.id, name: p.name.slice(0, 32), values }]
    })
    return presets.length ? presets : makeDefaultPresets()
  } catch {
    return makeDefaultPresets()
  }
}

/**
 * Сервер на том же компьютере, что отдал страницу: открыли http://192.168.1.42:5173 на телефоне —
 * подключаемся к ws://192.168.1.42:8765. Так по Wi-Fi ничего не надо вводить руками.
 */
function defaultUrl(): string {
  const host = location.hostname || 'localhost'
  const proto = location.protocol === 'https:' ? 'wss' : 'ws'
  return `${proto}://${host.includes(':') ? `[${host}]` : host}:${SERVER_PORT}`
}

function isLocalUrl(url: string): boolean {
  try {
    return LOCAL_HOSTS.includes(new URL(url).hostname)
  } catch {
    return false
  }
}

const DEFAULT_SETTINGS: Settings = {
  url: import.meta.env.VITE_WS_URL || defaultUrl(),
  testFader: 1,
  throttleMs: 20,
}

let startupLogged = false

function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY)
    // удаляем старые настройки количества/номера: интерфейс всегда показывает 9 фейдеров
    const { faderId: _oldId, faderCount: _oldCount, ...saved } = raw ? JSON.parse(raw) : {}
    const s: Settings = { ...DEFAULT_SETTINGS, ...saved }
    s.testFader = Math.min(FADER_COUNT, Math.max(1, Math.round(s.testFader) || 1))
    // сохранённый localhost на устройстве, открытом по IP, указывает на само устройство, а не на ПК
    if (isLocalUrl(s.url) && !LOCAL_HOSTS.includes(location.hostname)) s.url = defaultUrl()
    return s
  } catch {
    return DEFAULT_SETTINGS
  }
}

/** Кто последним подвинул фейдер — показывается под ним. */
interface LastChange {
  source: FaderSource | 'me'
  by?: number
}

function describeChange(c: LastChange): string {
  if (c.source === 'me') return 'вы'
  if (c.source === 'hw') return 'физический фейдер'
  return c.by !== undefined ? `клиент #${c.by}` : 'другой интерфейс'
}

function describeOwner(owner: Exclude<LockOwner, null>): string {
  return owner === 'hw' ? 'физический фейдер' : `клиент #${owner}`
}

/** Ограничение частоты отправки — своё у каждого фейдера, чтобы два пальца не мешали друг другу. */
interface Throttle {
  /** Значение, ждущее отправки. */
  pending: number | null
  timer: number | null
  lastSendTime: number
}

/** За какое время считаем средний и максимальный отклик. */
const RTT_WINDOW_MS = 5000

export default function App() {
  const { entries, log, clear, verbose, setVerbose } = useLogger()
  const [myClientId, setMyClientId] = useState<number | null>(null)
  /** Положения фейдеров по номеру; нет записи — 0. Хранятся и для скрытых (если уменьшили количество). */
  const [values, setValues] = useState<Record<number, number>>({})
  const [lastChange, setLastChange] = useState<Record<number, LastChange>>({})
  /** Кто сейчас управляет каждым фейдером (захват на сервере); свободные — нет записи. */
  const [locks, setLocks] = useState<Record<number, Exclude<LockOwner, null>>>({})
  /** Физическое устройство на сервере; null — пока нет соединения. */
  const [hwStatus, setHwStatus] = useState<HwStatusMessage | null>(null)

  // refs объявлены до useWebSocket — они нужны обработчику входящих сообщений
  /** Фейдеры, которые пользователь сейчас держит: значения с сервера их не двигают. На телефоне — хоть два сразу. */
  const draggingRef = useRef(new Set<number>())
  const lastSentValueRef = useRef(new Map<number, number>())
  const myClientIdRef = useRef<number | null>(null)
  const locksRef = useRef(new Map<number, Exclude<LockOwner, null>>())
  const throttlesRef = useRef(new Map<number, Throttle>())
  const wsSendRef = useRef<((payload: unknown) => boolean) | null>(null)
  /** seq → когда отправили (performance.now). Ответ ack с тем же seq даёт отклик «туда-обратно». */
  const sentAtRef = useRef(new Map<number, number>())
  /** Замеры отклика за последние RTT_WINDOW_MS. */
  const rttSamplesRef = useRef<{ at: number; ms: number }[]>([])
  /** Последний пришедший state по каждому фейдеру; применяются раз за кадр — промежуточные рисовать незачем. */
  const incomingRef = useRef(new Map<number, StateMessage>())
  const frameRef = useRef<number | null>(null)

  const throttleOf = useCallback((id: number): Throttle => {
    let t = throttlesRef.current.get(id)
    if (!t) {
      t = { pending: null, timer: null, lastSendTime: 0 }
      throttlesRef.current.set(id, t)
    }
    return t
  }, [])

  /** Отменить отложенную (троттлинг) отправку фейдера. */
  const cancelPending = useCallback(
    (id: number) => {
      const t = throttleOf(id)
      if (t.timer !== null) clearTimeout(t.timer)
      t.timer = null
      t.pending = null
    },
    [throttleOf],
  )

  const handleServerMessage = useCallback(
    (msg: ServerMessage) => {
      if (msg.type === 'hello') {
        setMyClientId(msg.clientId)
        myClientIdRef.current = msg.clientId
        locksRef.current.clear()
        setLocks({})
        return
      }
      if (msg.type === 'hw-status') {
        setHwStatus(msg)
        return
      }
      if (msg.type === 'lock') {
        if (msg.owner === null) locksRef.current.delete(msg.id)
        else locksRef.current.set(msg.id, msg.owner)
        setLocks(Object.fromEntries(locksRef.current))
        const me = myClientIdRef.current
        if (msg.owner !== null && msg.owner !== me && draggingRef.current.has(msg.id)) {
          // кто-то взял фейдер раньше нас (или двинули железо) — бросаем ручку, следом придёт state с его значением
          draggingRef.current.delete(msg.id)
          cancelPending(msg.id)
          log('warn', `Фейдер #${msg.id} занят: ${describeOwner(msg.owner)} — движение прервано`)
        }
        if (msg.owner === me && msg.held && !draggingRef.current.has(msg.id)) {
          // захват пришёл, когда ручку уже отпустили или движение прервали — отдаём фейдер обратно
          wsSendRef.current?.({ type: 'release', id: msg.id })
        }
        return
      }
      if (msg.type === 'ack') {
        const sentAt = sentAtRef.current.get(msg.seq)
        if (sentAt === undefined) return
        sentAtRef.current.delete(msg.seq)
        const now = performance.now()
        rttSamplesRef.current.push({ at: now, ms: now - sentAt })
        return
      }
      // Значения приходят десятками в секунду, а экран обновляется раз в кадр: копим последнее по каждому
      // фейдеру и применяем перед отрисовкой. Во фоновой вкладке кадров нет — применится, когда её откроют.
      incomingRef.current.set(msg.id, msg)
      if (frameRef.current !== null) return
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = null
        const batch = [...incomingRef.current.values()]
        incomingRef.current.clear()
        const nextValues: Record<number, number> = {}
        const nextChanges: Record<number, LastChange> = {}
        for (const m of batch) {
          // ручку держат — не дёргаем её из-под пальца
          if (draggingRef.current.has(m.id)) continue
          nextValues[m.id] = m.value
          nextChanges[m.id] = { source: m.source, by: m.by }
          // чтобы следующее движение ручкой не посчиталось «тем же значением» и ушло на сервер
          lastSentValueRef.current.set(m.id, m.value)
        }
        if (Object.keys(nextValues).length === 0) return
        setValues((prev) => ({ ...prev, ...nextValues }))
        setLastChange((prev) => ({ ...prev, ...nextChanges }))
      })
    },
    [log, cancelPending],
  )

  const ws = useWebSocket(log, handleServerMessage)
  wsSendRef.current = ws.send

  const [settings, setSettings] = useState<Settings>(loadSettings)
  const [presets, setPresets] = useState<Preset[]>(loadPresets)
  const [activePresetId, setActivePresetId] = useState(() => loadPresets()[0]?.id ?? 'preset-1')
  const [lastSent, setLastSent] = useState<string | null>(null)
  const [seq, setSeq] = useState(0)
  const [rate, setRate] = useState(0)
  const [rtt, setRtt] = useState<RttStats | null>(null)
  const [manual, setManual] = useState('64')

  const faderIds = Array.from({ length: FADER_COUNT }, (_, i) => i + 1)
  const testFader = Math.min(Math.max(1, settings.testFader), FADER_COUNT)
  const activePreset = presets.find((preset) => preset.id === activePresetId) ?? presets[0]
  const presetDirty = activePreset
    ? faderIds.some((id, index) => (values[id] ?? 0) !== activePreset.values[index])
    : false

  const seqRef = useRef(0)
  const sendTimesRef = useRef<number[]>([])

  useEffect(() => {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings))
    } catch {
      /* localStorage может быть недоступен — не критично */
    }
  }, [settings])

  useEffect(() => {
    try {
      localStorage.setItem(PRESETS_KEY, JSON.stringify(presets))
    } catch {
      /* localStorage может быть недоступен — пресеты останутся до перезагрузки страницы */
    }
  }, [presets])

  useEffect(() => {
    if (!presets.some((preset) => preset.id === activePresetId) && presets[0]) {
      setActivePresetId(presets[0].id)
    }
  }, [presets, activePresetId])

  useEffect(() => {
    // флаг на уровне модуля: в dev StrictMode эффекты запускаются дважды
    if (startupLogged) return
    startupLogged = true
    log('info', 'Интерфейс запущен. Нажмите «Подключить», чтобы соединиться с сервером.')
  }, [log])

  // счётчик сообщений в секунду и отклик — на экран 4 раза в секунду, а не на каждое сообщение
  useEffect(() => {
    const t = setInterval(() => {
      const now = performance.now()
      const cutoff = now - 1000
      sendTimesRef.current = sendTimesRef.current.filter((x) => x > cutoff)
      setRate(sendTimesRef.current.length)

      const rttCutoff = now - RTT_WINDOW_MS
      const samples = (rttSamplesRef.current = rttSamplesRef.current.filter((s) => s.at > rttCutoff))
      // без ответа дольше окна — сервер отклонил (фейдер занят) или ответ потерялся; не копим
      for (const [seq, at] of sentAtRef.current) if (at < rttCutoff) sentAtRef.current.delete(seq)
      if (samples.length === 0) {
        setRtt(null)
        return
      }
      const next: RttStats = {
        last: Math.round(samples[samples.length - 1].ms),
        avg: Math.round(samples.reduce((sum, s) => sum + s.ms, 0) / samples.length),
        max: Math.round(Math.max(...samples.map((s) => s.ms))),
      }
      setRtt((prev) => (prev && prev.last === next.last && prev.avg === next.avg && prev.max === next.max ? prev : next))
    }, 250)
    return () => clearInterval(t)
  }, [])

  const sendValue = useCallback(
    (id: number, v: number, force = false) => {
      if (!force && lastSentValueRef.current.get(id) === v) return // не дублируем одно и то же значение
      seqRef.current += 1
      const sentAt = performance.now()
      const ok = ws.send(makeFaderMessage(id, v, seqRef.current))
      if (ok) sentAtRef.current.set(seqRef.current, sentAt)
      setSeq(seqRef.current)
      throttleOf(id).lastSendTime = performance.now()
      if (ok) {
        lastSentValueRef.current.set(id, v)
        setLastSent(`#${id}: ${v}`)
        sendTimesRef.current.push(performance.now())
      }
    },
    [ws.send, throttleOf],
  )

  /** Отправка с ограничением частоты: первое — сразу, дальше не чаще throttleMs, последнее значение всегда уходит. */
  const scheduleSend = useCallback(
    (id: number, v: number) => {
      const t = throttleOf(id)
      const wait = settings.throttleMs - (performance.now() - t.lastSendTime)
      if (wait <= 0) {
        sendValue(id, v)
        return
      }
      t.pending = v
      if (t.timer !== null) return
      t.timer = window.setTimeout(() => {
        t.timer = null
        if (t.pending !== null) {
          const p = t.pending
          t.pending = null
          sendValue(id, p)
        }
      }, wait)
    },
    [settings.throttleMs, sendValue, throttleOf],
  )

  useEffect(() => () => {
    for (const t of throttlesRef.current.values()) if (t.timer !== null) clearTimeout(t.timer)
    // пересоздать: после повторного монтирования (dev) «таймер ещё идёт» заблокировал бы отправку
    throttlesRef.current = new Map()
    if (frameRef.current !== null) cancelAnimationFrame(frameRef.current)
    // обнулить: иначе после повторного монтирования (dev) входящие значения перестанут применяться
    frameRef.current = null
  }, [])

  const isConnected = ws.status === 'connected'
  const isReconnecting = ws.status === 'reconnecting'
  // «занят» — есть соединение или мы его добиваемся; кнопка тогда «Отключить»
  const isBusy = ws.status === 'connecting' || isReconnecting || isConnected

  const ownerOf = (id: number) => locks[id]
  const lockedByOther = (id: number) => {
    const owner = ownerOf(id)
    return owner !== undefined && owner !== myClientId
  }

  /**
   * Своё изменение новее любого значения, ждущего кадра: иначе в следующем кадре старое значение
   * с сервера перезапишет наше (в фоновой вкладке кадра можно ждать сколько угодно).
   */
  const dropIncoming = (id: number) => incomingRef.current.delete(id)

  const handleChange = (id: number, v: number) => {
    dropIncoming(id)
    setValues((prev) => ({ ...prev, [id]: v }))
    setLastChange((prev) => ({ ...prev, [id]: { source: 'me' } }))
    scheduleSend(id, v)
  }

  const handleGrab = (id: number) => {
    draggingRef.current.add(id)
    // без соединения захватывать нечего — не шумим в логе «НЕ отправлено»
    if (isConnected) ws.send({ type: 'grab', id })
  }

  const handleRelease = useCallback(
    (id: number) => {
      // последнее значение должно уйти до release, иначе оно опоздает и отбросится как «не по захвату»
      const p = throttleOf(id).pending
      cancelPending(id)
      if (p !== null) sendValue(id, p)
      draggingRef.current.delete(id)
      if (wsSendRef.current && ws.status === 'connected') wsSendRef.current({ type: 'release', id })
    },
    [throttleOf, cancelPending, sendValue, ws.status],
  )

  const setExact = (id: number, v: number) => {
    if (lockedByOther(id)) return
    // При мгновенном применении пресета старое значение из троттлинга не должно прийти следом.
    cancelPending(id)
    const c = clampFader(v)
    dropIncoming(id)
    setValues((prev) => ({ ...prev, [id]: c }))
    setLastChange((prev) => ({ ...prev, [id]: { source: 'me' } }))
    sendValue(id, c, true)
  }

  const applyPreset = (presetId: string) => {
    const preset = presets.find((item) => item.id === presetId)
    if (!preset) return
    setActivePresetId(preset.id)
    let skipped = 0
    faderIds.forEach((id, index) => {
      if (lockedByOther(id)) {
        skipped++
        return
      }
      setExact(id, preset.values[index] ?? 0)
    })
    log(
      skipped ? 'warn' : 'info',
      skipped
        ? `Пресет «${preset.name}» применён частично: занято фейдеров ${skipped}`
        : `Применён пресет «${preset.name}»`,
    )
  }

  const savePreset = () => {
    if (!activePreset) return
    const snapshot = faderIds.map((id) => values[id] ?? 0)
    setPresets((prev) => prev.map((preset) =>
      preset.id === activePreset.id ? { ...preset, values: snapshot } : preset,
    ))
    log('info', `Значения сохранены в пресет «${activePreset.name}»`)
  }

  const createPreset = () => {
    const nextNumber = presets.length + 1
    const preset: Preset = {
      id: `preset-${Date.now()}`,
      name: `Пресет ${nextNumber}`,
      values: faderIds.map((id) => values[id] ?? 0),
    }
    setPresets((prev) => [...prev, preset])
    setActivePresetId(preset.id)
    log('info', `Создан пресет «${preset.name}» с текущими значениями`)
  }

  const deletePreset = () => {
    if (!activePreset || presets.length <= 1) return
    const next = presets.filter((preset) => preset.id !== activePreset.id)
    setPresets(next)
    setActivePresetId(next[0].id)
    applyPreset(next[0].id)
  }

  // после отключения номер клиента, захваты и «кто двигал» больше не актуальны
  useEffect(() => {
    if (ws.status !== 'connected') {
      setMyClientId(null)
      myClientIdRef.current = null
      locksRef.current.clear()
      setLocks({})
      setHwStatus(null)
      setLastChange({})
      // ответы на отправленное до обрыва уже не придут
      sentAtRef.current.clear()
      rttSamplesRef.current = []
      setRtt(null)
    }
  }, [ws.status])

  const resetStats = () => {
    ws.resetStats()
    seqRef.current = 0
    setSeq(0)
    sendTimesRef.current = []
    // seq начинается заново — старые ожидания ack перепутались бы с новыми
    sentAtRef.current.clear()
    rttSamplesRef.current = []
    setRtt(null)
    log('info', 'Счётчики сброшены')
  }

  return (
    <div className="app">
      <header className="topbar">
        <h1>
          Fader UI <span className="muted">· прототип</span>
        </h1>
        <form
          className="conn"
          onSubmit={(e) => {
            e.preventDefault()
            if (isBusy) ws.disconnect()
            else ws.connect(settings.url.trim())
          }}
        >
          <input
            className="conn__url"
            value={settings.url}
            disabled={isBusy}
            onChange={(e) => setSettings((s) => ({ ...s, url: e.target.value }))}
            placeholder="ws://host:port"
            spellCheck={false}
          />
          <button type="submit" className={isBusy ? 'danger' : 'primary'}>
            {isBusy ? 'Отключить' : 'Подключить'}
          </button>
        </form>
      </header>

      <main className="layout">
        <section className="panel fader-panel">
          {activePreset && (
            <div className="preset-bar">
              <label className="field">
                Пресет
                <select value={activePreset.id} onChange={(e) => applyPreset(e.target.value)}>
                  {presets.map((preset) => (
                    <option key={preset.id} value={preset.id}>{preset.name}</option>
                  ))}
                </select>
              </label>
              <label className="field preset-bar__name">
                Название
                <input
                  value={activePreset.name}
                  maxLength={32}
                  onChange={(e) => setPresets((prev) => prev.map((preset) =>
                    preset.id === activePreset.id ? { ...preset, name: e.target.value } : preset,
                  ))}
                />
              </label>
              <button onClick={savePreset} title="Запомнить текущие положения всех девяти фейдеров">
                Сохранить значения
              </button>
              <button onClick={createPreset}>Новый</button>
              <button onClick={deletePreset} disabled={presets.length <= 1} title="Удалить выбранный пресет">
                Удалить
              </button>
              <span className={`preset-bar__state${presetDirty ? ' is-dirty' : ''}`}>
                {presetDirty ? 'Есть несохранённые изменения' : 'Сохранено'}
              </span>
            </div>
          )}
          <div className="faders">
            {faderIds.map((id) => {
              const owner = ownerOf(id)
              const locked = lockedByOther(id)
              const change = lastChange[id]
              return (
                <div className="fader-strip" key={id}>
                  <Fader
                    label={`Фейдер #${id}`}
                    value={values[id] ?? 0}
                    disabled={locked}
                    onChange={(v) => handleChange(id, v)}
                    onGrab={() => handleGrab(id)}
                    onRelease={(v) => {
                      handleRelease(id)
                      log('info', `Фейдер #${id} отпущен на ${v}`)
                    }}
                  />
                  {isConnected && (
                    <p className={`fader-strip__note${locked ? ' is-locked' : ''}`}>
                      {locked && owner !== undefined
                        ? `Занят: ${describeOwner(owner)}`
                        : change
                          ? `Двигал: ${describeChange(change)}`
                          : 'Ещё не двигали'}
                    </p>
                  )}
                </div>
              )
            })}
          </div>
          {isReconnecting && <p className="hint">Связь потеряна — переподключаемся, значения пока не отправляются</p>}
          {!isConnected && !isReconnecting && (
            <p className="hint">Нет соединения — значения не отправляются (видно в логах)</p>
          )}
          {isConnected && myClientId !== null && <p className="muted small fader-panel__me">Вы клиент #{myClientId}</p>}
        </section>

        <div className="side">
          <StatusPanel
            status={ws.status}
            stats={ws.stats}
            connectedAt={ws.connectedAt}
            retry={ws.retry}
            onRetryNow={ws.retryNow}
            rate={rate}
            rtt={rtt}
            lastSent={lastSent}
            seq={seq}
            onResetStats={resetStats}
          />

          <DevicePanel
            status={isConnected ? hwStatus : null}
            onRefresh={() => ws.send({ type: 'hw-list' })}
            onConnect={(device) => ws.send({ type: 'hw-connect', device })}
            onDisconnect={() => ws.send({ type: 'hw-disconnect' })}
          />

          {/* QR нужен только на самом ПК — на телефоне страница уже открыта */}
          {LOCAL_HOSTS.includes(location.hostname) && <PhonePanel />}

          <section className="panel controls">
            <h2>Тестовые действия</h2>
            <div className="row">
              <label className="field">
                Фейдер
                <select
                  value={testFader}
                  onChange={(e) => setSettings((s) => ({ ...s, testFader: Number(e.target.value) }))}
                >
                  {faderIds.map((id) => (
                    <option key={id} value={id}>
                      #{id}
                    </option>
                  ))}
                </select>
              </label>
              <button disabled={lockedByOther(testFader)} onClick={() => setExact(testFader, 0)}>0</button>
              <button disabled={lockedByOther(testFader)} onClick={() => setExact(testFader, 64)}>64</button>
              <button disabled={lockedByOther(testFader)} onClick={() => setExact(testFader, FADER_MAX)}>127</button>
              <input
                type="number"
                min={0}
                max={FADER_MAX}
                value={manual}
                onChange={(e) => setManual(e.target.value)}
                className="num"
              />
              <button disabled={lockedByOther(testFader)} onClick={() => setExact(testFader, Number(manual) || 0)}>
                Отправить
              </button>
              <button
                disabled={lockedByOther(testFader)}
                onClick={() => sendValue(testFader, values[testFader] ?? 0, true)}
                title="Повторно отправить текущее значение"
              >
                Повторить
              </button>
            </div>

            <h2>Настройки</h2>
            <div className="row">
              <label className="field">
                Интервал отправки, мс
                <input
                  type="number"
                  min={0}
                  step={5}
                  className="num"
                  value={settings.throttleMs}
                  onChange={(e) => setSettings((s) => ({ ...s, throttleMs: Math.max(0, Number(e.target.value) || 0) }))}
                />
              </label>
            </div>
            <p className="muted small">
              Номер фейдера = <code>id</code> в сообщении и номер CC на плате. Формат:{' '}
              <code>{'{"type":"fader","id":1,"value":0..127,"seq":N,"ts":ms}'}</code>
            </p>
          </section>
        </div>

        <LogPanel entries={entries} onClear={clear} verbose={verbose} onVerboseChange={setVerbose} />
      </main>
    </div>
  )
}
