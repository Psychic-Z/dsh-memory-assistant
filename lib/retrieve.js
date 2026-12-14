import { tokens, contentChars } from './tokenize.js'

// 回切时挡掉纯功能词（否则「什么」「要注」这类会被当成内容词）
const FUNC2 = new Set(['什么','怎么','如果','但是','因为','所以','可以','需要','一个','这个','那个','我们','你们','他们','现在','时候','就是','还是','已经','没有','不是','这样','那样'])

/**
 * 检索三件套（按顺序）：
 *   1. 打分：码 + 文本 + 关键词三条通道，文本与关键词都按 idf 加权（泛词几乎不加分）
 *   2. 判态：literalState() —— 精确命中 / 无精确但有相关 / 都没有
 *   3. 定位：卡里的 pointer.u 回原文
 *
 * 判定「精确」不看分数：分数会被概念码抬高（一条码命中就能 +10），
 * 只看「问句里的名词有没有出现在这张卡的标题/关键词/引用里」。
 */

const RARE_RATIO = 0.05 // df 占比 ≤5% 才算真专名（稀有词）；缺一个就不许叫精确
const EXACT_COVERAGE = 0.8 // 词按 idf 加权后的覆盖率门槛
const SPEC_RATIO = 0.2 // df 占比 ≤20% 才算「够具体」，防止整句泛词堆出命中

export function bodyText(c) {
  return [c.title, c.one_line, ...(c.outline || []), ...(c.keywords || []), ...(c.topics || []), c.body || '', c.pointer?.quote || '']
    .filter(Boolean)
    .join(' ')
}

/** 「断言这张卡在讲什么」的那几个字段：标题 / 关键词 / 原文引用。大纲不算（它是引申）。 */
export function anchorText(c) {
  return [c.title, ...(c.keywords || []), c.pointer?.quote || ''].filter(Boolean).join(' ')
}

// 码的 idf：只用来给「码命中」定权，跟文本 idf 分开算

function codeStats(cards) {
  const df = new Map()
  for (const c of cards) {
    for (const k of codeKeys(c)) df.set(k, (df.get(k) || 0) + 1)
  }
  const N = Math.max(cards.length, 1)
  const idf = (k) => Math.log(1 + N / Math.max(df.get(k) || 0, 1))
  return { idf, N, df }
}

/** 文本 idf：一张卡算一个文档，重复词只算一次。 */
export function textStats(cards) {
  const df = new Map()
  const charDf = new Map()
  for (const c of cards) {
    const body = bodyText(c)
    for (const t of new Set(tokens(body))) df.set(t, (df.get(t) || 0) + 1)
    for (const ch of new Set(contentChars(body))) charDf.set(ch, (charDf.get(ch) || 0) + 1)
  }
  const N = Math.max(cards.length, 1)
  const idf = (t) => Math.log(1 + N / Math.max(df.get(t) || 0, 1))
  const charIdf = (ch) => Math.log(1 + N / Math.max(charDf.get(ch) || 0, 1))
  return { df, charDf, N, idf, charIdf, maxIdf: Math.log(1 + N) }
}

export function codeKeys(c) {
  const out = []
  const codes = c.codes || {}
  for (const t of codes.concept || []) out.push('C:' + t)
  for (const e of codes.entity || []) out.push('E:' + String(e).toLowerCase())
  if (codes.actor) out.push('A:' + codes.actor)
  return out
}

/** 查询侧：压出来的关键词（不是整句）。 */
export function queryTerms(text) {
  return [...new Set(tokens(text))]
}

