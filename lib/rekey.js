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
        `### ${c.key}\n标题：${c.title}\n一句话：${c.one_line}\n大纲：${(c.outline || []).join(' / ')}\n原话：${(c.pointer && c.pointer.quote) || ''}\n现有词：${(c.keywords || []).join('、')}`,
    )
    .join('\n\n')
  return `下面 ${cards.length} 张记忆卡**已经有**关键词（「现有词」）。请**只补充同义词**，不要重写、不要删掉现有的词。

补充规则：
- 每张最多补 **3 个**，每个 **2–5 个字**
- 只补**这张卡在讲的东西**的另一种说法（例：现有「清空」→ 可补 删除、误删、丢失）
- **不要补这张卡只是「顺带提到」的东西** —— 这是最容易犯的错，
  例：一张讲「切词失败」的卡里提到「量子纠错码」当例子，就不要把「量子纠错码」当关键词
- 补的词如果原文里根本没出现，只能是最直白的同义词；**拿不准就不补**
- 不要整句、不要动宾短语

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

/**
 * 合并式校验（2026-12-14 第二轮，全量回滚后的重做）
 *
 * 为什么改成"合并"：上一版把老关键词**整批替换**，而老关键词是探针验证过的，
 * 换掉后排序关系崩了（探针 5/6 → 3/6）。现在：
 *   - **老词一个不动**
 *   - 只追加 ≤3 个同义词
 *   - 追加的词若**只出现在大纲/正文、不在标题·一句话·原话里**，视为"只是提到"，拒绝
 *     （这条专治把「量子纠错码」这种举例词收成关键词）
 */
export function checkKeywords(card, kw) {
  if (!Array.isArray(kw)) return null
  const title = `${card.title || ''} ${card.one_line || ''} ${(card.pointer && card.pointer.quote) || ''}`
  const outline = (card.outline || []).join(' ')
  const existing = [...new Set((card.keywords || []).map((k) => String(k || '').trim()).filter(Boolean))]

  const adds = []
  for (const raw of kw) {
    const w = String(raw || '').trim()
    if (w.length < 2 || w.length > 5) continue
    if (existing.includes(w) || adds.includes(w)) continue
    if (GENERIC.has(w)) continue
    // 「只是提到」：只在大纲/正文出现、不在标题·一句话·原话 → 不收
    if (!title.includes(w) && outline.includes(w)) continue
    adds.push(w)
    if (adds.length >= 3) break
  }
  if (!adds.length) return null
  // 2026-12-14 修：以前这里 slice(0,10)，把**老关键词**也截掉了
  //（实测 5 个词丢失，含 next/is/not）。只截「新增」的数量，老词一个不动。
  return [...existing, ...adds]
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
    // 2026-12-14 修：以前沿用旧 state，试跑会把上一次全量的 done **又写回**整库
    //（实测：试跑 16 张 → 探针 5/6 掉到 3/6）。每次 run 一律从零开始。
    const st = { done: {}, changed: 0, failed: 0, skipped: 0, started_at: new Date().toISOString() }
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
        // 只把「本批」的改动落到磁盘上（byKey 是整个库的内存视图，含历史改动）
        writeFileSync(cardsPath, [...byKey.values()].map((c) => JSON.stringify(c)).join('\n') + '\n', 'utf8')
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
