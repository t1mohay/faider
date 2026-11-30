import { useEffect, useState } from 'react'

type Names = Record<number, string>
interface ChannelNames {
  activeId: string
  presets: Record<string, Names>
}
type Storage = Record<string, ChannelNames>
const KEY = 'fader-ui:channel-names:v1'

function load(): Storage {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(KEY) ?? '{}')
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const result: Storage = {}
    for (const [server, data] of Object.entries(raw)) {
      if (!data || typeof data !== 'object' || typeof data.activeId !== 'string' || !data.presets) continue
      const presets: Record<string, Names> = {}
      for (const [id, names] of Object.entries(data.presets)) {
        if (!names || typeof names !== 'object') continue
        const valid: Names = {}
        for (const [channel, name] of Object.entries(names)) {
          if (/^[1-9]$/.test(channel) && typeof name === 'string') valid[Number(channel)] = name.slice(0, 32)
        }
        presets[id] = valid
      }
      result[server] = { activeId: data.activeId, presets }
    }
    return result
  } catch { return {} }
}

/** Подписи локальны для браузера и разделены по серверу и ID пресета. */
export function useChannelNames(serverUrl: string) {
  const [storage, setStorage] = useState<Storage>(load)
  const [error, setError] = useState('')
  let scope = serverUrl.trim()
  try { scope = new URL(scope).origin } catch { /* адрес ещё редактируется */ }
  const current = storage[scope] ?? { activeId: '', presets: {} }
  const names = current.presets[current.activeId] ?? {}

  useEffect(() => {
    try {
      localStorage.setItem(KEY, JSON.stringify(storage))
      setError('')
    } catch { setError('Не удалось сохранить названия в браузере. После перезагрузки они могут пропасть.') }
  }, [storage])

  const update = (change: (state: ChannelNames) => ChannelNames) => {
    setStorage((prev) => ({ ...prev, [scope]: change(prev[scope] ?? { activeId: '', presets: {} }) }))
  }

  return {
    names,
    activeId: current.activeId,
    error,
    rename: (id: number, name: string) => update((state) => ({
      ...state,
      presets: { ...state.presets, [state.activeId]: { ...state.presets[state.activeId], [id]: name.slice(0, 32) } },
    })),
    select: (id: string) => update((state) => ({ ...state, activeId: id })),
    save: (id: string) => update((state) => ({
      activeId: id,
      presets: { ...state.presets, [id]: { ...state.presets[state.activeId] } },
    })),
    remove: (id: string) => update((state) => {
      const presets = { ...state.presets }
      delete presets[id]
      return { activeId: state.activeId === id ? '' : state.activeId, presets }
    }),
  }
}