// 查询侧：概念 id（可由模型给出）+ 实体词（来自问题原文）
export function scoreCards(cards, query, opts = {}) {
  const cs = codeStats(cards)
  const st = opts.stats || textStats(cards)
  const qConcepts = new Set(query.concepts || [])
  const qEntities = (query.entities || []).map((e) => String(e).toLowerCase())
  const qTokens = queryTerms(query.text || '')
  const qSet = new Set(qTokens)
  const qChars = contentChars(query.text || '')

  const scored = cards.map((c, i) => {
    // 低信号卡（user 侧只有「可以/好的」这类回应）仍留在库里，但不进候选，
    // 否则会靠一个万能词吸走所有查询
    if (c.low_signal) return { card: c, score: 0, literal: 0, why: [], order: i, skipped: true }
    const keys = codeKeys(c)
    let s = 0
    let literal = 0
    const why = []
    for (const k of keys) {
      if (k.startsWith('C:') && qConcepts.has(k.slice(2))) { s += 2.0 * cs.idf(k); why.push(k) }
      if (k.startsWith('E:')) {
        const e = k.slice(2)
        if (qEntities.some((q) => q && (e.includes(q) || q.includes(e)))) { s += 1.5 * cs.idf(k); why.push(k) }
      }
    }
    // 文本通道：命中词的 idf 之和（「讨论 / 可以 / 一下」这种泛词 idf≈0，几乎不加分）
    const body = bodyText(c)
    const bodySet = new Set(tokens(body))
    const hit = qTokens.filter((t) => bodySet.has(t))
    if (hit.length) {
      literal += 0.5 * hit.reduce((a, t) => a + st.idf(t), 0)
      why.push('txt×' + hit.length)
    }
    // 单字补充：二元组吃掉的单字动词（丢/删/改），按 idf 取最稀有的 3 个
    const bodyChars = new Set(contentChars(body))
    const chHit = qChars
      .filter((ch) => bodyChars.has(ch))
      .sort((a, b) => st.charIdf(b) - st.charIdf(a))
      .slice(0, 3)
    if (chHit.length) {
      literal += 0.25 * chHit.reduce((a, ch) => a + st.charIdf(ch), 0)
      why.push('chr×' + chHit.length)
    }
    // 关键词通道：原文词。整词（二元组至少一半命中）权重高于半词
    let kwHits = 0
    let kwWeight = 0
    for (const k of c.keywords || []) {
      const kt = [...new Set(tokens(String(k)))]
      if (!kt.length) continue
      const ok = kt.filter((t) => qSet.has(t))
      if (!ok.length) continue
      kwHits++
      const whole = ok.length / kt.length >= 0.5
      kwWeight += (whole ? 1 : 0.5) * Math.min(6, ok.reduce((a, t) => a + st.idf(t), 0))
      if (kwHits >= 3) break
    }
    if (kwHits) {
      literal += 0.8 * kwWeight
      why.push('kw×' + kwHits)
    }
    s += literal
    return { card: c, score: Number(s.toFixed(4)), literal: Number(literal.toFixed(4)), why, order: i }
  })
  scored.sort((a, b) => b.score - a.score || a.order - b.order)
  return scored
}

/**
 * 问句里有没有否定（没 / 未 / 别 / 没有 / 不是 / 还没）。
 * 只用于「标注极性」，不参与排序、不参与判态：
 * 否定词按功能字被丢掉，所以「删了」和「没删」的检索结果完全一样，
 * 必须靠这一层提醒调用方 —— 别把「库里记着做过」当成「没做过」的证据。
 */
export function hasNegation(text) {
  const t = String(text || '')
  if (/没有|还没|不是|并未|从不|别把|别改|别动|别再|别再/.test(t)) return true
  const stripped = t.replace(/不少|不错|不久|不仅|不但|不同|不过|不确定/g, '')
  return /[没未别不]/.test(stripped)
}

/**
 * 排除意图：「除了 X」「除 X 以外」「X 以外」里的 X 是用户**已经知道**的东西，
 * 不该再当成检索目标 —— 否则问「除了公告板还丢过什么」会直接返回公告板那张卡。
 */
export function detectExclusion(text) {
  const t = String(text || '')
  const m =
    t.match(/(?:除了|除去|除掉)\s*([^\s，,。；;、]+?)\s*(?:以外|之外|还|也|$)/) ||
    t.match(/([^\s，,。；;、]+?)\s*(?:以外|之外)/)
  return m ? m[1] : ''
}

