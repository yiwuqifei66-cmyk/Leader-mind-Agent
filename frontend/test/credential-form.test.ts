import assert from 'node:assert/strict'
import test from 'node:test'
import { canSendCredentials, protectCredentialForm } from '../src/credentialForm.ts'

test('A02 requires a secure browser context, with an exact local HTTP development exception', () => {
  const hostname = 'workspace.example'
  assert.equal(canSendCredentials({ protocol: 'https:', hostname }, true), true)
  assert.equal(canSendCredentials({ protocol: 'https:', hostname }, false), false)
  for (const host of [hostname, 'localhost.example', '192.0.2.1']) {
    assert.equal(canSendCredentials({ protocol: 'http:', hostname: host }, true), false)
  }
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    assert.equal(canSendCredentials({ protocol: 'http:', hostname: host }, true), true)
  }
})

test('A02 blur or background masks the form, page exit also clears inputs and unmount detaches listeners', () => {
  const page = new EventTarget(), doc = Object.assign(new EventTarget(), { hidden: false })
  let hidden = 0, cleared = 0
  const dispose = protectCredentialForm(page, doc, () => { hidden++ }, () => { cleared++ })
  doc.dispatchEvent(new Event('visibilitychange'))
  assert.equal(hidden, 0)
  page.dispatchEvent(new Event('blur'))
  doc.hidden = true
  doc.dispatchEvent(new Event('visibilitychange'))
  assert.equal(hidden, 2)
  assert.equal(cleared, 0)
  page.dispatchEvent(new Event('pagehide'))
  dispose()
  page.dispatchEvent(new Event('pagehide'))
  assert.equal(hidden, 3)
  assert.equal(cleared, 1)
})


test('A04 login has no recovery entry and personal security retains change and logout controls', async () => {
  const { createElement } = await import('react')
  const { renderToStaticMarkup } = await import('react-dom/server')
  const { fileURLToPath } = await import('node:url')
  const { tsImport } = await import('tsx/esm/api')
  const { AccountSecurity } = await tsImport('../src/AccountSecurity.tsx', {
    parentURL: import.meta.url, tsconfig: fileURLToPath(new URL('../tsconfig.json', import.meta.url)),
  })
  const { readFileSync } = await import('node:fs')
  const gate = readFileSync(new URL('../src/AccountGate.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(gate, /找回密码|忘记密码|setRecovery/)
  assert.match(gate, /凭邀请注册/)
  const personal = renderToStaticMarkup(createElement(AccountSecurity, { accountName: 'teacher' }))
  assert.match(personal, /退出所有设备/)
  assert.match(personal, /修改密码/)
  assert.doesNotMatch(personal, /重置码/)
})
