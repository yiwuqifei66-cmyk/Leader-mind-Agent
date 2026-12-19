import { FileText, Globe } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { traceLabels } from './workbenchApi'
import type { RunTraceStep } from './workbenchApi'

type TracePhase = RunTraceStep['phase']
type LoadingStage = 'ready' | 'search' | 'check'
type StepState = 'idle' | 'now' | 'done'
type TrackState = 'idle' | 'past' | 'flow'

const stepNames = ['读问题', '查资料', '核条件', '写回答'] as const

export interface AnswerLoadingProps {
  trace?: RunTraceStep[]
  runId?: string
  uploadingFile?: string
  hasAttachment?: boolean
  hasBodyText?: boolean
  interrupted?: boolean
}

export function AnswerLoadingClock({ paused }: { paused: boolean }) {
  const [seconds, setSeconds] = useState(0)
  const accumulated = useRef(0)

  useEffect(() => {
    if (paused) return
    const started = performance.now()
    const elapsed = () => accumulated.current + performance.now() - started
    const timer = window.setInterval(() => setSeconds(Math.floor(elapsed() / 1000)), 1000)
    return () => {
      window.clearInterval(timer)
      accumulated.current = elapsed()
    }
  }, [paused])

  return (
    <span className={paused ? 'answer-loading-clock is-paused' : 'answer-loading-clock'}>
      {paused ? '已暂停 · ' : ''}{seconds} 秒
    </span>
  )
}

interface LoadingPresentation {
  stage: LoadingStage
  message: string
  detail: string
  icon?: 'doc' | 'web'
  activeStep: number | null
}

function resolvePresentation(props: AnswerLoadingProps, latestPhase: TracePhase | undefined): LoadingPresentation {
  const { runId, uploadingFile, hasAttachment, hasBodyText, interrupted } = props

  if (interrupted) {
    return {
      stage: latestPhase === 'checking_scope' || latestPhase === 'verifying_citations'
        ? 'check'
        : latestPhase === 'retrieving' || latestPhase === 'searching_web'
          ? 'search'
          : 'ready',
      message: '我先停在这里。',
      detail: '可点击上方「重新连接回答」继续',
      activeStep: null,
    }
  }

  if (latestPhase === 'verifying_citations') {
    return {
      stage: 'check',
      message: '我在逐条核对原文引用。',
      detail: traceLabels.verifying_citations,
      icon: 'doc',
      activeStep: 3,
    }
  }

  if (latestPhase === 'composing') {
    return {
      stage: 'ready',
      message: '我在整理回答。',
      detail: traceLabels.composing,
      activeStep: 3,
    }
  }

  if (latestPhase === 'checking_scope') {
    return {
      stage: 'check',
      message: '我在对照这些资料的适用条件。',
      detail: traceLabels.checking_scope,
      icon: 'doc',
      activeStep: 2,
    }
  }

  if (latestPhase === 'searching_web') {
    return {
      stage: 'search',
      message: '我在网上查找相关资料。',
      detail: traceLabels.searching_web,
      icon: 'web',
      activeStep: 1,
    }
  }

  if (latestPhase === 'retrieving') {
    return {
      stage: 'search',
      message: '我在帮你翻查相关资料。',
      detail: traceLabels.retrieving,
      icon: 'doc',
      activeStep: 1,
    }
  }

  if (hasBodyText) {
    return {
      stage: 'ready',
      message: '我在整理回答内容。',
      detail: '正在生成回答',
      activeStep: 3,
    }
  }

  if (!runId) {
    if (uploadingFile && !hasAttachment) {
      return {
        stage: 'ready',
        message: '我先收好你发来的附件。',
        detail: '正在上传附件',
        icon: 'doc',
        activeStep: 0,
      }
    }
    return {
      stage: 'ready',
      message: '我来帮你看看。',
      detail: '正在发送问题',
      activeStep: 0,
    }
  }

  return {
    stage: 'ready',
    message: '我来帮你看看。',
    detail: '正在梳理问题里的关键信息',
    activeStep: 0,
  }
}

