import { useEffect, useReducer, useRef, useState } from 'react'
import { errorMessage } from './workbenchApi'

const pollInterval = 1200
const maximumPollRetries = 3

export function usePersonalResource<T>(load: (signal: AbortSignal) => Promise<T>, pollWhile?: (value: T) => boolean) {
  const [state, setState] = useState<{ data?: T; error?: string }>({})
  const [revision, reload] = useReducer((value: number) => value + 1, 0)

  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let failures = 0

    async function read() {
      try {
        const data = await load(controller.signal)
        if (controller.signal.aborted) return
        failures = 0
        setState({ data })
        if (pollWhile?.(data)) timer = setTimeout(read, pollInterval)
      } catch (error) {
        if (controller.signal.aborted) return
        setState((current) => ({ ...current, error: errorMessage(error) }))
        failures += 1
        if (pollWhile && failures <= maximumPollRetries) {
          timer = setTimeout(read, pollInterval * 2 ** (failures - 1))
        }
      }
    }
    void read()
    return () => {
      controller.abort()
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [load, pollWhile, revision])

  return { ...state, reload, loading: state.data === undefined && !state.error }
}

export function usePersonalTask() {
  const running = useRef(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string>()
  const [notice, setNotice] = useState<string>()

  async function run(operation: () => Promise<void>, message?: string) {
    if (running.current) return
    running.current = true
    setPending(true)
    setError(undefined)
    setNotice(undefined)
    try {
      await operation()
      setNotice(message)
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      running.current = false
      setPending(false)
    }
  }

  return { pending, error, notice, clearError: () => setError(undefined), run }
}
