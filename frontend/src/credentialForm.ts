export function canSendCredentials(location: Pick<Location, 'protocol' | 'hostname'>, secure: boolean) {
  return (location.protocol === 'https:' && secure) ||
    (location.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname))
}

export function protectCredentialForm(
  page: EventTarget, doc: EventTarget & { hidden: boolean }, mask: () => void, clear: () => void,
) {
  const hide = () => { if (doc.hidden) mask() }
  const leave = () => { mask(); clear() }
  page.addEventListener('blur', mask)
  page.addEventListener('pagehide', leave)
  doc.addEventListener('visibilitychange', hide)
  return () => {
    page.removeEventListener('blur', mask)
    page.removeEventListener('pagehide', leave)
    doc.removeEventListener('visibilitychange', hide)
  }
}
