import type { SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ReferenceInsert, SessionInput, SessionInputResolver } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { Ui } from '../ui.js'
import { fileMentionReference } from './TeamFileMentions.js'

export const CHILD_DROP_MAX_TEXT_BYTES = 64 * 1024

const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const TEXT_MEDIA_TYPES = new Set([
  'application/json',
  'application/ld+json',
  'application/xml',
  'application/javascript',
  'application/typescript',
  'application/x-javascript',
  'application/x-typescript',
  'application/x-yaml',
  'application/yaml',
  'application/toml',
  'application/sql',
  'application/graphql',
  'application/x-sh',
])
const TEXT_EXTENSIONS = new Set([
  'md', 'markdown', 'mdx', 'txt', 'json', 'jsonc', 'yaml', 'yml', 'toml', 'csv', 'tsv', 'xml',
  'html', 'htm', 'css', 'scss', 'sass', 'less', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx',
  'py', 'go', 'rs', 'java', 'kt', 'swift', 'c', 'h', 'cpp', 'hpp', 'cc', 'cs', 'rb', 'php',
  'sh', 'zsh', 'bash', 'fish', 'sql', 'graphql', 'gql', 'env', 'ini', 'conf', 'cfg', 'log',
  'diff', 'patch', 'svg', 'vue', 'svelte', 'astro', 'prisma', 'proto', 'dockerfile', 'gitignore', 'editorconfig',
])
const TEXT_BASENAMES = new Set(['readme', 'license', 'makefile', 'dockerfile', 'procfile', 'gemfile', 'rakefile'])

interface HostPathBridge {
  pathFor(file: File): string
}

interface CaretCapableInput extends SessionInput {
  caretSpan?: () => { start: number; end: number }
}

function hostPathBridge(): HostPathBridge | undefined {
  return (globalThis as { __DSH_HOST_PATHS__?: HostPathBridge }).__DSH_HOST_PATHS__
}

export function extractDroppedFiles(transfer: DataTransfer | null): { files: File[]; directories: Set<File> } {
  const files: File[] = []
  const directories = new Set<File>()
  if (!transfer) return { files, directories }
  if (transfer.items && transfer.items.length > 0) {
    for (const item of Array.from(transfer.items)) {
      if (item.kind !== 'file') continue
      const file = item.getAsFile()
      if (!file) continue
      files.push(file)
      if (typeof item.webkitGetAsEntry === 'function' && item.webkitGetAsEntry()?.isDirectory === true) {
        directories.add(file)
      }
    }
    if (files.length > 0) return { files, directories }
  }
  if (transfer.files && transfer.files.length > 0) {
    for (const file of Array.from(transfer.files)) files.push(file)
  }
  return { files, directories }
}

export function isImageOnlyDrop(files: readonly File[], directories: ReadonlySet<File>): boolean {
  return files.length > 0 && files.every((file) => !directories.has(file) && IMAGE_MEDIA_TYPES.has(file.type))
}

function normalizePosix(path: string): string {
  const unified = path.replace(/\\+/gu, '/')
  return unified.length > 1 ? unified.replace(/\/+$/u, '') : unified
}

export function relativizeInsideWorkspace(filePath: string, workspaceCwd?: string): string | null {
  if (!workspaceCwd || !filePath) return null
  const base = normalizePosix(workspaceCwd)
  const target = normalizePosix(filePath)
  const windows = /^[A-Za-z]:\//u.test(base)
  const cmpBase = windows ? base.toLowerCase() : base
  const cmpTarget = windows ? target.toLowerCase() : target
  const prefix = cmpBase === '/' ? '/' : `${cmpBase}/`
  if (!cmpTarget.startsWith(prefix)) return null
  const relative = target.slice(prefix.length)
  if (!relative) return null
  const segments = relative.split('/')
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) return null
  return relative
}

function isLikelyTextFile(file: File): boolean {
  const mime = file.type.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (mime.startsWith('text/') || TEXT_MEDIA_TYPES.has(mime)) return true
  if (mime && mime !== 'application/octet-stream') return false
  const name = file.name.trim().toLowerCase()
  if (!name) return false
  if (TEXT_BASENAMES.has(name)) return true
  const dot = name.lastIndexOf('.')
  if (dot < 0) return false
  const ext = name.slice(dot + 1)
  return TEXT_EXTENSIONS.has(ext)
}

function readArrayBufferViaFileReader(file: File): Promise<ArrayBuffer | null> {
  if (typeof FileReader !== 'function') return Promise.resolve(null)
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result instanceof ArrayBuffer ? reader.result : null)
    reader.onerror = () => resolve(null)
    reader.readAsArrayBuffer(file)
  })
}

async function readUtf8Text(file: File): Promise<string | null> {
  if (file.size > CHILD_DROP_MAX_TEXT_BYTES) return null
  let buffer: ArrayBuffer | null = null
  if (typeof file.arrayBuffer === 'function') {
    buffer = await file.arrayBuffer()
  } else {
    buffer = await readArrayBufferViaFileReader(file)
  }
  if (buffer !== null) {
    const bytes = new Uint8Array(buffer)
    if (bytes.byteLength > CHILD_DROP_MAX_TEXT_BYTES) return null
    for (let i = 0; i < bytes.length; i++) if (bytes[i] === 0) return null
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      return null
    }
  }
  if (typeof file.text === 'function') {
    const text = await file.text()
    if (text.includes('\u0000') || new TextEncoder().encode(text).byteLength > CHILD_DROP_MAX_TEXT_BYTES) return null
    return text
  }
  return null
}

