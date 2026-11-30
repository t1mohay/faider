import { useEffect, useRef, useState } from 'react'
import type { Logger } from '../hooks/useLogger'

interface Preset {
  id: string
  name: string
  createdAt: string
  faders: { id: number; value: number }[]
}

interface Props {
  serverUrl: string
  connected: boolean
  values: Record<number, number>
  log: Logger
  onBeforeApply: () => void
  channelNames: {
    activeId: string
    select: (id: string) => void
    save: (id: string) => void
    remove: (id: string) => void
  }
}

function apiUrl(serverUrl: string): string {
  const url = new URL(serverUrl)
  url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:'
  url.pathname = '/api/presets'
  url.search = ''
  url.hash = ''
  return url.toString().replace(/\/$/, '')
}

async function request<T>(base: string, path = '', method = 'GET', name?: string): Promise<T> {
  const response = await fetch(base + path, {
    method,
    headers: name === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: name === undefined ? undefined : JSON.stringify({ name }),
    signal: AbortSignal.timeout(8000),
  })
  if (response.status === 204) return undefined as T
  const data = await response.json().catch(() => null)
  if (!response.ok) {
    const locked = Array.isArray(data?.lockedFaderIds) ? `: ${data.lockedFaderIds.join(', ')}` : ''
    throw new Error((data?.error ?? `Ошибка сервера ${response.status}`) + locked)
  }
  return data as T
}

/** Общие пресеты сервера: переключение применяет их одним HTTP-запросом, state приходят по WebSocket. */
export function PresetPanel({ serverUrl, connected, values, log, onBeforeApply, channelNames }: Props) {
  const [presets, setPresets] = useState<Preset[]>([])
  const [selectedId, setSelectedId] = useState(channelNames.activeId)
  const [name, setName] = useState('Пресет 1')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [appliedId, setAppliedId] = useState('')
  const mounted = useRef(false)
  const inFlight = useRef(false)
  const selected = presets.find((preset) => preset.id === selectedId)
  const changed = selected?.id === appliedId && selected.faders.some(({ id, value }) => values[id] !== value)

  useEffect(() => {
    if (selected) setName(selected.name)
  }, [selected?.id, selected?.name])

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  // Список общий для устройств. Повторяем чтение, чтобы видеть создание/переименование с телефона.
  useEffect(() => {
    if (!connected) return
    let cancelled = false
    let reading = false
    const refresh = async () => {
      if (reading || inFlight.current) return
      reading = true
      try {
        const list = await request<Preset[]>(apiUrl(serverUrl))
        if (!cancelled && !inFlight.current) {
          setPresets(list)
          setError('')
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Не удалось загрузить пресеты')
      } finally { reading = false }
    }
    void refresh()
    const timer = setInterval(() => { void refresh() }, 5000)
    return () => { cancelled = true; clearInterval(timer) }
  }, [connected, serverUrl])

  const run = async (action: (base: string) => Promise<void>) => {
    if (!connected || inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await action(apiUrl(serverUrl))
    } catch (err) {
      if (mounted.current) {
        const message = err instanceof Error ? err.message : 'Не удалось обработать пресет'
        setError(message)
        log('warn', `Пресеты: ${message}`)
      }
    } finally {
      inFlight.current = false
      if (mounted.current) setBusy(false)
    }
  }

  const apply = (id: string) => {
    const preset = presets.find((item) => item.id === id)
    if (!preset) return
    void run(async (base) => {
      onBeforeApply()
      await request<Preset>(base, `/${encodeURIComponent(id)}/apply`, 'POST')
      if (!mounted.current) return
      setSelectedId(id)
      channelNames.select(id)
      setName(preset.name)
      setAppliedId(id)
      setNotice(`Применён: ${preset.name}`)
      log('info', `Применён пресет «${preset.name}»`)
    })
  }

  const save = () => { void run(async (base) => {
    const preset = await request<Preset>(base, '', 'POST', name.trim())
    if (!mounted.current) return
    setPresets((prev) => [...prev, preset])
    setSelectedId(preset.id)
    channelNames.save(preset.id)
    setName(preset.name)
    setAppliedId('')
    setNotice('Текущие положения сохранены новым пресетом')
    log('info', `Сохранён пресет «${preset.name}»`)
  }) }

  const rename = () => { if (selected) void run(async (base) => {
    const preset = await request<Preset>(base, `/${encodeURIComponent(selected.id)}`, 'PATCH', name.trim())
    if (mounted.current) {
      setPresets((prev) => prev.map((item) => item.id === preset.id ? preset : item))
      setNotice('Название сохранено')
    }
  }) }

  const remove = () => { if (selected) void run(async (base) => {
    await request<void>(base, `/${encodeURIComponent(selected.id)}`, 'DELETE')
    if (mounted.current) {
      setPresets((prev) => prev.filter((item) => item.id !== selected.id))
      channelNames.remove(selected.id)
      setSelectedId('')
      setAppliedId('')
      setNotice('Пресет удалён')
    }
  }) }

  return (
    <div className="preset-bar">
      <label className="field">
        Пресет
        <select disabled={!connected || busy} value={selected?.id ?? ''} onChange={(e) => apply(e.target.value)}>
          <option value="" disabled>{presets.length ? 'Выберите пресет' : 'Нет сохранённых пресетов'}</option>
          {presets.map((preset) => <option key={preset.id} value={preset.id}>{preset.name}</option>)}
        </select>
      </label>
      <label className="field preset-bar__name">
        Название
        <input maxLength={100} value={name} disabled={busy} onChange={(e) => setName(e.target.value)} />
      </label>
      <button disabled={!connected || busy || !name.trim()} onClick={save}>Сохранить как новый</button>
      <button disabled={!connected || busy || !selected || !name.trim()} onClick={rename}>Переименовать</button>
      <button disabled={!connected || busy || !selected} onClick={remove}>Удалить</button>
      <button disabled={!connected || busy || !selected} onClick={() => apply(selectedId)}>Применить снова</button>
      <span className="preset-bar__state" role="status">
        {!connected ? 'Подключитесь к серверу для работы с пресетами' : busy ? 'Подождите…' : changed ? 'Положения изменены' : notice}
      </span>
      {error && <p className="device__error" role="alert">{error}</p>}
      {connected && <p className="muted small">Пресеты общие для ПК и телефона. Сохраняются известные серверу положения. Если фейдер занят, переключение отменяется целиком.</p>}
    </div>
  )
}