/**
 * 判态：精确 / 相关 / 没有。
 *
 * 三条规则（都是「宁可说没有，也不说成有」）：
 * 1. 切词用库自己的词表（卡片的 keywords + entities），不用二元组：
 *    「静默失败 备份」要切成 静默/失败/备份 三个词，不能因为静默+失败权重高就把缺「备份」算成命中。
 * 2. 覆盖 = 这张卡的「标题 / 关键词 / 引用」里出现了几个词（按 idf 加权）。
 * 3. 稀有词（df ≤ 5%，即真专名）必须覆盖到；缺一个就不算精确，只算相关。
 *    只靠「讨论 / 可以 / 一下」这类泛词覆盖满，连相关都很勉强（见 exact 的稀有词要求）。
 */
export function literalState(cards, query, opts = {}) {
  // 词表与 df 用「全库」（vocabCards），覆盖只看本次检索范围（cards）：
  // 否则 --session 检索时词表会缩成那一场对话的用词，「打码」这种词就不是词了。
  const universe = opts.vocabCards || cards
  const st = opts.stats || textStats(universe)
  const text = String(query.text || '')
  const vocab = buildVocab(universe, opts.vocabExtra)
  const aliasToId = opts.aliasToId || null
  const dfOf = (u) => st.df.get(u) || 0 // 先查二元组 df（快），没有就现数
  const dfCache = new Map()
  const df = (u) => {
    if (dfCache.has(u)) return dfCache.get(u)
    let d = dfOf(u)
    if (!d) {
      // 多字词（概念表/记忆助理）不是二元组，单独数一遍：body 里出现过就算
      for (const c of universe) if (bodyText(c).includes(u)) d++
    }
    dfCache.set(u, d)
    return d
  }
  // 词表里的「短语」只有 1 张卡用过时不当词：否则某张卡写了个新短语关键词，
  // 就会把「静默失败」这种问法切成一整块，反而切散了「静默」「失败」两个常用词。
  // 2026-11-17：概念表里的词就算库内一处字面都没有（df=0），也要能切出来——
  // 它靠「概念码」匹配，不靠字面。否则「取其精华」这类纯概念别名永远切不出来。
  let terms = unitsOf(text, vocab, (v) => df(v) >= 2 || !!(aliasToId && aliasToId[v]))
  // 261115：词表外的词若在库里真实存在（df>0），不能丢——这是「浮亏/建仓/溢价」查不到的直接原因。
  // 做法：对问句里未被覆盖的汉字串，取「最长的、df>0 的子串」补进 terms；不造 n-gram 碎片。
  {
    const covered = (g) => terms.some((t) => t.includes(g) || g.includes(t))
    const extra = []
    for (const run of (text.match(/[\u4e00-\u9fff]{2,}/g) || [])) {
      if (covered(run)) continue
      let picked = ''
      for (let len = Math.min(4, run.length); len >= 2 && !picked; len--) {
        for (let i = 0; i + len <= run.length; i++) {
          const w = run.slice(i, i + len)
          if (covered(w) || extra.includes(w)) continue
          if (df(w) >= 1) { picked = w; break }
        }
      }
      if (picked) extra.push(picked)
      if (extra.length >= 3) break
    }
    if (extra.length) terms = [...new Set([...terms, ...extra])]
  }
  // 纯数字（股票代码 / 金额 / 轮次）也是实体：词表里没有数字，但卡片标题里常有。
  // 不并进来，「512010 为什么出局」就只能按「出局」判覆盖，永远到不了 exact。
  const nums = (String(text).match(/\d+(?:\.\d+)?/g) || []).filter((n) => n.length >= 2 && df(n) > 0)
  if (nums.length) terms = [...new Set([...terms, ...nums])]
  // 2026-11-16：词表里若有个 `120` 这种纯数字单元，它会在 `MA120` 里被匹配出来，
  // 顶替真正的 `ma120`。规则：纯数字单元若紧贴字母，就不算独立词。
  terms = terms.filter((u) => {
    if (!/^\d+$/.test(u)) return true
    const i = text.indexOf(u)
    if (i < 0) return true
    const before = i > 0 ? text[i - 1] : ''
    const after = text[i + u.length] || ''
    return !(/[A-Za-z]/.test(before) || /[A-Za-z]/.test(after))
  })

  // 2026-11-17 修跨边界碎片：词表里若有「写成」这种片段，它会把「写成绩」整段吃掉，
  // 而真正的词（成绩/注明）因为不在词表里被丢掉 → 命中一张完全无关的卡。
  // 做法：把「没被任何词覆盖」的汉字段再切一遍，只收 df≥2 的 2–3 字片段，
  //       且**不覆盖已被命中的区域**，避免把碎片再引回来。
  {
    const coveredRanges = []
    for (const u of terms) {
      let i = text.indexOf(u)
      while (i >= 0) {
        coveredRanges.push([i, i + u.length])
        i = text.indexOf(u, i + 1)
      }
    }
    const isCovered = (a, b) => coveredRanges.some(([x, y]) => a < y && b > x)
    const extra = []
    for (const m of String(text).matchAll(/[\u4e00-\u9fa5]{2,}/g)) {
      const run = m[0]
      const base = m.index
      for (let len = Math.min(4, run.length); len >= 2; len--) {
        for (let i = 0; i + len <= run.length; i++) {
          const a = base + i
          const b = a + len
          if (isCovered(a, b)) continue
          const w2 = text.slice(a, b)
          if (FUNC2.has(w2) || (w2[0] && '的了是在有和就都而及与着或吗呢吧啊呀哦么怎什哪谁这那我你他她它们个把被给对从到为以之其也还又很太更最不没'.includes(w2[0])) || df(w2) < 2) continue
          if (extra.includes(w2)) continue
          extra.push(w2)
          coveredRanges.push([a, b])
          if (extra.length >= 3) break
        }
        if (extra.length >= 3) break
      }
    }
    if (extra.length) terms = [...new Set([...terms, ...extra])]
  }

  // 概念表里的词允许 df=0（它靠概念码匹配，不靠字面出现）
  let known = terms.filter((u) => df(u) > 0 || !!(aliasToId && aliasToId[u]))

  // 实验：词不足 2 个时，补「标题里出现 ≥2 次的单字」
  // 否定问句（没/未/别/不/无）不加单字：加了会把「没删」匹配到「删了」那张卡，
  // 意思正好反了（实测极性标注 5/6 → 4/6）。
  const negForFallback = /[没未别不无]/.test(String(text))
  if (known.length < 2 && !negForFallback) {
    const titleDf = (ch) => universe.reduce((n, c) => n + (String(c.title || '').includes(ch) ? 1 : 0), 0)
    const extraChars = []
    for (const ch of contentChars(text)) {
      if (String(ch).length !== 1) continue
      if (known.some((t) => String(t).includes(ch)) || extraChars.includes(ch)) continue
      if (titleDf(ch) < 2) continue
      extraChars.push(ch)
      if (extraChars.length >= 2) break
    }
    if (extraChars.length) known = [...known, ...extraChars]
  }
  // 261115 扣子报的真 bug：`MA120` 被切成 `12`/`20` 这类泛数字，df 很高却把 cov 撑起来，
  // 制造「查到了」的假象。规则：泛词（出现在 >20% 卡里）不能单独当证据；
  // 只有在没有更具体的词时才留着（否则查询会直接变成 none，丢信息）。
  {
    const N = universe.length || 1
    const tooCommon = (u) => df(u) > 0.2 * N
    const specific = known.filter((u) => !tooCommon(u))
    if (specific.length) known = specific
  }
  // 词表一个都没命中（问的是库外的词，或词表没收录）→ 退回二元组，至少能报「库里没有」
  if (!known.length) {
    terms = queryTerms(text)
    known = terms.filter((u) => df(u) > 0)
  }
  const absent = terms.filter((u) => !df(u) && String(u).length >= 2)
  const qNeg = hasNegation(text)
  // 「除了 X」里的 X 是用户已知的，从检索词里剔除
  const excluded = detectExclusion(text)
  const exclusion = excluded ? terms.filter((u) => excluded.includes(u) || u.includes(excluded)) : []
  if (exclusion.length) {
    terms = terms.filter((u) => !exclusion.includes(u))
    known = known.filter((u) => !exclusion.includes(u))
    // 排除掉之后一个词都不剩（「除了公告板 还丢过什么」）→ 退回二元组，别把整句判成空
    if (!known.length) {
      const notExcluded = (u) => !(excluded && (String(u).includes(excluded) || excluded.includes(String(u))))
      terms = queryTerms(text).filter(notExcluded)
      known = terms.filter((u) => df(u) > 0)
    }
  }
  /** 问句是否定、这张卡是否定吗？只有「问句否、卡肯定」才算极性冲突 */
  const polarityOf = (c) => qNeg && !hasNegation(anchorText(c))
  if (!known.length) {
    return {
      state: 'none',
      terms,
      known,
      absent,
      best: null,
      coverage: 0,
      specificCovered: [],
      missing: [],
      covByKey: new Map(),
      exactKeys: new Set(),
      qNeg,
      excluded,
      exclusion,
      polarityMismatch: new Set(),
    }
  }
  const w = (u) => Math.log(1 + Math.max(universe.length, 1) / Math.max(df(u), 1))
  const N = Math.max(universe.length, 1)
  const rareDf = Math.max(2, Math.round(RARE_RATIO * N))
  const specDf = Math.max(4, Math.round(SPEC_RATIO * N))
  const isRare = (u) => df(u) > 0 && df(u) <= rareDf
  // 「够具体」比「稀有」宽一档：单查「打码」这种 df 刚过 5% 的词，不该被判成没命中
  const isSpecific = (u) => df(u) > 0 && df(u) <= specDf
  const total = known.reduce((a, u) => a + w(u), 0)

  const covByKey = new Map()
  const polarityMismatch = new Set()
  let best = null
  let bestExact = null
  const exactKeys = new Set()
  for (const c of cards) {
    if (c.low_signal) continue
    const title = String(c.title || '')
    const kws = (c.keywords || []).join(' ')
    const quote = String(c.pointer?.quote || '')
    // 同一个词出现在哪，分量不一样：标题/主题（这张卡讲的就是它）> 关键词（原文用词）> 正文词 > 引用
    // 2026-11-16（扣子提、主人选 A）：topics 是「这张卡讲的是哪件事」，比 keywords 更能代表主题，
    // 所以给它和标题同档。老卡没有 topics 时自动退回原逻辑，不受影响。
    const topicsTxt = (c.topics || []).join(' ')
    const termsTxt = (c.terms || []).join(' ')
    // 字面证据（决定「精确」）：标题/主题 1.0 > 关键词 0.9 > 正文词 0.7 > 引用 0.6
    const litW = (u) => (title.includes(u) || topicsTxt.includes(u) ? 1
      : kws.includes(u) ? 0.9 : termsTxt.includes(u) ? 0.7 : quote.includes(u) ? 0.6 : 0)
    // 2026-11-17 接线：问句里的词若是对照表里某概念的别名，而这张卡带该概念码，
    // 也算「讲到了」（权重 0.85）。**但它只能当证据，不能单独判精确** ——
    // 沿用「码只捞卡、不参与精确判定」这条既有规矩。
    const cardCodes = c.codes && Array.isArray(c.codes.concept) ? c.codes.concept : []
    const codeW = (u) => {
      const id = aliasToId && aliasToId[u]
      return id && cardCodes.includes(id) ? 0.85 : 0
    }
    const fieldW = (u) => Math.max(litW(u), codeW(u))
    const covered = known.filter((u) => fieldW(u) > 0)
    if (!covered.length) continue
    // 只靠概念码命中的情况要单独记：它够格进「相关」，但永远进不了「精确」
    const codeOnlyHit = covered.every((u) => litW(u) <= 0)
    const coverage = total ? known.reduce((s, u) => s + w(u) * fieldW(u), 0) / total : 0
    covByKey.set(c.key, { coverage, covered, codeOnlyHit })
    if (polarityOf(c)) polarityMismatch.add(c.key)
    const hit = { key: c.key, card: c, coverage, covered, missing: known.filter((u) => !covered.includes(u)) }
    const missRare = known.filter((u) => isRare(u) && !covered.includes(u))
    // 2026-11-17：stale（已过时）的卡仍可被找到，但**不许冒充「精确命中」**。
    // 遗忘是标记过时，不是删除——所以它还在库、还能被检索，只是不再算"确定答案"。
    const coveredLit = known.filter((u) => litW(u) > 0)
    if (!c.stale && coverage >= EXACT_COVERAGE && !missRare.length && coveredLit.some(isSpecific)) {
      exactKeys.add(c.key)
      if (!bestExact || coverage > bestExact.coverage) bestExact = hit
    }
    if (!best || coverage > best.coverage) best = hit
  }
  // 只要库里有一张卡字面讲到，就是精确命中 —— 哪怕还有另一张覆盖更高的卡（那它只是"提到"，不是答案）
  const state = exactKeys.size ? 'exact' : best ? 'related' : 'none'
  const rep = state === 'exact' ? bestExact : best
  const coverage = rep ? rep.coverage : 0
  const rareCovered = rep ? rep.covered.filter(isRare) : []
  const rareMissing = rep ? known.filter((u) => isRare(u) && !rep.covered.includes(u)) : known
  return {
    state,
    terms,
    known,
    absent,
    best: rep,
    coverage: Number(coverage.toFixed(3)),
    rare: known.filter(isRare),
    // 相关态的证据线：优先稀有词；整句都是 5–20% 的词时退到「够具体」
    gate: known.some(isRare) ? known.filter(isRare) : known.filter(isSpecific),
    rareMissing,
    specificCovered: rareCovered,
    missing: rep ? rep.missing : [],
    covByKey,
    exactKeys,
    qNeg,
    excluded,
    exclusion,
    polarityMismatch,
  }
}

