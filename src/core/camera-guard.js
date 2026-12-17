/**
 * camera-guard.js — Kamera akışı, kare kalitesi (bulanıklık / karanlık),
 * belge kenarı algılama ve otomatik çekim.
 *
 * Bağımlılık: yok. Yalnızca tarayıcı kamera API'leri kullanılır.
 * Test edilebilirlik için saf hesaplamalar (analyzeImageData vb.) ayrı dışa aktarılır.
 */

export const QUALITY_HINTS = {
  idle: 'Kamera hazırlanıyor…',
  'no-camera': 'Kamera bulunamadı',
  'too-dark': 'Daha fazla ışık gerekli',
  blur: 'Sabit tutun — görüntü bulanık',
  'no-page': 'Sayfayı çerçeveye sığdırın',
  hold: 'Sabit tutun…',
  ready: 'Hazır — çekmek için deklanşöre dokunun',
  captured: 'Sayfa alındı — yeni sayfaya geçin',
  processing: 'İşleniyor…',
  saved: 'Kaydedildi ✓',
  failed: 'Çekim başarısız — tekrar deneyin',
};

/** Mod bazlı eşikler. Görüntü analizi 128 px genişliğinde yapılır. */
export const MODE_CONFIG = {
  book: {
    intervalMs: 110,
    minBrightness: 34, // ortalama parlaklık (0-255) bunun altındaysa "karanlık"
    blurThreshold: 9, // Laplacian varyansı bunun altındaysa "bulanık"
    minPaperRatio: 0.14, // karedeki parlak sayfa oranı alt sınırı
    maxPaperRatio: 0.94, // üstündeyse sayfa tüm kareyi kaplıyordur
    stableFrames: 2, // otomatik çekim için üst üste kararlı kare sayısı
    cornerJitter: 0.055, // normalize köşe oynaması üst sınırı
    cooldownMs: 1000,
  },
  document: {
    intervalMs: 110,
    minBrightness: 38,
    blurThreshold: 13,
    minPaperRatio: 0.18,
    maxPaperRatio: 0.94,
    stableFrames: 2,
    cornerJitter: 0.045,
    cooldownMs: 900,
  },
};

const ANALYSIS_WIDTH = 128;
const MAX_CAPTURE_EDGE = 2048;

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

const FACING_LABELS = {
  user: /(front|user|face|facetime|selfie|webcam|ön|frontal|delantera)/i,
  environment: /(back|rear|environment|arka|trasera|posterior)/i,
};

/** Cihaz etiketinden kamera yönünü tahmin eder; bilinemezse null döner. */
export function guessFacing(label) {
  const text = String(label || '');
  if (FACING_LABELS.environment.test(text)) return 'environment';
  if (FACING_LABELS.user.test(text)) return 'user';
  return null;
}

/** RGBA ImageData benzeri nesneyi gri tonlamaya çevirir (0-255). */
export function toGrayscale(imageData) {
  const { data, width, height } = imageData;
  const gray = new Float32Array(width * height);
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    gray[i] = data[p] * 0.299 + data[p + 1] * 0.587 + data[p + 2] * 0.114;
  }
  return gray;
}

/** Otsu yöntemiyle otomatik eşik (0-255). */
export function otsuThreshold(gray) {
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
    const meanBack = sumBack / weightBack;
    const meanFore = (sumAll - sumBack) / weightFore;
    const between = weightBack * weightFore * (meanBack - meanFore) ** 2;
    if (between > best) {
      best = between;
      threshold = t;
    }
  }
  return threshold;
}

/** Laplacian varyansı: yüksek değer = keskin görüntü. */
export function measureSharpness(gray, width, height) {
  let sum = 0;
  let sumSquares = 0;
  let count = 0;
  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const i = row + x;
      const lap = 4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - width] - gray[i + width];
      sum += lap;
      sumSquares += lap * lap;
      count++;
    }
  }
  if (!count) return 0;
  const mean = sum / count;
  return Math.max(0, sumSquares / count - mean * mean);
}

/**
 * Parlak sayfa bölgesinin dört köşesini bulur.
 * Dönüş: normalize köşeler [{x,y}×4] (sol üst, sağ üst, sağ alt, sol alt) veya null.
 */
