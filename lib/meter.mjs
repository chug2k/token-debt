// Codex reports cumulative thread counters. Cache hits are already in inputTokens.
// Never add the whole cumulative figure again when the same editor keeps working.
export function usage(raw) {
  const { inputTokens, cachedInputTokens, outputTokens } = raw ?? {}
  const writes = raw && Object.hasOwn(raw, 'cacheWriteInputTokens') ? raw.cacheWriteInputTokens : 0
  const valid = n => Number.isSafeInteger(n) && n >= 0
  if (![inputTokens, cachedInputTokens, outputTokens, writes].every(valid) || cachedInputTokens > inputTokens) {
    throw new Error('Invalid or missing Codex token counters.')
  }
  const input = inputTokens - cachedInputTokens
  const cost = input + writes + outputTokens
  if (!valid(cost)) throw new Error('Invalid token total.')
  return { input, cacheRead: cachedInputTokens, cacheWrite: writes, output: outputTokens, cost }
}

export function meter() {
  let previous = null
  let openingInput = null
  return {
    get total() { return previous },
    get openingInput() { return openingInput },
    observe(tokenUsage) {
      const next = usage(tokenUsage?.total)
      if (previous && Object.keys(next).some(k => next[k] < previous[k])) {
        throw new Error('Codex usage counters moved backwards.')
      }
      if (!previous && next.cost > 0) {
        // If notifications were coalesced, the earliest input cannot be recovered.
        if (tokenUsage.last) {
          const last = usage(tokenUsage.last)
          if (Object.keys(next).every(k => next[k] === last[k])) openingInput = next.input + next.cacheWrite
        }
      }
      if (next.cost > 0) previous = next
    },
  }
}
