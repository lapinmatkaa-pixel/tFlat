/**
 * pdf-exporter.js — Taranan sayfalardan veya galeriden seçilen JPG/PNG
 * görsellerinden sıfır bağımlılıklı PDF üretimi.
 *
 * Özellikler: 3 seviyeli sıkıştırma (Düşük / Dengeli / Yüksek), sayfa
 * birleştirme (yan yana tek sayfa), sayfa bölme (ortadan ikiye) ve 90°
 * katlarıyla sayfa döndürme. Tüm işlemler cihazda yapılır; ağ isteği yoktur.
 */

const A4_PORTRAIT = { width: 595.28, height: 841.89 };
const A4_LANDSCAPE = { width: 841.89, height: 595.28 };

/**
 * Sıkıştırma seviyeleri. `high` = daha çok sıkıştırma (küçük dosya),
 * `low` = daha az sıkıştırma (yüksek kalite, büyük dosya).
 */
export const COMPRESSION_LEVELS = {
  low: {
    id: 'low',
    label: 'Düşük',
    jpegQuality: 0.88,
    maxEdge: 2400,
    hint: 'En yüksek kalite, daha büyük dosya',
  },
  balanced: {
    id: 'balanced',
    label: 'Dengeli',
    jpegQuality: 0.76,
    maxEdge: 1800,
    hint: 'Önerilen: kalite ve boyut dengesi',
  },
  high: {
    id: 'high',
    label: 'Yüksek',
    jpegQuality: 0.58,
    maxEdge: 1400,
    hint: 'En küçük dosya, daha düşük çözünürlük',
  },
};

export function resolveCompression(level) {
  return COMPRESSION_LEVELS[level] || COMPRESSION_LEVELS.balanced;
}

/** Açıyı 0/90/180/270'ten birine normalleştirir. */
export function normalizeRotation(angle) {
  const value = Number(angle) || 0;
  return (((Math.round(value / 90) * 90) % 360) + 360) % 360;
}

/** Yalnızca JPEG ve PNG görselleri kabul eder. */
export function isSupportedImage(file) {
  if (!file) return false;
  const type = String(file.type || '').toLowerCase();
  if (type === 'image/jpeg' || type === 'image/jpg' || type === 'image/png') return true;
  const name = String(file.name || '').toLowerCase();
  return /\.(jpe?g|png)$/.test(name) && (!type || type === 'application/octet-stream');
}

/** Dosya adına güvenli hâle getirilmiş başlık. */
export function safePdfTitle(title) {
  const clean = String(title || 'tFlat')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
  return clean || 'tFlat';
}

/** İndirme için önerilen dosya adı: tFlat-YYYYAAGG-SSDD.pdf */
export function suggestPdfFilename(title = 'tFlat', date = new Date()) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const pad = (value) => String(value).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  return `${safePdfTitle(title)}-${stamp}.pdf`;
}