export function detectPaperQuad(gray, width, height) {
  let min = 255;
  let max = 0;
  let mean = 0;
  for (let i = 0; i < gray.length; i++) {
    const v = gray[i];
    if (v < min) min = v;
    if (v > max) max = v;
    mean += v;
  }
  mean /= gray.length;
  if (max - min < 26) return null; // düşük kontrast: sayfa ayırt edilemez

  const threshold = clamp(otsuThreshold(gray), min + 6, max - 4);
  // Gürültüyü ele: yalnızca en az 4 komşusu parlak olan pikseller sayılır.
  const mask = new Uint8Array(width * height);
  let brightCount = 0;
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
        brightCount++;
      }
    }
  }
  const ratio = brightCount / (width * height);
  if (ratio < 0.03) return null;

  // Sayfa neredeyse tüm kareyi kaplıyorsa tüm kare sayfadır.
  if (ratio >= 0.93) {
    return [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 1, y: 1 },
      { x: 0, y: 1 },
    ];
  }

  let topLeft = null;
  let topRight = null;
  let bottomRight = null;
  let bottomLeft = null;
  let minSum = Infinity;
  let maxDiff = -Infinity;
  let maxSum = -Infinity;
  let minDiff = Infinity;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (!mask[row + x]) continue;
      const sum = x + y;
      const diff = x - y;
      if (sum < minSum) {
        minSum = sum;
        topLeft = [x, y];
      }
      if (diff > maxDiff) {
        maxDiff = diff;
        topRight = [x, y];
      }
      if (sum > maxSum) {
        maxSum = sum;
        bottomRight = [x, y];
      }
      if (diff < minDiff) {
        minDiff = diff;
        bottomLeft = [x, y];
      }
    }
  }
  if (!topLeft || !topRight || !bottomRight || !bottomLeft) return null;

  const raw = [topLeft, topRight, bottomRight, bottomLeft];
  const cx = raw.reduce((acc, p) => acc + p[0], 0) / 4;
  const cy = raw.reduce((acc, p) => acc + p[1], 0) / 4;
  const grow = 1.015; // kenar harflerini kesmemek için hafif pay
  const quad = raw.map(([x, y]) => ({
    x: clamp((cx + (x - cx) * grow + 0.5) / width, 0, 1),
    y: clamp((cy + (y - cy) * grow + 0.5) / height, 0, 1),
  }));

  // Dejenere dörtgen kontrolü (alan çok küçükse sayfa yok say).
  const area =
    Math.abs(
      (quad[0].x * quad[1].y - quad[1].x * quad[0].y) +
        (quad[1].x * quad[2].y - quad[2].x * quad[1].y) +
        (quad[2].x * quad[3].y - quad[3].x * quad[2].y) +
        (quad[3].x * quad[0].y - quad[0].x * quad[3].y),
    ) / 2;
  if (area < 0.06) return null;
  return quad;
}

/** Aynı sayfanın üst üste çekilmesini önlemek için 16x16 parlaklık imzası. */
function computeSignature(gray, width, height) {
  const cells = 16;
  const signature = new Float32Array(cells * cells);
  for (let cy = 0; cy < cells; cy++) {
    const y0 = Math.floor((cy * height) / cells);
    const y1 = Math.max(y0 + 1, Math.floor(((cy + 1) * height) / cells));
    for (let cx = 0; cx < cells; cx++) {
      const x0 = Math.floor((cx * width) / cells);
      const x1 = Math.max(x0 + 1, Math.floor(((cx + 1) * width) / cells));
      let sum = 0;
      let count = 0;
      for (let y = y0; y < y1 && y < height; y++) {
        const row = y * width;
        for (let x = x0; x < x1 && x < width; x++) {
          sum += gray[row + x];
          count++;
        }
      }
      signature[cy * cells + cx] = count ? sum / count : 0;
    }
  }
  return signature;
}

/** İki imza arasındaki ortalama mutlak fark (0-255). */
export function signatureDistance(a, b) {
  if (!a || !b || a.length !== b.length) return Infinity;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
}

/**
 * Analyse edilecek RGBA karesi için parlaklık, keskinlik ve sayfa köşeleri.
 * Saf fonksiyondur; herhangi bir DOM API'sine ihtiyaç duymaz.
 */
