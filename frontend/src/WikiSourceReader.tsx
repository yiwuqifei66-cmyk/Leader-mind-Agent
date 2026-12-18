import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronUp, ChevronDown } from 'lucide-react'
import { highlights, traceProblem, type Trace, type TraceSource } from './wikiTrace'

function DocumentText({ source }: { source: TraceSource }) {
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const spans = useMemo(() => highlights(source, query), [source, query])
  const viewport = useRef<HTMLDivElement>(null)
  const active = useRef<HTMLElement>(null)
  useEffect(() => {
    const box = viewport.current
    if (box) box.scrollTop = active.current ? active.current.offsetTop - box.clientHeight / 3 : 0
  }, [spans, index])
  function move(by: number) {
    if (spans.length) setIndex((index + by + spans.length) % spans.length)
  }
  return <>
    <div className="wiki-find">
      <input type="search" aria-label="搜索原文" placeholder="搜索原文" value={query}
        onChange={event => { setQuery(event.target.value); setIndex(0) }}
        onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) move(event.shiftKey ? -1 : 1) }} />
      <span role="status">{query.trim() ? '匹配' : '引用'} {spans.length ? index + 1 : 0}/{spans.length}</span>
      <button type="button" aria-label="上一处" disabled={spans.length < 2} onClick={() => move(-1)}><ChevronUp size={16} /></button>
      <button type="button" aria-label="下一处" disabled={spans.length < 2} onClick={() => move(1)}><ChevronDown size={16} /></button>
    </div>
    <div tabIndex={0} ref={viewport} className="wiki-scroll wiki-original">
      {spans.map(({ start, end }, i) => <Fragment key={start}>
        {source.text.slice(spans[i - 1]?.end ?? 0, start)}
        <mark ref={index === i ? active : undefined} aria-current={i === index}>{source.text.slice(start, end)}</mark>
      </Fragment>)}
      {source.text.slice(spans.at(-1)?.end ?? 0)}
    </div>
  </>
}

export function WikiSourceReader({ trace, loading, error, reload }: {
  trace?: Trace; loading: boolean; error?: string; reload: () => void
}) {
  const [index, setIndex] = useState(0)
  const source = trace?.sources[index] ?? trace?.sources[0]
  const reason = traceProblem(trace)
  return <section className="wiki-pane" aria-label="完整原文">
    <div className="wiki-pane-title"><strong>完整原文</strong>{source && <small>版本 {source.version}</small>}</div>
    {loading ? <p role="status">正在读取原文…</p> : error ? <p role="alert">无法读取原文。<button onClick={reload}>重新加载</button></p> :
      reason && <p className="wiki-note">{reason}请联系开发人员处理。</p>}
    {source && <>
      <select aria-label="选择原始文件" value={index} onChange={e => setIndex(Number(e.target.value))}>
        {trace?.sources.map((file, i) => <option value={i} key={i}>{i + 1}. {file.title}</option>)}
      </select>
      <DocumentText key={source.id + ':' + source.version + ':' + index} source={source} />
    </>}
  </section>
}