export function formatFileSize(bytes) {
  const value = Math.max(0, Number(bytes) || 0);
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${Math.round(value / 1024)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1).replace('.', ',')} MB`;
}

// ---------------------------------------------------------------------------
// PDF yazıcı (saf JavaScript, sıfır bağımlılık)
// ---------------------------------------------------------------------------

function latin1Bytes(str) {
  const bytes = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) bytes[i] = str.charCodeAt(i) & 0xff;
  return bytes;
}

const fmt = (number) => Number(number.toFixed(2)).toString();

function pdfNameString(str) {
  const clean = String(str ?? '').replace(/[^\x20-\x7e]/g, '?');
  return `(${clean.replace(/[\\()]/g, (match) => `\\${match}`)})`;
}

function pdfTextString(str) {
  const value = String(str ?? '');
  if (/^[\x20-\x7e]*$/.test(value)) return pdfNameString(value);
  let hex = 'FEFF'; // UTF-16BE BOM
  for (let i = 0; i < value.length; i++) {
    hex += value.charCodeAt(i).toString(16).padStart(4, '0').toUpperCase();
  }
  return `<${hex}>`;
}

function pdfDate(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return `D:${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

/** Görselin yönüne göre A4 sayfa boyutu (dikey / yatay). */
export function pageSizeFor(width, height) {
  return Number(width) > Number(height) ? { ...A4_LANDSCAPE } : { ...A4_PORTRAIT };
}

function toUint8(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new Error('Geçersiz görüntü verisi');
}

/**
 * JPEG görüntülerden düz (metin katmansız) PDF baytları üretir.
 * Sayfalar A4 boyutundadır; görsel en-boy oranı korunarak sayfaya ortalanır.
 * @param {Array<{jpeg: Uint8Array|ArrayBuffer, width: number, height: number}>} pages
 * @param {{title?: string, createdAt?: Date}} [options]
 * @returns {Uint8Array}
 */
export function buildImagePdfBytes(pages, options = {}) {
  if (!Array.isArray(pages) || !pages.length) throw new Error('PDF için en az bir görsel gerekli');
  const title = options.title || 'tFlat';
  const createdAt = options.createdAt || new Date();

  const specs = pages.map((page, index) => {
    if (!page) throw new Error(`Sayfa ${index + 1} bulunamadı`);
    const jpeg = toUint8(page.jpeg);
    if (!jpeg.length) throw new Error(`Sayfa ${index + 1} görüntüsü boş`);
    const imgW = Math.max(1, Number(page.width) || 1000);
    const imgH = Math.max(1, Number(page.height) || 1414);
    const size = pageSizeFor(imgW, imgH);
    const margin = 0;
    const scale = Math.min((size.width - margin * 2) / imgW, (size.height - margin * 2) / imgH);
    const drawW = imgW * scale;
    const drawH = imgH * scale;
    const x = (size.width - drawW) / 2;
    const y = (size.height - drawH) / 2;
    const content = `q\n${fmt(drawW)} 0 0 ${fmt(drawH)} ${fmt(x)} ${fmt(y)} cm\n/Im0 Do\nQ\n`;
    return { jpeg, imgW, imgH, pageW: size.width, pageH: size.height, content };
  });

  const firstPageId = 4;
  const totalObjects = 3 + specs.length * 3;
  const chunks = [];
  let offset = 0;
  const offsets = new Array(totalObjects + 1).fill(0);
  const pushStr = (str) => {
    const bytes = latin1Bytes(str);
    chunks.push(bytes);
    offset += bytes.length;
  };
  const pushBytes = (bytes) => {
    chunks.push(bytes);
    offset += bytes.length;
  };
  const beginObj = (id) => {
    offsets[id] = offset;
    pushStr(`${id} 0 obj\n`);
  };
  const endObj = () => pushStr('\nendobj\n');

  pushStr('%PDF-1.4\n');
  pushBytes(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  // 1: Catalog
  beginObj(1);
  pushStr('<< /Type /Catalog /Pages 2 0 R >>');
  endObj();

  // 2: Pages
  const kids = specs.map((_, index) => `${firstPageId + index * 3} 0 R`).join(' ');
  beginObj(2);
  pushStr(`<< /Type /Pages /Kids [${kids}] /Count ${specs.length} >>`);
  endObj();

  // 3: Info
  beginObj(3);
  pushStr(
    `<< /Title ${pdfTextString(title)} /Producer (tFlat) /Creator (tFlat PWA) /CreationDate (${pdfDate(createdAt)}) >>`,
  );
  endObj();

  specs.forEach((spec, index) => {
    const pageId = firstPageId + index * 3;
    const contentId = pageId + 1;
    const imageId = pageId + 2;
    const contentBytes = latin1Bytes(spec.content);

    beginObj(pageId);
    pushStr(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${fmt(spec.pageW)} ${fmt(spec.pageH)}] /Resources << /XObject << /Im0 ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    endObj();

    beginObj(contentId);
    pushStr(`<< /Length ${contentBytes.length} >>\nstream\n`);
    pushBytes(contentBytes);
    pushStr('\nendstream');
    endObj();

    beginObj(imageId);
    pushStr(
      `<< /Type /XObject /Subtype /Image /Width ${Math.max(1, Math.round(spec.imgW))} /Height ${Math.max(1, Math.round(spec.imgH))} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${spec.jpeg.length} >>\nstream\n`,
    );
    pushBytes(spec.jpeg);
    pushStr('\nendstream');
    endObj();
  });

  const xrefOffset = offset;
  let xref = `xref\n0 ${totalObjects + 1}\n0000000000 65535 f \n`;
  for (let id = 1; id <= totalObjects; id++) {
    xref += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  pushStr(xref);

  const output = new Uint8Array(offset);
  let cursor = 0;
  for (const chunk of chunks) {
    output.set(chunk, cursor);
    cursor += chunk.length;
  }
  return output;
}

// ---------------------------------------------------------------------------
// Tarayıcı tarafı görüntü işlemleri (canvas / ImageBitmap)
// ---------------------------------------------------------------------------

function requireDom(what) {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    throw new Error(`${what} bu ortamda kullanılamıyor`);
  }
}

function createCanvas(width, height) {
  requireDom('Görüntü işleme');
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  return canvas;
}

function context2d(canvas) {
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Görüntü tuvali açılamadı');
  ctx.imageSmoothingEnabled = true;
  if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
  return ctx;
}

function canvasToBlob(canvas, type = 'image/jpeg', quality = 0.85) {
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

/** Blob'u çözülebilir bir kaynağa dönüştürür: ImageBitmap, olmazsa Image. */
export async function decodeImage(blob) {
  if (!blob) throw new Error('Görsel bulunamadı');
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

/** Döndürülmüş görüntünün piksel boyutları. */
export function rotatedSize(width, height, rotation = 0) {
  return normalizeRotation(rotation) % 180 === 0 ? { width, height } : { width: height, height: width };
}

/** Kaynağı hedef tuvale döndürülmüş olarak beyaz zemin üzerine çizer. */
export function drawRotatedImage(canvas, source, width, height, rotation = 0) {
  const angle = normalizeRotation(rotation);
  const ctx = context2d(canvas);
  const cw = canvas.width;
  const ch = canvas.height;
  ctx.save();
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, cw, ch);
  ctx.translate(cw / 2, ch / 2);
  ctx.rotate((angle * Math.PI) / 180);
  const dw = angle % 180 === 0 ? cw : ch;
  const dh = angle % 180 === 0 ? ch : cw;
  ctx.drawImage(source, -dw / 2, -dh / 2, dw, dh);
  ctx.restore();
}

async function rotatedCanvas(blob, rotation = 0) {
  const decoded = await decodeImage(blob);
  const angle = normalizeRotation(rotation);
  const size = rotatedSize(decoded.width, decoded.height, angle);
  const canvas = createCanvas(size.width, size.height);
  drawRotatedImage(canvas, decoded.source, decoded.width, decoded.height, angle);
  decoded.close();
  return canvas;
}

/**
 * Galeri görseli için küçük resim üretir ve gerçek boyutları döndürür.
 * @returns {Promise<{thumb: Blob, width: number, height: number}>}
 */
export async function createThumbnail(blob, { maxEdge = 320, quality = 0.8, rotation = 0 } = {}) {
  const full = await rotatedCanvas(blob, rotation);
  const scale = Math.min(1, maxEdge / Math.max(full.width, full.height));
  const width = Math.max(1, Math.round(full.width * scale));
  const height = Math.max(1, Math.round(full.height * scale));
  const canvas = createCanvas(width, height);
  const ctx = context2d(canvas);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(full, 0, 0, width, height);
  return {
    thumb: await canvasToBlob(canvas, 'image/jpeg', quality),
    width: full.width,
    height: full.height,
  };
}

/**
 * Tek görseli seçilen sıkıştırma seviyesine göre döndürüp JPEG'e kodlar.
 * @param {{blob: Blob, rotation?: number}} item
 * @returns {Promise<{image: Blob, width: number, height: number}>}
 */
export async function encodeItem(item, compression = 'balanced') {
  if (!item || !item.blob) throw new Error('Görsel bulunamadı');
  const preset = resolveCompression(compression);
  const full = await rotatedCanvas(item.blob, item.rotation || 0);
  const scale = Math.min(1, preset.maxEdge / Math.max(full.width, full.height));
  const width = Math.max(1, Math.round(full.width * scale));
  const height = Math.max(1, Math.round(full.height * scale));
  let source = full;
  if (scale < 1) {
    source = createCanvas(width, height);
    const ctx = context2d(source);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(full, 0, 0, width, height);
  }
  const image = await canvasToBlob(source, 'image/jpeg', preset.jpegQuality);
  return { image, width: source.width, height: source.height };
}

/**
 * Bir görseli ortadan ikiye böler (varsayılan: dikey kesim, sol/sağ yarı).
 * Döndürme varsa önce uygulanır; parçaların döndürmesi 0 olur.
 * @param {Blob} blob
 * @param {{axis?: 'vertical'|'horizontal', rotation?: number, quality?: number}} [options]
 * @returns {Promise<Array<{blob: Blob, width: number, height: number}>>}
 */
export async function splitImageBlob(blob, { axis = 'vertical', rotation = 0, quality = 0.92 } = {}) {
  const full = await rotatedCanvas(blob, rotation);
  const W = full.width;
  const H = full.height;
  const vertical = axis !== 'horizontal';
  if ((vertical ? W : H) < 4) throw new Error('Sayfa bölünemeyecek kadar küçük');
  const half = Math.floor((vertical ? W : H) / 2);
  const rects = vertical
    ? [
        { x: 0, y: 0, w: half, h: H },
        { x: half, y: 0, w: W - half, h: H },
      ]
    : [
        { x: 0, y: 0, w: W, h: half },
        { x: 0, y: half, w: W, h: H - half },
      ];
  const parts = [];
  for (const rect of rects) {
    const canvas = createCanvas(rect.w, rect.h);
    const ctx = context2d(canvas);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, rect.w, rect.h);
    ctx.drawImage(full, rect.x, rect.y, rect.w, rect.h, 0, 0, rect.w, rect.h);
    parts.push({
      blob: await canvasToBlob(canvas, 'image/jpeg', quality),
      width: rect.w,
      height: rect.h,
    });
  }
  return parts;
}

/**
 * İki görseli tek sayfada birleştirir (varsayılan: yan yana; dikeyde alt alta).
 * Girdi öğeleri {blob, rotation} ya da doğrudan Blob olabilir.
 * @returns {Promise<{blob: Blob, width: number, height: number}>}
 */
export async function mergeImages(first, second, { direction = 'horizontal', quality = 0.92 } = {}) {
  const toItem = (value) => (value && value.blob ? value : { blob: value, rotation: 0 });
  const a = await rotatedCanvas(toItem(first).blob, toItem(first).rotation || 0);
  const b = await rotatedCanvas(toItem(second).blob, toItem(second).rotation || 0);
  const horizontal = direction !== 'vertical';
  const width = horizontal ? a.width + b.width : Math.max(a.width, b.width);
  const height = horizontal ? Math.max(a.height, b.height) : a.height + b.height;
  const canvas = createCanvas(width, height);
  const ctx = context2d(canvas);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  if (horizontal) {
    ctx.drawImage(a, 0, Math.round((height - a.height) / 2));
    ctx.drawImage(b, a.width, Math.round((height - b.height) / 2));
  } else {
    ctx.drawImage(a, Math.round((width - a.width) / 2), 0);
    ctx.drawImage(b, Math.round((width - b.width) / 2), a.height);
  }
  return { blob: await canvasToBlob(canvas, 'image/jpeg', quality), width, height };
}

/**
 * Görsel listesini tek PDF'ye dönüştürür.
 * @param {Array<{blob: Blob, rotation?: number}>} items
 * @param {{title?: string, compression?: 'low'|'balanced'|'high', onProgress?: (done: number, total: number) => void}} [options]
 * @returns {Promise<{blob: Blob, pageCount: number, bytes: number}>}
 */
export async function buildPdfFromItems(items, { title = 'tFlat', compression = 'balanced', onProgress } = {}) {
  if (!Array.isArray(items) || !items.length) throw new Error('PDF için en az bir görsel ekleyin');
  const pages = [];
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    if (!item || !item.blob) throw new Error(`Görsel ${index + 1} bulunamadı`);
    const encoded = await encodeItem(item, compression);
    const jpeg = new Uint8Array(await encoded.image.arrayBuffer());
    pages.push({ jpeg, width: encoded.width, height: encoded.height });
    if (typeof onProgress === 'function') onProgress(index + 1, items.length);
  }
  const pdfBytes = buildImagePdfBytes(pages, { title });
  return {
    blob: new Blob([pdfBytes], { type: 'application/pdf' }),
    pageCount: pages.length,
    bytes: pdfBytes.length,
  };
}
