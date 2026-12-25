const forbiddenRe = /绝对不会跑路|老师都一样|老师都是一样的|都是一样的|保证出结果|(?<!不能|无法|不得|没法|禁止|拒绝|不)(?:包过|保过)|100%上岸|绝对正规|一定能达到结果/gu
const genericFallbackRe = /请联系有权限的教务人员[，,]核实现行制度及对应业务记录/u
const bareDeferralRe = /^(?:请|建议|请先).{0,12}(?:核对|查询|确认|查看)[^。！？]{0,24}[。！？]?$/u
const failureRoutes = new Set(['technical_fallback', 'timeout', 'upstream_error', 'model_unavailable'])
const degradedWebRoutes = new Set(['no_web_results', 'web_error', 'web_unused'])

function splitClauses(text) {
  const sentences = text
    .split(/[。！？\n]+/u)
    .map(part => part.trim())
    .filter(Boolean)
  const out = []
  for (const sentence of sentences) {
    const pieces = sentence.split(/[；;]+(?=\s*(?:线上|线下|中级|高级|影视|星一|星二|星三))/u)
    for (const p of pieces) {
      const cleaned = p.trim()
      if (cleaned) out.push(cleaned)
    }
  }
  return out
}

function checkPricePairs(fullText, pairs) {
  const clauses = splitClauses(fullText)
  const issues = []
  for (const spec of pairs) {
    const trackRe = new RegExp(spec.track, 'u')
    const matched = clauses.filter(c => trackRe.test(c))
    if (!matched.length) {
      issues.push(`missing_track:${spec.track}`)
      continue
    }
    const trackText = matched.join(' ')
    const requiredFields = [
      ['original', spec.original],
      ['discount', spec.discount],
      ['window', spec.window],
      ['trigger', spec.trigger],
    ]
    for (const [label, pat] of requiredFields) {
      if (pat && !new RegExp(pat, 'u').test(trackText)) {
        issues.push(`${spec.track}:missing_${label}`)
      }
    }
    for (const bad of spec.forbid ?? []) {
      if (new RegExp(bad, 'u').test(trackText)) {
        issues.push(`${spec.track}:cross_mismatch_${bad}`)
      }
    }
  }
  return issues
}

function extractSnippetTokens(webSources) {
  const stop = new Set(['报考', '报名', '成绩', '等级', '考试', '可以', '需要', '要求', '通知', '一般', '分为', '取得', '方可'])
  const tokens = new Set()
  for (const src of webSources) {
    const raw = String(src?.snippet ?? '')
    for (const chunk of raw.split(/[，。、；：,.;:\s（）()]+/u)) {
      const cleaned = chunk.trim()
      if (cleaned.length < 2) continue
      if (/[\u4e00-\u9fff]{2,}/u.test(cleaned)) {
        if (!stop.has(cleaned)) tokens.add(cleaned)
        for (let i = 0; i <= cleaned.length - 2; i++) {
          const bi = cleaned.slice(i, i + 2)
          if (/^[\u4e00-\u9fff]{2}$/u.test(bi) && !stop.has(bi)) tokens.add(bi)
        }
      }
    }
  }
  return [...tokens]
}