export function formatDroppedTextFile(name: string, content: string): string {
  let longest = 0
  for (const match of content.matchAll(/`+/gu)) if (match[0].length > longest) longest = match[0].length
  const fence = '`'.repeat(Math.max(3, longest + 1))
  const dot = name.lastIndexOf('.')
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase().replace(/[^a-z0-9_-]/gu, '') : ''
  const body = content.endsWith('\n') ? content : `${content}\n`
  return `[File: ${name}]\n${fence}${ext}\n${body}${fence}`
}

function appendDraftText(
  binding: SessionBinding,
  input: SessionInputResolver | undefined,
  editor: CaretCapableInput | undefined,
  text: string,
): boolean {
  if (input?.requestDraftInitialization) {
    const res = input.requestDraftInitialization(binding, { prompt: text, whenDraftExists: 'append' })
    if (res === 'applied') return true
    if (res === 'blocked') return false
  }
  if (editor?.setDraft) {
    const prev = editor.state.getSnapshot().draft
    editor.setDraft(prev ? `${prev}\n\n${text}` : text)
    return true
  }
  return false
}

function insertFileChips(
  binding: SessionBinding,
  input: SessionInputResolver | undefined,
  editor: CaretCapableInput | undefined,
  references: readonly ReferenceInsert[],
): boolean {
  if (!references.length) return true
  if (editor?.insertReference) {
    let allApplied = true
    for (const ref of references) {
      const snap = editor.state.getSnapshot()
      const end = typeof editor.caretSpan === 'function' ? editor.caretSpan().end : snap.draft.length
      if (!editor.insertReference(ref, { start: end, end, draftRev: snap.draftRev })) {
        allApplied = false
        break
      }
    }
    if (allApplied) return true
  }
  return appendDraftText(binding, input, editor, references.map((r) => r.clipboardText).join(' '))
}

function reportNotice(editor: CaretCapableInput | undefined, message: string): { notified: boolean; message: string } {
  if (editor?.notify) {
    editor.notify('error', message)
    return { notified: true, message }
  }
  return { notified: false, message }
}

export async function handleChildFileDrop({
  binding,
  files,
  directories,
  workspaceCwd,
  t,
}: {
  binding: SessionBinding
  files: readonly File[]
  directories: ReadonlySet<File>
  workspaceCwd?: string
  t: Ui['t']
}): Promise<{ inserted: boolean; notice?: string; notified?: boolean }> {
  const input = binding.ctx?.get?.('conversation')?.input
  let editor: CaretCapableInput | undefined
  try {
    editor = input?.for?.(binding.ctx) as CaretCapableInput | undefined
  } catch {
    editor = undefined
  }
  const phase = editor?.state?.getSnapshot?.().phase
  if (phase === 'adjudicating' || phase === 'submitting' || phase === 'sending') {
    const res = reportNotice(editor, t('childDropBusy'))
    return { inserted: false, notice: res.message, notified: res.notified }
  }

  const bridge = hostPathBridge()
  const references: ReferenceInsert[] = []
  const textBlocks: string[] = []
  const outsideWorkspace: string[] = []
  const unsupported: string[] = []
  const mixedImages: string[] = []
  const pathUnsupported: string[] = []

  for (const file of files) {
    const label = file.name || 'file'
    const isDir = directories.has(file)
    const isImage = !isDir && IMAGE_MEDIA_TYPES.has(file.type)
    const hostPath = bridge?.pathFor(file) ?? ''

    if (hostPath) {
      const relative = relativizeInsideWorkspace(hostPath, workspaceCwd)
      if (!relative) {
        if (isImage) mixedImages.push(label)
        else outsideWorkspace.push(label)
        continue
      }
      const ref = fileMentionReference(relative, isDir ? 'directory' : 'file')
      if (!ref) {
        pathUnsupported.push(label)
        continue
      }
      references.push(ref)
      continue
    }

    if (isImage) {
      mixedImages.push(label)
      continue
    }
    if (isDir || !isLikelyTextFile(file)) {
      unsupported.push(label)
      continue
    }
    const text = await readUtf8Text(file)
    if (text === null) {
      unsupported.push(label)
      continue
    }
    textBlocks.push(formatDroppedTextFile(label, text))
  }

  let inserted = false
  if (references.length) {
    if (!insertFileChips(binding, input, editor, references)) {
      const res = reportNotice(editor, t('childDropBusy'))
      return { inserted: false, notice: res.message, notified: res.notified }
    }
    inserted = true
  }
  if (textBlocks.length) {
    if (!appendDraftText(binding, input, editor, textBlocks.join('\n\n'))) {
      const res = reportNotice(editor, t('childDropBusy'))
      return { inserted, notice: res.message, notified: res.notified }
    }
    inserted = true
  }
  if (inserted) editor?.focus?.()

  const warnings: string[] = []
  if (outsideWorkspace.length)
    warnings.push(t('childDropOutsideWorkspace').replace('{names}', () => outsideWorkspace.join(', ')))
  if (unsupported.length)
    warnings.push(t('childDropUnsupported').replace('{names}', () => unsupported.join(', ')))
  if (mixedImages.length)
    warnings.push(t('childDropMixedImages').replace('{names}', () => mixedImages.join(', ')))
  if (pathUnsupported.length)
    warnings.push(t('childDropPathUnsupported').replace('{names}', () => pathUnsupported.join(', ')))

  if (warnings.length) {
    const res = reportNotice(editor, warnings.join(' '))
    return { inserted, notice: res.message, notified: res.notified }
  }
  return { inserted }
}
