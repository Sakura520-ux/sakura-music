/* Sakura 免费免 Key 声纹提取引擎（纯 JS / 零依赖 / 16kHz Mono Int16 PCM -> Shazam Signature）
 * 桌面 Electron 与 Android Capacitor WebView 通用
 */
(function (root) {
  "use strict";

  const DATA_URI_PREFIX = "data:audio/vnd.shazam.sig;base64,";

  // 2048 点精确 Hanning 窗（与 Shazam 算法 100% 吻合：hann(2050)[1:-1]）
  const HANNING_2048 = new Float64Array(2048);
  for (let i = 0; i < 2048; i++) {
    HANNING_2048[i] = 0.5 * (1 - Math.cos((2 * Math.PI * (i + 1)) / 2049));
  }

  // CRC32 查找表
  const CRC32_TABLE = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    CRC32_TABLE[n] = c >>> 0;
  }

  function crc32Bytes(arr, startOffset) {
    let crc = 0xffffffff;
    for (let i = startOffset; i < arr.length; i++) {
      crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ arr[i]) & 0xff];
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  // 预计算 2048 点 Radix-2 FFT 旋转因子与位反转表（极致性能，手机端 6 秒音频仅需 ~60ms）
  const FFT_N = 2048;
  const BIT_REV = new Uint16Array(FFT_N);
  for (let i = 0; i < FFT_N; i++) {
    let x = i;
    let r = 0;
    for (let b = 0; b < 11; b++) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    BIT_REV[i] = r;
  }
  const COS_TBL = new Float64Array(FFT_N / 2);
  const SIN_TBL = new Float64Array(FFT_N / 2);
  for (let i = 0; i < FFT_N / 2; i++) {
    const ang = (-2 * Math.PI * i) / FFT_N;
    COS_TBL[i] = Math.cos(ang);
    SIN_TBL[i] = Math.sin(ang);
  }

  const fftRe = new Float64Array(FFT_N);
  const fftIm = new Float64Array(FFT_N);

  function computeRealFftPower(windowed2048, outPower1025) {
    for (let i = 0; i < FFT_N; i++) {
      const r = BIT_REV[i];
      fftRe[r] = windowed2048[i];
      fftIm[r] = 0;
    }
    for (let size = 2; size <= FFT_N; size <<= 1) {
      const half = size >> 1;
      const step = FFT_N / size;
      for (let i = 0; i < FFT_N; i += size) {
        let k = 0;
        for (let j = i; j < i + half; j++) {
          const wr = COS_TBL[k];
          const wi = SIN_TBL[k];
          const tr = wr * fftRe[j + half] - wi * fftIm[j + half];
          const ti = wr * fftIm[j + half] + wi * fftRe[j + half];
          fftRe[j + half] = fftRe[j] - tr;
          fftIm[j + half] = fftIm[j] - ti;
          fftRe[j] += tr;
          fftIm[j] += ti;
          k += step;
        }
      }
    }
    const scale = 1 / (1 << 17);
    for (let i = 0; i <= 1024; i++) {
      const e = (fftRe[i] * fftRe[i] + fftIm[i] * fftIm[i]) * scale;
      outPower1025[i] = e > 1e-10 ? e : 1e-10;
    }
  }

  function pyMod(a, b) {
    const m = a % b;
    return m >= 0 ? m : m + b;
  }

  function pushUint32LE(buf, val) {
    const v = val >>> 0;
    buf.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
  }

  function pushInt32LE(buf, val) {
    const v = val | 0;
    buf.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
  }

  function pushInt16LE(buf, val) {
    const v = val | 0;
    buf.push(v & 0xff, (v >>> 8) & 0xff);
  }

  function bytesToBase64(bytes) {
    if (typeof Buffer !== "undefined") {
      return Buffer.from(bytes).toString("base64");
    }
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.slice(i, i + chunk));
    }
    return btoa(bin);
  }

  function generateSignature(s16leMonoSamples) {
    if (!s16leMonoSamples || s16leMonoSamples.length < 16000) {
      throw new Error("录制时长过短，请靠近音源重试");
    }
    let samples = s16leMonoSamples;
    const maxSamples = 12 * 16000;
    if (samples.length > maxSamples) {
      const mid = Math.floor(samples.length / 2);
      samples = samples.subarray
        ? samples.subarray(mid - 6 * 16000, mid + 6 * 16000)
        : samples.slice(mid - 6 * 16000, mid + 6 * 16000);
    }

    const ringSamples = new Int16Array(2048);
    let ringPos = 0;
    const fftOutputs = Array.from({ length: 256 }, () => new Float32Array(1025));
    let fftPos = 0;
    const spreadOutputs = Array.from({ length: 256 }, () => new Float32Array(1025));
    let spreadPos = 0;
    let numSpreadDone = 0;
    const windowed = new Float64Array(2048);

    // band: 0 (_250_520), 1 (_520_1450), 2 (_1450_3500), 3 (_3500_5500)
    const bandPeaks = [[], [], [], []];

    const neighborOffsets = [-10, -7, -4, -3, 1, 2, 5, 8];
    const otherOffsets = [-53, -45, 165, 172, 179, 186, 193, 200, 214, 221, 228, 235, 242, 249];
    const formerOffsets = [-1, -3, -6];

    for (let offset = 0; offset < samples.length; offset += 128) {
      const end = Math.min(offset + 128, samples.length);
      for (let k = offset; k < end; k++) {
        ringSamples[ringPos] = samples[k];
        ringPos = (ringPos + 1) & 2047;
      }
      // 1. 加 Hanning 窗并做 2048 点 FFT
      let wIdx = 0;
      for (let k = ringPos; k < 2048; k++) windowed[wIdx++] = ringSamples[k] * HANNING_2048[wIdx - 1];
      for (let k = 0; k < ringPos; k++) windowed[wIdx++] = ringSamples[k] * HANNING_2048[wIdx - 1];

      const curFft = fftOutputs[pyMod(fftPos++, 256)];
      computeRealFftPower(windowed, curFft);

      // 2. Peak Spreading
      const originLast = fftOutputs[pyMod(fftPos - 1, 256)];
      const spreadLast = spreadOutputs[pyMod(spreadPos, 256)];
      spreadLast.set(originLast);
      for (let p = 0; p <= 1022; p++) {
        const a = spreadLast[p];
        const b = spreadLast[p + 1];
        const c = spreadLast[p + 2];
        spreadLast[p] = a >= b ? (a >= c ? a : c) : b >= c ? b : c;
      }
      for (let f = 0; f < 3; f++) {
        const former = spreadOutputs[pyMod(spreadPos + formerOffsets[f], 256)];
        for (let p = 0; p <= 1024; p++) {
          if (spreadLast[p] > former[p]) former[p] = spreadLast[p];
        }
      }
      spreadPos++;
      numSpreadDone++;

      // 3. Peak Recognition
      if (numSpreadDone >= 46) {
        const fftMinus46 = fftOutputs[pyMod(fftPos - 46, 256)];
        const fftMinus49 = spreadOutputs[pyMod(spreadPos - 49, 256)];
        for (let bin = 10; bin <= 1014; bin++) {
          const val = fftMinus46[bin];
          if (val >= 1 / 64 && val >= fftMinus49[bin - 1]) {
            let maxN = 0;
            for (let n = 0; n < neighborOffsets.length; n++) {
              const cand = fftMinus49[bin + neighborOffsets[n]];
              if (cand > maxN) maxN = cand;
            }
            if (val > maxN) {
              let maxOther = maxN;
              for (let o = 0; o < otherOffsets.length; o++) {
                const cand = spreadOutputs[pyMod(spreadPos + otherOffsets[o], 256)][bin - 1];
                if (cand > maxOther) maxOther = cand;
              }
              if (val > maxOther) {
                const fftNum = numSpreadDone - 46;
                const pm = Math.log(Math.max(1 / 64, val)) * 1477.3 + 6144;
                const pmB = Math.log(Math.max(1 / 64, fftMinus46[bin - 1])) * 1477.3 + 6144;
                const pmA = Math.log(Math.max(1 / 64, fftMinus46[bin + 1])) * 1477.3 + 6144;
                const pv1 = pm * 2 - pmB - pmA;
                if (pv1 <= 0) continue;
                const pv2 = ((pmA - pmB) * 32) / pv1;
                const corrBin = ((bin * 64 + pv2) & 0xffff) >>> 0;
                const freqHz = corrBin * (16000 / 2 / 1024 / 64);
                let band = -1;
                if (freqHz >= 250 && freqHz < 520) band = 0;
                else if (freqHz >= 520 && freqHz < 1450) band = 1;
                else if (freqHz >= 1450 && freqHz < 3500) band = 2;
                else if (freqHz >= 3500 && freqHz <= 5500) band = 3;
                if (band >= 0) {
                  bandPeaks[band].push({
                    fftPassNumber: fftNum,
                    peakMagnitude: Math.round(pm) & 0xffff,
                    correctedPeakFrequencyBin: Math.round(corrBin),
                  });
                }
              }
            }
          }
        }
      }
    }

    // 4. TLV 二进制签名编码（完全符合 Shazam 协议）
    const contentsBuf = [];
    for (let band = 0; band < 4; band++) {
      const peaks = bandPeaks[band];
      if (!peaks.length) continue;
      const peaksBuf = [];
      let prevPass = 0;
      for (let i = 0; i < peaks.length; i++) {
        const pk = peaks[i];
        if (pk.fftPassNumber < prevPass) continue;
        if (pk.fftPassNumber - prevPass >= 0xff) {
          peaksBuf.push(0xff);
          pushInt32LE(peaksBuf, pk.fftPassNumber);
          prevPass = pk.fftPassNumber;
        }
        peaksBuf.push(pk.fftPassNumber - prevPass);
        pushInt16LE(peaksBuf, pk.peakMagnitude - 1);
        pushInt16LE(peaksBuf, pk.correctedPeakFrequencyBin - 1);
        prevPass = pk.fftPassNumber;
      }
      pushInt32LE(contentsBuf, 0x60030040 + band);
      pushInt32LE(contentsBuf, peaksBuf.length);
      for (let i = 0; i < peaksBuf.length; i++) contentsBuf.push(peaksBuf[i]);
      const pad = 4 - (peaksBuf.length % 4);
      if (pad < 4) {
        for (let i = 0; i < pad; i++) contentsBuf.push(0);
      }
    }

    const totalSamples = samples.length;
    const headerFields = {
      magic1: 0xcafe2580,
      crc32: 0,
      sizeMinusHeader: contentsBuf.length + 8,
      magic2: 0x94119c00,
      shiftedSampleRateId: 3 << 27, // 16000Hz = SampleRate._16000 (3)
      numberSamplesPlusDividedSampleRate: Math.round(totalSamples + 16000 * 0.24),
      fixedValue: (15 << 19) + 0x40000,
    };

    const writeHeader = (h) => {
      const b = [];
      pushUint32LE(b, h.magic1);
      pushUint32LE(b, h.crc32);
      pushUint32LE(b, h.sizeMinusHeader);
      pushUint32LE(b, h.magic2);
      pushUint32LE(b, 0);
      pushUint32LE(b, 0);
      pushUint32LE(b, 0);
      pushUint32LE(b, h.shiftedSampleRateId);
      pushUint32LE(b, 0);
      pushUint32LE(b, 0);
      pushUint32LE(b, h.numberSamplesPlusDividedSampleRate);
      pushUint32LE(b, h.fixedValue);
      return b;
    };

    const fullBuf = writeHeader(headerFields);
    pushInt32LE(fullBuf, 0x40000000);
    pushInt32LE(fullBuf, contentsBuf.length + 8);
    for (let i = 0; i < contentsBuf.length; i++) fullBuf.push(contentsBuf[i]);

    headerFields.crc32 = crc32Bytes(fullBuf, 8);
    const finalHeader = writeHeader(headerFields);
    for (let i = 0; i < finalHeader.length; i++) fullBuf[i] = finalHeader[i];

    return {
      uri: DATA_URI_PREFIX + bytesToBase64(fullBuf),
      samplems: Math.round((totalSamples / 16000) * 1000),
      peakCount: bandPeaks.reduce((acc, a) => acc + a.length, 0),
    };
  }

  // 将任意采样率 Float32Array 重采样为 16kHz Int16Array（供电脑端浏览器录音使用）
  function resampleFloat32ToInt16_16k(float32, srcSampleRate) {
    const targetRate = 16000;
    const ratio = srcSampleRate / targetRate;
    const outLen = Math.floor(float32.length / ratio);
    const out = new Int16Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = float32[idx] || 0;
      const s1 = float32[Math.min(idx + 1, float32.length - 1)] || 0;
      const v = s0 + (s1 - s0) * frac;
      const clamped = v < -1 ? -1 : v > 1 ? 1 : v;
      out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    }
    return out;
  }

  const api = { generateSignature, resampleFloat32ToInt16_16k };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.SakuraShazamFP = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
