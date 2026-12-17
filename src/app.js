/**
 * app.js — tFlat giriş noktası.
 * Tek ekran: Akıllı Vizör (üstte 3 öğe + altta tek deklanşör) ve
 * Kütüphane / Okuyucu Stüdyosu katmanı.
 */

import { CameraGuard, QUALITY_HINTS } from './core/camera-guard.js';
import { detectGutter, process as dewarpProcess, splitSpread } from './core/dewarp-engine.js';
import { createOcrIndexer } from './core/ocr-indexer.js';
import { VaultStore } from './core/vault-store.js';
import { createStudio } from './ui/studio.js';

const viewfinder = document.getElementById('viewfinder');
const video = document.getElementById('camera');
const overlay = document.getElementById('overlay');
const libraryButton = document.getElementById('library-btn');
const libraryCount = document.getElementById('library-count');
const modeButtons = Array.from(document.querySelectorAll('.mode-btn'));
const flashButton = document.getElementById('flash-btn');
const shutter = document.getElementById('shutter');
const hint = document.getElementById('hint');
const permission = document.getElementById('permission');
const permissionTitle = document.getElementById('permission-title');
const permissionText = document.getElementById('permission-text');
const retryCamera = document.getElementById('retry-camera');
const swapCamera = document.getElementById('swap-camera');
const focusRing = document.getElementById('focus-ring');
const studioRoot = document.getElementById('studio');

const MODE_STORAGE_KEY = 'tflat.mode';
const ACTIVE_BOOKS_KEY = 'tflat.activeBooks';

const state = {
  mode: localStorage.getItem(MODE_STORAGE_KEY) === 'document' ? 'document' : 'book',
  torch: false,
  busy: false,
  switching: false,
  activeBooks: loadActiveBooks(),
  hintOverrideUntil: 0,
  lastQuality: null,
  lastQuad: null,
  flashTimer: null,
  hintTimer: null,
};

let vault = null;
let guard = null;
let indexer = null;
let studio = null;