/**
 * 按判态挑卡（CLI / 探针 / 提示共用一份，别各写一套）：
 * - exact：只留字面够得着的卡，按覆盖排，分数只做同覆盖时的次序
 * - related：过地板 + 至少覆盖到一个稀有词，按分数排
 * - none：不返回
 */
/**
 * 判态必须和结果一致（2026-12-14）：
 * 「related 但一张卡都没过门槛」对用户就是"说有相关、却不给东西"，直接说没有更诚实。
 * CLI / 探针 / 面板都走这里，别各算一套。
 */
export function effectiveState(st, ranked) {
  if (st.state === 'related' && (!ranked || !ranked.length)) return 'none'
  return st.state
}

export function rankByState(st, scored, { top = 3, floor = 0 } = {}) {
  const covOf = (s) => (st.covByKey.get(s.card.key) || {}).coverage || 0
  // 261115：同覆盖时，用户反复强调过的记忆优先（importance 1–5，默认 1）
  // 权重同时存在于 importance 字段与关键词（核心/重要）里：字段优先，没有字段就看关键词，
  // 这样老卡（只有关键词）也照样能排。
  const imp = (s) => {
    const c = s.card || {}
    if (c.importance) return Number(c.importance)
    const kws = c.keywords || []
    return kws.includes('核心') ? 3 : kws.includes('重要') ? 1.5 : 1
  }
  // ── 两段式（261115 主人）：① 关键词硬筛 ② 权重排序 ──────────────────
  // 主筛词 = 问句里「在候选集中出现卡数最少」的词（最能定位的那个），不要求全命中。
  const knownT = st.known || []
  const cnt = (u) => scored.filter((s) => !s.skipped && bodyText(s.card).includes(u)).length
  let primary = null
  if (knownT.length > 1) {
    primary = [...knownT].map((u) => [u, cnt(u)]).sort((a, b) => a[1] - b[1])[0][0]
  }
  const passHard = (s) => !primary || bodyText(s.card).includes(primary)
  const hard = (list) => {
    const kept = list.filter(passHard)
    return kept.length ? kept : list          // 筛空了就退回，不让硬筛把结果杀绝
  }

  if (st.state === 'exact') {
    // 同一覆盖下比「字面分」（不含概念码）：码是用来捞卡的，不是用来排字面名次的
    return hard(scored
      .filter((s) => !s.skipped && st.exactKeys.has(s.card.key)))
      // 最终：硬筛 + 原排序，权重仍作最后一档（权重优先实测会把对的挤下去，已回滚）
      .sort((a, b) => covOf(b) - covOf(a) || (b.literal || 0) - (a.literal || 0) || imp(b) - imp(a) || b.score - a.score)
      .slice(0, top)
  }
  if (st.state === 'related') {
    const rare = new Set(st.gate && st.gate.length ? st.gate : st.rare || [])
    // 相关态也先按覆盖排：状态行说的「最接近的一张」就是第 1 张，别让分数把它挤下去
    return scored
      .filter(
        (s) =>
          !s.skipped &&
          s.score >= floor &&
          ((s.why || []).some((w) => w.startsWith('txt') || w.startsWith('kw')) ||
            (st.covByKey.get(s.card.key) || {}).codeOnlyHit === true) &&
          ((st.covByKey.get(s.card.key) || {}).covered || []).some((u) => rare.has(u)) ||
          (st.covByKey.get(s.card.key) || {}).codeOnlyHit === true,
      )
      .sort((a, b) => covOf(b) - covOf(a) || b.score - a.score)
      .slice(0, top)
  }
  return []
}

