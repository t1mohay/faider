import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { FADER_MAX, FADER_MIN } from './protocol.js'
import type { FaderMessage } from './protocol.js'

type FaderPosition = Pick<FaderMessage, 'id' | 'value'>

interface Preset {
  id: string
  name: string
  createdAt: string
  faders: FaderPosition[]
}

function isPosition(raw: unknown): raw is FaderPosition {
  const position = raw as Partial<FaderPosition> | null
  return (
    typeof position?.id === 'number' && Number.isInteger(position.id) && position.id >= 0 &&
    typeof position.value === 'number' && Number.isInteger(position.value) &&
    position.value >= FADER_MIN && position.value <= FADER_MAX
  )
}

function isPreset(raw: unknown): raw is Preset {
  const preset = raw as Partial<Preset> | null
  return (
    typeof preset?.id === 'string' && typeof preset.name === 'string' &&
    typeof preset.createdAt === 'string' && Array.isArray(preset.faders) && preset.faders.length > 0 &&
    preset.faders.every(isPosition) && new Set(preset.faders.map(({ id }) => id)).size === preset.faders.length
  )
}

export function createPresetStore(filePath: string) {
  const file = resolve(filePath)
  let pendingWrite: Promise<unknown> = Promise.resolve()

  async function list(): Promise<Preset[]> {
    let text: string
    try {
      text = await readFile(file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw err
    }
    const data: unknown = JSON.parse(text)
    if (!Array.isArray(data) || !data.every(isPreset)) throw new Error('Некорректный формат файла пресетов')
    return data
  }

  // Все изменения проходят через одну очередь, чтобы параллельные запросы не затирали друг друга.
  function update<T>(mutate: (presets: Preset[]) => T): Promise<T> {
    const write = pendingWrite.then(async () => {
      const presets = await list()
      const result = mutate(presets)
      if (result === undefined) return result
      await mkdir(dirname(file), { recursive: true })
      const temporary = `${file}.${randomUUID()}.tmp`
      try {
        await writeFile(temporary, `${JSON.stringify(presets, null, 2)}\n`, { flag: 'wx' })
        await rename(temporary, file)
      } catch (err) {
        await rm(temporary, { force: true }).catch(() => {})
        throw err
      }
      return result
    })
    pendingWrite = write.catch(() => {})
    return write
  }

  function save(name: string, faders: FaderPosition[]): Promise<Preset> {
    const preset: Preset = { id: randomUUID(), name, createdAt: new Date().toISOString(), faders }
    return update((presets) => {
      presets.push(preset)
      return preset
    })
  }

  function renamePreset(id: string, name: string) {
    return update((presets) => {
      const preset = presets.find((entry) => entry.id === id)
      if (preset) preset.name = name
      return preset
    })
  }

  function remove(id: string) {
    return update((presets) => {
      const index = presets.findIndex((preset) => preset.id === id)
      if (index < 0) return undefined
      return presets.splice(index, 1)[0]
    })
  }

  return { list, save, rename: renamePreset, remove }
}