export function analyzeImageData(imageData) {
  const { width, height } = imageData;
  const gray = toGrayscale(imageData);
  let brightness = 0;
  for (let i = 0; i < gray.length; i++) brightness += gray[i];
  brightness /= gray.length || 1;
  const sharpness = measureSharpness(gray, width, height);
  const quad = detectPaperQuad(gray, width, height);
  const signature = computeSignature(gray, width, height);
  return { brightness, sharpness, quad, signature };
}

function maxCornerDelta(a, b) {
  let max = 0;
  for (let i = 0; i < 4; i++) {
    max = Math.max(max, Math.hypot(a[i].x - b[i].x, a[i].y - b[i].y));
  }
  return max;
}

export class CameraGuard {
  /**
   * @param {HTMLVideoElement} video
   * @param {object} options
   * @param {'book'|'document'} [options.mode]
   * @param {boolean} [options.autoCapture] otomatik çekim açık mı
   * @param {(quality: object) => void} [options.onQuality]
   * @param {(corners: Array) => void} [options.onAutoCapture]
   * @param {(error: Error) => void} [options.onError]
   */
  constructor(video, options = {}) {
    this.video = video;
    this.mode = options.mode === 'book' ? 'book' : 'document';
    this.autoCapture = options.autoCapture !== false;
    this.onQuality = options.onQuality || (() => {});
    this.onAutoCapture = options.onAutoCapture || (() => {});
    this.onError = options.onError || (() => {});

    this.canvas = document.createElement('canvas');
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
    this.stream = null;
    this.running = false;
    this.busy = false;
    this.torchOn = false;
    this.torchSupported = false;
    this.capabilities = {}; // etkin kameranın desteklediği yetenekler (odak, pozlama, flaş)
    this.facing = 'environment'; // etkin kamera yönü: 'environment' (arka) | 'user' (ön)
    this.deviceId = null;
    this.cameras = [];
    this._exposureAdjustable = false;
    this._exposureValue = 0;
    this._lastExposureAdjust = 0;
    this._focusTimer = null;
    this.quad = null; // yumuşatılmış normalize köşeler
    this.stableFrames = 0;
    this.lastCaptureAt = 0;
    this.lastQuality = null;
    this.lastSignature = null;
    this.lastCaptureSignature = null;
    this._captureSignatureSet = false;
    this.samePageThreshold = 3.4; // aynı sayfa sayılan imza farkı üst sınırı
    this._timer = null;
    this._generation = 0;
  }

  get config() {
    return MODE_CONFIG[this.mode] || MODE_CONFIG.document;
  }

  _videoConstraints(facing, deviceId = null, exact = false) {
    const video = { width: { ideal: 3840 }, height: { ideal: 2160 } };
    if (deviceId) video.deviceId = { exact: deviceId };
    else if (facing) video.facingMode = exact ? { exact: facing } : { ideal: facing };
    return video;
  }

  async _activate(stream, generation, preferredFacing) {
    if (generation !== this._generation) {
      stream.getTracks().forEach((track) => track.stop());
      return false;
    }
    const track = stream.getVideoTracks()[0];
    const settings = (track && track.getSettings && track.getSettings()) || {};
    this.stream = stream;
    this.deviceId = settings.deviceId || null;
    this.facing =
      settings.facingMode === 'user' || settings.facingMode === 'environment'
        ? settings.facingMode
        : guessFacing(track && track.label) || preferredFacing || 'environment';
    const capabilities = (track && track.getCapabilities && track.getCapabilities()) || {};
    this.capabilities = capabilities;
    this.torchSupported = Boolean(capabilities.torch);
    this.torchOn = false;
    this._exposureAdjustable = capabilities.exposureCompensation != null;
    this._exposureValue = 0;
    this._lastExposureAdjust = 0;
    this.quad = null;
    this.stableFrames = 0;
    this.lastQuality = null;
    this.video.srcObject = stream;
    this.video.muted = true;
    this.video.playsInline = true;
    await this._applyDefaults(track, capabilities);
    try {
      await this.video.play();
    } catch {
      // otomatik oynatma engellendiyse ilk kullanıcı hareketinde başlar
    }
    if (generation !== this._generation) {
      stream.getTracks().forEach((track) => track.stop());
      if (this.video.srcObject === stream) this.video.srcObject = null;
      return false;
    }
    this.running = true;
    this._schedule();
    return true;
  }

