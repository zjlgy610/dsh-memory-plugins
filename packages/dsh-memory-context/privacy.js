const SHORT_REPLIES = /^(?:我|你|他|她|它|好(?:的|啊|呀|吧)?|嗯+|哦+|行(?:吧)?|可以|知道了|谢谢|收到|继续|确定|是的|对的|没问题|ok(?:ay)?|yes|no|thanks?|sure|continue)[\s\p{P}]*$/iu

const SENSITIVE_TEXT = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/i,
  /\b(?:sk-(?:proj-)?[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9_]{20,}|github_pat_[a-z0-9_]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16})\b/i,
  /\bbearer\s+[a-z0-9_.~+/-]{12,}/i,
  /(?:\b(?:password|passwd|secret|(?:api|access)[_ -]?(?:key|token)|(?:auth|refresh)[_ -]?token)\b|密码|口令|密钥|令牌|验证码)["']?\s*(?:[:=：]|是|为)\s*["']?[^\s"'，。；]{3,}/iu,
  /(?:^|\D)\d{17}[\dX](?!\d)/i,
  /(?:^|[^\d])(?:\+?86[- ]?)?1[3-9]\d{9}(?!\d)/,
]

/** Test normalized input so full-width digits and punctuation are treated consistently. */
export function isSensitive(text) {
  const normalized = text.normalize('NFKC')
  return SENSITIVE_TEXT.some((pattern) => pattern.test(normalized))
}

export function isInformative(text) {
  return Boolean(text.trim()) && !SHORT_REPLIES.test(text.normalize('NFKC').trim())
}
