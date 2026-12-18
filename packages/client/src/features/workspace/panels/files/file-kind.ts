// What kind of file a path names, and how to label it.
import { formatBytes as sharedFormatBytes } from '../../../../lib/format.js'
import { fileRenderKind } from '../../../../lib/file-view.js'

const IMAGE_EXTENSIONS = new Set(['svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico'])

const LANGUAGES: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  json: 'json',
  md: 'markdown',
  css: 'css',
  scss: 'scss',
  html: 'html',
  xml: 'xml',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  sh: 'shell',
  bash: 'shell',
  py: 'python',
  rs: 'rust',
  go: 'go',
  rb: 'ruby',
  sql: 'sql',
  graphql: 'graphql',
  txt: 'plaintext',
  log: 'plaintext',
  env: 'plaintext'
}

export function getExt(p: string): string {
  const idx = p.lastIndexOf('.')
  return idx >= 0 ? p.slice(idx + 1).toLowerCase() : ''
}

export const isImage = (ext: string): boolean => IMAGE_EXTENSIONS.has(ext)

export const isVideo = (ext: string): boolean => fileRenderKind(`x.${ext}`) === 'video'

export const isAudio = (ext: string): boolean => fileRenderKind(`x.${ext}`) === 'audio'

export const isHtml = (ext: string): boolean => ext === 'html' || ext === 'htm'

/** Monaco's language id for an extension. */
export const getLanguage = (ext: string): string => LANGUAGES[ext] || 'plaintext'

export const fileName = (p: string): string => p.split('/').pop() ?? p

export const formatBytes = (bytes: number): string => sharedFormatBytes(bytes, { maxUnit: 'MB' })
