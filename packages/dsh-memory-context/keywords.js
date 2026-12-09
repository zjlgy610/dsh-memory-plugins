const STOP_TERMS = new Set([
  '我', '你', '他', '她', '它', '的', '了', '吗', '呢', '吧', '啊', '把', '被', '和', '与', '在', '要',
  '帮', '请', '给', '个', '用', '好', '嗯', '是', '帮我', '帮你', '请问', '什么', '怎么', '一下',
  '能否', '可以', '以及', '这个', '那个', '我们', '你们', '我的', '你的', '了吗',
  'a', 'an', 'and', 'are', 'for', 'i', 'is', 'it', 'me', 'my', 'of', 'please', 'the', 'to', 'what', 'you',
])

/** A per-session inverted index with BM25 scoring over words and CJK bigrams. */
export class KeywordIndex {
  constructor() {
    this.postings = new Map()
    this.documents = new Map()
    this.totalLength = 0
  }

  add(id, tokens) {
    const terms = new Map()
    let length = 0
    for (const [term, frequency] of tokens) {
      if (STOP_TERMS.has(term)) continue
      terms.set(term, frequency)
      length += frequency
      let posting = this.postings.get(term)
      if (!posting) {
        posting = new Map()
        this.postings.set(term, posting)
      }
      posting.set(id, frequency)
    }
    this.documents.set(id, { terms, length })
    this.totalLength += length
  }

  remove(id) {
    const document = this.documents.get(id)
    if (!document) return
    for (const term of document.terms.keys()) {
      const posting = this.postings.get(term)
      posting.delete(id)
      if (posting.size === 0) this.postings.delete(term)
    }
    this.totalLength -= document.length
    this.documents.delete(id)
  }

  search(queryTokens) {
    const matches = new Map()
    const averageLength = this.totalLength / this.documents.size || 1
    for (const term of queryTokens.keys()) {
      const posting = this.postings.get(term)
      if (!posting) continue
      const rarity = Math.log1p((this.documents.size - posting.size + 0.5) / (posting.size + 0.5))
      const isWord = term.length > 1
      for (const [id, frequency] of posting) {
        const { length } = this.documents.get(id)
        const normalization = 1.2 * (0.25 + 0.75 * length / averageLength)
        const points = rarity * (frequency * 2.2) / (frequency + normalization)
        let match = matches.get(id)
        if (!match) {
          match = { score: 0, shared: 0, words: 0 }
          matches.set(id, match)
        }
        match.shared += 1
        if (isWord) match.words += 1
        // Single CJK characters and digits contribute less than words and bigrams.
        match.score += points * (isWord ? 1 : 0.2)
      }
    }
    return matches
  }
}
