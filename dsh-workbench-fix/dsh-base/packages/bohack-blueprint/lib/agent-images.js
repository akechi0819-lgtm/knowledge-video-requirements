import { readFile, realpath } from 'node:fs/promises'
import path from 'node:path'

const imageTypes = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }

export function sourceImage(workspace, asset, label) {
  return {
    name: asset.name, label,
    async read() {
      const root = await realpath(path.join(workspace, 'sources'))
      const source = await realpath(path.join(workspace, asset.path))
      if (path.dirname(source) !== root) throw new Error('图片不在当前创作的上传目录')
      return readFile(source)
    },
  }
}

export async function prepareAgentImages(ctx, route, images = []) {
  const content = [], failures = []
  if (!images.length) return { content, failures }
  const { provider, model } = route || {}
  const llm = ctx.get?.('llm') || ctx.llm
  const store = ctx.get?.('attachments') || ctx.attachments
  const info = provider && model ? await llm?.resolveModelInfo?.(provider, model) : undefined
  const reason = route?.imagesUnsupported || (info?.inputModalities && !info.inputModalities.includes('image'))
    ? '当前模型不接收图片'
    : !store?.saveImages ? '当前工作台的图片读取服务不可用' : null
  for (const { name, label, read } of images) {
    if (reason) { failures.push(`《${name}》未读：${reason}。`); continue }
    try {
      const extension = path.extname(name).toLowerCase()
      let mediaType = imageTypes[extension]
      let data = await read()
      if (extension === '.svg') {
        // DSH accepts raster attachments. Keep the original SVG in sources for rendering.
        const { default: sharp } = await import('sharp')
        data = await sharp(data).resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).png().toBuffer()
        mediaType = 'image/png'
      }
      if (!mediaType) throw new Error('不支持此图片格式')
      const [attachment] = await store.saveImages([{ data, mediaType, name }])
      content.push({ type: 'text', text: label || `图片《${name}》` }, { type: 'image', attachment })
    } catch {
      failures.push(`《${name}》读取失败，请检查文件是否存在且能正常打开，或重新上传。`)
    }
  }
  return { content, failures }
}
