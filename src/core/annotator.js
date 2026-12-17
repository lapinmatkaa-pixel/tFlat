/**
 * annotator.js — Okuyucu Stüdyosu içinde yalnızca gerektiğinde açılan minimal
 * işaretleme araçları: Vurgulayıcı (sarı), Hassas Bilgi Karartma (kalıcı siyah
 * bant) ve Serbest Çizim / E-İmza.
 *
 * Noktalar 0..1 aralığında normalize edilir; böylece önizleme tuvali ile
 * kaydedilen görüntü aynı çizimi ölçekten bağımsız üretir. Kaydetme sırasında
 * işaretler görüntünün üzerine düzleştirilir (flatten); karartma bu yüzden
 * kalıcıdır ve alttaki içerik yeni görüntüde yer almaz.
 */

export const ANNOTATION_TOOLS = {
  highlight: {
    id: 'highlight',
    label: 'Vurgula',
    color: '#ffd60a',
    alpha: 0.42,
    width: 0.024,
    composite: 'multiply',
  },
  redact: {
    id: 'redact',
    label: 'Karart',
    color: '#000000',
    alpha: 1,
    width: 0.045,
    composite: 'source-over',
  },
  draw: {
    id: 'draw',
    label: 'Çiz / İmza',
    color: '#111111',
    alpha: 0.95,
    width: 0.0045,
    composite: 'source-over',
  },
};

export const DEFAULT_TOOL = 'highlight';
export const MIN_STROKE_DISTANCE = 0.0015;

export function clamp01(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 0;
  if (numeric < 0) return 0;
  if (numeric > 1) return 1;
  return numeric;
}

export function normalizePoint(x, y) {
  return { x: clamp01(x), y: clamp01(y) };
}

/** Yeni bir çizgi (stroke) başlatır. */
export function startStroke(toolName, point) {
  const def = ANNOTATION_TOOLS[toolName] || ANNOTATION_TOOLS[DEFAULT_TOOL];
  return {
    tool: def.id,
    color: def.color,
    alpha: def.alpha,
    width: def.width,
    composite: def.composite,
    points: [normalizePoint(point && point.x, point && point.y)],
  };
}

/** Çizgiye yeni nokta ekler; çok yakın noktaları atlar. */
export function extendStroke(stroke, point, minDistance = MIN_STROKE_DISTANCE) {
  if (!stroke || !Array.isArray(stroke.points)) return false;
  const last = stroke.points[stroke.points.length - 1];
  const x = clamp01(point && point.x);
  const y = clamp01(point && point.y);
  if (last && Math.abs(x - last.x) + Math.abs(y - last.y) < minDistance) return false;
  stroke.points.push({ x, y });
  return true;
}

/** Çizgi kalınlığı: görüntünün kısa kenarına göre ölçeklenir. */
export function strokeLineWidth(stroke, width, height) {
  const relativeWidth = Number(stroke && stroke.width) || 0.01;
  return Math.max(1, relativeWidth * Math.min(width, height));
}

/**
 * Çizgileri verilen 2B bağlama çizer. Önizleme ve kayıt aynı işlevi kullanır.
 * @param {CanvasRenderingContext2D} ctx
 * @param {Array} strokes
 * @param {number} width
 * @param {number} height
 */
export function applyStrokes(ctx, strokes, width, height) {
  if (!ctx || !Array.isArray(strokes)) return;
  for (const stroke of strokes) {
    if (!stroke || !Array.isArray(stroke.points) || !stroke.points.length) continue;
    const lineWidth = strokeLineWidth(stroke, width, height);
    const points = stroke.points.map((point) => ({
      x: clamp01(point.x) * width,
      y: clamp01(point.y) * height,
    }));
    ctx.save();
    ctx.globalAlpha = stroke.alpha != null ? stroke.alpha : 1;
    ctx.globalCompositeOperation = stroke.composite || 'source-over';
    ctx.strokeStyle = stroke.color || '#111111';
    ctx.fillStyle = stroke.color || '#111111';
    ctx.lineWidth = lineWidth;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (points.length === 1) {
      ctx.beginPath();
      ctx.arc(points[0].x, points[0].y, lineWidth / 2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.beginPath();
      ctx.moveTo(points[0].x, points[0].y);
      for (let index = 1; index < points.length; index++) {
        ctx.lineTo(points[index].x, points[index].y);
      }
      ctx.stroke();
    }
    ctx.restore();
  }
}

async function decodeSource(blob) {
  if (!blob) throw new Error('Sayfa görüntüsü bulunamadı');
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        close() {
          if (typeof bitmap.close === 'function') bitmap.close();
        },
      };
    } catch {
      // Image yedeğine düş
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    const image = await new Promise((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error('Görsel açılamadı'));
      element.src = url;
    });
    return {
      source: image,
      width: image.naturalWidth || image.width,
      height: image.naturalHeight || image.height,
      close() {
        URL.revokeObjectURL(url);
      },
    };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

function canvasToBlob(canvas, type = 'image/jpeg', quality = 0.9) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Görüntü kodlanamadı'));
      },
      type,
      quality,
    );
  });
}

