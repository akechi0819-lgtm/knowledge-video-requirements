import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export function traceDir() { return process.env.JIANGJIE_TRACE_DIR || '' }
export function enabled() { return Boolean(traceDir()) }
export function trace(name, value) {
  const dir = traceDir()
  if (!dir) return
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, name + '.json'), JSON.stringify(value, null, 1))
  } catch {}
}
export function traceText(name, text) {
  const dir = traceDir()
  if (!dir) return
  try { mkdirSync(dir, { recursive: true }); writeFileSync(path.join(dir, name), String(text)) } catch {}
}
