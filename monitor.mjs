import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
const BASE = process.env.JIANGJIE_BASE || 'http://127.0.0.1:3099'
const THREAD = process.env.JIANGJIE_THREAD || '8a5de54b-f656-4269-90c6-066670ea7233'
const ROOT = process.env.JIANGJIE_WS || '/root/kvr/dsh-workbench-fix/dsh-base/workspace/threads'
const mb = n => n > 1048576 ? (n/1048576).toFixed(1)+'MB' : (n/1024).toFixed(0)+'KB'

async function once () {
  const t = new Date().toISOString().slice(11,19)
  let out = t + '  '
  try {
    const j = await (await fetch(BASE + '/bohack/api/status?threadId=' + THREAD)).json()
    const p = j.production || {}
    out += (p.status || '?') + ' / ' + (p.phase || '')
    if (p.error) out += '\n   ERROR  ' + String(p.error).slice(0, 160)
    const dir = ROOT + '/' + THREAD + '/production/' + (p.id || '')
    if (p.id && existsSync(dir)) {
      const scenes = existsSync(dir + '/src/scenes') ? readdirSync(dir + '/src/scenes').filter(f => f.endsWith('.js')).length : 0
      const frames = existsSync(dir + '/frames') ? readdirSync(dir + '/frames').length : 0
      const f = dir + '/out/final.mp4'
      const final = existsSync(f) ? mb(statSync(f).size) : '-'
      const contact = existsSync(dir + '/out/contact.png') ? 'yes' : 'no'
      out += '  scenes=' + scenes + ' frames=' + frames + ' contact=' + contact + ' final=' + final
      const log = dir + '/commands.jsonl'
      if (existsSync(log)) {
        const lines = readFileSync(log, 'utf8').trim().split('\n').slice(-1)[0]
        try { const c = JSON.parse(lines); out += '\n   last: ' + String(c.cmd).replace(/\s+/g, ' ').slice(0, 120) } catch {}
      }
    }
  } catch (e) { out += 'server down: ' + e.message }
  console.log(out)
}
once()
setInterval(once, 5000)
