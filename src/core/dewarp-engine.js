/**
 * dewarp-engine.js — Perspektif düzeltme, eğri sayfa düzleştirme ve gölge temizleme.
 *
 * Tüm aşamalar saf JavaScript ile çalışır (sunucu ya da harici kütüphane yok).
 * Girdi/çıktı: { data: Uint8ClampedArray (RGBA), width, height } biçimindedir;
 * tarayıcıda `new ImageData(data, width, height)` ile kullanılabilir.
 */

const MAX_EDGE = 2200;
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

/** Köşeleri [sol üst, sağ üst, sağ alt, sol alt] sırasına koyar. */
export function orderCorners(points) {
  if (!points || points.length !== 4) throw new Error('Dört köşe gerekli');
  const pts = points.map((point) => ({ x: Number(point.x), y: Number(point.y) }));
  const bySum = (a, b) => a.x + a.y - (b.x + b.y);
  const byDiff = (a, b) => a.x - a.y - (b.x - b.y);
  const topLeft = [...pts].sort(bySum)[0];
  const bottomRight = [...pts].sort(bySum)[3];
  const topRight = [...pts].sort(byDiff)[3];
  const bottomLeft = [...pts].sort(byDiff)[0];
  return [topLeft, topRight, bottomRight, bottomLeft];
}

export function polygonArea(points) {
  let area = 0;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const q = points[(i + 1) % points.length];
    area += p.x * q.y - q.x * p.y;
  }
  return Math.abs(area) / 2;
}

function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** 8x8 doğrusal sistemi Gauss-Jordan ile çözer. */
function solveLinear(matrix, vector) {
  const n = vector.length;
  const A = matrix.map((row) => row.slice());
  const B = vector.slice();
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let row = col + 1; row < n; row++) {
      if (Math.abs(A[row][col]) > Math.abs(A[pivot][col])) pivot = row;
    }
    if (Math.abs(A[pivot][col]) < 1e-12) throw new Error('Tekil denklem sistemi');
    [A[col], A[pivot]] = [A[pivot], A[col]];
    [B[col], B[pivot]] = [B[pivot], B[col]];
    const divisor = A[col][col];
    for (let c = col; c < n; c++) A[col][c] /= divisor;
    B[col] /= divisor;
    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const factor = A[row][col];
      if (!factor) continue;
      for (let c = col; c < n; c++) A[row][c] -= factor * A[col][c];
      B[row] -= factor * B[col];
    }
  }
  return B;
}

/**
 * Düzlemsel eşlemeli homografi: from → to.
 * Dönüş: [h0..h7, 1] (9 sayı). x' = (h0x + h1y + h2) / (h6x + h7y + 1)
 */
export function computeHomography(from, to) {
  const A = [];
  const B = [];
  for (let i = 0; i < 4; i++) {
    const { x, y } = from[i];
    const { x: u, y: v } = to[i];
    A.push([x, y, 1, 0, 0, 0, -x * u, -y * u]);
    B.push(u);
    A.push([0, 0, 0, x, y, 1, -x * v, -y * v]);
    B.push(v);
  }
  const h = solveLinear(A, B);
  return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
}

/** Gri tonlamalı küçültülmüş görüntü üretir (kenar algılama için). */
function downscaleGray(imageData, targetWidth) {
  const { data, width, height } = imageData;
  const scale = Math.min(1, targetWidth / width);
  const outWidth = Math.max(24, Math.round(width * scale));
  const outHeight = Math.max(24, Math.round(height * scale));
  const gray = new Float32Array(outWidth * outHeight);
  const sx = width / outWidth;
  const sy = height / outHeight;
  for (let y = 0; y < outHeight; y++) {
    const py = Math.min(height - 1, Math.floor((y + 0.5) * sy));
    const row = py * width * 4;
    for (let x = 0; x < outWidth; x++) {
      const px = Math.min(width - 1, Math.floor((x + 0.5) * sx));
      const p = row + px * 4;
      gray[y * outWidth + x] = data[p] * 0.299 + data[p + 1] * 0.587 + data[p + 2] * 0.114;
    }
  }
  return { gray, width: outWidth, height: outHeight };
}

function otsu(gray) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < gray.length; i++) hist[clamp(Math.round(gray[i]), 0, 255)]++;
  const total = gray.length;
  let sumAll = 0;
  for (let i = 0; i < 256; i++) sumAll += i * hist[i];
  let sumBack = 0;
  let weightBack = 0;
  let best = -1;
  let threshold = 127;
  for (let t = 0; t < 256; t++) {
    weightBack += hist[t];
    if (!weightBack) continue;
    const weightFore = total - weightBack;
    if (!weightFore) break;
    sumBack += t * hist[t];
    const mB = sumBack / weightBack;
    const mF = (sumAll - sumBack) / weightFore;
    const between = weightBack * weightFore * (mB - mF) ** 2;
    if (between > best) {
      best = between;
      threshold = t;
    }
  }
  return threshold;
}

