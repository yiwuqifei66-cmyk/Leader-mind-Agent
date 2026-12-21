// Browser-safe. Only the blocklist comparison uses a folded value.
// Do not trim or change the password supplied to the account verifier.
const blocked = new Set([
  'password', 'passw0rd', 'passwd', 'qwerty', 'qwertyuiop', 'qwertyuiopasdfgh', 'welcome',
  'administrator', 'letmein', 'iloveyou', 'admin', 'passwordpassword', 'workbench', 'leader',
  '123456789012345', '1234567890123456', '1234567890qwerty', '1234567890abcdef',
  'abcdefghijklmnopqrstuvwxyz', 'correcthorsebatterystaple', '默认密码', '教务工作台', '密码',
])

export function passwordLength(secret: string) {
  return Array.from(secret).length
}

export function passwordProblem(secret: string, username: string) {
  if (secret.length > 256 || passwordLength(secret) < 15 || passwordLength(secret) > 128 ||
      /\p{Cs}/u.test(secret)) return '密码须为 15–128 个字符，空格和表情也计入长度。'
  const compact = secret.normalize('NFKC').toLowerCase().replace(/\s+/gu, '')
  const stem = compact.replace(/^[\p{N}\p{P}\p{S}]+|[\p{N}\p{P}\p{S}]+$/gu, '')
  const account = username.trim().normalize('NFKC').toLowerCase()
  if (!compact || blocked.has(compact) || blocked.has(stem) || /^(.)\1+$/su.test(compact) ||
      /^(.{1,16})\1+$/su.test(compact) || (account && (compact === account || stem === account))) {
    return '这个密码过于常见、重复或与账号相同。请改用一段独有的长口令。'
  }
  return undefined
}
