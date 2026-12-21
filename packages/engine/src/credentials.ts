// Why outside the core: the prefixes belong to individual providers.
const secretName = /(?:^|_)(?:TOKEN|PASSWORD|SECRET|API_KEY|PRIVATE_KEY)$/iu
const secretPrefix =
  /^(?:ghp_|github_pat_|sk-|xoxb-|AKIA|-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----)/u

export function looksLikeCredential(name: string, value: string): boolean {
  const text = value.trim()
  return text !== '' && (secretName.test(name) || secretPrefix.test(text))
}
