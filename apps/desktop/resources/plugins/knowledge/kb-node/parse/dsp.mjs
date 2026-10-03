// kb-node/parse/dsp.mjs — whisper log-mel frontend (Bluestein rFFT, no deps).
// Ported verbatim from the S3 spike (docs/plans/kb-audio-spike.md §4.1); the
// output matches HF WhisperFeatureExtractor to ~1e-7.

function fftRadix2(re, im, inverse) {
  const n = re.length
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]] }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (inverse ? 2 : -2) * Math.PI / len
    const wr = Math.cos(ang), wi = Math.sin(ang)
    for (let i = 0; i < n; i += len) {
      let cwr = 1, cwi = 0
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k], ui = im[i + k]
        const vr = re[i + k + len / 2] * cwr - im[i + k + len / 2] * cwi
        const vi = re[i + k + len / 2] * cwi + im[i + k + len / 2] * cwr
        re[i + k] = ur + vr; im[i + k] = ui + vi
        re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi
        const nwr = cwr * wr - cwi * wi
        cwi = cwr * wi + cwi * wr; cwr = nwr
      }
    }
  }
  if (inverse) { for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n } }
}

/** FFT of arbitrary length N (power-of-two fast path, Bluestein otherwise). */
export function fft(reIn, imIn) {
  const n = reIn.length
  if ((n & (n - 1)) === 0) {
    const re = Float64Array.from(reIn), im = Float64Array.from(imIn)
    fftRadix2(re, im, false)
    return { re, im }
  }
  let m = 1
  while (m < 2 * n - 1) m <<= 1
  const cosT = new Float64Array(n), sinT = new Float64Array(n)
  for (let k = 0; k < n; k++) {
    const jk = (k * k) % (2 * n)
    const ang = (jk <= n ? jk : jk - 2 * n) * Math.PI / n
    cosT[k] = Math.cos(ang); sinT[k] = Math.sin(ang)
  }
  const ar = new Float64Array(m), ai = new Float64Array(m)
  const br = new Float64Array(m), bi = new Float64Array(m)
  for (let k = 0; k < n; k++) {
    ar[k] = reIn[k] * cosT[k] + imIn[k] * sinT[k]
    ai[k] = -reIn[k] * sinT[k] + imIn[k] * cosT[k]
    br[k] = cosT[k]; bi[k] = sinT[k]
    if (k) { br[m - k] = cosT[k]; bi[m - k] = sinT[k] }
  }
  fftRadix2(ar, ai, false); fftRadix2(br, bi, false)
  for (let k = 0; k < m; k++) {
    const xr = ar[k] * br[k] - ai[k] * bi[k]
    const xi = ar[k] * bi[k] + ai[k] * br[k]
    ar[k] = xr; ai[k] = xi
  }
  fftRadix2(ar, ai, true)
  const re = new Float64Array(n), im = new Float64Array(n)
  for (let k = 0; k < n; k++) {
    re[k] = ar[k] * cosT[k] + ai[k] * sinT[k]
    im[k] = -ar[k] * sinT[k] + ai[k] * cosT[k]
  }
  return { re, im }
}

export function hann(N) {
  const w = new Float64Array(N)
  for (let i = 0; i < N; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N)
  return w
}

export function hzToMel(f) {
  const fMin = 0, fSp = 200 / 3
  const minLogHz = 1000, minLogMel = (minLogHz - fMin) / fSp
  const logstep = Math.log(6.4) / 27
  if (f >= minLogHz) return minLogMel + Math.log(f / minLogHz) / logstep
  return (f - fMin) / fSp
}
export function melToHz(m) {
  const fMin = 0, fSp = 200 / 3
  const minLogHz = 1000, minLogMel = (minLogHz - fMin) / fSp
  const logstep = Math.log(6.4) / 27
  if (m >= minLogMel) return minLogHz * Math.exp(logstep * (m - minLogMel))
  return fMin + fSp * m
}

export function melFilterBank(numFreqBins, numMels, minFreq, maxFreq, samplingRate) {
  const melMin = hzToMel(minFreq), melMax = hzToMel(maxFreq)
  const melPoints = new Float64Array(numMels + 2)
  for (let i = 0; i <= numMels + 1; i++) melPoints[i] = melMin + ((melMax - melMin) * i) / (numMels + 1)
  const freqPoints = Array.from(melPoints, melToHz)
  const binFreqs = new Float64Array(numFreqBins)
  for (let i = 0; i < numFreqBins; i++) binFreqs[i] = (samplingRate / 2 / (numFreqBins - 1)) * i
  const filters = []
  for (let m = 0; m < numMels; m++) {
    const lower = freqPoints[m], center = freqPoints[m + 1], upper = freqPoints[m + 2]
    const norm = 2 / (upper - lower)
    const f = new Float64Array(numFreqBins)
    for (let i = 0; i < numFreqBins; i++) {
      const x = binFreqs[i]
      let v = 0
      if (x >= lower && x <= center) v = (x - lower) / (center - lower || 1)
      else if (x > center && x <= upper) v = (upper - x) / (upper - center || 1)
      f[i] = v * norm
    }
    filters.push(f)
  }
  return filters
}

/** Whisper log-mel (featureSize x usedFrames, row-major). */
export function logMelSpectrogram(audio, { nFft = 400, hop = 160, nSamples = 480000, featureSize = 80, nbMaxFrames = 3000 } = {}) {
  const win = hann(nFft)
  const x = new Float64Array(nSamples)
  x.set(audio.subarray(0, Math.min(audio.length, nSamples)))
  const half = nFft >> 1
  const padded = new Float64Array(x.length + 2 * half)
  for (let i = 0; i < padded.length; i++) {
    let j = i - half
    if (j < 0) j = -j
    else if (j >= x.length) j = 2 * x.length - j - 2
    padded[i] = x[j] || 0
  }
  const nFramesRaw = 1 + Math.floor((padded.length - nFft) / hop)
  const power = []
  const re = new Float64Array(nFft), im = new Float64Array(nFft)
  for (let t = 0; t < nFramesRaw; t++) {
    const off = t * hop
    for (let i = 0; i < nFft; i++) { re[i] = padded[off + i] * win[i]; im[i] = 0 }
    const { re: cr, im: ci } = fft(re, im)
    const row = new Float64Array((nFft >> 1) + 1)
    for (let k = 0; k <= (nFft >> 1); k++) row[k] = cr[k] * cr[k] + ci[k] * ci[k]
    power.push(row)
  }
  const used = Math.min(nbMaxFrames, power.length - 1)
  const filters = melFilterBank((nFft >> 1) + 1, featureSize, 0, 8000, 16000)
  const flat = new Float32Array(featureSize * used)
  let maxVal = -Infinity
  const tmp = new Float64Array(featureSize * used)
  for (let m = 0; m < featureSize; m++) {
    const f = filters[m]
    for (let t = 0; t < used; t++) {
      const row = power[t]
      let s = 0
      for (let k = 0; k < row.length; k++) s += f[k] * row[k]
      const v = Math.log10(Math.max(s, 1e-10))
      tmp[m * used + t] = v
      if (v > maxVal) maxVal = v
    }
  }
  const floor = maxVal - 8.0
  for (let i = 0; i < tmp.length; i++) flat[i] = (Math.max(tmp[i], floor) + 4.0) / 4.0
  return { data: flat, dims: [featureSize, used] }
}
