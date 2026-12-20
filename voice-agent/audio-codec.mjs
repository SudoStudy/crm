// Telephone audio uses G.711 mu-law; Live uses mono signed PCM16 little-endian.
export function decodeMulaw(bytes) {
  const pcm = Buffer.alloc(bytes.length * 2);
  for (let i = 0; i < bytes.length; i++) {
    const value = ~bytes[i] & 255;
    const magnitude = (((value & 15) << 3) + 132) << ((value >> 4) & 7);
    pcm.writeInt16LE(value & 128 ? 132 - magnitude : magnitude - 132, i * 2);
  }
  return pcm;
}
export function encodeMulaw(pcm) {
  const bytes = Buffer.alloc(Math.floor(pcm.length / 2));
  for (let i = 0; i < bytes.length; i++) {
    let sample = pcm.readInt16LE(i * 2);
    const sign = sample < 0 ? 128 : 0;
    sample = Math.min(32635, Math.abs(sample)) + 132;
    let exponent = 7;
    for (let mask = 16384; exponent > 0 && !(sample & mask); mask >>= 1)
      exponent--;
    bytes[i] =
      ~(sign | (exponent << 4) | ((sample >> (exponent + 3)) & 15)) & 255;
  }
  return bytes;
}
// Area averaging provides a low-pass filter when reducing sample rates. Fractional
// bucket and byte state survive arbitrary network chunk boundaries.
export class PcmResampler {
  constructor(inputRate, outputRate) {
    if (
      !Number.isInteger(inputRate) ||
      !Number.isInteger(outputRate) ||
      inputRate < 1 ||
      outputRate < 1
    )
      throw new Error("Invalid audio rate");
    this.inputRate = inputRate;
    this.outputRate = outputRate;
    this.area = 0;
    this.fill = 0;
    this.pending = Buffer.alloc(0);
  }
  push(bytes) {
    const input = this.pending.length
      ? Buffer.concat([this.pending, bytes])
      : bytes;
    this.pending =
      input.length % 2 ? input.subarray(input.length - 1) : Buffer.alloc(0);
    const samples = [];
    for (let i = 0; i + 1 < input.length; i += 2) {
      const sample = input.readInt16LE(i);
      let remaining = this.outputRate;
      while (remaining > 0) {
        const weight = Math.min(remaining, this.inputRate - this.fill);
        this.area += sample * weight;
        this.fill += weight;
        remaining -= weight;
        if (this.fill === this.inputRate) {
          samples.push(
            Math.max(
              -32768,
              Math.min(32767, Math.round(this.area / this.inputRate)),
            ),
          );
          this.area = 0;
          this.fill = 0;
        }
      }
    }
    const result = Buffer.alloc(samples.length * 2);
    samples.forEach((sample, i) => result.writeInt16LE(sample, i * 2));
    return result;
  }
}
