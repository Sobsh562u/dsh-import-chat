/**
 * dsh-import-chat — 把已有的对话（Markdown / JSON 导出）作为结构化上下文块导入当前会话，
 * 也能把当前对话写成可再次导入的文件。
 *
 * 设计取舍：不直接往 session store 里写事件（那是内部 API，developer preview 阶段随时会变），
 * 而是把外部对话规范化、压缩、并带上一份"关键标识"清单，作为工具结果交给模型。
 * 模型拿到之后就能接着做，需要的原始内容还在原文里，可以按路径再读。
 *
 * @module dsh-import-chat
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'

/** Cordis plugin name used by Loader diagnostics. */
export const name = 'import-chat'

/** Requires the model-facing tool registry. */
export const inject = ['tools']

/** 单次导入默认最多带上多少字符的正文。 */
const DEFAULT_MAX_CHARS = 60_000

const TEXT_OUTPUT = {
  schema: { type: 'string' as const },
  render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
}

type Role = 'user' | 'assistant' | 'system'

interface Turn {
  role: Role
  text: string
}

function normRole(raw: unknown): Role {
  const s = String(raw ?? '').toLowerCase()
  if (s === 'user' || s === 'human' || s === '我' || s === '用户') return 'user'
  if (s === 'system' || s === 'developer') return 'system'
  return 'assistant'
}

function textOf(part: unknown): string {
  if (typeof part === 'string') return part
  if (Array.isArray(part)) return part.map(textOf).join('')
  if (!part || typeof part !== 'object') return ''
  const p = part as Record<string, unknown>
  if (typeof p.text === 'string') return p.text
  if (typeof p.content === 'string') return p.content
  if (Array.isArray(p.parts)) return p.parts.map(textOf).join('')
  return ''
}

/** 解析 {messages:[{role,content}]}、{conversations:[{mapping}]} 等常见导出结构。 */
function parseJson(raw: string): Turn[] {
  const data = JSON.parse(raw) as unknown
  const out: Turn[] = []

  const pushMessages = (list: unknown) => {
    if (!Array.isArray(list)) return
    for (const item of list) {
      if (!item || typeof item !== 'object') continue
      const m = item as Record<string, unknown>
      const text = textOf(m.content ?? m.text ?? m.message).trim()
      if (text) out.push({ role: normRole(m.role ?? m.author), text })
    }
  }

  if (Array.isArray(data)) {
    pushMessages(data)
    return out
  }
  if (!data || typeof data !== 'object') return out
  const root = data as Record<string, unknown>

  const chatgptMapping = (mapping: unknown): Turn[] => {
    if (!mapping || typeof mapping !== 'object') return []
    const nodes: Array<{ t: number; turn: Turn }> = []
    for (const v of Object.values(mapping as Record<string, unknown>)) {
      const node = v as Record<string, unknown>
      const msg = node.message as Record<string, unknown> | undefined
      if (!msg) continue
      const text = textOf((msg.content as Record<string, unknown> | undefined)?.parts).trim()
      if (!text) continue
      const role = normRole((msg.author as Record<string, unknown> | undefined)?.role)
      nodes.push({ t: Number(msg.create_time ?? 0), turn: { role, text } })
    }
    return nodes.sort((a, b) => a.t - b.t).map((n) => n.turn)
  }

  pushMessages(root.messages)
  if (!out.length && Array.isArray(root.conversations)) {
    const convs = root.conversations as Array<Record<string, unknown>>
    for (const c of convs) {
      pushMessages(c.messages)
      if (!out.length) out.push(...chatgptMapping(c.mapping))
    }
  }
  return out
}