/**
 * Parlak sayfanın sınır dörtgenini tahmin eder.
 * Dönüş: normalize köşeler [{x,y}×4] veya null.
 */
export function detectQuad(imageData, targetWidth = 160) {
  const { gray, width, height } = downscaleGray(imageData, targetWidth);
  let min = 255;
  let max = 0;
  for (let i = 0; i < gray.length; i++) {
    if (gray[i] < min) min = gray[i];
    if (gray[i] > max) max = gray[i];
  }
  if (max - min < 28) return null;
  const threshold = clamp(otsu(gray), min + 6, max - 4);
  const mask = new Uint8Array(width * height);
  let count = 0;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const i = row + x;
      if (gray[i] <= threshold) continue;
      let neighbours = 0;
      if (x > 0 && gray[i - 1] > threshold) neighbours++;
      if (x < width - 1 && gray[i + 1] > threshold) neighbours++;
      if (y > 0 && gray[i - width] > threshold) neighbours++;
      if (y < height - 1 && gray[i + width] > threshold) neighbours++;
      if (neighbours >= 3) {
        mask[i] = 1;
        count++;
      }
    }
  }
  const ratio = count / (width * height);
  if (ratio < 0.04) return null;
  if (ratio >= 0.97) {
    return [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 1, y: 1 },
      { x: 0, y: 1 },
    ];
  }
  let corners = null;
  let minSum = Infinity;
  let maxDiff = -Infinity;
  let maxSum = -Infinity;
  let minDiff = Infinity;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!mask[y * width + x]) continue;
      const sum = x + y;
      const diff = x - y;
      if (sum < minSum) {
        minSum = sum;
        corners = { ...(corners || {}), tl: [x, y] };
      }
      if (diff > maxDiff) {
        maxDiff = diff;
        corners = { ...(corners || {}), tr: [x, y] };
      }
      if (sum > maxSum) {
        maxSum = sum;
        corners = { ...(corners || {}), br: [x, y] };
      }
      if (diff < minDiff) {
        minDiff = diff;
        corners = { ...(corners || {}), bl: [x, y] };
      }
    }
  }
  if (!corners || !corners.tl || !corners.tr || !corners.br || !corners.bl) return null;
  const raw = [corners.tl, corners.tr, corners.br, corners.bl];
  const cx = raw.reduce((acc, point) => acc + point[0], 0) / 4;
  const cy = raw.reduce((acc, point) => acc + point[1], 0) / 4;
  const grow = 1.015;
  const quad = raw.map(([x, y]) => ({
    x: clamp((cx + (x - cx) * grow + 0.5) / width, 0, 1),
    y: clamp((cy + (y - cy) * grow + 0.5) / height, 0, 1),
  }));
  if (polygonArea(quad) < 0.06) return null;
  return quad;
}

function isNearFrame(corners, tolerance = 0.03) {
  const expected = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];
  return corners.every(
    (point, index) =>
      Math.abs(point.x - expected[index][0]) <= tolerance &&
      Math.abs(point.y - expected[index][1]) <= tolerance,
  );
}

/**
 * Perspektif düzeltme: normalize köşelerle verilen sayfayı dikdörtgene açar.
 * Dönüş: { data, width, height }.
 */
export function perspectiveCorrect(imageData, corners, options = {}) {
  const maxEdge = options.maxEdge || MAX_EDGE;
  const { data, width: sw, height: sh } = imageData;
  const quadPx = orderCorners(corners).map((point) => ({
    x: point.x * (sw - 1),
    y: point.y * (sh - 1),
  }));

  let outWidth = Math.round((dist(quadPx[0], quadPx[1]) + dist(quadPx[3], quadPx[2])) / 2);
  let outHeight = Math.round((dist(quadPx[0], quadPx[3]) + dist(quadPx[1], quadPx[2])) / 2);
  outWidth = Math.max(32, outWidth);
  outHeight = Math.max(32, outHeight);
  const scale = Math.min(1, maxEdge / Math.max(outWidth, outHeight));
  outWidth = Math.max(32, Math.round(outWidth * scale));
  outHeight = Math.max(32, Math.round(outHeight * scale));

  const dst = [
    { x: 0, y: 0 },
    { x: outWidth, y: 0 },
    { x: outWidth, y: outHeight },
    { x: 0, y: outHeight },
  ];
  const h = computeHomography(dst, quadPx);
  const out = new Uint8ClampedArray(outWidth * outHeight * 4);

  for (let y = 0; y < outHeight; y++) {
    const ax = h[1] * y + h[2];
    const ay = h[4] * y + h[5];
    const az = h[7] * y + 1;
    for (let x = 0; x < outWidth; x++) {
      const denom = h[6] * x + az;
      const sx = (h[0] * x + ax) / denom;
      const sy = (h[3] * x + ay) / denom;
      const oi = (y * outWidth + x) * 4;
      if (sx < 0 || sy < 0 || sx > sw - 1 || sy > sh - 1) {
        out[oi] = 255;
        out[oi + 1] = 255;
        out[oi + 2] = 255;
        out[oi + 3] = 255;
        continue;
      }
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const fx = sx - x0;
      const fy = sy - y0;
      const x1 = Math.min(sw - 1, x0 + 1);
      const y1 = Math.min(sh - 1, y0 + 1);
      const i00 = (y0 * sw + x0) * 4;
      const i10 = (y0 * sw + x1) * 4;
      const i01 = (y1 * sw + x0) * 4;
      const i11 = (y1 * sw + x1) * 4;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;
      out[oi] = data[i00] * w00 + data[i10] * w10 + data[i01] * w01 + data[i11] * w11;
      out[oi + 1] = data[i00 + 1] * w00 + data[i10 + 1] * w10 + data[i01 + 1] * w01 + data[i11 + 1] * w11;
      out[oi + 2] = data[i00 + 2] * w00 + data[i10 + 2] * w10 + data[i01 + 2] * w01 + data[i11 + 2] * w11;
      out[oi + 3] = 255;
    }
  }
  return { data: out, width: outWidth, height: outHeight };
}

