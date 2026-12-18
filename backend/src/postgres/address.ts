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