/** 词表：卡片自己的关键词 + 实体。这是库里「真实用过的词」，比二元组干净。 */
function buildVocab(cards, extra) {
  const v = new Set(extra || [])
  for (const c of cards) {
    // 261115：共享索引卡带 terms（本块出现的全部词表词），必须并入词表，
    // 否则业务词（止损/仓位/浮亏）切不出来 → state=none，与真实可用性脱节。
    for (const k of [...(c.keywords || []), ...(c.entities || []), ...(c.topics || []), ...(c.terms || [])]) {
      const s = String(k ?? '').trim()
      if (s.length >= 2 && s.length <= 12) v.add(s)
    }
  }
  return v
}

/** 长词优先、互不重叠地切「问句里出现了哪些库内词」。ok(v) 用来筛掉太孤立的短语。 */
function unitsOf(text, vocab, ok) {
  const cands = [...vocab]
    .filter((v) => v.length >= 2 && text.includes(v) && (!ok || ok(v)))
    .sort((a, b) => b.length - a.length || a.localeCompare(b))
  const picked = []
  for (const v of cands) {
    const at = text.indexOf(v)
    if (at < 0) continue
    if (picked.some((u) => at < u.end && at + v.length > u.start)) continue
    picked.push({ v, start: at, end: at + v.length })
  }
  return picked.sort((a, b) => a.start - b.start).map((u) => u.v)
}

/**
 * 问句 → 概念码（可选）。
 * isGeneric(name)：库里的「泛词」判定。带这个判定时，像「记忆」「检索」「关键词」这种
 * 覆盖了全库一成卡片的词，不再把问句自动归到某个概念上——它们等于没有区分度。
 */
export function mapConcepts(text, table, opts = {}) {
  const hits = []
  const t = String(text || '')
  const isGeneric = typeof opts.isGeneric === 'function' ? opts.isGeneric : () => false
  for (const [id, v] of Object.entries(table || {})) {
    const names = [v.name, ...(v.aliases || [])].filter((x) => x && String(x).length >= 2)
    if (names.some((n) => t.includes(String(n)) && !isGeneric(n))) hits.push(id)
  }
  return hits
}

export function gapRatio(scored) {
  const s0 = scored[0]?.score || 0
  const s1 = scored[1]?.score || 0
  if (s0 <= 0) return 1
  return (s0 - s1) / s0
}