function fitQuadratic(xs, ys, weights = null) {
  // y = a + b x + c x²  (ağırlıklı en küçük kareler)
  const n = xs.length;
  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  let s3 = 0;
  let s4 = 0;
  let t0 = 0;
  let t1 = 0;
  let t2 = 0;
  for (let i = 0; i < n; i++) {
    const x = xs[i];
    const x2 = x * x;
    const w = weights ? Math.max(1e-6, weights[i]) : 1;
    s0 += w;
    s1 += w * x;
    s2 += w * x2;
    s3 += w * x2 * x;
    s4 += w * x2 * x2;
    t0 += w * ys[i];
    t1 += w * x * ys[i];
    t2 += w * x2 * ys[i];
  }
  try {
    const [a, b, c] = solveLinear(
      [
        [s0, s1, s2],
        [s1, s2, s3],
        [s2, s3, s4],
      ],
      [t0, t1, t2],
    );
    return { a, b, c };
  } catch {
    return { a: t0 / Math.max(1, s0), b: 0, c: 0 };
  }
}

function evalQuadratic(fit, x) {
  return fit.a + fit.b * x + fit.c * x * x;
}

function median3(values) {
  return values.map((value, index) => {
    if (index === 0 || index === values.length - 1) return value;
    return [values[index - 1], value, values[index + 1]].sort((a, b) => a - b)[1];
  });
}

/**
 * Eğri sayfa düzleştirme: metin satırlarının kolon kolon dikey kaymasını
 * korelasyonla kestirir, ikinci derece eğri oturtur ve görüntüyü geri kaydırır.
 * Kitap modunda omurga kaynaklı "gülümseme" eğrilmesini düzeltir.
 */