function loadActiveBooks() {
  try {
    const parsed = JSON.parse(localStorage.getItem(ACTIVE_BOOKS_KEY) || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function persistActiveBooks() {
  try {
    localStorage.setItem(ACTIVE_BOOKS_KEY, JSON.stringify(state.activeBooks));
  } catch {
    // depolama kapalıysa yoksay
  }
}

// ---------------------------------------------------------------------------
// Sayaç / üst çubuk
// ---------------------------------------------------------------------------

async function refreshCounter() {
  if (!vault) return;
  try {
    const stats = await vault.getStats();
    libraryCount.textContent = `${stats.books} kitap · ${stats.pages} sayfa`;
  } catch (error) {
    console.warn('Sayaç güncellenemedi', error);
  }
}

function setMode(mode) {
  const next = mode === 'document' ? 'document' : 'book';
  state.mode = next;
  viewfinder.dataset.mode = next;
  try {
    localStorage.setItem(MODE_STORAGE_KEY, next);
  } catch {
    // yoksay
  }
  for (const button of modeButtons) {
    const active = button.dataset.mode === next;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  }
  if (guard) {
    guard.setMode(next);
    guard.stableFrames = 0;
  }
  state.lastQuad = null;
  drawQuad(null);
}

// ---------------------------------------------------------------------------
// Vizör katmanı
// ---------------------------------------------------------------------------

function overlayMetrics() {
  const rect = overlay.getBoundingClientRect();
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const cw = Math.max(1, Math.round(rect.width * dpr));
  const ch = Math.max(1, Math.round(rect.height * dpr));
  if (overlay.width !== cw || overlay.height !== ch) {
    overlay.width = cw;
    overlay.height = ch;
  }
  return { ctx: overlay.getContext('2d'), width: cw, height: ch, dpr };
}

function resizeOverlay() {
  overlayMetrics();
  drawQuad(state.lastQuad);
}

function drawQuad(quad) {
  const { ctx, width, height, dpr } = overlayMetrics();
  ctx.clearRect(0, 0, width, height);
  if (!quad || !video.videoWidth || !video.videoHeight) return;
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  // CSS object-fit: cover eşlemesi
  const scale = Math.max(width / vw, height / vh);
  const drawWidth = vw * scale;
  const drawHeight = vh * scale;
  const offsetX = (width - drawWidth) / 2;
  const offsetY = (height - drawHeight) / 2;
  const points = quad.map((point) => ({
    x: offsetX + point.x * drawWidth,
    y: offsetY + point.y * drawHeight,
  }));

  ctx.save();
  ctx.beginPath();
  points.forEach((point, index) => {
    if (index === 0) ctx.moveTo(point.x, point.y);
    else ctx.lineTo(point.x, point.y);
  });
  ctx.closePath();
  ctx.fillStyle = 'rgba(110, 240, 192, 0.07)';
  ctx.fill();
  ctx.lineWidth = 2.4 * dpr;
  ctx.lineJoin = 'round';
  ctx.strokeStyle = 'rgba(110, 240, 192, 0.95)';
  ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
  ctx.shadowBlur = 8 * dpr;
  ctx.stroke();
  ctx.shadowBlur = 0;
  for (const point of points) {
    ctx.beginPath();
    ctx.arc(point.x, point.y, 4.2 * dpr, 0, Math.PI * 2);
    ctx.fillStyle = '#6ef0c0';
    ctx.fill();
    ctx.lineWidth = 1.6 * dpr;
    ctx.strokeStyle = 'rgba(6, 20, 15, 0.8)';
    ctx.stroke();
  }
  ctx.restore();
}

function setHintText(text) {
  if (hint.textContent !== text) hint.textContent = text;
}

function showHint(text, duration = 0) {
  setHintText(text);
  clearTimeout(state.hintTimer);
  if (duration > 0) {
    state.hintOverrideUntil = performance.now() + duration;
    state.hintTimer = setTimeout(() => {
      state.hintOverrideUntil = 0;
      if (state.lastQuality && !state.busy) {
        updateQualityUi(state.lastQuality);
      }
    }, duration);
  }
}

function updateQualityUi(quality) {
  shutter.style.setProperty('--progress', String(Math.min(1, quality.stableFrames / Math.max(1, quality.requiredFrames))));
  if (state.busy) {
    shutter.dataset.state = 'busy';
    return;
  }
  shutter.dataset.state = quality.ok ? 'ready' : 'idle';
  if (performance.now() >= state.hintOverrideUntil) {
    setHintText(QUALITY_HINTS[quality.hint] || QUALITY_HINTS.idle);
  }
}

function handleQuality(quality) {
  state.lastQuality = quality;
  state.lastQuad = quality.quad;
  drawQuad(quality.quad);
  updateQualityUi(quality);
}

function handleAutoCapture(corners) {
  capture('auto', corners);
}

function handleCameraError(error) {
  console.warn('Kamera hatası', error);
}

function cameraErrorMessage(error) {
  const name = error && error.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Kamera izni verilmedi. Tarayıcı adres çubuğundan kamera iznini açıp tekrar deneyin.';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    return 'Bu cihazda kullanılabilir bir kamera bulunamadı.';
  }
  if (name === 'NotReadableError' || name === 'AbortError') {
    return 'Kamera şu anda başka bir uygulama tarafından kullanılıyor.';
  }
  if (name === 'NotSupportedError') {
    return 'Kamera erişimi bu tarayıcıda desteklenmiyor. Uygulamayı HTTPS üzerinden açın.';
  }
  return (error && error.message) || 'Kamera başlatılamadı.';
}

function showPermissionError(error) {
  permissionTitle.textContent = error && error.name === 'VaultError' ? 'Yerel depolama açılamadı' : 'Kamera gerekli';
  permissionText.textContent = cameraErrorMessage(error);
  retryCamera.hidden = Boolean(error && error.name === 'VaultError');
  permission.hidden = false;
}

function hidePermissionError() {
  permission.hidden = true;
}

async function refreshSwapButton() {
  if (!swapCamera) return;
  if (!guard) {
    swapCamera.hidden = true;
    return;
  }
  let cameras = [];
  try {
    cameras = await guard.listCameras();
  } catch {
    cameras = [];
  }
  // Tek kamera kesin olarak biliniyorsa düğmeyi gizle.
  swapCamera.hidden = cameras.length === 1;
  swapCamera.dataset.facing = guard.facing;
  const label = guard.facing === 'user' ? 'Arka kameraya geç' : 'Ön kameraya geç';
  swapCamera.setAttribute('aria-label', label);
  swapCamera.title = label;
}

async function switchCamera() {
  if (!guard || state.switching) return;
  if (!guard.running) {
    await startCamera();
    return;
  }
  state.switching = true;
  swapCamera.disabled = true;
  state.lastQuad = null;
  state.lastQuality = null;
  drawQuad(null);
  try {
    const result = await guard.switchCamera();
    if (result && result.ok) {
      state.torch = false;
      flashButton.setAttribute('aria-pressed', 'false');
      flashButton.classList.remove('active');
      showHint(guard.facing === 'user' ? 'Ön kamera' : 'Arka kamera', 1400);
    } else {
      const reason = result && result.reason;
      if (reason === 'no-second-camera') showHint('Bu cihazda ikinci kamera yok', 1600);
      else if (reason !== 'cancelled') showHint('Kamera değiştirilemedi', 1600);
      if (!guard.running) await startCamera();
    }
  } catch (error) {
    handleCameraError(error);
    showHint('Kamera değiştirilemedi', 1600);
    if (!guard.running) await startCamera();
  } finally {
    state.switching = false;
    swapCamera.disabled = false;
    await refreshSwapButton();
  }
}

async function startCamera() {
  if (!guard) {
    guard = new CameraGuard(video, {
      mode: state.mode,
      autoCapture: true,
      onQuality: handleQuality,
      onAutoCapture: handleAutoCapture,
      onError: handleCameraError,
    });
  }
  try {
    await guard.start();
    hidePermissionError();
    shutter.disabled = false;
    swapCamera.disabled = false;
    await refreshSwapButton();
    if (!state.busy) showHint(QUALITY_HINTS.idle, 0);
  } catch (error) {
    handleCameraError(error);
    showPermissionError(error);
    shutter.disabled = true;
    swapCamera.disabled = true;
  }
}

function setShutterBusy(busy) {
  shutter.dataset.state = busy ? 'busy' : 'idle';
  shutter.disabled = busy;
  if (busy) shutter.style.setProperty('--progress', '1');
}

function flashViewfinder() {
  viewfinder.classList.remove('is-flashing');
  // yeniden başlatma için reflow
  void viewfinder.offsetWidth;
  viewfinder.classList.add('is-flashing');
  clearTimeout(state.flashTimer);
  state.flashTimer = setTimeout(() => viewfinder.classList.remove('is-flashing'), 260);
}

// ---------------------------------------------------------------------------
// Çekim hattı: çerçeve → düzeltme → OCR → yerel kasa
// ---------------------------------------------------------------------------

function imageDataToCanvas(image) {
  const canvas = document.createElement('canvas');
  canvas.width = image.width;
  canvas.height = image.height;
  const ctx = canvas.getContext('2d');
  ctx.putImageData(new ImageData(new Uint8ClampedArray(image.data), image.width, image.height), 0, 0);
  return canvas;
}

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('Görüntü kodlanamadı'));
    }, type, quality);
  });
}