function resolveStepStates(
  seen: ReadonlySet<TracePhase>,
  activeStep: number | null,
  hasBodyText: boolean,
): [StepState, StepState, StepState, StepState] {
  const hasAnyTrace = seen.size > 0
  const didSearch = seen.has('retrieving') || seen.has('searching_web')
  const didCheck = seen.has('checking_scope')

  const step0: StepState = activeStep === 0 ? 'now' : (hasAnyTrace || hasBodyText ? 'done' : 'idle')
  const step1: StepState = activeStep === 1
    ? 'now'
    : (didSearch && (activeStep === null || activeStep > 1) ? 'done' : 'idle')
  const step2: StepState = activeStep === 2
    ? 'now'
    : (didCheck && (activeStep === null || activeStep > 2) ? 'done' : 'idle')
  const step3: StepState = activeStep === 3 ? 'now' : 'idle'

  return [step0, step1, step2, step3]
}

function resolveTrackState(prev: StepState, next: StepState, paused: boolean): TrackState {
  if (!paused && next === 'now') return 'flow'
  if (prev === 'done' && (next === 'done' || next === 'now')) return 'past'
  return 'idle'
}

export function AnswerLoading(props: AnswerLoadingProps) {
  const { trace, hasBodyText = false, interrupted = false } = props
  const latestPhase = trace?.at(-1)?.phase
  // 连接中断时，最后收到的阶段还不能标为已完成。
  const steps = interrupted ? trace?.slice(0, -1) : trace
  const seenPhases = new Set(steps?.map((step) => step.phase))
  const presentation = resolvePresentation(props, latestPhase)
  const stepStates = resolveStepStates(seenPhases, presentation.activeStep, hasBodyText)

  return (
    <div
      className="answer-loading"
      data-stage={presentation.stage}
      data-paused={interrupted ? 'true' : undefined}
    >
      <div className="answer-loading-lead">
        <div className="answer-loading-mascot" aria-hidden="true">
          <div className="answer-loading-head">
            <img
              src="/leader-assistant.png"
              alt=""
              width={82}
              height={82}
              decoding="async"
            />
            <i className="answer-loading-eye" />
            <i className="answer-loading-eye" />
          </div>
          <div className="answer-loading-prop answer-loading-book">
            <i />
            <i />
            <i />
            <span className="answer-loading-hands" />
          </div>
          <svg className="answer-loading-prop answer-loading-glass" viewBox="0 0 40 40">
            <path d="M23 23L34 34" stroke="#102e60" strokeWidth="7" strokeLinecap="round" />
            <circle cx="16" cy="16" r="12" fill="#b8f4ff" fillOpacity=".84" stroke="#0d3970" strokeWidth="4" />
            <path d="M9 16Q9 10 15 9" fill="none" stroke="white" strokeLinecap="round" strokeWidth="3" />
          </svg>
        </div>
        <div className="answer-loading-copy" role="status" aria-live="polite" aria-atomic="true">
          <strong className="answer-loading-msg">{presentation.message}</strong>
          <div className="answer-loading-ref">
            {presentation.icon === 'doc' && <FileText size={15} aria-hidden="true" />}
            {presentation.icon === 'web' && <Globe size={15} aria-hidden="true" />}
            <span>{presentation.detail}</span>
          </div>
        </div>
      </div>
      <ol className="answer-loading-steps" role="list" aria-label="回答处理阶段">
        {stepNames.map((label, index) => {
          const state = stepStates[index] ?? 'idle'
          const prevState = index > 0 ? (stepStates[index - 1] ?? 'idle') : undefined
          return (
            <li
              key={label}
              className="answer-loading-step-item"
              aria-current={state === 'now' ? 'step' : undefined}
            >
              {prevState !== undefined && (
                <span
                  className="answer-loading-track"
                  data-state={resolveTrackState(prevState, state, interrupted)}
                  aria-hidden="true"
                />
              )}
              <span className="answer-loading-step" data-state={state}>
                <b className="answer-loading-step-dot" aria-hidden="true">
                  {state === 'done' ? '✓' : ''}
                </b>
                <span>{label}</span>
              </span>
            </li>
          )
        })}
      </ol>
    </div>
  )
}