/**
 * Bir tuval üzerinde işaretleme oturumu açar. İşaretler dokunma/fare ile
 * çizilir (pointer events); `render()` görüntüyü işaretlerle birlikte JPEG'e
 * düzleştirir ve küçük resim üretir.
 *
 * @param {object} options
 * @param {HTMLCanvasElement} options.canvas görünür önizleme tuvali
 * @param {Blob} options.blob sayfa görüntüsü
 * @param {'highlight'|'redact'|'draw'} [options.tool]
 * @param {number} [options.maxEdge] kayıt için üst kenar sınırı (px)
 * @param {number} [options.jpegQuality]
 * @param {(count: number) => void} [options.onChange] çizgi sayısı değişince
 */
export async function createAnnotator({
  canvas,
  blob,
  tool = DEFAULT_TOOL,
  maxEdge = 2400,
  jpegQuality = 0.9,
  onChange,
} = {}) {
  if (!canvas || typeof canvas.getContext !== 'function') throw new Error('İşaretleme tuvali bulunamadı');
  const decoded = await decodeSource(blob);
  const width = decoded.width;
  const height = decoded.height;
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Görüntü tuvali açılamadı');

  const strokes = [];
  let activeTool = ANNOTATION_TOOLS[tool] ? tool : DEFAULT_TOOL;
  let current = null;
  let rafId = 0;
  let destroyed = false;

  function redraw() {
    if (destroyed) return;
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(decoded.source, 0, 0, width, height);
    applyStrokes(ctx, strokes, width, height);
    if (current) applyStrokes(ctx, [current], width, height);
  }

  function scheduleRedraw() {
    if (destroyed || rafId) return;
    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        redraw();
      });
    } else {
      redraw();
    }
  }

  function pointFromEvent(event) {
    const rect = canvas.getBoundingClientRect();
    const rectWidth = rect.width || width;
    const rectHeight = rect.height || height;
    return normalizePoint((event.clientX - rect.left) / rectWidth, (event.clientY - rect.top) / rectHeight);
  }

  function onPointerDown(event) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    event.preventDefault();
    if (typeof canvas.setPointerCapture === 'function' && event.pointerId != null) {
      try {
        canvas.setPointerCapture(event.pointerId);
      } catch {
        // yoksay
      }
    }
    current = startStroke(activeTool, pointFromEvent(event));
    scheduleRedraw();
  }

  function onPointerMove(event) {
    if (!current) return;
    event.preventDefault();
    if (extendStroke(current, pointFromEvent(event))) scheduleRedraw();
  }

  function finishStroke(event) {
    if (!current) return;
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    strokes.push(current);
    current = null;
    if (rafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    redraw();
    if (typeof onChange === 'function') onChange(strokes.length);
  }

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', finishStroke);
  canvas.addEventListener('pointercancel', finishStroke);
  redraw();

  return {
    get tool() {
      return activeTool;
    },
    get strokeCount() {
      return strokes.length;
    },
    setTool(name) {
      if (ANNOTATION_TOOLS[name]) activeTool = name;
    },
    hasStrokes() {
      return strokes.length > 0 || Boolean(current);
    },
    undo() {
      if (!strokes.length) return false;
      strokes.pop();
      redraw();
      if (typeof onChange === 'function') onChange(strokes.length);
      return true;
    },
    clear() {
      strokes.length = 0;
      current = null;
      redraw();
      if (typeof onChange === 'function') onChange(0);
    },
    /**
     * İşaretleri görüntünün üzerine kalıcı olarak işler.
     * @param {{maxEdge?: number, quality?: number}} [options]
     * @returns {Promise<{image: Blob, thumb: Blob, width: number, height: number, strokeCount: number}>}
     */
    async render({ maxEdge: limit = maxEdge, quality = jpegQuality } = {}) {
      if (current) {
        strokes.push(current);
        current = null;
      }
      if (!strokes.length) throw new Error('Önce işaretleme yapın');
      const scale = Math.min(1, limit / Math.max(width, height));
      const outW = Math.max(1, Math.round(width * scale));
      const outH = Math.max(1, Math.round(height * scale));
      const out = document.createElement('canvas');
      out.width = outW;
      out.height = outH;
      const octx = out.getContext('2d');
      if (!octx) throw new Error('Görüntü tuvali açılamadı');
      octx.fillStyle = '#ffffff';
      octx.fillRect(0, 0, outW, outH);
      octx.imageSmoothingEnabled = true;
      if ('imageSmoothingQuality' in octx) octx.imageSmoothingQuality = 'high';
      octx.drawImage(decoded.source, 0, 0, outW, outH);
      applyStrokes(octx, strokes, outW, outH);
      const image = await canvasToBlob(out, 'image/jpeg', quality);

      const thumbScale = Math.min(1, 320 / Math.max(outW, outH));
      const thumbW = Math.max(1, Math.round(outW * thumbScale));
      const thumbH = Math.max(1, Math.round(outH * thumbScale));
      const thumbCanvas = document.createElement('canvas');
      thumbCanvas.width = thumbW;
      thumbCanvas.height = thumbH;
      const tctx = thumbCanvas.getContext('2d');
      tctx.imageSmoothingEnabled = true;
      if ('imageSmoothingQuality' in tctx) tctx.imageSmoothingQuality = 'high';
      tctx.drawImage(out, 0, 0, thumbW, thumbH);
      const thumb = await canvasToBlob(thumbCanvas, 'image/jpeg', 0.78);

      return { image, thumb, width: outW, height: outH, strokeCount: strokes.length };
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
      rafId = 0;
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', finishStroke);
      canvas.removeEventListener('pointercancel', finishStroke);
      if (typeof decoded.close === 'function') decoded.close();
    },
  };
}
