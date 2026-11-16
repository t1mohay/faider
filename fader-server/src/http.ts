import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import { presetsFile } from './config.js'
import { log } from './logger.js'
import { createPresetStore } from './presets.js'
import { FADER_MAX, FADER_MIN } from './protocol.js'
import { resetState, snapshot, state } from './state.js'
import { setFader } from './ws.js'

/** Мини-страница статуса: открыть http://localhost:8765 в браузере и смотреть значение вживую. */
const STATUS_PAGE = `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><title>fader-server</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  body{margin:0;padding:16px;background:#121417;color:#e6e8eb;font:14px system-ui,sans-serif}
  h1{font-size:18px} .muted{color:#8b929c} pre{background:#0c0d0f;padding:12px;border-radius:6px;overflow:auto;font-size:12px}
  .f{display:flex;gap:12px;align-items:center;margin:8px 0;font-family:monospace;font-size:18px}
  .b{width:300px;max-width:60vw;height:12px;background:#23272e;border-radius:6px;overflow:hidden}
  .b i{display:block;height:100%;background:#f5a524}
</style></head><body>
<h1>fader-server <span class="muted">· тестовый сервер</span></h1>
<div id="faders" class="muted">Фейдеры ещё не присылали значений</div>
<pre id="state">загрузка…</pre>
<script>
async function tick(){
  try{
    const s = await (await fetch('/api/state')).json();
    document.getElementById('state').textContent = JSON.stringify({uptimeSec:s.uptimeSec,totals:s.totals,clients:s.clients,config:s.config},null,2);
    if(s.faders.length) document.getElementById('faders').innerHTML = s.faders.map(f =>
      '<div class="f">#'+f.id+' <b>'+String(f.value).padStart(3,'\\u00a0')+'</b><div class="b"><i style="width:'+(f.value/127*100)+'%"></i></div></div>').join('');
  }catch(e){ document.getElementById('state').textContent = 'сервер недоступен'; }
}
setInterval(tick, 300); tick();
</script></body></html>`

function readPresetName(req: Request, res: Response): string | null {
  const input = (req.body as { name?: unknown } | undefined)?.name
  const name = typeof input === 'string' ? input.trim() : ''
  if (name && name.length <= 100) return name
  res.status(400).json({ error: 'name должен быть строкой длиной от 1 до 100 символов' })
  return null
}

export function createApp(presets = createPresetStore(presetsFile)) {
  const app = express()
  app.use(express.json())

  // CORS — чтобы фронт с другого порта (Vite, 5173) мог дёргать HTTP-ручки
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
    if (req.method === 'OPTIONS') {
      res.sendStatus(204)
      return
    }
    next()
  })

  // лог HTTP-запросов (кроме опроса состояния страницей статуса — он слишком частый)
  app.use((req: Request, res: Response, next: NextFunction) => {
    const start = Date.now()
    res.on('finish', () => {
      if (req.path === '/api/state') return
      log.http(`${req.method} ${req.originalUrl} → ${res.statusCode} (${Date.now() - start} мс)`)
    })
    next()
  })

  app.get('/', (_req: Request, res: Response) => {
    res.type('html').send(STATUS_PAGE)
  })

  app.get('/health', (_req: Request, res: Response) => {
    res.json({ ok: true, uptimeSec: Math.round((Date.now() - state.startedAt) / 1000) })
  })

  /** Текущее состояние: значения фейдеров, клиенты, счётчики. */
  app.get('/api/state', (_req: Request, res: Response) => {
    res.json(snapshot())
  })

  /** Последние принятые сообщения. ?limit=50 */
  app.get('/api/history', (req: Request, res: Response) => {
    const limit = Math.max(1, Math.min(Number(req.query.limit) || 100, state.history.length || 1))
    res.json(state.history.slice(-limit))
  })

  app.get('/api/presets', async (_req: Request, res: Response) => {
    res.json(await presets.list())
  })

  app.post('/api/presets', async (req: Request, res: Response) => {
    const name = readPresetName(req, res)
    if (name === null) return
    const faders = [...state.faders.values()].map(({ id, value }) => ({ id, value })).sort((a, b) => a.id - b.id)
    if (faders.length === 0) {
      res.status(409).json({ error: 'Сначала задайте положение хотя бы одного фейдера' })
      return
    }
    res.status(201).json(await presets.save(name, faders))
  })

  app.patch<{ id: string }>('/api/presets/:id', async (req, res) => {
    const name = readPresetName(req, res)
    if (name === null) return
    const preset = await presets.rename(req.params.id, name)
    if (!preset) {
      res.status(404).json({ error: 'Пресет не найден' })
      return
    }
    res.json(preset)
  })

  app.delete<{ id: string }>('/api/presets/:id', async (req, res) => {
    const preset = await presets.remove(req.params.id)
    if (!preset) {
      res.status(404).json({ error: 'Пресет не найден' })
      return
    }
    res.status(204).end()
  })

  app.post('/api/presets/:id/apply', async (req: Request, res: Response) => {
    const preset = (await presets.list()).find(({ id }) => id === req.params.id)
    if (!preset) {
      res.status(404).json({ error: 'Пресет не найден' })
      return
    }
    const lockedFaderIds = preset.faders.filter(({ id }) => state.locks.has(id)).map(({ id }) => id)
    if (lockedFaderIds.length > 0) {
      res.status(409).json({ error: 'Фейдеры пресета заняты', lockedFaderIds })
      return
    }
    for (const { id, value } of preset.faders) setFader(id, value, 'client')
    res.json(preset)
  })

  app.use('/api/presets', (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const type = (err as { type?: string } | null)?.type
    if (type === 'entity.parse.failed') {
      res.status(400).json({ error: 'Ожидалось корректное тело JSON' })
      return
    }
    if (type === 'entity.too.large') {
      res.status(413).json({ error: 'Слишком большое тело запроса' })
      return
    }
    log.error(`Пресеты: ${err instanceof Error ? err.message : String(err)}`)
    res.status(500).json({ error: 'Не удалось обработать пресеты' })
  })

  /**
   * Как будто физический фейдер подвинули рукой: значение уходит всем интерфейсам с source = 'hw'.
   * Пример: curl -X POST localhost:8765/api/fader/1 -H "Content-Type: application/json" -d '{"value":100}'
   */
  app.post('/api/fader/:id', (req: Request, res: Response) => {
    const id = Number(req.params.id)
    const value = (req.body as { value?: unknown } | undefined)?.value
    if (!Number.isInteger(id) || id < 0) {
      res.status(400).json({ error: 'id должен быть целым числом >= 0' })
      return
    }
    if (typeof value !== 'number' || !Number.isInteger(value) || value < FADER_MIN || value > FADER_MAX) {
      res.status(400).json({ error: `value должен быть целым ${FADER_MIN}..${FADER_MAX}` })
      return
    }
    setFader(id, value, 'hw')
    log.info(`ЖЕЛЕЗО (вручную через HTTP): fader#${id} = ${value}`)
    res.json({ ok: true })
  })

  /** Сбросить значения, историю и счётчики. */
  app.post('/api/reset', (_req: Request, res: Response) => {
    resetState()
    log.info('Состояние сброшено через POST /api/reset')
    res.json({ ok: true })
  })

  app.use((req: Request, res: Response) => {
    res.status(404).json({ error: `нет такого маршрута: ${req.method} ${req.path}` })
  })

  return app
}
