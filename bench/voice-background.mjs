// Same stationary noise for every frame offset. Apply before padding so
// the original splice, noise and utterance stay together across phases.
export function mixBackground(pcm, seed = 317) {
  for (let i = 0; i < pcm.length; i += 2) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    const sample = pcm.readInt16LE(i) + Math.round((seed / 2 ** 32 - 0.5) * 340)
    pcm.writeInt16LE(Math.max(-32768, Math.min(32767, sample)), i)
  }
}
