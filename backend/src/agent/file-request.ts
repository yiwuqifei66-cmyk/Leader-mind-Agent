import type { AgentInput, AgentResult, DownloadableFile } from '../contracts.js'
import type { ReadDocument } from './loop.js'
import type { Search } from './retrieval.js'

const fileKind = /文件|原件|协议|合同|表格|表单|模板|pdf|word|excel|docx|xlsx|markdown/iu
const transfer = /下载|导出|发(?:给)?我|传(?:给)?我|给我|找(?:给)?我|帮我找|找一下|发(?:一下|一份)|拿一份|索取/u
const fileInquiry = /^(?:请问|请|麻烦|我|\s)*(?:有没有|有|想要|要|需要|求)(?:一份)?[^，。！？?]{1,80}(?:文件|原件|协议|合同|表格|表单|模板|PDF|Word|Excel)[吗么？?。！!]*$/iu
const namedFile = /[《「“"]([^》」”"\n]+)[》」”"]/gu
const extension = /\.(?:pdf|docx|xlsx|md|txt)$/iu

function normalize(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase().replace(extension, '').replace(/[^\p{L}\p{N}]/gu, '')
}

function requestedFormat(question: string) {
  const format = question.match(/(?:^|[^a-z\d])(pdf|word|docx|excel|xlsx|markdown|md|txt)(?![a-z\d])/iu)?.[1]?.toLowerCase()
  if (format === 'word') return 'docx'
  if (format === 'excel') return 'xlsx'
  if (format === 'markdown') return 'md'
  return format
}

export function isFileRequest(question: string): boolean {
  const wording = question.replace(namedFile, ' ')
  if (/怎么|如何|怎样|什么|哪些|哪种|哪类|能不能打开|打不开|下载失败|无法下载|不能下载|支持下载|是否支持|写一份|生成一份|制作|排版|汇总成|整理成|给我(?:解释|讲讲|分析|总结|概括|介绍)/u.test(wording)) return false
  if (!/帮我|给我|发我|发给我/u.test(wording) && /^(?:能|可以|是否能|可否)(?:下载|导出)[吗么？?。！!]*$/u.test(wording.trim())) return false
  return (transfer.test(wording) && (fileKind.test(question) || wording !== question || requestedFormat(question) !== undefined))
    || /(?:^(?:请|麻烦|帮我|把|给我|能不能|可以|可否|\s)*(?:下载|导出)|(?:下载|导出)(?:一下|给我|一份|[吗么吧？?。！!\s])*$)/u.test(wording)
    || (fileInquiry.test(wording) && !/签署|填写|上传|提交|核对|修订|阅读/u.test(wording))
    || (wording !== question && /^(?:请问|请)?(?:有|有没有)\s*[吗么？?。！!]*$/u.test(wording))
}

function requestedNames(question: string) {
  const quoted = [...question.matchAll(namedFile)].map((match) => normalize(match[1] ?? '')).filter(Boolean)
  if (quoted.length) return { names: quoted, exact: true }
  const subject = question
    .replace(/^(?:(?:麻烦|请问|请|能不能|能否|可以|可否|帮我|给我|把|将|我想|我需要|我要|想要|需要|帮我找|找一下|发一份|有没有|下载|导出|发我|发给我|一份|现有的|知识库(?:里|中)?(?:的)?|已上传的)\s*)+/u, '')
    .replace(/(?:发(?:给)?我|给我(?:一份)?|传给我|发一下|下载|导出|一份|行吗|可以吗|吗|么|吧|一下|看看|[\s，。！？?!、,.])+$/u, '')
    .replace(/(?:的)?(?:文件|原件|附件|下载链接|电子版)(?:一份)?$/u, '').trim()
    .replace(/(?:的)?(?:PDF|Word|Excel|DOCX|XLSX|Markdown|TXT)(?:格式|版)?$/iu, '')
  const name = normalize(subject)
  return { names: name && !/^(?:这|那)(?:份|个|一份|一个)?$/u.test(name) ? [name] : [], exact: false }
}

function filenameScore(file: DownloadableFile, name: string, exact: boolean): number {
  const labels = [normalize(file.title), normalize(file.fileName)]
  if (labels.includes(name)) return 100
  if (exact || name.length < 2 || /^(?:协议|合同|文件|原件|模板|表格|表单)$/u.test(name)) return 0
  return labels.some((label) => label.startsWith(name)
    && /^(?:原件|扫描件|电子版|样例|演示版|修订版|正式版|v\d+|\d{4}版)+$/u.test(label.slice(name.length))) ? 50 : 0
}

export async function answerFileRequest({ input, files, search, readDocument, signal }: {
  input: AgentInput; files: DownloadableFile[]; search: Search; readDocument?: ReadDocument; signal: AbortSignal
}): Promise<AgentResult> {
  const { names, exact } = requestedNames(input.question)
  const format = requestedFormat(input.question)
  const previous = names.length ? undefined : input.history.findLast((turn) => turn.answer?.kind !== 'conversation')?.answer?.files
  const candidates = files.flatMap((file) => {
    if (format && !file.fileName.toLowerCase().endsWith(`.${format}`)) return []
    const score = names.length ? Math.max(...names.map((name) => filenameScore(file, name, exact)))
      : previous?.some(({ documentId }) => documentId === file.documentId) ? 100 : 0
    return score ? [{ file, score }] : []
  })
  const matches = candidates.length && names.length ? await search(input.runId, names.join(' '), signal) : []
  const rank = new Map<string, number>()
  matches.forEach(({ documentId }, index) => {
    if (!rank.has(documentId)) rank.set(documentId, index)
  })
  candidates.sort((left, right) => right.score - left.score
    || (rank.get(left.file.documentId) ?? matches.length) - (rank.get(right.file.documentId) ?? matches.length)
    || Number(right.file.source === 'attachment') - Number(left.file.source === 'attachment')
    || left.file.documentId.localeCompare(right.file.documentId))

  const resultFiles: DownloadableFile[] = []
  const referenceIds: string[] = []
  for (const { file } of candidates) {
    const passages = readDocument ? await readDocument(input.runId, file.documentId, undefined, signal) : []
    const reference = passages[0]
    if (!reference) continue
    referenceIds.push(reference.referenceId)
    resultFiles.push(file)
    if (resultFiles.length === 5) break
  }

  if (!resultFiles.length) return {
    kind: 'insufficient', title: '当前知识库里没有找到你需要的这份文件。',
    steps: ['建议到知识库页搜索确认。系统不会编造或生成假文件。'], referenceIds: [],
  }

  const samples = resultFiles.filter(({ status }) => status !== 'reviewed')
  return {
    kind: 'answered', title: `已找到 ${resultFiles.length} 份可下载资料。`,
    steps: ['点击文件卡片上的下载按钮获取文件。'], referenceIds, files: resultFiles,
    ...(samples.length ? { notices: samples.map(({ title }) => `「${title}」为待核/演示资料，办理前请核对现行正式文件。`) } : {}),
  }
}
