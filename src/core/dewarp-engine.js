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

function fitQuadratic(xs, ys) {
  // y = a + b x + c x²  (en küçük kareler)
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
    s0 += 1;
    s1 += x;
    s2 += x2;
    s3 += x2 * x;
    s4 += x2 * x2;
    t0 += ys[i];
    t1 += x * ys[i];
    t2 += x2 * ys[i];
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
  const stripCount = options.strips || 14;
  const maxShiftRatio = options.maxShiftRatio || 0.055;
  const original = { data, width, height };

  const targetWidth = 320;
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

  const smoothedGlobal = new Float32Array(dh);
  for (let y = 0; y < dh; y++) {
    const a = globalProfile[Math.max(0, y - 1)];
    const b = globalProfile[y];
    const c = globalProfile[Math.min(dh - 1, y + 1)];
    smoothedGlobal[y] = (a + 2 * b + c) / 4;
  }

  const maxShift = Math.max(2, Math.round(dh * maxShiftRatio));
  const margin = maxShift + 2;
  const stripWidth = dw / stripCount;
  const centers = [];
  const shifts = [];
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
    let bestShift = 0;
    let bestScore = -Infinity;
    for (let shift = -maxShift; shift <= maxShift; shift++) {
      let dot = 0;
      for (let y = margin; y < dh - margin; y++) {
        dot += smoothedGlobal[y] * profile[y + shift];
      }
      // 0'a çok hafif eğilim: belirsiz durumlarda görüntüyü bozma.
      const score = dot - Math.abs(shift) * 0.02 * (stripInk / dh);
      if (score > bestScore) {
        bestScore = score;
        bestShift = shift;
      }
    }
    centers.push((x0 + x1) / 2);
    shifts.push(bestShift);
  }
  if (shifts.length < 4) return { imageData: original, applied: false, curve: 0 };

  const smoothedShifts = median3(shifts);
  const xs = centers.map((center) => ((center / dw) * 2 - 1));
  const fit = fitQuadratic(xs, smoothedShifts);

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
 * Gölge temizleme: düşük çözünürlüklü aydınlatma haritası çıkarır,
 * pikselleri bu haritaya böler (retinex benzeri) ve kontrastı dengeler.
 * Dönüş: { data, width, height }.
 */
export function removeShadows(imageData, options = {}) {
  const target = options.target || 248;
  const { data, width, height } = imageData;

  const cell = Math.max(8, Math.round(Math.min(width, height) / 44));
  const gw = Math.ceil(width / cell);
  const gh = Math.ceil(height / cell);
  const grid = new Float32Array(gw * gh);
  const counts = new Uint32Array(gw * gh);
  for (let y = 0; y < height; y++) {
    const gy = Math.min(gh - 1, Math.floor(y / cell));
    for (let x = 0; x < width; x++) {
      const gx = Math.min(gw - 1, Math.floor(x / cell));
      const p = (y * width + x) * 4;
      grid[gy * gw + gx] += data[p] * 0.299 + data[p + 1] * 0.587 + data[p + 2] * 0.114;
      counts[gy * gw + gx]++;
    }
  }
  for (let i = 0; i < grid.length; i++) grid[i] = counts[i] ? grid[i] / counts[i] : 128;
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
      const gain = clamp(target / Math.max(bg, 24), 0.55, 3.4);
      const o = (y * width + x) * 4;
      out[o] = data[o] * gain;
      out[o + 1] = data[o + 1] * gain;
      out[o + 2] = data[o + 2] * gain;
      out[o + 3] = 255;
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
  return { data: out, width, height };
}

/**
 * Tam tarama hattı: perspektif → (kitap modunda) eğri düzleştirme → gölge temizleme.
 * @param {object} imageData {data,width,height}
 * @param {object} options corners (normalize), mode ('book'|'document'), shadow, flatten
 * @returns {{imageData: object, width: number, height: number, meta: object}}
 */
export function process(imageData, options = {}) {
  const { corners = null, mode = 'document', shadow = true, flatten = null } = options;
  const meta = { perspective: false, flattened: false, curve: 0, shadow: false, edges: null };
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

  const shouldFlatten = flatten === true || (flatten !== false && mode === 'book');
  if (shouldFlatten && Math.min(current.width, current.height) >= 160) {
    const result = flattenCurve(current);
    if (result.applied) {
      current = result.imageData;
      meta.flattened = true;
      meta.curve = result.curve;
    }
  }

  if (shadow) {
    current = removeShadows(current);
    meta.shadow = true;
  }

  return { imageData: current, width: current.width, height: current.height, meta };
}