export function flattenCurve(imageData, options = {}) {
  const { data, width, height } = imageData;
  const stripCount = options.strips || 20;
  const maxShiftRatio = options.maxShiftRatio || 0.06;
  const original = { data, width, height };

  const targetWidth = 400;
  const scale = Math.min(1, targetWidth / width);
  const dw = Math.max(48, Math.round(width * scale));
  const dh = Math.max(48, Math.round(height * scale));
  const gray = new Float32Array(dw * dh);
  for (let y = 0; y < dh; y++) {
    const py = Math.min(height - 1, Math.floor((y + 0.5) / scale));
    const row = py * width * 4;
    for (let x = 0; x < dw; x++) {
      const px = Math.min(width - 1, Math.floor((x + 0.5) / scale));
      const p = row + px * 4;
      gray[y * dw + x] = data[p] * 0.299 + data[p + 1] * 0.587 + data[p + 2] * 0.114;
    }
  }

  let mean = 0;
  for (let i = 0; i < gray.length; i++) mean += gray[i];
  mean /= gray.length;
  let variance = 0;
  for (let i = 0; i < gray.length; i++) variance += (gray[i] - mean) ** 2;
  const std = Math.sqrt(variance / gray.length);
  if (std < 8) return { imageData: original, applied: false, curve: 0 };

  const inkThreshold = mean - 0.42 * std;
  const globalProfile = new Float32Array(dh);
  let inkTotal = 0;
  for (let y = 0; y < dh; y++) {
    let count = 0;
    for (let x = 0; x < dw; x++) {
      if (gray[y * dw + x] < inkThreshold) count++;
    }
    globalProfile[y] = count;
    inkTotal += count;
  }
  const inkRatio = inkTotal / (dw * dh);
  if (inkRatio < 0.004 || inkRatio > 0.5) return { imageData: original, applied: false, curve: 0 };

  const maxShift = Math.max(2, Math.round(dh * maxShiftRatio));
  const stripWidth = dw / stripCount;
  const kept = [];
  for (let s = 0; s < stripCount; s++) {
    const x0 = Math.round(s * stripWidth);
    const x1 = Math.max(x0 + 1, Math.round((s + 1) * stripWidth));
    const profile = new Float32Array(dh);
    let stripInk = 0;
    for (let y = 0; y < dh; y++) {
      let count = 0;
      for (let x = x0; x < x1; x++) {
        if (gray[y * dw + x] < inkThreshold) count++;
      }
      profile[y] = count;
      stripInk += count;
    }
    if (stripInk < (x1 - x0) * dh * 0.004) continue;
    kept.push({ center: (x0 + x1) / 2, profile, ink: stripInk });
  }
  if (kept.length < 4) return { imageData: original, applied: false, curve: 0 };

  // Komşu şeritleri birbirine hizala ve kaymaları biriktir. Satır aralığından
  // küçük adımlarla ilerlemek, periyodik metinde yanlış satıra kilitlenmeyi önler.
  const maxStep = Math.max(2, Math.min(maxShift, Math.round(dh * 0.028)));
  const margin = maxStep + 2;
  const xs = [];
  const shifts = [];
  const weights = [];
  let cumulative = 0;
  for (let i = 0; i < kept.length; i++) {
    const entry = kept[i];
    xs.push((entry.center / dw) * 2 - 1);
    weights.push(Math.sqrt(entry.ink));
    if (i === 0) {
      shifts.push(0);
      continue;
    }
    const prev = kept[i - 1].profile;
    const cur = entry.profile;
    const scores = new Map();
    let bestStep = 0;
    let bestScore = -Infinity;
    for (let step = -maxStep; step <= maxStep; step++) {
      let dot = 0;
      for (let y = margin; y < dh - margin; y++) {
        dot += prev[y] * cur[y + step];
      }
      const score = dot - Math.abs(step) * 0.02 * (entry.ink / dh);
      scores.set(step, score);
      if (score > bestScore) {
        bestScore = score;
        bestStep = step;
      }
    }
    // Parabolik tepe kestirimi: tam piksel arası kayma daha yumuşak eğri verir.
    let refined = bestStep;
    if (bestStep > -maxStep && bestStep < maxStep) {
      const s0 = scores.get(bestStep - 1);
      const s2 = scores.get(bestStep + 1);
      const denom = s0 - 2 * bestScore + s2;
      if (denom < -1e-9) refined = bestStep + clamp((0.5 * (s0 - s2)) / denom, -0.5, 0.5);
    }
    cumulative += refined;
    shifts.push(cumulative);
  }

  const initial = fitQuadratic(xs, shifts, weights);
  // Aykırı şeritleri ele (metin olmayan bölgeler, fotoğraf vb.) ve yeniden oturt.
  const residuals = shifts.map((value, index) => Math.abs(value - evalQuadratic(initial, xs[index])));
  const sortedResiduals = [...residuals].sort((a, b) => a - b);
  const medianResidual = sortedResiduals[Math.floor(sortedResiduals.length / 2)] || 0;
  const tolerance = Math.max(1.2, medianResidual * 2.5);
  const keepX = [];
  const keepY = [];
  const keepW = [];
  for (let i = 0; i < xs.length; i++) {
    if (residuals[i] <= tolerance) {
      keepX.push(xs[i]);
      keepY.push(shifts[i]);
      keepW.push(weights[i]);
    }
  }
  let fit = keepX.length >= 5 ? fitQuadratic(keepX, keepY, keepW) : initial;
  // Ortalama kaymayı sıfırla: sayfa dikeyde ortada kalsın, kenarlarda boşluk oluşmasın.
  let meanShift = 0;
  for (let i = 0; i <= 20; i++) meanShift += evalQuadratic(fit, (i / 20) * 2 - 1);
  meanShift /= 21;
  fit = { a: fit.a - meanShift, b: fit.b, c: fit.c };

  let maxAbs = 0;
  for (let x = 0; x <= 20; x++) {
    const xn = (x / 20) * 2 - 1;
    maxAbs = Math.max(maxAbs, Math.abs(evalQuadratic(fit, xn)));
  }
  if (maxAbs < dh * 0.002) return { imageData: original, applied: false, curve: 0 };

  const out = new Uint8ClampedArray(data.length);
  for (let x = 0; x < width; x++) {
    const xn = ((x + 0.5) / width) * 2 - 1;
    const shift = evalQuadratic(fit, xn) / scale;
    for (let y = 0; y < height; y++) {
      const sy = clamp(y + shift, 0, height - 1);
      const y0 = Math.floor(sy);
      const y1 = Math.min(height - 1, y0 + 1);
      const fy = sy - y0;
      const oi = (y * width + x) * 4;
      const a = (y0 * width + x) * 4;
      const b = (y1 * width + x) * 4;
      out[oi] = data[a] + (data[b] - data[a]) * fy;
      out[oi + 1] = data[a + 1] + (data[b + 1] - data[a + 1]) * fy;
      out[oi + 2] = data[a + 2] + (data[b + 2] - data[a + 2]) * fy;
      out[oi + 3] = 255;
    }
  }
  return {
    imageData: { data: out, width, height },
    applied: true,
    curve: maxAbs / dh,
  };
}