async function makeThumb(canvas, targetWidth = 260) {
  const scale = Math.min(1, targetWidth / canvas.width);
  const thumb = document.createElement('canvas');
  thumb.width = Math.max(1, Math.round(canvas.width * scale));
  thumb.height = Math.max(1, Math.round(canvas.height * scale));
  const ctx = thumb.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(canvas, 0, 0, thumb.width, thumb.height);
  return canvasToBlob(thumb, 'image/jpeg', 0.74);
}

async function resolveActiveBook() {
  const mode = state.mode;
  const storedId = state.activeBooks[mode];
  if (storedId) {
    const existing = await vault.getBook(storedId);
    if (existing && existing.mode === mode) return storedId;
  }
  const books = await vault.listBooks();
  const sameMode = books.filter((book) => book.mode === mode);
  let maxNumber = 0;
  for (const book of sameMode) {
    const match = /(\d+)\s*$/.exec(book.title || '');
    if (match) maxNumber = Math.max(maxNumber, parseInt(match[1], 10));
  }
  const nextNumber = Math.max(maxNumber, sameMode.length) + 1;
  const title = `${mode === 'book' ? 'Kitap' : 'Belge'} ${nextNumber}`;
  const book = await vault.createBook({ title, mode });
  state.activeBooks[mode] = book.id;
  persistActiveBooks();
  return book.id;
}

