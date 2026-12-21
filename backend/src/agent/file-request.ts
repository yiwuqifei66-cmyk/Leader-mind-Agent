import { has, phrases, stripTokens } from './terms.js'
import type { AgentInput, AgentResult, DownloadableFile } from '../contracts.js'
import type { ReadDocument } from './loop.js'
import type { Search } from './retrieval.js'

const fileKinds = ['文件', '原件', '协议', '合同', '表格', '表单', '模板', 'pdf', 'word', 'excel', 'docx', 'xlsx', 'markdown']
const transfers = ['下载', '导出', '发我', '发给我', '传我', '传给我', '给我', '找我', '找给我', '帮我找', '找一下', '发一下', '发一份', '拿一份', '索取']
const formats = ['pdf', 'word', 'docx', 'excel', 'xlsx', 'markdown', 'md', 'txt']
const namedFile = /[《「“"]([^》」”"\n]+)[》」”"]/gu

function normalize(value: string): string {
  const label = value.normalize('NFKC').trim().toLowerCase()
  const suffix = formats.find(format => label.endsWith('.' + format))
  return (suffix ? label.slice(0, -suffix.length - 1) : label).replace(/[^\p{L}\p{N}]/gu, '')
}

function requestedFormat(question: string) {
  const format = question.toLowerCase().split(/[^a-z0-9]+/u).find(token => formats.includes(token))
  return format === 'word' ? 'docx' : format === 'excel' ? 'xlsx' : format === 'markdown' ? 'md' : format
}

export function isFileRequest(question: string): boolean {
  const wording = question.replace(namedFile, ' ')
  if (has(wording, '怎么', '如何', '怎样', '什么', '哪些', '哪种', '哪类', '能不能打开', '打不开', '下载失败', '无法下载',
    '不能下载', '支持下载', '是否支持', '写一份', '生成一份', '制作', '排版', '汇总成', '整理成',
    ...phrases('给我', ['解释', '讲讲', '分析', '总结', '概括', '介绍']))) return false
  const request = stripTokens(wording.toLowerCase(), [...'吗么？?。！!'], true)
  const verbs = ['下载', '导出']
  if (phrases(['能', '可以', '是否能', '可否'], verbs).includes(request)) return false
  if (has(wording, ...transfers) && (has(question.toLowerCase(), ...fileKinds) || wording !== question || requestedFormat(question))) return true
  const command = stripTokens(request, ['请', '麻烦', '帮我', '把', '给我', '能不能', '可以', '可否'])
  if (verbs.some(verb => command.startsWith(verb) || stripTokens(command, ['一下', '给我', '一份', '吧'], true).endsWith(verb))) return true
  const inquiry = stripTokens(request, ['请问', '请', '麻烦', '我'])
  if (wording !== question && ['有', '有没有'].includes(inquiry)) return true
  return !has(wording, '签署', '填写', '上传', '提交', '核对', '修订', '阅读')
    && ['有没有', '有', '想要', '要', '需要', '求'].some(start => inquiry.startsWith(start)
      && fileKinds.some(kind => inquiry.endsWith(kind) && inquiry.length > start.length + kind.length && inquiry.length <= 90))
}

function requestedNames(question: string) {
  const quoted = [...question.matchAll(namedFile)].map(match => normalize(match[1] ?? '')).filter(Boolean)
  if (quoted.length) return { names: quoted, exact: true }
  let subject = stripTokens(question.toLowerCase(), ['麻烦', '请问', '请', '能不能', '能否', '可以', '可否', '帮我找', '帮我',
    '给我', '把', '将', '我想', '我需要', '我要', '想要', '需要', '找一下', '发一份', '有没有', '下载', '导出', '发给我',
    '发我', '一份', '现有的', '知识库里', '知识库中', '知识库的', '知识库', '已上传的'])
  subject = stripTokens(subject, ['发给我', '发我', '给我一份', '给我', '传给我', '发一下', '下载', '导出', '一份', '行吗',
    '可以吗', '吗', '么', '吧', '一下', '看看', ...'，。！？?!、,.'], true)
  subject = stripTokens(subject, phrases(['的', ''], ['文件', '原件', '附件', '下载链接', '电子版']), true)
  const name = normalize(stripTokens(subject, phrases(['的', ''], formats, ['格式', '版', '']), true))
  return { names: name && !phrases(['这', '那'], ['份', '个', '一份', '一个']).includes(name) ? [name] : [], exact: false }
}

function filenameScore(file: DownloadableFile, name: string, exact: boolean): number {
  const labels = [normalize(file.title), normalize(file.fileName)]
  if (labels.includes(name)) return 100
  if (exact || name.length < 2 || fileKinds.includes(name)) return 0
  return labels.some(label => {
    if (!label.startsWith(name)) return false
    const suffix = stripTokens(label.slice(name.length), ['原件', '扫描件', '电子版', '样例', '演示版', '修订版', '正式版'])
    const digits = (value: string) => value.length > 0 && Array.from(value).every(char => '0123456789'.includes(char))
    return !suffix || (suffix.startsWith('v') && digits(suffix.slice(1)))
      || (suffix.endsWith('版') && suffix.length === 5 && digits(suffix.slice(0, -1)))
  }) ? 50 : 0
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