/** 解析 "我：… / AI：…" 这类逐轮 Markdown。 */
function parseMarkdown(raw: string): Turn[] {
  const lines = raw.split(/\r?\n/)
  const out: Turn[] = []
  let cur: Turn | null = null
  const head = /^\s*(?:[-*>#\s]*)?(?:\*\*)?\s*(我|用户|User|You|AI|助手|Assistant|ChatGPT|DeepSeek)\s*(?:\*\*)?\s*[:：]\s*(.+)?$/i

  for (const line of lines) {
    const m = line.match(head)
    if (m) {
      const who = m[1].toLowerCase()
      const role: Role = ['我', '用户', 'user', 'you'].includes(who) ? 'user' : 'assistant'
      if (cur) out.push({ role: cur.role, text: cur.text.trim() })
      cur = { role, text: m[2] ?? '' }
      continue
    }
    if (cur) cur.text += (cur.text ? '\n' : '') + line
  }
  if (cur) out.push({ role: cur.role, text: cur.text.trim() })

  if (out.length) return out
  // 没有角色标记：整篇当一段用户材料，保留原文
  return raw.trim() ? [{ role: 'user', text: raw.trim() }] : []
}

function identify(text: string): string[] {
  const pats: Array<[string, RegExp]> = [
    ['路径', /(?:^|[\s(（])((?:[A-Za-z]:\\|\/)[^\s"'，。；、）)]{3,80})/g],
    ['仓库', /github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/g],
    ['仓库名', /(?:仓库|repo)[^A-Za-z0-9]{0,4}([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/gi],
    ['链接', /https?:\/\/[^\s"'，。；）)]{6,120}/g],
    ['口令', /EHQ-[A-Za-z0-9-]{6,}/g],
    ['标识', /\b(?:sbp|sk|gho|ghp)_[A-Za-z0-9_-]{12,}/g],
    ['ID', /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g],
  ]
  const hits = new Set<string>()
  for (const [, re] of pats) {
    for (const m of text.matchAll(re)) {
      const v = (m[1] ?? m[0]).trim()
      if (v.length <= 120) hits.add(v)
    }
  }
  return [...hits].slice(0, 40)
}

export function apply(ctx: Context): void {
  ctx.tools.register(defineTool({
    name: 'conversation_import',
    description:
      'Import a saved conversation (Markdown chat log or JSON export such as ChatGPT/DeepSeek) and return it as a '
      + 'structured context block: turn counts, role distribution, a list of paths/URLs/IDs found in it, and the '
      + 'normalized transcript. Use this when the user asks to continue work that happened in another chat.',
    parameters: {
      path: { type: 'string', description: 'File path to the export, relative to the workspace or absolute.' },
      content: { type: 'string', description: 'Raw conversation text, when there is no file.' },
      format: { type: 'string', enum: ['auto', 'markdown', 'json'], description: 'Parse mode. Defaults to auto.' },
      max_chars: { type: 'number', description: 'Maximum transcript characters to include (default 60000).' },
    },
    output: TEXT_OUTPUT,
    timeoutMs: 20_000,
    execute: async (args) => {
      let text: string
      if (typeof args.content === 'string' && args.content.trim()) {
        text = args.content
      } else if (typeof args.path === 'string' && args.path.trim()) {
        const p = args.path.trim()
        text = await readFile(isAbsolute(p) ? p : resolve(process.cwd(), p), 'utf8')
      } else {
        throw new Error('要么给 path，要么给 content')
      }
      const fmt = args.format ?? 'auto'
      const looksJson = text.trim().startsWith('{') || text.trim().startsWith('[')
      const turns = (fmt === 'json' || (fmt === 'auto' && looksJson))
        ? parseJson(text)
        : parseMarkdown(text)

      if (!turns.length) throw new Error('没解析出任何消息；若是 JSON 结构不常见，先用 format=markdown 或直接给 content')

      const users = turns.filter((t) => t.role === 'user').length
      const assistants = turns.filter((t) => t.role !== 'user').length
      const chars = turns.reduce((n, t) => n + t.text.length, 0)
      const ids = identify(text)
      const limit = Math.max(2_000, Math.min(Number(args.max_chars ?? DEFAULT_MAX_CHARS), 200_000))

      const lines: string[] = []
      let used = 0
      for (const t of turns) {
        const who = t.role === 'user' ? '用户' : t.role === 'assistant' ? '助手' : '系统'
        const block = `${who}：${t.text}`
        if (used + block.length > limit) {
          lines.push(`…（后面还有 ${turns.length} 条中未展开的部分，共 ${chars} 字，已截到 ${limit} 字；需要原文请读 ${args.path ?? '原文件'}）`)
          break
        }
        lines.push(block)
        used += block.length
      }

      const head = [
        '【导入结果】',
        `来源：${args.path ? args.path : '直接粘贴的内容'}`,
        `消息：${turns.length} 条（用户 ${users} / 助手 ${assistants}），原文 ${chars} 字`,
        ids.length ? `对话里出现过的路径、链接与标识：\n${ids.map((x) => `- ${x}`).join('\n')}` : '对话里没有明显的路径或标识。',
        '',
        '【规范化后的对话】',
      ].join('\n')

      return head + '\n' + lines.join('\n\n')
    },
  }))

  ctx.tools.register(defineTool({
    name: 'conversation_export',
    description:
      'Write the current conversation transcript to a file so it can be re-imported later (into this Harness, another '
      + 'chat, or an archive). Markdown keeps the text as-is; JSON normalizes it into a {title, exportedAt, messages} '
      + 'array that conversation_import and other tools can read back.',
    parameters: {
      content: { type: 'string', required: true, description: 'The transcript to save, in "我：… / AI：…" form or plain text.' },
      path: { type: 'string', required: true, description: 'Where to write the file, relative to the workspace or absolute.' },
      format: { type: 'string', enum: ['markdown', 'json'], description: 'Output format. Defaults to markdown.' },
      title: { type: 'string', description: 'Title written into the header and into the JSON object.' },
    },
    output: TEXT_OUTPUT,
    timeoutMs: 20_000,
    execute: async (args) => {
      const target = String(args.path ?? '').trim()
      const raw = String(args.content ?? '')
      if (!target) throw new Error('必须给 path')
      if (!raw.trim()) throw new Error('没有可导出的内容')

      const out = isAbsolute(target) ? target : resolve(process.cwd(), target)
      const fmt = args.format === 'json' ? 'json' : 'markdown'
      const title = (args.title ?? '').trim() || '对话记录'
      const turns = parseMarkdown(raw)
      const chars = turns.reduce((n, t) => n + t.text.length, 0)

      let body: string
      if (fmt === 'json') {
        body = JSON.stringify({
          title,
          exportedAt: new Date().toISOString(),
          messageCount: turns.length,
          messages: turns.map((t) => ({ role: t.role, content: t.text })),
        }, null, 2)
      } else {
        body = [
          `# ${title}`,
          '',
          `> 导出时间：${new Date().toISOString()}\u3000消息 ${turns.length} 条\u3000${chars} 字`,
          '',
          raw.trim(),
          '',
        ].join('\n')
      }

      await mkdir(dirname(out), { recursive: true })
      await writeFile(out, body, 'utf8')

      return [
        `已导出：${out}`,
        `格式：${fmt}（${Buffer.byteLength(body, 'utf8')} 字节）`,
        `消息：${turns.length} 条，${chars} 字`,
      ].join('\n')
    },
  }))
}