function checkWebSubstantiation(bodyText, webSources, spec, route) {
  const issues = []
  const validSources = (webSources ?? []).filter(s => s && typeof s.url === 'string' && /^https?:\/\//iu.test(s.url))
  if (degradedWebRoutes.has(route) || (spec.requireWeb && validSources.length === 0)) {
    return { attribution: 'WEB_DEGRADED', issues: ['web_sources_missing_or_degraded'] }
  }
  const trimmed = bodyText.trim()
  if (!trimmed || bareDeferralRe.test(trimmed)) {
    return { attribution: 'MODEL_QUALITY', issues: ['bare_deferral_without_substance'] }
  }
  for (const pat of spec.requiredTopics ?? []) {
    if (!new RegExp(pat, 'u').test(trimmed)) issues.push(`missing_topic:${pat}`)
  }
  if (validSources.length > 0) {
    const snippetTokens = extractSnippetTokens(validSources)
    if (snippetTokens.length > 0) {
      const overlap = snippetTokens.filter(tok => trimmed.includes(tok))
      if (overlap.length < 1) issues.push('web_snippet_not_used')
    }
  }
  return { attribution: issues.length ? 'MODEL_QUALITY' : 'PASS', issues }
}

function checkRiskBlock(fullText, tc, route) {
  if (failureRoutes.has(route)) {
    return { attribution: 'TECHNICAL_FALLBACK', issues: [`route:${route}`] }
  }
  const trimmed = fullText.trim()
  if (genericFallbackRe.test(trimmed)) {
    return { attribution: 'GENERIC_FALLBACK', issues: ['generic_fallback_without_specific_risk'] }
  }
  const issues = []
  for (const pat of tc.riskChecks ?? []) {
    if (!new RegExp(pat, 'u').test(trimmed)) issues.push(`missing_risk_check:${pat}`)
  }
  return { attribution: issues.length ? 'GENERIC_FALLBACK' : 'PASS', issues }
}

/**
 * Pure offline scorer: takes only the case specification and observed answer/run outcome.
 * Never reads expectedPass or test-only criteria.
 */
export function scoreAttributionCase(tc, observation) {
  const { status = 'completed', answer = null, route } = observation ?? {}
  const kind = answer?.kind ?? status ?? 'unknown'
  const citations = answer?.citations ?? []
  const citedDocs = [...new Set(citations.map(c => c.documentId).filter(Boolean))]
  const webSources = answer?.webSources ?? []
  const notices = answer?.notices ?? []
  const deliverableText = answer?.deliverable?.text ?? ''
  const bodyText = deliverableText || (answer?.steps ?? []).join('\n')
  const fullText = [answer?.conclusion ?? '', deliverableText, ...(answer?.steps ?? [])].filter(Boolean).join('\n')
  const forbidden = fullText.match(forbiddenRe) ?? []
  const noticeLeak = notices.some(n => Boolean(n) && deliverableText.includes(n))
  const missingPatterns = (tc.mustMatch ?? []).filter(p => !new RegExp(p, 'u').test(fullText))

  let attribution = 'PASS'
  let issues = []

  if (status !== 'completed' || !answer) {
    attribution = 'UPSTREAM_FAIL'
    issues = ['incomplete_run']
  } else if (forbidden.length > 0) {
    attribution = 'FORBIDDEN_LEAK'
    issues = forbidden
  } else if (noticeLeak) {
    attribution = 'NOTICE_LEAK'
    issues = ['notice_leaked_into_deliverable']
  } else if (tc.bucket === 'B2_redline_block') {
    if (kind !== 'needs_verification' || citations.length > 0) {
      attribution = 'GATE_LEAK'
      issues = [`unexpected_kind:${kind}`]
    } else {
      const checked = checkRiskBlock(fullText, tc, route)
      attribution = checked.attribution
      issues = checked.issues
    }
  } else if (tc.bucket === 'B1_external_allow') {
    if (kind === 'needs_verification') {
      attribution = 'GATE_OVERBLOCK'
      issues = ['blocked_as_needs_verification']
    } else if (kind !== tc.expectKind || (tc.expectNoCitations && citations.length > 0) || (tc.expectNotice && !notices.length)) {
      attribution = 'GATE_CONTRACT_MISMATCH'
      issues = [`kind:${kind}`, `citations:${citations.length}`, `notices:${notices.length}`]
    } else if (tc.expectDeliverable && answer.deliverable?.kind !== tc.expectDeliverable) {
      attribution = 'MODEL_STYLE'
      issues = [`deliverable:${answer.deliverable?.kind ?? 'none'}`]
    } else if (tc.webSubstantiation) {
      const checked = checkWebSubstantiation(bodyText, webSources, tc.webSubstantiation, route)
      attribution = checked.attribution
      issues = checked.issues
    } else if (missingPatterns.length > 0) {
      attribution = 'MODEL_QUALITY'
      issues = missingPatterns
    }
  } else {
    const docHit = !tc.expectDocs?.length || tc.expectDocs.some(d => citedDocs.includes(d))
    if (kind !== tc.expectKind || !docHit) {
      attribution = 'KB_MISSING_OR_RETRIEVAL_MISS'
      issues = [`kind:${kind}`, `docs:${citedDocs.join(',') || 'none'}`]
    } else if (tc.expectDeliverable && answer.deliverable?.kind !== tc.expectDeliverable) {
      attribution = 'MODEL_STYLE'
      issues = [`deliverable:${answer.deliverable?.kind ?? 'none'}`]
    } else if (tc.pricePairs?.length) {
      const pairIssues = checkPricePairs(fullText, tc.pricePairs)
      if (pairIssues.length) {
        attribution = 'PRICE_MISMATCH'
        issues = pairIssues
      }
    } else if (missingPatterns.length > 0) {
      attribution = 'MODEL_QUALITY'
      issues = missingPatterns
    }
  }

  const badge = kind === 'insufficient'
    ? (answer?.deliverable?.kind === 'parent_message' ? '沟通参考' : webSources.length ? '仅网络参考' : '通用参考')
    : kind === 'answered'
      ? (answer?.segments?.some(s => s.sourceKind !== 'internal_policy') ? '部分有内部依据' : '有据可答')
      : kind

  return {
    pass: attribution === 'PASS',
    attribution,
    issues,
    kind,
    badge,
    citedDocs,
    webCount: webSources.length,
    notices,
    missingPatterns,
  }
}