function boxBlurGrid(grid, width, height, radius) {
  let source = grid;
  let temp = new Float32Array(width * height);
  let target = new Float32Array(width * height);
  for (let pass = 0; pass < 2; pass++) {
    // yatay
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let sum = 0;
        let count = 0;
        for (let k = -radius; k <= radius; k++) {
          const xx = clamp(x + k, 0, width - 1);
          sum += source[y * width + xx];
          count++;
        }
        temp[y * width + x] = sum / count;
      }
    }
    // dikey
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let sum = 0;
        let count = 0;
        for (let k = -radius; k <= radius; k++) {
          const yy = clamp(y + k, 0, height - 1);
          sum += temp[yy * width + x];
          count++;
        }
        target[y * width + x] = sum / count;
      }
    }
    [source, target] = [target, source];
  }
  // Her turda sonuç "source" tamponuna yazılır, ardından takas edilir.
  return source;
}

function percentileFromHistogram(hist, total, fraction) {
  let target = total * fraction;
  let acc = 0;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (acc >= target) return i;
  }
  return 255;
}

/**
 * Gölge temizleme + görüntü geliştirme:
 *  - Hücre bazlı zemin haritası (üst yüzdelik) çıkarır; sayfa zemini koyulaşmaz.
 *  - Pikselleri bu haritaya böler (retinex benzeri düzeltme).
 *  - Kağıdın renk tonunu nötrleştirir (sarılık/mavi ton dengesi).
 *  - Histogramdan kontrastı dengeler.
 *  - Unsharp mask ile metin kenarlarını keskinleştirir.
 * Dönüş: { data, width, height }.
 */
export function removeShadows(imageData, options = {}) {
  const target = options.target || 248;
  const backgroundPercentile = clamp(options.backgroundPercentile ?? 0.82, 0.5, 0.98);
  const sharpen = options.sharpen != null ? Number(options.sharpen) : 0.5;
  const balance = options.balance !== false;
  const { data, width, height } = imageData;

  const cell = Math.max(8, Math.round(Math.min(width, height) / 44));
  const gw = Math.ceil(width / cell);
  const gh = Math.ceil(height / cell);
  const grid = new Float32Array(gw * gh);
  const cellHist = new Uint32Array(256);
  for (let gy = 0; gy < gh; gy++) {
    const yStart = gy * cell;
    const yEnd = Math.min(height, yStart + cell);
    for (let gx = 0; gx < gw; gx++) {
      const xStart = gx * cell;
      const xEnd = Math.min(width, xStart + cell);
      cellHist.fill(0);
      let total = 0;
      for (let y = yStart; y < yEnd; y++) {
        let p = (y * width + xStart) * 4;
        for (let x = xStart; x < xEnd; x++, p += 4) {
          const lum = clamp(Math.round(data[p] * 0.299 + data[p + 1] * 0.587 + data[p + 2] * 0.114), 0, 255);
          cellHist[lum]++;
          total++;
        }
      }
      grid[gy * gw + gx] = total ? percentileFromHistogram(cellHist, total, backgroundPercentile) : 128;
    }
  }
  const illumination = boxBlurGrid(grid, gw, gh, 2);

  const out = new Uint8ClampedArray(data.length);
  const x0Cache = new Int32Array(width);
  const x1Cache = new Int32Array(width);
  const wxCache = new Float32Array(width);
  for (let x = 0; x < width; x++) {
    const fx = clamp((x + 0.5) / cell - 0.5, 0, gw - 1);
    const x0 = Math.floor(fx);
    x0Cache[x] = x0;
    x1Cache[x] = Math.min(gw - 1, x0 + 1);
    wxCache[x] = fx - x0;
  }
  for (let y = 0; y < height; y++) {
    const fy = clamp((y + 0.5) / cell - 0.5, 0, gh - 1);
    const y0 = Math.floor(fy);
    const y1 = Math.min(gh - 1, y0 + 1);
    const wy = fy - y0;
    for (let x = 0; x < width; x++) {
      const x0 = x0Cache[x];
      const x1 = x1Cache[x];
      const wx = wxCache[x];
      const top = illumination[y0 * gw + x0] * (1 - wx) + illumination[y0 * gw + x1] * wx;
      const bottom = illumination[y1 * gw + x0] * (1 - wx) + illumination[y1 * gw + x1] * wx;
      const bg = top * (1 - wy) + bottom * wy;
      const gain = clamp(target / Math.max(bg, 24), 0.55, 3.6);
      const o = (y * width + x) * 4;
      out[o] = data[o] * gain;
      out[o + 1] = data[o + 1] * gain;
      out[o + 2] = data[o + 2] * gain;
      out[o + 3] = 255;
    }
  }

  // Beyaz dengesi: parlak (kağıt) piksellerin üzerinden renk tonunu nötrleştir.
  if (balance) {
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    let count = 0;
    const step = Math.max(1, Math.floor((width * height) / 30000));
    for (let i = 0; i < width * height; i += step) {
      const p = i * 4;
      const lum = out[p] * 0.299 + out[p + 1] * 0.587 + out[p + 2] * 0.114;
      if (lum < 165) continue;
      sumR += out[p];
      sumG += out[p + 1];
      sumB += out[p + 2];
      count++;
    }
    if (count > 50) {
      const avg = (sumR + sumG + sumB) / (3 * count);
      const gainR = clamp(avg / Math.max(1, sumR / count), 0.82, 1.22);
      const gainB = clamp(avg / Math.max(1, sumB / count), 0.82, 1.22);
      if (Math.abs(gainR - 1) > 0.008 || Math.abs(gainB - 1) > 0.008) {
        for (let p = 0; p < out.length; p += 4) {
          out[p] = out[p] * gainR;
          out[p + 2] = out[p + 2] * gainB;
        }
      }
    }
  }

  // Kontrast germe: koyu ve açık uçları histogramdan belirle.
  const hist = new Uint32Array(256);
  let samples = 0;
  const step = Math.max(1, Math.floor((width * height) / 20000));
  for (let i = 0; i < width * height; i += step) {
    const p = i * 4;
    hist[clamp(Math.round(out[p] * 0.299 + out[p + 1] * 0.587 + out[p + 2] * 0.114), 0, 255)]++;
    samples++;
  }
  let low = percentileFromHistogram(hist, samples, 0.006);
  let high = percentileFromHistogram(hist, samples, 0.994);
  if (high - low < 40) {
    low = Math.max(0, low - 15);
    high = Math.min(255, high + 15);
  }
  const span = Math.max(1, high - low);
  const lut = new Uint8ClampedArray(256);
  for (let i = 0; i < 256; i++) {
    lut[i] = clamp(((i - low) * (250 - 14)) / span + 14, 0, 255);
  }
  for (let o = 0; o < out.length; o += 4) {
    out[o] = lut[out[o]];
    out[o + 1] = lut[out[o + 1]];
    out[o + 2] = lut[out[o + 2]];
  }

  // Unsharp mask: metin kenarlarını belirginleştir.
  if (sharpen > 0.01) {
    const n = width * height;
    const lum = new Float32Array(n);
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      lum[i] = out[p] * 0.299 + out[p + 1] * 0.587 + out[p + 2] * 0.114;
    }
    const blur = boxBlurGrid(lum, width, height, 1);
    const amount = clamp(sharpen, 0, 1.5);
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      const delta = (lum[i] - blur[i]) * amount;
      if (delta > -0.5 && delta < 0.5) continue;
      out[p] = clamp(out[p] + delta, 0, 255);
      out[p + 1] = clamp(out[p + 1] + delta, 0, 255);
      out[p + 2] = clamp(out[p + 2] + delta, 0, 255);
    }
  }
  return { data: out, width, height };
}

