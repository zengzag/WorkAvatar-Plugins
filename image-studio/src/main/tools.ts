/**
 * 数字员工工具：在对话中直接生成图片，产出与插件页共用同一作品库。
 * 所用模型由插件设置中的「生图工具模型」决定。
 */
import fs from 'fs'
import path from 'path'
import { nativeImage } from 'electron'
import type { PluginContext } from '@workavatar/plugin-sdk'
import {
  ASPECTS,
  PURPOSE_IDS,
  PURPOSE_PRESETS,
  getModelSpec,
  normalizeTier,
  type AspectRatio,
  type GenerateRequest,
  type PurposeId,
} from '../shared/types'
import { awaitSettings, getSettings, getToolModel } from './settings-store'
import { generateOnce } from './generator'

const ASPECT_VALUES = new Set<string>(ASPECTS.map((a) => a.value))
const PURPOSE_VALUES = new Set<string>(PURPOSE_IDS)

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'])
/** 请求体只接受这些格式，其余（gif/bmp 等）解码后转 JPEG */
const PASSTHROUGH_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp'])
const MAX_REF_EDGE = 2048
const MAX_REF_BYTES = 30 * 1024 * 1024

/** 本地图片转 data URL：长边超 2048 时降采样，减小请求体 */
function fileToDataUrl(filePath: string): string {
  if (fs.statSync(filePath).size > MAX_REF_BYTES) throw new Error('too-large')
  const ext = path.extname(filePath).toLowerCase()
  const native = nativeImage.createFromPath(filePath)
  const decodable = !native.isEmpty()
  const size = decodable ? native.getSize() : { width: 0, height: 0 }
  const longest = Math.max(size.width, size.height)
  if (decodable && (longest > MAX_REF_EDGE || !PASSTHROUGH_EXTS.has(ext))) {
    const image =
      longest > MAX_REF_EDGE
        ? native.resize({
            width: Math.round((size.width * MAX_REF_EDGE) / longest),
            height: Math.round((size.height * MAX_REF_EDGE) / longest),
            quality: 'good',
          })
        : native
    return `data:image/jpeg;base64,${image.toJPEG(90).toString('base64')}`
  }
  if (!PASSTHROUGH_EXTS.has(ext)) throw new Error('undecodable')
  const mime = /\.jpe?g$/i.test(filePath) ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png'
  return `data:${mime};base64,${fs.readFileSync(filePath).toString('base64')}`
}

/** 参考图归一化：URL / data URL 原样保留，本地绝对路径读盘转 data URL，无法解析直接报错 */
function normalizeReferences(
  raw: unknown,
  max: number,
  t: (k: string, p?: Record<string, string | number>) => string
): { refs: string[] } | { error: string } {
  const refs: string[] = []
  for (const item of Array.isArray(raw) ? raw : []) {
    if (typeof item !== 'string') continue
    const ref = item.trim()
    if (!ref) continue
    if (/^https?:\/\//i.test(ref)) {
      refs.push(ref)
      continue
    }
    if (ref.startsWith('data:')) {
      if (!/^data:image\/[\w.+-]+(;[^,]*)?,/i.test(ref)) return { error: t('errors.referenceInvalid', { path: 'data URL' }) }
      refs.push(ref)
      continue
    }
    if (!path.isAbsolute(ref)) return { error: t('errors.referenceNotFound', { path: ref }) }
    if (!IMAGE_EXTS.has(path.extname(ref).toLowerCase())) return { error: t('errors.referenceInvalid', { path: ref }) }
    if (!fs.existsSync(ref) || !fs.statSync(ref).isFile()) return { error: t('errors.referenceNotFound', { path: ref }) }
    try {
      refs.push(fileToDataUrl(ref))
    } catch (err) {
      return {
        error:
          err instanceof Error && err.message === 'too-large'
            ? t('errors.fileTooLarge')
            : t('errors.referenceInvalid', { path: ref }),
      }
    }
  }
  if (refs.length > max) return { error: t('errors.referenceLimit', { count: refs.length, max }) }
  return { refs }
}

