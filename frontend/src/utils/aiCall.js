// Pure helpers for the AI call panel, kept free of Vue so they can be unit-tested.

/** Split "Assistant: …" / "Recipient: …" transcript lines into chat bubbles. */
export function transcriptTurns(transcript) {
  const turns = []
  for (const line of String(transcript || '').split('\n')) {
    const text = line.trim()
    if (!text) continue
    const match = text.match(/^(assistant|recipient|system)\s*:\s*(.*)$/i)
    if (!match) {
      if (turns.length) turns[turns.length - 1].text += ` ${text}`
      continue
    }
    const speaker = match[1].toLowerCase()
    if (!match[2]) continue
    const last = turns[turns.length - 1]
    if (last?.speaker === speaker) last.text += ` ${match[2]}`
    else turns.push({ speaker, text: match[2] })
  }
  return turns
}

export function clock(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}