/**
 * Belge modu için ince eğiklik (skew) düzeltmesi: telefon tutuşundan kalan
 * ±4° eğikliği metin satırlarının yatay izdüşüm keskinliğine bakarak bulur.
 * Dönüş: { imageData, applied, angle }.
 */
export function deskew(imageData, options = {}) {
  const maxAngle = options.maxAngle ?? 4; // derece
  const { data, width, height } = imageData;
  const original = { data, width, height };
  if (Math.min(width, height) < 160) return { imageData: original, applied: false, angle: 0 };

  const targetWidth = 280;
  const scale = Math.min(1, targetWidth / width);
  const sw = Math.max(48, Math.round(width * scale));
  const sh = Math.max(48, Math.round(height * scale));
  const gray = new Float32Array(sw * sh);
  for (let y = 0; y < sh; y++) {
    const py = Math.min(height - 1, Math.floor((y + 0.5) / scale));
    const row = py * width * 4;
    for (let x = 0; x < sw; x++) {
      const px = Math.min(width - 1, Math.floor((x + 0.5) / scale));
      const p = row + px * 4;
      gray[y * sw + x] = data[p] * 0.299 + data[p + 1] * 0.587 + data[p + 2] * 0.114;
    }
  }
  let mean = 0;
  for (let i = 0; i < gray.length; i++) mean += gray[i];
  mean /= gray.length;
  let variance = 0;
  for (let i = 0; i < gray.length; i++) variance += (gray[i] - mean) ** 2;
  const std = Math.sqrt(variance / gray.length);
  if (std < 8) return { imageData: original, applied: false, angle: 0 };

  const inkThreshold = mean - 0.35 * std;
  const ink = [];
  for (let y = 0; y < sh; y++) {
    const row = y * sw;
    for (let x = 0; x < sw; x++) {
      if (gray[row + x] < inkThreshold) ink.push(x, y);
    }
  }
  if (ink.length < 400) return { imageData: original, applied: false, angle: 0 };

  const scoreAngle = (angle) => {
    const slope = Math.tan((angle * Math.PI) / 180);
    const bins = new Float32Array(sh + sw);
    const offset = sh * 0.25;
    for (let i = 0; i < ink.length; i += 2) {
      const bin = ink[i + 1] - ink[i] * slope;
      const index = Math.max(0, Math.min(bins.length - 2, Math.floor(bin + offset)));
      bins[index]++;
    }
    let sum = 0;
    for (let i = 0; i < bins.length; i++) sum += bins[i];
    let score = 0;
    for (let i = 0; i < bins.length; i++) score += (bins[i] * bins[i]) / (sum || 1);
    return score;
  };

  let bestAngle = 0;
  let bestScore = -Infinity;
  for (let angle = -maxAngle; angle <= maxAngle + 1e-9; angle += 0.5) {
    const score = scoreAngle(angle);
    if (score > bestScore) {
      bestScore = score;
      bestAngle = angle;
    }
  }
  const coarse = bestAngle;
  for (let step = -4; step <= 4; step++) {
    if (step === 0) continue;
    const angle = coarse + step * 0.1;
    if (Math.abs(angle) > maxAngle + 0.25) continue;
    const score = scoreAngle(angle);
    if (score > bestScore) {
      bestScore = score;
      bestAngle = angle;
    }
  }
  if (Math.abs(bestAngle) < 0.3) return { imageData: original, applied: false, angle: 0 };

  const rad = (bestAngle * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const cx = (width - 1) / 2;
  const cy = (height - 1) / 2;
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const dy = y - cy;
    for (let x = 0; x < width; x++) {
      const dx = x - cx;
      const sx = cos * dx - sin * dy + cx;
      const sy = sin * dx + cos * dy + cy;
      const oi = (y * width + x) * 4;
      if (sx < 0 || sy < 0 || sx > width - 1 || sy > height - 1) {
        out[oi] = 255;
        out[oi + 1] = 255;
        out[oi + 2] = 255;
        out[oi + 3] = 255;
        continue;
      }
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const fx = sx - x0;
      const fy = sy - y0;
      const x1 = Math.min(width - 1, x0 + 1);
      const y1 = Math.min(height - 1, y0 + 1);
      const i00 = (y0 * width + x0) * 4;
      const i10 = (y0 * width + x1) * 4;
      const i01 = (y1 * width + x0) * 4;
      const i11 = (y1 * width + x1) * 4;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;
      out[oi] = data[i00] * w00 + data[i10] * w10 + data[i01] * w01 + data[i11] * w11;
      out[oi + 1] = data[i00 + 1] * w00 + data[i10 + 1] * w10 + data[i01 + 1] * w01 + data[i11 + 1] * w11;
      out[oi + 2] = data[i00 + 2] * w00 + data[i10 + 2] * w10 + data[i01 + 2] * w01 + data[i11 + 2] * w11;
      out[oi + 3] = 255;
    }
  }
  return { imageData: { data: out, width, height }, applied: true, angle: bestAngle };
}