export function registerImageTool(ctx: PluginContext): void {
  const t = (key: string, params?: Record<string, string | number>) => ctx.services.i18n.t(key, params)

  ctx.contributions.registerAgentTools([
    {
      id: 'image_generate',
      name: 'image_generate',
      title: '生成图片',
      summary: '生成 PPT 配图、科研配图或通用图片，并保存到本地作品库',
      description: `Generate an image and save it to the local gallery; returns the absolute file paths.

The provider and model come from the user's Image Studio settings — do not pass them. Describe only the scene in prompt; use purpose/aspect/size for layout. For scientific or architecture figures, state regions, arrow directions and controlled labels. For image-to-image, pass reference_images (local paths, URLs or data URLs); a previously returned path can be reused for edits.

If no API key is configured, ask the user to open Image Studio → Settings.`,
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Scene description' },
          purpose: {
            type: 'string',
            enum: PURPOSE_IDS,
            description: 'Preset controlling the default aspect and visual style',
          },
          aspect: {
            type: 'string',
            enum: ASPECTS.map((a) => a.value),
            description: 'Aspect ratio (defaults to the purpose preset)',
          },
          size: { type: 'string', description: 'Custom size, e.g. 1920x1080 (overrides aspect)' },
          title: { type: 'string', description: 'Title rendered in the image (optional; text may be misspelled)' },
          subtitle: { type: 'string', description: 'Subtitle rendered in the image (optional)' },
          no_text: { type: 'boolean', description: 'No text in the image (only for drafts to be re-typeset later)' },
          transparent: { type: 'boolean', description: 'Transparent background (model support required)' },
          reference_images: {
            type: 'array',
            items: { type: 'string' },
            description: 'Reference images: local paths, URLs or data URLs',
          },
        },
        required: ['prompt'],
      },
      permission: 'safe',
      timeoutMs: 12 * 60 * 1000,
      handler: async (args) => {
        await awaitSettings()
        const defaults = getSettings().defaults
        const { provider, model } = getToolModel()
        const spec = getModelSpec(provider, model)
        const purpose = (
          typeof args.purpose === 'string' && PURPOSE_VALUES.has(args.purpose) ? args.purpose : defaults.purpose
        ) as PurposeId
        const aspectArg =
          typeof args.aspect === 'string' && ASPECT_VALUES.has(args.aspect)
            ? (args.aspect as AspectRatio)
            : defaults.aspect
        const title = typeof args.title === 'string' ? args.title : ''
        const subtitle = typeof args.subtitle === 'string' ? args.subtitle : ''
        const references = normalizeReferences(args.reference_images, spec.maxRefImages, t)
        if ('error' in references) return { success: false, error: references.error }

        const request: GenerateRequest = {
          provider,
          model,
          prompt: String(args.prompt || ''),
          negativePrompt: '',
          aspect: aspectArg,
          tier: normalizeTier(provider, model, aspectArg, defaults.tier),
          customSize: typeof args.size === 'string' ? args.size : undefined,
          count: 1,
          seed: null,
          watermark: defaults.watermark,
          promptExtend: defaults.promptExtend,
          promptExtendMode: defaults.promptExtendMode,
          optimizeMode: defaults.optimizeMode,
          sequential: false,
          maxImages: 1,
          referenceImages: references.refs,
          purpose,
          styleKey: '',
          palette: 'auto',
          density: 'balanced',
          textSpace: 'none',
          noText: typeof args.no_text === 'boolean' ? args.no_text : PURPOSE_PRESETS[purpose].noText,
          titleEnabled: Boolean(title || subtitle),
          title,
          subtitle,
          textLanguage: 'zh',
          transparent: Boolean(args.transparent) && Boolean(spec.supportsTransparent),
          quality: defaults.quality,
        }
        const result = await generateOnce(request, t, (progress) => ctx.ipc.broadcast('gen-progress', progress))
        if (result.images.length === 0) {
          return { success: false, error: result.error || t('errors.noImage') }
        }
        const lines = result.images.map((img) => `- ${img.filePath}`)
        const generatedFiles = result.images.map((img) => {
          let size = 0
          let mtime = img.createdAt
          try {
            const stat = fs.statSync(img.filePath)
            size = stat.size
            mtime = stat.mtimeMs
          } catch { /* 忽略统计失败 */ }
          return {
            path: img.filePath,
            name: path.basename(img.filePath),
            ext: path.extname(img.filePath).slice(1),
            size,
            mtime,
          }
        })
        return {
          success: true,
          output: `已生成 ${result.images.length} 张图片（${provider} · ${model}）：\n${lines.join('\n')}`,
          generatedFiles,
        }
      },
    },
  ])
}
