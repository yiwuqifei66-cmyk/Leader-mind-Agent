export function productionAddress(env: NodeJS.ProcessEnv) {
  if (env.NODE_ENV !== 'production' || env.WORKBENCH_STORAGE !== 'postgres-production' ||
      env.WORKBENCH_HOST !== '0.0.0.0' || env.WORKBENCH_PORT !== '3001' || env.WORKBENCH_TRUST_PROXY !== 'true') {
    throw new Error('Invalid production listener configuration')
  }
  return { host: '0.0.0.0', port: 3001 } as const
}

export function rehearsalAddress(env: NodeJS.ProcessEnv) {
  const host = env.WORKBENCH_HOST ?? '127.0.0.1'
  const port = env.WORKBENCH_PORT ?? '56548'
  if (env.NODE_ENV === 'production' || host !== '127.0.0.1' || port !== '56548' ||
      env.WORKBENCH_TRUST_PROXY === 'true') {
    throw new Error('演练仅允许使用 127.0.0.1:56548，禁止代理和生产配置。')
  }
  return { host, port: 56548 } as const
}

export function localAddress(env: NodeJS.ProcessEnv) {
  const host = env.WORKBENCH_HOST ?? '127.0.0.1'
  const port = env.WORKBENCH_PORT ?? '3001'
  if (env.NODE_ENV === 'production' || host !== '127.0.0.1' ||
      (port !== '3001' && port !== '56550') || env.WORKBENCH_TRUST_PROXY === 'true') {
    throw new Error('本机工作库仅允许回环地址，禁止代理和生产配置。')
  }
  return { host, port: Number(port) }
}


// Vite keeps the browser's original Host. Restrict the exception to the
// loopback UI that proxies the local workbench, never the rehearsal ports.
export function workbenchHosts(port: number, env: NodeJS.ProcessEnv) {
  const allowed = new Set(['127.0.0.1:' + port])
  if (port === 3001) {
    const ui = Number(env.WORKBENCH_UI_PORT || 5173)
    if (!Number.isInteger(ui) || ui < 1 || ui > 65535) throw new Error('本机前端端口无效。')
    allowed.add('127.0.0.1:' + ui)
  }
  return allowed
}