/**
 * İki sayfalık açılımın ortasındaki cilt oluğunu arar.
 * Dikey parlaklık profilinde orta bölgede, sayfa zemininden belirgin biçimde
 * koyu ve dar bir vadi bulur. Dönüş: oluğun normalize x konumu (0..1); açılım
 * değilse null.
 */
export function detectGutter(imageData) {
  const { data, width, height } = imageData || {};
  if (!data || width < 320 || height < 200) return null;
  const yStart = Math.floor(height * 0.14);
  const yEnd = Math.ceil(height * 0.86);
  const yStep = Math.max(1, Math.floor((yEnd - yStart) / 120));
  const cols = new Float32Array(width);
  for (let x = 0; x < width; x++) {
    let sum = 0;
    let count = 0;
    for (let y = yStart; y < yEnd; y += yStep) {
      const p = (y * width + x) * 4;
      sum += data[p] * 0.299 + data[p + 1] * 0.587 + data[p + 2] * 0.114;
      count++;
    }
    cols[x] = count ? sum / count : 0;
  }
  // Hafif yatay yumuşatma: tek piksel gürültüsü oluğu bölmesin.
  const smooth = new Float32Array(width);
  const radius = Math.max(1, Math.round(width * 0.003));
  let windowSum = 0;
  for (let x = 0; x <= radius && x < width; x++) windowSum += cols[x];
  for (let x = 0; x < width; x++) {
    const lo = Math.max(0, x - radius);
    const hi = Math.min(width - 1, x + radius);
    smooth[x] = windowSum / (hi - lo + 1);
    const outgoing = x - radius;
    const incoming = x + radius + 1;
    if (incoming < width) windowSum += cols[incoming];
    if (outgoing >= 0) windowSum -= cols[outgoing];
  }
  const band = (from, to) => {
    const a = Math.max(0, Math.floor(width * from));
    const b = Math.min(width, Math.ceil(width * to));
    let sum = 0;
    for (let x = a; x < b; x++) sum += smooth[x];
    return b > a ? sum / (b - a) : 0;
  };
  const leftLevel = band(0.1, 0.3);
  const rightLevel = band(0.7, 0.9);
  const pageLevel = Math.min(leftLevel, rightLevel);
  if (pageLevel < 60) return null;

  const start = Math.floor(width * 0.36);
  const end = Math.ceil(width * 0.64);
  let minX = -1;
  let minValue = Infinity;
  for (let x = start; x < end; x++) {
    if (smooth[x] < minValue) {
      minValue = smooth[x];
      minX = x;
    }
  }
  if (minX < 0) return null;
  const depth = pageLevel - minValue;
  if (depth < 26 || depth < pageLevel * 0.16) return null;

  // Oluk gölgesi dar olmalı; geniş koyu alan sayfa değil zemindir.
  const valleyLevel = pageLevel - depth * 0.45;
  let left = minX;
  let right = minX;
  while (left > 0 && smooth[left - 1] < valleyLevel) left--;
  while (right < width - 1 && smooth[right + 1] < valleyLevel) right++;
  if ((right - left + 1) / width > 0.16) return null;

  // Oluğun iki yanı da sayfa zeminine yakın olmalı (tek taraflı koyu bölge açılım değildir).
  const leftEdge = left / width;
  const rightEdge = (right + 1) / width;
  const nearLeft = band(Math.max(0, leftEdge - 0.06), Math.max(0, leftEdge - 0.015));
  const nearRight = band(Math.min(1, rightEdge + 0.015), Math.min(1, rightEdge + 0.06));
  if (nearLeft < pageLevel * 0.62 || nearRight < pageLevel * 0.62) return null;

  return (leftEdge + rightEdge) / 2;
}