  /**
   * Kamera açılınca desteklenen sürekli odaklama, pozlama ve beyaz dengesini açar.
   * Böylece sayfa hareket ederken odak ve parlaklık kendiliğinden takip edilir.
   */
  async _applyDefaults(track, capabilities = {}) {
    if (!track || typeof track.applyConstraints !== 'function') return;
    const advanced = [];
    if (Array.isArray(capabilities.focusMode) && capabilities.focusMode.includes('continuous')) {
      advanced.push({ focusMode: 'continuous' });
    }
    if (Array.isArray(capabilities.exposureMode) && capabilities.exposureMode.includes('continuous')) {
      advanced.push({ exposureMode: 'continuous' });
    }
    if (Array.isArray(capabilities.whiteBalanceMode) && capabilities.whiteBalanceMode.includes('continuous')) {
      advanced.push({ whiteBalanceMode: 'continuous' });
    }
    if (!advanced.length) return;
    try {
      await track.applyConstraints({ advanced });
    } catch {
      // Cihaz ayarı reddederse kamera akışı çalışmaya devam eder.
    }
  }

  /** Destekleyen cihazlarda verilen noktaya odaklanır ve pozlamayı oraya göre ayarlar. */
  async focusAt(x = 0.5, y = 0.5) {
    const track = this.stream && this.stream.getVideoTracks()[0];
    if (!this.running || !track) return { ok: false, reason: 'not-running' };
    const capabilities = (track.getCapabilities && track.getCapabilities()) || this.capabilities || {};
    const nx = Number.isFinite(Number(x)) ? clamp(Number(x), 0, 1) : 0.5;
    const ny = Number.isFinite(Number(y)) ? clamp(Number(y), 0, 1) : 0.5;
    const poi = capabilities.pointsOfInterest;
    const supportsPoints = Array.isArray(poi) ? poi.some(Boolean) : Boolean(poi);
    const modes = Array.isArray(capabilities.focusMode) ? capabilities.focusMode : [];
    const mode = modes.includes('single-shot') ? 'single-shot' : modes.includes('continuous') ? 'continuous' : null;
    if (!supportsPoints && !mode) return { ok: false, reason: 'unsupported' };

    let metered = false;
    if (supportsPoints) {
      const constraint = { pointsOfInterest: [{ x: nx, y: ny }] };
      if (mode) constraint.focusMode = mode;
      try {
        await track.applyConstraints({ advanced: [constraint] });
        metered = true;
      } catch {
        metered = false;
      }
    }
    if (!metered) {
      if (!mode) return { ok: false, reason: 'failed' };
      try {
        await track.applyConstraints({ advanced: [{ focusMode: mode }] });
      } catch {
        return { ok: false, reason: 'failed' };
      }
    }
    if (mode === 'single-shot') {
      clearTimeout(this._focusTimer);
      this._focusTimer = setTimeout(() => this._restoreContinuousFocus(track), 900);
    }
    return { ok: true, metering: metered, mode };
  }

  async _restoreContinuousFocus(track) {
    if (!track || track.readyState === 'ended') return;
    if (!this.stream || this.stream.getVideoTracks()[0] !== track) return;
    try {
      await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
    } catch {
      // yoksay
    }
  }

  /** Pozlama telafisi destekleniyorsa karanlık karede kademeli olarak açar. */
  _exposureRange() {
    const value = this.capabilities ? this.capabilities.exposureCompensation : null;
    if (Array.isArray(value) && value.length >= 2 && Number.isFinite(Number(value[0])) && Number.isFinite(Number(value[1]))) {
      return { min: Number(value[0]), max: Number(value[1]), step: 0.5 };
    }
    if (value && typeof value === 'object' && Number.isFinite(value.min) && Number.isFinite(value.max)) {
      return { min: value.min, max: value.max, step: Number.isFinite(value.step) && value.step > 0 ? value.step : 0.5 };
    }
    return { min: -3, max: 3, step: 0.5 };
  }