async function processPage(sourceImage, corners, bookId) {
  const result = dewarpProcess(sourceImage, { corners, mode: state.mode });
  const canvas = imageDataToCanvas(result.imageData);

  let ocrResult = { status: 'unavailable', engine: 'none', text: '', words: [], pageNumber: null };
  try {
    ocrResult = await indexer.recognizePage({
      canvas,
      width: result.width,
      height: result.height,
      mode: state.mode,
    });
  } catch (error) {
    console.warn('OCR çalıştırılamadı', error);
  }

  const thumb = await makeThumb(canvas, 260);
  const imageBlob = await canvasToBlob(canvas, 'image/jpeg', 0.9);
  const page = await vault.addPage(bookId, {
    width: result.width,
    height: result.height,
    image: imageBlob,
    thumb,
    mode: state.mode,
    pageNumber: ocrResult.pageNumber ? ocrResult.pageNumber.number : null,
  });
  if (ocrResult.status === 'ok' && (ocrResult.text || ocrResult.pageNumber)) {
    await vault.setPageOcr(page.id, {
      text: ocrResult.text,
      words: ocrResult.words,
      status: 'ok',
      engine: ocrResult.engine,
    });
  }
  return page;
}

async function capture(source = 'manual', overrideCorners = null) {
  if (state.busy || !guard || (studio && studio.isOpen())) return;
  state.busy = true;
  guard.setBusy(true);
  setShutterBusy(true);
  showHint(QUALITY_HINTS.processing, 0);
  flashViewfinder();
  let succeeded = false;
  try {
    const frame = guard.captureFrame();
    const bookId = await resolveActiveBook();
    // Kitap modunda iki sayfalık açılım algılanırsa oluğu ortadan böl, iki sayfa kaydet.
    const gutter = state.mode === 'book' ? detectGutter(frame.imageData) : null;
    let savedPages = 0;
    let lastPageId = null;
    if (gutter != null) {
      const halves = splitSpread(frame.imageData, gutter);
      for (const half of halves) {
        const page = await processPage(half, null, bookId);
        lastPageId = page.id;
        savedPages++;
      }
    } else {
      const corners = overrideCorners || frame.corners || (state.lastQuality && state.lastQuality.quad) || null;
      const page = await processPage(frame.imageData, corners, bookId);
      lastPageId = page.id;
      savedPages = 1;
    }
    // Algılanan sayfa numaralarına göre otomatik sırala.
    await vault.sortPages(bookId);
    await refreshCounter();
    succeeded = true;
    if (savedPages > 1) showHint('Çift sayfa ayrıldı — 2 sayfa kaydedildi ✓', 1500);
    else showHint(QUALITY_HINTS.saved, 1300);
    return { pageId: lastPageId, bookId, source, pages: savedPages };
  } catch (error) {
    console.warn('Çekim başarısız', error);
    showHint(QUALITY_HINTS.failed, 1600);
    return null;
  } finally {
    state.busy = false;
    if (guard) {
      if (succeeded) guard.markCaptured();
      guard.setBusy(false);
    }
    setShutterBusy(false);
    if (state.lastQuality) updateQualityUi(state.lastQuality);
  }
}

// ---------------------------------------------------------------------------
// Stüdyo bağlantısı
// ---------------------------------------------------------------------------

async function openStudio() {
  if (!studio) return;
  if (guard) {
    guard.stop();
    // flaş düğmesini sıfırla
    state.torch = false;
    flashButton.setAttribute('aria-pressed', 'false');
    flashButton.classList.remove('active');
  }
  state.lastQuad = null;
  drawQuad(null);
  studio.open();
}

async function handleStudioClosed() {
  await refreshCounter();
  await startCamera();
}

async function handleBookActivated(bookId) {
  if (!vault) return;
  try {
    const book = await vault.getBook(bookId);
    if (book) {
      state.activeBooks[book.mode] = book.id;
      persistActiveBooks();
    }
  } catch (error) {
    console.warn(error);
  }
}

// ---------------------------------------------------------------------------
// Olay bağlantıları
// ---------------------------------------------------------------------------