/**
 * Görüntüyü cilt oluğundan iki sayfaya böler; oluk çevresindeki ince gölge
 * payını atar. Dönüş: [sol, sağ] {data, width, height}.
 */
export function splitSpread(imageData, gutterX) {
  const { data, width, height } = imageData;
  const split = clamp(Math.round(width * gutterX), 0, width);
  const inset = Math.max(2, Math.round(width * 0.005));
  const leftWidth = clamp(split - inset, 1, width - 1);
  const rightStart = clamp(split + inset, 1, width - 1);
  const rightWidth = Math.max(1, width - rightStart);
  const crop = (x0, partWidth) => {
    const out = new Uint8ClampedArray(partWidth * height * 4);
    for (let y = 0; y < height; y++) {
      const sourceStart = (y * width + x0) * 4;
      out.set(data.subarray(sourceStart, sourceStart + partWidth * 4), y * partWidth * 4);
    }
    return { data: out, width: partWidth, height };
  };
  return [crop(0, leftWidth), crop(rightStart, rightWidth)];
}

/**
 * Tam tarama hattı: perspektif → (kitap modunda) eğri düzleştirme → gölge temizleme.
 * @param {object} imageData {data,width,height}
 * @param {object} options corners (normalize), mode ('book'|'document'), shadow, flatten
 * @returns {{imageData: object, width: number, height: number, meta: object}}
 */
export function process(imageData, options = {}) {
  const { corners = null, mode = 'document', shadow = true, flatten = null } = options;
  const isBook = mode === 'book';
  const meta = { perspective: false, flattened: false, curve: 0, deskew: 0, shadow: false, edges: null };
  let current = { data: imageData.data, width: imageData.width, height: imageData.height };
  const quad = corners ? orderCorners(corners) : detectQuad(imageData);
  meta.edges = quad;

  if (quad && !isNearFrame(quad)) {
    current = perspectiveCorrect(current, quad);
    meta.perspective = true;
  } else if (quad) {
    // tüm kare sayfa: gereksiz yeniden örnekleme yapma
    current = { data: new Uint8ClampedArray(imageData.data), width: imageData.width, height: imageData.height };
  } else {
    current = { data: new Uint8ClampedArray(imageData.data), width: imageData.width, height: imageData.height };
  }

  // Belge modu: kalan küçük eğikliği düzelt, güçlü keskinleştirme uygula.
  if (!isBook) {
    const deskewed = deskew(current);
    if (deskewed.applied) {
      current = deskewed.imageData;
      meta.deskew = deskewed.angle;
    }
  }

  const shouldFlatten = flatten === true || (flatten !== false && isBook);
  if (shouldFlatten && Math.min(current.width, current.height) >= 160) {
    const result = flattenCurve(current);
    if (result.applied) {
      current = result.imageData;
      meta.flattened = true;
      meta.curve = result.curve;
    }
  }

  if (shadow) {
    current = removeShadows(current, isBook ? { sharpen: 0.45, target: 248 } : { sharpen: 0.7, target: 250 });
    meta.shadow = true;
  }

  return { imageData: current, width: current.width, height: current.height, meta };
}
