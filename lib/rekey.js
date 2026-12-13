/**
 * 老卡重抽关键词（2026-12-14 主人选 B）
 *
 * 为什么：2026-12-14 之前的关键词规则是「必须抄原文，不许同义改写」，
 * 导致原文写「被清空」的卡上只有「清空」，用户换个说法（误删/丢失/删除）就搜不到。
 * 新规则：4–8 个、每个 2–5 字的标准词，允许同义/近义/上位词，但至少 1 个是原文里的锚点。
 *
 * 安全阀：
 *  - pinned 卡**不动**（0.3.4 定的规矩：pinned = 禁止自动改写）
 *  - 写之前整体备份 cards.jsonl
 *  - 校验不过的卡保留原关键词（宁可不改，不要改坏）
 *  - 进度写到 rekey.state.json，可中断可续跑
 */
import { readFileSync, writeFileSync, copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const BATCH = 8
const MAX_KW = 8
const MIN_KW = 3

const SYSTEM = '你是记忆卡的关键词整理器。只输出 JSON 数组，不解释，不写思考过程。'

function buildPrompt(cards) {
  const rows = cards
    .map(
      (c) =>
        `### ${c.key}\n标题：${c.title}\n一句话：${c.one_line}\n大纲：${(c.outline || []).join(' / ')}\n原话：${(c.pointer && c.pointer.quote) || ''}`,
    )
    .join('\n\n')
  return `给下面 ${cards.length} 张记忆卡重新生成关键词。

要求：
- 每张 **4–8 个**，每个 **2–5 个字**，用词规范、意思精确
- **允许并鼓励同义、近义、上位词**（例：原文「被清空」→ 删除、误删、丢失、清空）
- **至少 1 个必须出现在标题或原话里**（锚点，防止编造）
- 不要整句、不要动宾短语、不要含糊的长词
- **只写这张卡确实讲到的内容**；拿不准的词宁可不写，不要凑数
- 卡里出现的英文/数字技术词（如 zstd、Bot、DSH）**必须原样保留**

只输出 JSON 数组，形如：
[{"key":"w:0123","keywords":["公告板","删除","误删","丢失"]}]

卡片：
${rows}`
}

/** 泛动词：占名额但不区分内容，最多留 1 个 */
const GENERIC = new Set([
  '确认', '说明', '定位', '记录', '查找', '整理', '检查', '处理', '使用', '需要',
  '可以', '进行', '完成', '发现', '查看', '了解', '选择', '决定', '要求', '安排',
])

/** 从卡片自有文字里找出「技术词」（英文/数字），这些是检索抓手，必须保住 */
function techTokens(card) {
  const hay = [card.title, card.one_line, ...(card.outline || []), card.pointer && card.pointer.quote]
    .filter(Boolean)
    .join(' ')
  const out = []
  // 必须整词：前后不能是字母数字，否则 "json" 会被切出 "son"、"DSH" 被切出 "DS"
  for (const m of hay.matchAll(/(?<![A-Za-z0-9])[A-Za-z][A-Za-z0-9._+-]{1,10}(?![A-Za-z0-9])/g)) {
    const t = m[0].trim()
    if (t.length >= 2 && t.length <= 5 && !out.includes(t)) out.push(t)
  }
  return out.slice(0, 4)
}

/**
 * 校验 + 修复（2026-12-14 试跑后收紧）：
 *   ① 锚点：**至少 2 个**词出现在本节文字里（原来只要 1 个 → 12% 是编的）
 *   ② 技术词保护：卡里出现的英文/数字词必须保留（原来 zstd / Bot 被挤掉）
 *   ③ 泛动词限额：确认/说明/定位… 最多 1 个
 */
export function checkKeywords(card, kw) {
  if (!Array.isArray(kw)) return null
  const hay = [card.title, card.one_line, ...(card.outline || []), card.pointer && card.pointer.quote]
    .filter(Boolean)
    .join(' ')
  let cleaned = [...new Set(kw.map((k) => String(k || '').trim()).filter((k) => k.length >= 2 && k.length <= 5))]
  if (cleaned.length < 3) return null

  // ② 技术词必须保住，而且**排在前面**（否则会被末尾截断切掉）
  const tech = techTokens(card).filter((t) => !cleaned.includes(t))
  cleaned = [...tech, ...cleaned]

  // ③ 泛动词最多 1 个（保留下来的优先靠前的）
  const generics = cleaned.filter((w) => GENERIC.has(w))
  if (generics.length > 1) {
    const keep = generics[0]
    cleaned = cleaned.filter((w) => !GENERIC.has(w) || w === keep)
  }

  // ① 锚点：至少 2 个在文本里
  const anchored = cleaned.filter((w) => hay.includes(w))
  const need = Math.min(2, Math.ceil(cleaned.length / 2))
  if (anchored.length < need) return null

  // 注：2026-12-14 试过「同义词必须和原文共用一个字」，但「清空→删除/误删」一个字都不共，
  // 把真正想要的同义词也杀掉了。所以不按字面筛，改用「锚点≥2 + 同义词≤3」控制编造。
  // ④b 非锚点词（同义词）最多 3 个：留出「换说法」的空间，但不许大面积编
  const anchoredSet = new Set(cleaned.filter((w) => hay.includes(w)))
  const extras = cleaned.filter((w) => !anchoredSet.has(w))
  if (extras.length > 3) {
    const drop = new Set(extras.slice(3))
    cleaned = cleaned.filter((w) => !drop.has(w))
  }

  if (cleaned.length < 3) return null
  return cleaned.slice(0, 8)
}

export function createRekey({ dataDir, llm, model, log = () => {} }) {
  const cardsPath = join(dataDir, 'cards.jsonl')
  const statePath = join(dataDir, 'rekey.state.json')
  let controller = null
  let running = false

  const readCards = () =>
    readFileSync(cardsPath, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))

  const readState = () => {
    try {
      return JSON.parse(readFileSync(statePath, 'utf8'))
    } catch {
      return null
    }
  }
  const writeState = (st) => writeFileSync(statePath, JSON.stringify(st, null, 1), 'utf8')

  async function callModel(prompt, maxTokens = 8000) {
    const sel = model()
    if (!sel || !sel.provider || !sel.model) throw new Error('没有可用模型')
    const opts = {
      provider: sel.provider,
      model: sel.model,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      system: SYSTEM,
      maxTokens,
      temperature: 0.2,
      reasoningEffort: 'low',
    }
    if (controller) opts.signal = controller.signal
    let text = ''
    let reasoning = 0
    let failure = null
    let finishKind = null
    for await (const chunk of llm.stream(opts)) {
      if (chunk.type === 'text-delta') text += chunk.text
      else if (chunk.type === 'reasoning-delta') reasoning += String(chunk.text || '').length
      else if (chunk.type === 'block-end') {
        const b = chunk.block || {}
        if (!text && b.type === 'text' && b.text) text += b.text
      } else if (chunk.type === 'finish') {
        finishKind = chunk.reason && chunk.reason.kind
        if (chunk.reason && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) failure = chunk.reason.failure
      }
    }
    if (failure) throw new Error(`模型调用失败 [${failure.code || 'unknown'}]：${failure.message || ''}`)
    if (!text.trim()) throw new Error(`没返回正文（finish=${finishKind || '?'}，推理 ${reasoning} 字符）`)
    const m = text.match(/\[[\s\S]*\]/)
    if (!m) throw new Error('返回里没有 JSON 数组')
    return JSON.parse(m[0])
  }

  async function run(limit = 0) {
    if (running) throw new Error('已经在跑')
    running = true
    controller = new AbortController()
    const cards = readCards()
    const todo = cards.filter((c) => !c.pinned)
    const st = readState() || { done: {}, changed: 0, failed: 0, skipped: 0, started_at: new Date().toISOString() }
    writeState(st)
    log(`重抽关键词：共 ${todo.length} 张（跳过 ${cards.length - todo.length} 张 pinned）`)
    const bak = join(dataDir, `cards.jsonl.bak-rekey-${Date.now()}`)
    copyFileSync(cardsPath, bak)
    log(`已备份 ${bak}`)
    const byKey = new Map(cards.map((c) => [c.key, c]))
    let i = 0
    try {
      for (let p = 0; p < todo.length; p += BATCH) {
        if (controller.signal.aborted) break
        if (limit && i >= limit) break
        const batch = todo.slice(p, p + BATCH)
        i += batch.length
        let out
        try {
          out = await callModel(buildPrompt(batch), 8000)
        } catch (e) {
          log(`批 ${p / BATCH + 1} 失败：${e.message}`)
          st.failed += 1
          writeState(st)
          continue
        }
        const map = new Map((Array.isArray(out) ? out : []).map((r) => [String(r.key || ''), r.keywords]))
        for (const c of batch) {
          const kw = checkKeywords(c, map.get(c.key))
          if (!kw) {
            st.skipped += 1
            continue
          }
          const card = byKey.get(c.key)
          if (card) {
            const before = JSON.stringify(card.keywords || [])
            if (before === JSON.stringify(kw)) {
              st.skipped += 1
              continue
            }
            card.keywords = kw
            st.done[c.key] = kw
            st.changed += 1
          }
        }
        const all = readCards().map((c) => (st.done[c.key] ? { ...c, keywords: st.done[c.key] } : c))
        writeFileSync(cardsPath, all.map((c) => JSON.stringify(c)).join('\n') + '\n', 'utf8')
        st.updated_at = new Date().toISOString()
        writeState(st)
        log(`进度 ${Math.min(p + BATCH, todo.length)}/${todo.length}｜已改 ${st.changed}｜跳过 ${st.skipped}｜失败 ${st.failed}`)
      }
    } finally {
      running = false
      controller = null
      st.finished_at = new Date().toISOString()
      writeState(st)
    }
    return status()
  }

  function status() {
    const st = readState()
    return st ? { ...st, running } : { running, changed: 0 }
  }

  function cancel() {
    if (controller) controller.abort()
    return status()
  }

  return { run, status, cancel, get busy() { return running } }
}