function showFocusRing(clientX, clientY) {
  if (!focusRing) return;
  const rect = viewfinder.getBoundingClientRect();
  focusRing.style.left = `${clientX - rect.left}px`;
  focusRing.style.top = `${clientY - rect.top}px`;
  focusRing.classList.remove('show');
  void focusRing.offsetWidth;
  focusRing.classList.add('show');
}

async function handleTapFocus(event) {
  if (!guard || !guard.running || !video.videoWidth || !video.videoHeight) return;
  const rect = video.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  // object-fit: cover eşlemesi: dokunulan noktayı kamera karesinin içine çevir.
  const scale = Math.max(rect.width / video.videoWidth, rect.height / video.videoHeight);
  const drawWidth = video.videoWidth * scale;
  const drawHeight = video.videoHeight * scale;
  const offsetX = (rect.width - drawWidth) / 2;
  const offsetY = (rect.height - drawHeight) / 2;
  const x = Math.min(1, Math.max(0, (event.clientX - rect.left - offsetX) / drawWidth));
  const y = Math.min(1, Math.max(0, (event.clientY - rect.top - offsetY) / drawHeight));
  showFocusRing(event.clientX, event.clientY);
  let result = { ok: false, reason: 'failed' };
  try {
    result = await guard.focusAt(x, y);
  } catch {
    // yoksay
  }
  if (result && result.ok) showHint('Odaklandı', 1100);
  else if (result && result.reason === 'unsupported') showHint('Bu cihazda dokunarak odaklama yok', 1400);
  else if (result && result.reason === 'failed') showHint('Odaklanamadı', 1200);
}

function bindViewfinder() {
  for (const button of modeButtons) {
    button.addEventListener('click', () => setMode(button.dataset.mode));
  }

  libraryButton.addEventListener('click', () => openStudio());

  swapCamera.addEventListener('click', () => switchCamera());
  video.addEventListener('click', (event) => handleTapFocus(event));

  flashButton.addEventListener('click', async () => {
    if (!guard || !guard.running) {
      showHint('Kamera hazır değil', 1300);
      return;
    }
    const next = !state.torch;
    const ok = await guard.setTorch(next);
    if (!ok) {
      state.torch = false;
      flashButton.setAttribute('aria-pressed', 'false');
      flashButton.classList.remove('active');
      showHint('Bu cihazda flaş yok', 1500);
      return;
    }
    state.torch = next;
    flashButton.setAttribute('aria-pressed', String(next));
    flashButton.classList.toggle('active', next);
  });

  shutter.addEventListener('click', () => {
    capture('manual');
  });

  retryCamera.addEventListener('click', () => {
    startCamera();
  });

  window.addEventListener('resize', resizeOverlay);
  window.addEventListener('orientationchange', () => setTimeout(resizeOverlay, 120));
  if (typeof ResizeObserver !== 'undefined') {
    const observer = new ResizeObserver(() => resizeOverlay());
    observer.observe(viewfinder);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !guard || !guard.running) return;
    const track = guard.stream && guard.stream.getVideoTracks()[0];
    if (track && track.readyState === 'ended') {
      // Arka planda kapanan kamera akışını geri aç.
      startCamera();
      return;
    }
    // arka plandan dönünce otomatik çekim sayacını sıfırla
    guard.stableFrames = 0;
  });
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('./sw.js').catch((error) => {
    console.warn('Service worker kaydı başarısız', error);
  });
}

async function boot() {
  setMode(state.mode);
  resizeOverlay();
  bindViewfinder();
  try {
    vault = await VaultStore.open();
  } catch (error) {
    console.error('Kasa açılamadı', error);
    showPermissionError(Object.assign(new Error(error.message || 'IndexedDB kullanılamıyor'), { name: 'VaultError' }));
    return;
  }
  indexer = createOcrIndexer();
  studio = createStudio({
    root: studioRoot,
    vault,
    indexer,
    onClose: handleStudioClosed,
    onBookActivated: handleBookActivated,
    onLibraryChanged: refreshCounter,
  });
  await refreshCounter();
  await startCamera();
  if (navigator.storage && typeof navigator.storage.persist === 'function') {
    navigator.storage.persist().catch(() => {});
  }
  registerServiceWorker();
}

boot();