  _maybeAdjustExposure(brightness, now) {
    if (!this._exposureAdjustable || !this.running || this.busy) return;
    if (now - this._lastExposureAdjust < 1400) return;
    const range = this._exposureRange();
    let target = this._exposureValue;
    if (brightness < this.config.minBrightness && this._exposureValue < range.max) {
      target = Math.min(range.max, this._exposureValue + range.step);
    } else if (brightness > 205 && this._exposureValue > 0) {
      target = Math.max(0, this._exposureValue - range.step);
    }
    if (target === this._exposureValue) return;
    const track = this.stream && this.stream.getVideoTracks()[0];
    if (!track || typeof track.applyConstraints !== 'function') return;
    this._lastExposureAdjust = now;
    const previous = this._exposureValue;
    this._exposureValue = target;
    track.applyConstraints({ advanced: [{ exposureCompensation: target }] }).catch(() => {
      this._exposureValue = previous;
      this._exposureAdjustable = false;
    });
  }

  /** Kullanılabilir kameraları (video girişleri) listeler. */
  async listCameras() {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.enumerateDevices !== 'function') return [];
    const devices = await navigator.mediaDevices.enumerateDevices();
    this.cameras = devices.filter((device) => device.kind === 'videoinput');
    return this.cameras;
  }

  async start(facing = this.facing) {
    this.stop();
    const generation = ++this._generation;
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      const error = new Error('Kamera bu tarayıcıda desteklenmiyor');
      error.name = 'NotSupportedError';
      throw error;
    }
    const prefer = facing === 'user' ? 'user' : 'environment';
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: this._videoConstraints(prefer),
      });
    } catch (error) {
      if (!error || error.name !== 'OverconstrainedError') throw error;
      // Bazı tarayıcılar ideal çözünürlük isteğini reddeder; sade istekle dene.
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: true });
    }
    if (generation !== this._generation) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    const active = await this._activate(stream, generation, prefer);
    if (!active) return;
    try {
      await this.listCameras();
    } catch {
      // cihaz listesi alınamazsa kamera yine çalışır
    }
  }

  /**
   * Ön ve arka kamera arasında geçiş yapar.
   * Telefonlarda yön (facingMode: exact) ile, masaüstünde cihaz kimliğiyle dener.
   * Başarısız olursa eski kamerayı geri açar.
   * @returns {Promise<{ok: boolean, reason?: string, running: boolean, facing: string, torchSupported?: boolean, cameraCount?: number}>}
   */
  async switchCamera() {
    if (!this.running || !this.stream) return { ok: false, reason: 'not-running', running: false, facing: this.facing };
    const track = this.stream.getVideoTracks()[0];
    const settings = (track && track.getSettings && track.getSettings()) || {};
    const currentFacing =
      settings.facingMode === 'user' || settings.facingMode === 'environment'
        ? settings.facingMode
        : this.facing || 'environment';
    const currentDeviceId = settings.deviceId || this.deviceId || null;
    const targetFacing = currentFacing === 'user' ? 'environment' : 'user';
    let cameras = [];
    try {
      cameras = await this.listCameras();
    } catch {
      cameras = [];
    }
    if (cameras.length === 1) {
      return { ok: false, reason: 'no-second-camera', running: true, facing: currentFacing };
    }

    // Telefonlarda iki kamera aynı anda açılamaz; yenisini açmadan eskisini kapat.
    this.stop();
    this.lastCaptureSignature = null;
    this._captureSignatureSet = false;
    this.lastCaptureAt = 0;
    const generation = ++this._generation;

    let stream = null;
    let chosenFacing = targetFacing;
    // 1) Ön/arka yönü doğrudan iste.
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: this._videoConstraints(targetFacing, null, true),
      });
    } catch {
      stream = null;
    }
    if (generation !== this._generation) {
      if (stream) stream.getTracks().forEach((item) => item.stop());
      return { ok: false, reason: 'cancelled', running: this.running, facing: this.facing };
    }

    // 2) Yedek: diğer kamerayı cihaz kimliğiyle aç (masaüstü, çok kameralı cihaz).
    if (!stream && cameras.length > 0) {
      const other = this._pickOtherCamera(cameras, currentDeviceId, targetFacing);
      if (other && other.deviceId) {
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: false,
            video: this._videoConstraints(null, other.deviceId),
          });
          chosenFacing = guessFacing(other.label) || targetFacing;
        } catch {
          stream = null;
        }
      }
    }
    if (generation !== this._generation) {
      if (stream) stream.getTracks().forEach((item) => item.stop());
      return { ok: false, reason: 'cancelled', running: this.running, facing: this.facing };
    }

    if (!stream) {
      const restored = await this._openFallback({ facing: currentFacing, deviceId: currentDeviceId, generation });
      return {
        ok: false,
        reason: restored ? 'switch-failed' : 'restore-failed',
        running: this.running,
        facing: this.facing,
      };
    }

    const newTrack = stream.getVideoTracks()[0];
    const newSettings = (newTrack && newTrack.getSettings && newTrack.getSettings()) || {};
    const newFacing =
      newSettings.facingMode === 'user' || newSettings.facingMode === 'environment'
        ? newSettings.facingMode
        : guessFacing(newTrack && newTrack.label) || chosenFacing;
    const sameCamera =
      Boolean(currentDeviceId && newSettings.deviceId) &&
      newSettings.deviceId === currentDeviceId &&
      newFacing === currentFacing;
    if (sameCamera) {
      stream.getTracks().forEach((item) => item.stop());
      const restored = await this._openFallback({ facing: currentFacing, deviceId: currentDeviceId, generation });
      return { ok: false, reason: restored ? 'no-second-camera' : 'restore-failed', running: this.running, facing: this.facing };
    }

    const active = await this._activate(stream, generation, newFacing);
    return {
      ok: active,
      reason: active ? null : 'cancelled',
      running: this.running,
      facing: this.facing,
      torchSupported: this.torchSupported,
      cameraCount: cameras.length,
    };
  }

  _pickOtherCamera(cameras, currentDeviceId, targetFacing) {
    const others = cameras.filter((camera) => camera.deviceId && camera.deviceId !== currentDeviceId);
    if (!others.length) return null;
    return others.find((camera) => guessFacing(camera.label) === targetFacing) || others[0];
  }

  async _openFallback({ facing, deviceId, generation }) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: this._videoConstraints(facing, deviceId),
      });
      if (generation !== this._generation) {
        stream.getTracks().forEach((item) => item.stop());
        return false;
      }
      return await this._activate(stream, generation, facing);
    } catch {
      return false;
    }
  }

  stop() {
    this._generation++;
    this.running = false;
    if (this._timer) clearTimeout(this._timer);
    this._timer = null;
    if (this.stream) {
      this.stream.getTracks().forEach((track) => track.stop());
      this.stream = null;
    }
    if (this.video) this.video.srcObject = null;
    this.quad = null;
    this.stableFrames = 0;
    this.torchOn = false;
    this.torchSupported = false;
    this.capabilities = {};
    this._exposureAdjustable = false;
    this._exposureValue = 0;
    this._lastExposureAdjust = 0;
    clearTimeout(this._focusTimer);
    this._focusTimer = null;
    this.deviceId = null;
    // lastCaptureSignature korunur: stüdyodan dönüşte aynı sayfa tekrar çekilmesin.
  }

  setMode(mode) {
    const next = mode === 'book' ? 'book' : 'document';
    if (next !== this.mode) {
      // mod değişince sayfa yeniden taranmak istenebilir
      this.lastCaptureSignature = null;
      this._captureSignatureSet = false;
    }
    this.mode = next;
    this.quad = null;
    this.stableFrames = 0;
  }

  setAutoCapture(enabled) {
    this.autoCapture = Boolean(enabled);
    this.stableFrames = 0;
  }

  /** Çekim / işleme sürerken otomatik tetiklemeyi durdurur. */
  setBusy(busy) {
    this.busy = Boolean(busy);
    this.stableFrames = 0;
  }

  /** Başarılı bir çekimden sonra aynı sayfanın tekrar tekrar çekilmesini engeller. */
  markCaptured() {
    // Otomatik tetikteki imza zaten kaydedildi; işleme sırasında kare değiştiyse
    // onunla ezmeyelim (aksi halde aynı sayfa yeniden çekilebilir).
    if (!this._captureSignatureSet && this.lastSignature) this.lastCaptureSignature = this.lastSignature;
    this._captureSignatureSet = false;
    this.lastCaptureAt = performance.now();
    this.stableFrames = 0;
  }

  async setTorch(on) {
    const track = this.stream && this.stream.getVideoTracks()[0];
    if (!track) return false;
    const capabilities = track.getCapabilities ? track.getCapabilities() : {};
    if (!capabilities.torch) {
      this.torchSupported = false;
      return false;
    }
    try {
      await track.applyConstraints({ advanced: [{ torch: Boolean(on) }] });
      this.torchOn = Boolean(on);
      return true;
    } catch {
      return false;
    }
  }

  /** Tam çözünürlüklü (en fazla 2048 px) kare yakalar. */
  captureFrame() {
    const video = this.video;
    if (!video || video.readyState < 2 || !video.videoWidth) {
      throw new Error('Kamera görüntüsü hazır değil');
    }
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    const scale = Math.min(1, MAX_CAPTURE_EDGE / Math.max(vw, vh));
    const width = Math.max(1, Math.round(vw * scale));
    const height = Math.max(1, Math.round(vh * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(video, 0, 0, width, height);
    const imageData = ctx.getImageData(0, 0, width, height);
    return {
      imageData,
      width,
      height,
      corners: this.quad ? this.quad.map((point) => ({ ...point })) : null,
    };
  }

  _schedule() {
    if (this._timer) clearTimeout(this._timer);
    if (!this.running) return;
    this._timer = setTimeout(() => this._tick(), this.config.intervalMs);
  }

  _tick() {
    if (!this.running) return;
    const video = this.video;
    if (typeof document !== 'undefined' && document.hidden) {
      this._schedule();
      return;
    }
    if (!video || video.readyState < 2 || !video.videoWidth) {
      this._schedule();
      return;
    }
    try {
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      const aw = ANALYSIS_WIDTH;
      const ah = Math.max(16, Math.round((aw * vh) / vw));
      if (this.canvas.width !== aw || this.canvas.height !== ah) {
        this.canvas.width = aw;
        this.canvas.height = ah;
      }
      this.ctx.drawImage(video, 0, 0, aw, ah);
      const frame = this.ctx.getImageData(0, 0, aw, ah);
      const result = analyzeImageData(frame);
      this._evaluate(result, performance.now());
    } catch (error) {
      this.onError(error);
    }
    this._schedule();
  }

  _evaluate(result, now) {
    const cfg = this.config;
    const { brightness, sharpness, quad, signature } = result;
    this.lastSignature = signature || null;
    let hint = 'ready';
    let stable = false;
    let jitter = Infinity;

    if (quad) {
      if (!this.quad) {
        this.quad = quad.map((point) => ({ ...point }));
        jitter = 0;
      } else {
        jitter = maxCornerDelta(this.quad, quad);
        const alpha = 0.45;
        for (let i = 0; i < 4; i++) {
          this.quad[i].x += (quad[i].x - this.quad[i].x) * alpha;
          this.quad[i].y += (quad[i].y - this.quad[i].y) * alpha;
        }
      }
    } else {
      this.quad = null;
    }

    const samePage =
      this.autoCapture &&
      this.lastCaptureSignature != null &&
      signatureDistance(this.lastCaptureSignature, signature) < this.samePageThreshold;

    this._maybeAdjustExposure(brightness, now);

    if (brightness < cfg.minBrightness) {
      hint = 'too-dark';
      this.stableFrames = 0;
    } else if (sharpness < cfg.blurThreshold) {
      hint = 'blur';
      this.stableFrames = 0;
    } else if (!quad) {
      hint = 'no-page';
      this.stableFrames = 0;
    } else {
      if (jitter <= cfg.cornerJitter) this.stableFrames += 1;
      else this.stableFrames = 1;
      if (this.stableFrames >= cfg.stableFrames) {
        stable = true;
        hint = samePage ? 'captured' : 'ready';
      } else {
        hint = 'hold';
      }
    }

    const quality = {
      hint,
      ok: stable,
      stable,
      brightness,
      sharpness,
      quad: quad ? quad.map((point) => ({ ...point })) : null,
      stableFrames: this.stableFrames,
      requiredFrames: cfg.stableFrames,
      autoCapture: this.autoCapture,
      torchOn: this.torchOn,
      torchSupported: this.torchSupported,
    };
    this.lastQuality = quality;
    this.onQuality(quality);

    if (
      stable &&
      this.autoCapture &&
      !this.busy &&
      !samePage &&
      this.quad &&
      now - this.lastCaptureAt >= cfg.cooldownMs
    ) {
      this.lastCaptureAt = now;
      this.lastCaptureSignature = signature || null;
      this._captureSignatureSet = Boolean(signature);
      this.stableFrames = 0;
      const corners = this.quad.map((point) => ({ ...point }));
      this.onAutoCapture(corners);
    }
  }
}
