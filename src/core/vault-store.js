/**
 * vault-store.js — IndexedDB tabanlı, tamamen yerel (gizlilik odaklı) depolama
 * ve aranabilir PDF / EPUB dışa aktarma.
 *
 * Hiçbir veri cihazdan dışarı çıkmaz; ağ isteği yapılmaz.
 * PDF ve EPUB yazıcıları da sıfır bağımlılıkla, saf JavaScript ile üretilir.
 */

import {
  autoOrderPages,
  buildSearchIndex,
  searchIndex,
  synthesizeWords,
} from './ocr-indexer.js';

const DB_NAME = 'tflat-vault';
const DB_VERSION = 1;
const encoder = new TextEncoder();

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

function makeId() {
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('İşlem iptal edildi'));
  });
}

function openDatabase(name = DB_NAME) {
  return new Promise((resolve, reject) => {
    if (typeof globalThis.indexedDB === 'undefined') {
      reject(new Error('IndexedDB bu ortamda kullanılamıyor'));
      return;
    }
    const request = globalThis.indexedDB.open(name, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('books')) {
        const store = db.createObjectStore('books', { keyPath: 'id' });
        store.createIndex('updatedAt', 'updatedAt');
      }
      if (!db.objectStoreNames.contains('pages')) {
        const store = db.createObjectStore('pages', { keyPath: 'id' });
        store.createIndex('bookId', 'bookId');
        store.createIndex('bookId_order', ['bookId', 'order']);
      }
      if (!db.objectStoreNames.contains('ocr')) {
        const store = db.createObjectStore('ocr', { keyPath: 'pageId' });
        store.createIndex('bookId', 'bookId');
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('Veritabanı başka bir sekmede açık'));
  });
}

// ---------------------------------------------------------------------------
// PDF yazıcı (sıfır bağımlılık)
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

function utf16Hex(str) {
  let hex = '';
  for (let i = 0; i < str.length; i++) {
    hex += str.charCodeAt(i).toString(16).padStart(4, '0').toUpperCase();
  }
  return hex;
}

function pdfDate(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return `D:${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

const TO_UNICODE_CMAP = [
  '/CIDInit /ProcSet findresource begin',
  '12 dict begin',
  'begincmap',
  '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
  '/CMapName /Adobe-Identity-UCS def',
  '/CMapType 2 def',
  '1 begincodespacerange',
  '<0000> <FFFF>',
  'endcodespacerange',
  '1 beginbfrange',
  '<0000> <FFFF> <0000>',
  'endbfrange',
  'endcmap',
  'CMapName currentdict /CMap defineresource pop',
  'end',
  'end',
  '',
].join('\n');

function buildPageContent(pageW, pageH, words) {
  let content = `q\n${fmt(pageW)} 0 0 ${fmt(pageH)} 0 0 cm\n/Im0 Do\nQ\n`;
  if (words && words.length) {
    for (const word of words) {
      if (!word || !word.text) continue;
      const x = clamp(Number(word.x) || 0, 0, 1) * pageW;
      const yTop = clamp(Number(word.y) || 0, 0, 1);
      const h = clamp(Number(word.h) || 0.02, 0.004, 0.6);
      const w = clamp(Number(word.w) || 0.02, 0.002, 1);
      const boxH = h * pageH;
      const fontSize = Math.max(1.5, boxH * 0.82);
      const ty = pageH - (yTop + h) * pageH + boxH * 0.1;
      const targetWidth = w * pageW;
      const naturalWidth = 0.5 * fontSize * Math.max(1, word.text.length);
      const horizontalScale = clamp((targetWidth / naturalWidth) * 100, 25, 500);
      // 3 Tr = görünmez metin (aranabilir / seçilebilir katman)
      content += `BT 3 Tr /F1 ${fmt(fontSize)} Tf ${fmt(horizontalScale)} Tz 1 0 0 1 ${fmt(x)} ${fmt(ty)} Tm <${utf16Hex(word.text)}> Tj ET\n`;
    }
  }
  return content;
}

/**
 * Sayfalardan aranabilir PDF baytları üretir.
 * Görüntüler JPEG olarak DCTDecode ile gömülür; OCR kelimeleri görünmez
 * metin katmanı (render mode 3, Identity-H + ToUnicode) olarak eklenir.
 * @param {{id?:string,title?:string}} book
 * @param {Array} pages {id,width,height,image:Blob}
 * @param {Map<string, object>} ocrByPage pageId → {text, words}
 * @returns {Promise<Uint8Array>}
 */
export async function buildPdfBytes(book, pages, ocrByPage = new Map()) {
  if (!pages || !pages.length) throw new Error('Bu kitapta sayfa yok');
  const pageW = 595.28; // A4 genişliği (pt)
  const specs = [];
  for (const page of pages) {
    if (!page || !page.image) throw new Error('Sayfa görüntüsü yok');
    const imageBytes = new Uint8Array(await page.image.arrayBuffer());
    const imgW = Number(page.width) || 1000;
    const imgH = Number(page.height) || 1414;
    const pageH = Math.min(2000, Math.max(100, pageW * (imgH / imgW)));
    const ocr = ocrByPage && typeof ocrByPage.get === 'function' ? ocrByPage.get(page.id) : null;
    const text = ocr ? String(ocr.text || '') : '';
    let words = ocr && Array.isArray(ocr.words) ? ocr.words : [];
    if (!words.length && text) words = synthesizeWords(text);
    const content = buildPageContent(pageW, pageH, words);
    specs.push({ imageBytes, imgW, imgH, pageW, pageH, content });
  }

  const firstPageId = 8;
  const totalObjects = 7 + specs.length * 3;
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
  pushStr('<< /Type /Catalog /Pages 2 0 R /Lang (tr-TR) >>');
  endObj();

  // 2: Pages
  const kids = specs.map((_, index) => `${firstPageId + index * 3} 0 R`).join(' ');
  beginObj(2);
  pushStr(`<< /Type /Pages /Kids [${kids}] /Count ${specs.length} >>`);
  endObj();

  // 3: Info
  beginObj(3);
  pushStr(
    `<< /Title ${pdfTextString(book && book.title ? book.title : 'tFlat')} /Producer (tFlat) /Creator (tFlat PWA) /CreationDate (${pdfDate(new Date())}) >>`,
  );
  endObj();

  // 4-7: görünmez metin katmanı için Type0 / CIDFontType2 / ToUnicode
  beginObj(4);
  pushStr('<< /Type /Font /Subtype /Type0 /BaseFont /Helvetica /Encoding /Identity-H /DescendantFonts [5 0 R] /ToUnicode 7 0 R >>');
  endObj();
  beginObj(5);
  pushStr(
    '<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Helvetica /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor 6 0 R /DW 600 /CIDToGIDMap /Identity >>',
  );
  endObj();
  beginObj(6);
  pushStr(
    '<< /Type /FontDescriptor /FontName /Helvetica /Flags 32 /FontBBox [-166 -225 1000 931] /ItalicAngle 0 /Ascent 718 /Descent -207 /CapHeight 718 /StemV 88 >>',
  );
  endObj();
  {
    const cmapBytes = latin1Bytes(TO_UNICODE_CMAP);
    beginObj(7);
    pushStr(`<< /Length ${cmapBytes.length} >>\nstream\n`);
    pushBytes(cmapBytes);
    pushStr('\nendstream');
    endObj();
  }

  // Sayfalar
  specs.forEach((spec, index) => {
    const pageId = firstPageId + index * 3;
    const contentId = pageId + 1;
    const imageId = pageId + 2;
    const contentBytes = latin1Bytes(spec.content);

    beginObj(pageId);
    pushStr(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${fmt(spec.pageW)} ${fmt(spec.pageH)}] /Resources << /XObject << /Im0 ${imageId} 0 R >> /Font << /F1 4 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    endObj();

    beginObj(contentId);
    pushStr(`<< /Length ${contentBytes.length} >>\nstream\n`);
    pushBytes(contentBytes);
    pushStr('\nendstream');
    endObj();

    beginObj(imageId);
    pushStr(
      `<< /Type /XObject /Subtype /Image /Width ${Math.max(1, Math.round(spec.imgW))} /Height ${Math.max(1, Math.round(spec.imgH))} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${spec.imageBytes.length} >>\nstream\n`,
    );
    pushBytes(spec.imageBytes);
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
// EPUB yazıcı + minimal ZIP (store yöntemi, sıfır bağımlılık)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** entries: [{ name, data: Uint8Array }] — sıkıştırmasız (stored) ZIP üretir. */
export function buildZip(entries) {
  const now = new Date();
  const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
  const dosDate = (((now.getFullYear() - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f);
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const data = entry.data instanceof Uint8Array ? entry.data : encoder.encode(String(entry.data));
    const crc = crc32(data);
    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8 isim bayrağı
    lv.setUint16(8, 0, true); // stored
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);

    localParts.push(local, data);
    centralParts.push(central);
    offset += local.length + data.length;
  }

  const centralSize = centralParts.reduce((acc, part) => acc + part.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const output = new Uint8Array(offset + centralSize + 22);
  let cursor = 0;
  for (const part of [...localParts, ...centralParts, eocd]) {
    output.set(part, cursor);
    cursor += part.length;
  }
  return output;
}

/**
 * Basit ZIP okuyucu: yalnızca sıkıştırmasız (stored) girdileri destekler.
 * tFlat yedekleri bu biçimde üretilir. Dönüş: [{ name, data: Uint8Array }].
 */
export function readZipEntries(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 22) throw new Error('ZIP dosyası okunamadı');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  let eocd = -1;
  const searchFrom = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= searchFrom; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('ZIP dosyası okunamadı');
  const total = view.getUint16(eocd + 10, true);
  const centralOffset = view.getUint32(eocd + 16, true);
  const entries = [];
  let ptr = centralOffset;
  for (let index = 0; index < total; index++) {
    if (ptr + 46 > bytes.length || view.getUint32(ptr, true) !== 0x02014b50) {
      throw new Error('ZIP dizini bozuk');
    }
    const method = view.getUint16(ptr + 10, true);
    const crc = view.getUint32(ptr + 16, true);
    const compressedSize = view.getUint32(ptr + 20, true);
    const nameLen = view.getUint16(ptr + 28, true);
    const extraLen = view.getUint16(ptr + 30, true);
    const commentLen = view.getUint16(ptr + 32, true);
    const localOffset = view.getUint32(ptr + 42, true);
    if (method !== 0) throw new Error('Bu ZIP sıkıştırılmış; tFlat yedeği bekleniyor');
    const name = decoder.decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen));
    if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x04034b50) {
      throw new Error('ZIP girdisi bozuk');
    }
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const start = localOffset + 30 + localNameLen + localExtraLen;
    if (start + compressedSize > bytes.length) throw new Error('ZIP girdisi eksik');
    const data = bytes.slice(start, start + compressedSize);
    if (crc32(data) !== crc) throw new Error(`Yedek girdisi bozuk: ${name}`);
    entries.push({ name, data });
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function blobToBytes(blob) {
  if (!blob) return null;
  if (blob instanceof Uint8Array) return blob;
  if (typeof blob.arrayBuffer === 'function') return new Uint8Array(await blob.arrayBuffer());
  return null;
}

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const EPUB_CSS = `body{margin:0;background:#0b0c0e;color:#e8e6e1;font-family:serif}
.page{margin:0;padding:0;text-align:center}
.page img{display:block;width:100%;height:auto;margin:0 auto}
.ocr{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
`;

/**
 * Sayfalardan EPUB 3 baytları üretir (sabit görüntü + gizli OCR metni).
 * @returns {Promise<Uint8Array>}
 */
export async function buildEpubBytes(book, pages, ocrByPage = new Map()) {
  if (!pages || !pages.length) throw new Error('Bu kitapta sayfa yok');
  const title = (book && book.title) || 'tFlat Taraması';
  const language = (book && book.language) || 'tr';
  const bookId = (book && book.id) || makeId();
  const identifier = `urn:uuid:${bookId}`;
  const modified = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const entries = [];

  entries.push({ name: 'mimetype', data: encoder.encode('application/epub+zip') });
  entries.push({
    name: 'META-INF/container.xml',
    data: encoder.encode(
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">\n' +
        '  <rootfiles>\n' +
        '    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>\n' +
        '  </rootfiles>\n' +
        '</container>\n',
    ),
  });
  entries.push({ name: 'OEBPS/style.css', data: encoder.encode(EPUB_CSS) });

  const items = [];
  const spine = [];
  const navItems = [];

  for (let index = 0; index < pages.length; index++) {
    const page = pages[index];
    if (!page || !page.image) throw new Error('Sayfa görüntüsü yok');
    const number = index + 1;
    const padded = String(number).padStart(3, '0');
    const ocr = ocrByPage && typeof ocrByPage.get === 'function' ? ocrByPage.get(page.id) : null;
    const ocrText = ocr ? String(ocr.text || '').trim() : '';
    const label = page.pageNumber != null ? `Sayfa ${page.pageNumber}` : `Sayfa ${number}`;
    const imageBytes = new Uint8Array(await page.image.arrayBuffer());
    const imagePath = `images/page-${padded}.jpg`;
    const pagePath = `pages/page-${padded}.xhtml`;

    entries.push({ name: `OEBPS/${imagePath}`, data: imageBytes });
    const xhtml =
      '<?xml version="1.0" encoding="utf-8"?>\n' +
      '<!DOCTYPE html>\n' +
      `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="${escapeXml(language)}" xml:lang="${escapeXml(language)}">\n` +
      '<head>\n' +
      '  <meta charset="utf-8"/>\n' +
      `  <title>${escapeXml(label)}</title>\n` +
      '  <link rel="stylesheet" type="text/css" href="../style.css"/>\n' +
      '</head>\n' +
      '<body>\n' +
      `  <section class="page" epub:type="page">\n` +
      `    <img src="../${imagePath}" alt="${escapeXml(label)}"/>\n` +
      (ocrText ? `    <p class="ocr">${escapeXml(ocrText)}</p>\n` : '') +
      '  </section>\n' +
      '</body>\n' +
      '</html>\n';
    entries.push({ name: `OEBPS/${pagePath}`, data: encoder.encode(xhtml) });

    items.push(`    <item id="page-${padded}" href="${pagePath}" media-type="application/xhtml+xml"/>`);
    items.push(
      `    <item id="img-${padded}" href="${imagePath}" media-type="image/jpeg"${index === 0 ? ' properties="cover-image"' : ''}/>`,
    );
    spine.push(`    <itemref idref="page-${padded}"/>`);
    navItems.push(`      <li><a href="${pagePath}">${escapeXml(label)}</a></li>`);
  }

  const navXhtml =
    '<?xml version="1.0" encoding="utf-8"?>\n' +
    '<!DOCTYPE html>\n' +
    `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="${escapeXml(language)}" xml:lang="${escapeXml(language)}">\n` +
    '<head>\n  <meta charset="utf-8"/>\n' +
    `  <title>${escapeXml(title)}</title>\n` +
    '</head>\n' +
    '<body>\n' +
    '  <nav epub:type="toc" id="toc">\n' +
    '    <h1>İçindekiler</h1>\n' +
    '    <ol>\n' +
    `${navItems.join('\n')}\n` +
    '    </ol>\n' +
    '  </nav>\n' +
    '</body>\n' +
    '</html>\n';
  entries.push({ name: 'OEBPS/nav.xhtml', data: encoder.encode(navXhtml) });

  const opf =
    '<?xml version="1.0" encoding="utf-8"?>\n' +
    `<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="${escapeXml(language)}">\n` +
    '  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">\n' +
    `    <dc:identifier id="bookid">${escapeXml(identifier)}</dc:identifier>\n` +
    `    <dc:title>${escapeXml(title)}</dc:title>\n` +
    `    <dc:language>${escapeXml(language)}</dc:language>\n` +
    `    <meta property="dcterms:modified">${modified}</meta>\n` +
    '  </metadata>\n' +
    '  <manifest>\n' +
    '    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>\n' +
    '    <item id="css" href="style.css" media-type="text/css"/>\n' +
    `${items.join('\n')}\n` +
    '  </manifest>\n' +
    '  <spine>\n' +
    `${spine.join('\n')}\n` +
    '  </spine>\n' +
    '</package>\n';
  entries.push({ name: 'OEBPS/content.opf', data: encoder.encode(opf) });

  return buildZip(entries);
}

// ---------------------------------------------------------------------------
// Yerel kasa (IndexedDB)
// ---------------------------------------------------------------------------

function normalizeWordEntries(words) {
  if (!Array.isArray(words)) return [];
  const out = [];
  for (const word of words) {
    if (!word || !word.text) continue;
    const x = Number(word.x);
    const y = Number(word.y);
    const w = Number(word.w);
    const h = Number(word.h);
    if (![x, y, w, h].every(Number.isFinite)) continue;
    out.push({
      text: String(word.text),
      x: clamp(x, 0, 1),
      y: clamp(y, 0, 1),
      w: clamp(w, 0, 1),
      h: clamp(h, 0, 1),
      confidence: word.confidence != null && Number.isFinite(Number(word.confidence)) ? Number(word.confidence) : null,
    });
  }
  return out;
}

export class VaultStore {
  constructor(db) {
    this.db = db;
  }

  static async open(name = DB_NAME) {
    const db = await openDatabase(name);
    return new VaultStore(db);
  }

  close() {
    if (this.db) this.db.close();
  }

  async listBooks() {
    const store = this.db.transaction('books').objectStore('books');
    const books = await requestToPromise(store.getAll());
    return books.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  async getBook(id) {
    return requestToPromise(this.db.transaction('books').objectStore('books').get(id));
  }

  async createBook({ title, mode = 'document' } = {}) {
    const normalizedMode = mode === 'book' ? 'book' : 'document';
    const now = Date.now();
    const book = {
      id: makeId(),
      title: String(title || '').trim() || (normalizedMode === 'book' ? 'Kitap' : 'Belge'),
      mode: normalizedMode,
      pageCount: 0,
      cover: null,
      coverPageId: null,
      createdAt: now,
      updatedAt: now,
      language: 'tr',
    };
    const tx = this.db.transaction('books', 'readwrite');
    tx.objectStore('books').put(book);
    await transactionDone(tx);
    return book;
  }

  async updateBook(id, patch = {}) {
    const tx = this.db.transaction('books', 'readwrite');
    const store = tx.objectStore('books');
    const book = await requestToPromise(store.get(id));
    if (!book) throw new Error('Kitap bulunamadı');
    const next = { ...book, ...patch, id: book.id, updatedAt: Date.now() };
    store.put(next);
    await transactionDone(tx);
    return next;
  }

  async renameBook(id, title) {
    const clean = String(title || '').trim();
    if (!clean) return this.getBook(id);
    return this.updateBook(id, { title: clean });
  }

  async deleteBook(id) {
    const tx = this.db.transaction(['books', 'pages', 'ocr'], 'readwrite');
    const pageStore = tx.objectStore('pages');
    const ocrStore = tx.objectStore('ocr');
    const pages = await requestToPromise(pageStore.index('bookId').getAll(id));
    for (const page of pages) pageStore.delete(page.id);
    const ocrRecords = await requestToPromise(ocrStore.index('bookId').getAll(id));
    for (const record of ocrRecords) ocrStore.delete(record.pageId);
    tx.objectStore('books').delete(id);
    await transactionDone(tx);
  }

  async listPages(bookId) {
    const range = IDBKeyRange.bound([bookId, 0], [bookId, Number.MAX_SAFE_INTEGER]);
    const store = this.db.transaction('pages').objectStore('pages');
    const pages = await requestToPromise(store.index('bookId_order').getAll(range));
    return pages.sort((a, b) => a.order - b.order);
  }

  async getPage(id) {
    return requestToPromise(this.db.transaction('pages').objectStore('pages').get(id));
  }

  /** Tüm kitaplardaki sayfaları (kitap ve sıra bilgisiyle) döndürür. */
  async listAllPages() {
    const pages = await requestToPromise(this.db.transaction('pages').objectStore('pages').getAll());
    return pages.sort((a, b) => (a.bookId === b.bookId ? a.order - b.order : String(a.bookId).localeCompare(String(b.bookId))));
  }

  /** Yeni sayfa ekler; sıra numarası otomatik atanır, kitap sayacı güncellenir. */
  async addPage(bookId, data = {}) {
    const tx = this.db.transaction(['books', 'pages'], 'readwrite');
    const books = tx.objectStore('books');
    const pages = tx.objectStore('pages');
    const book = await requestToPromise(books.get(bookId));
    if (!book) throw new Error('Kitap bulunamadı');
    const range = IDBKeyRange.bound([bookId, 0], [bookId, Number.MAX_SAFE_INTEGER]);
    const lastKey = await requestToPromise(pages.index('bookId_order').openKeyCursor(range, 'prev'));
    const order = lastKey ? Number(lastKey.key[1]) + 1 : 0;
    const now = Date.now();
    const page = {
      id: makeId(),
      bookId,
      order,
      pageNumber: Number.isFinite(data.pageNumber) ? data.pageNumber : null,
      width: Number(data.width) || 0,
      height: Number(data.height) || 0,
      image: data.image || null,
      thumb: data.thumb || null,
      mode: data.mode || book.mode,
      createdAt: now,
    };
    pages.put(page);
    book.pageCount = (book.pageCount || 0) + 1;
    if (!book.cover && page.thumb) {
      book.cover = page.thumb;
      book.coverPageId = page.id;
    }
    book.updatedAt = now;
    books.put(book);
    await transactionDone(tx);
    return page;
  }

  async deletePage(pageId) {
    const tx = this.db.transaction(['books', 'pages', 'ocr'], 'readwrite');
    const pageStore = tx.objectStore('pages');
    const bookStore = tx.objectStore('books');
    const ocrStore = tx.objectStore('ocr');
    const page = await requestToPromise(pageStore.get(pageId));
    if (!page) {
      await transactionDone(tx);
      return null;
    }
    pageStore.delete(pageId);
    ocrStore.delete(pageId);
    const book = await requestToPromise(bookStore.get(page.bookId));
    if (book) {
      book.pageCount = Math.max(0, (book.pageCount || 0) - 1);
      if (book.coverPageId === pageId) {
        const remaining = await requestToPromise(pageStore.index('bookId_order').getAll(IDBKeyRange.bound([book.id, 0], [book.id, Number.MAX_SAFE_INTEGER])));
        remaining.sort((a, b) => a.order - b.order);
        const first = remaining[0] || null;
        book.cover = first ? first.thumb : null;
        book.coverPageId = first ? first.id : null;
      }
      book.updatedAt = Date.now();
      bookStore.put(book);
    }
    await transactionDone(tx);
    return page;
  }

  async getOcr(pageId) {
    return requestToPromise(this.db.transaction('ocr').objectStore('ocr').get(pageId));
  }

  async _getAllOcr(bookId) {
    const store = this.db.transaction('ocr').objectStore('ocr');
    if (bookId) return requestToPromise(store.index('bookId').getAll(bookId));
    return requestToPromise(store.getAll());
  }

  /** Sayfanın metin katmanını (OCR veya elle düzenlenmiş) kaydeder. */
  async setPageOcr(pageId, data = {}) {
    const tx = this.db.transaction(['ocr', 'pages'], 'readwrite');
    const ocrStore = tx.objectStore('ocr');
    const pageStore = tx.objectStore('pages');
    const page = await requestToPromise(pageStore.get(pageId));
    if (!page) throw new Error('Sayfa bulunamadı');
    const record = {
      pageId,
      bookId: page.bookId,
      text: String(data.text ?? ''),
      words: normalizeWordEntries(data.words),
      status: data.status || 'ok',
      engine: data.engine || 'manual',
      updatedAt: Date.now(),
    };
    ocrStore.put(record);
    if (data.pageNumber !== undefined) {
      page.pageNumber = Number.isFinite(data.pageNumber) ? data.pageNumber : null;
      pageStore.put(page);
    }
    await transactionDone(tx);
    return record;
  }

  /**
   * Sayfanın görüntüsünü (ve küçük resmini) değiştirir. İşaretleme sonrası
   * düzleştirilmiş görüntüyü kalıcı hale getirmek için kullanılır; kitap
   * kapağı bu sayfaysa kapak da güncellenir.
   */
  async updatePageImage(pageId, data = {}) {
    if (!data.image) throw new Error('Yeni görüntü gerekli');
    const tx = this.db.transaction(['pages', 'books'], 'readwrite');
    const pageStore = tx.objectStore('pages');
    const bookStore = tx.objectStore('books');
    const page = await requestToPromise(pageStore.get(pageId));
    if (!page) throw new Error('Sayfa bulunamadı');
    page.image = data.image;
    if (data.thumb) page.thumb = data.thumb;
    if (Number.isFinite(data.width) && data.width > 0) page.width = data.width;
    if (Number.isFinite(data.height) && data.height > 0) page.height = data.height;
    pageStore.put(page);
    const book = await requestToPromise(bookStore.get(page.bookId));
    if (book) {
      if (!book.cover || book.coverPageId === pageId) {
        book.cover = page.thumb || page.image || book.cover;
        book.coverPageId = pageId;
      }
      book.updatedAt = Date.now();
      bookStore.put(book);
    }
    await transactionDone(tx);
    return page;
  }

  /**
   * Seçilen sayfaları yeni bir kitapta derler. Sayfalar kaynak kitapta kalır;
   * görüntü, küçük resim, sayfa numarası ve metin katmanı kopyalanır, ardından
   * algılanan sayfa numaralarına göre otomatik sıralanır.
   */
  async compileBook({ title, pageIds = [], mode = null } = {}) {
    const unique = [...new Set(pageIds)];
    if (!unique.length) throw new Error('Derlenecek sayfa seçilmedi');
    const sources = [];
    for (const id of unique) {
      const page = await this.getPage(id);
      if (page) sources.push(page);
    }
    if (!sources.length) throw new Error('Seçilen sayfalar bulunamadı');
    const inferredMode = mode === 'book' || mode === 'document'
      ? mode
      : sources.every((page) => page.mode === sources[0].mode)
        ? sources[0].mode
        : 'book';
    const cleanTitle = String(title || '').trim() || (inferredMode === 'book' ? 'Kitap' : 'Belge');
    const book = await this.createBook({ title: cleanTitle, mode: inferredMode });
    for (const source of sources) {
      const created = await this.addPage(book.id, {
        width: source.width,
        height: source.height,
        image: source.image,
        thumb: source.thumb,
        mode: source.mode || inferredMode,
        pageNumber: Number.isFinite(source.pageNumber) ? source.pageNumber : null,
      });
      const ocr = await this.getOcr(source.id);
      if (ocr && ((ocr.text && ocr.text.trim()) || (ocr.words && ocr.words.length))) {
        await this.setPageOcr(created.id, {
          text: ocr.text,
          words: ocr.words,
          status: ocr.status || 'ok',
          engine: ocr.engine || 'manual',
        });
      }
    }
    await this.sortPages(book.id);
    return this.getBook(book.id);
  }

  /** Sayfaları algılanan sayfa numaralarına göre otomatik sıralar. */
  async sortPages(bookId) {
    const tx = this.db.transaction('pages', 'readwrite');
    const store = tx.objectStore('pages');
    const pages = await requestToPromise(store.index('bookId').getAll(bookId));
    if (!pages.length) {
      await transactionDone(tx);
      return [];
    }
    const original = new Map(pages.map((page) => [page.id, page]));
    const ordered = autoOrderPages(pages);
    const result = [];
    for (let index = 0; index < ordered.length; index++) {
      const source = ordered[index];
      const page = { ...source, order: index, pageNumber: Number.isFinite(source.pageNumber) ? source.pageNumber : null };
      delete page.inferredNumber;
      const previous = original.get(page.id);
      if (!previous || previous.order !== page.order || previous.pageNumber !== page.pageNumber) {
        store.put(page);
      }
      result.push({ ...page });
    }
    await transactionDone(tx);
    return result;
  }

  /** Tüm kitaplarda veya tek kitapta aranabilir metin araması. */
  async search(query, options = {}) {
    if (!String(query || '').trim()) return [];
    const ocrRecords = await this._getAllOcr(options.bookId || null);
    if (!ocrRecords.length) return [];
    const index = buildSearchIndex(ocrRecords);
    const hits = searchIndex(index, query, { limit: options.limit ?? 40 });
    if (!hits.length) return [];
    const books = await this.listBooks();
    const bookMap = new Map(books.map((book) => [book.id, book]));
    const pageStore = this.db.transaction('pages').objectStore('pages');
    for (const hit of hits) {
      const page = await requestToPromise(pageStore.get(hit.pageId));
      const book = bookMap.get(hit.bookId);
      hit.bookTitle = book ? book.title : 'Kitap';
      hit.pageNumber = page ? page.pageNumber : null;
      hit.pageOrder = page ? page.order : 0;
      hit.thumb = page ? page.thumb : null;
    }
    return hits;
  }

  /** Kütüphane sayacı için { books, pages } toplamları. */
  async getStats() {
    const books = await this.listBooks();
    const pages = books.reduce((acc, book) => acc + (book.pageCount || 0), 0);
    return { books: books.length, pages };
  }

  /**
   * Tüm kütüphanenin (kitaplar, sayfalar, görüntüler, metin katmanı) ZIP yedeğini üretir.
   * Biçim: manifest.json + covers/ + pages/ + thumbs/. Sıkıştırmasız, tamamen cihazda.
   */
  async exportBackup() {
    const [books, pages, ocrRecords] = await Promise.all([
      this.listBooks(),
      this.listAllPages(),
      this._getAllOcr(null),
    ]);
    const entries = [];
    const manifest = {
      app: 'tFlat',
      format: 'tflat-backup',
      version: 1,
      exportedAt: new Date().toISOString(),
      books: [],
      pages: [],
      ocr: ocrRecords,
    };
    for (const book of books) {
      const { cover, ...rest } = book;
      let coverPath = null;
      if (cover) {
        const bytes = await blobToBytes(cover);
        if (bytes) {
          coverPath = `covers/${book.id}.jpg`;
          entries.push({ name: coverPath, data: bytes });
        }
      }
      manifest.books.push({ ...rest, coverPath });
    }
    for (const page of pages) {
      const { image, thumb, ...rest } = page;
      const imagePath = image ? `pages/${page.id}.jpg` : null;
      const thumbPath = thumb ? `thumbs/${page.id}.jpg` : null;
      if (imagePath) {
        const bytes = await blobToBytes(image);
        if (bytes) entries.push({ name: imagePath, data: bytes });
        else {
          manifest.pages.push({ ...rest, imagePath: null, thumbPath: null });
          continue;
        }
      }
      if (thumbPath) {
        const bytes = await blobToBytes(thumb);
        if (bytes) entries.push({ name: thumbPath, data: bytes });
      }
      manifest.pages.push({ ...rest, imagePath, thumbPath });
    }
    entries.unshift({ name: 'manifest.json', data: encoder.encode(JSON.stringify(manifest)) });
    return new Blob([buildZip(entries)], { type: 'application/zip' });
  }

  /**
   * ZIP yedeğini geri yükler. Kütüphanede aynı kimlikle var olan kitaplar atlanır;
   * yeni kitaplar, sayfaları ve metin katmanlarıyla birlikte eklenir.
   * @returns {Promise<{books: number, pages: number, ocr: number, skippedBooks: number}>}
   */
  async importBackup(input) {
    let bytes;
    if (input instanceof Uint8Array) bytes = input;
    else if (input instanceof ArrayBuffer) bytes = new Uint8Array(input);
    else if (input && typeof input.arrayBuffer === 'function') bytes = new Uint8Array(await input.arrayBuffer());
    else throw new Error('Yedek dosyası okunamadı');

    const entries = readZipEntries(bytes);
    const byName = new Map(entries.map((entry) => [entry.name, entry.data]));
    const manifestBytes = byName.get('manifest.json');
    if (!manifestBytes) throw new Error('Bu bir tFlat yedek dosyası değil');
    let manifest;
    try {
      manifest = JSON.parse(new TextDecoder().decode(manifestBytes));
    } catch {
      throw new Error('Yedek içeriği okunamadı');
    }
    if (
      !manifest ||
      manifest.app !== 'tFlat' ||
      manifest.format !== 'tflat-backup' ||
      !Array.isArray(manifest.books) ||
      !Array.isArray(manifest.pages)
    ) {
      throw new Error('Bu bir tFlat yedek dosyası değil');
    }
    if (Number(manifest.version) > 1) throw new Error('Yedek daha yeni bir sürümden; uygulamayı güncelleyin');

    const now = Date.now();
    const existingIds = new Set((await this.listBooks()).map((book) => book.id));
    const importedBooks = [];
    const bookById = new Map();
    let skippedBooks = 0;
    for (const raw of manifest.books) {
      if (!raw || typeof raw.id !== 'string' || !raw.id) continue;
      if (existingIds.has(raw.id)) {
        skippedBooks++;
        continue;
      }
      const mode = raw.mode === 'book' ? 'book' : 'document';
      const coverBytes = typeof raw.coverPath === 'string' ? byName.get(raw.coverPath) : null;
      const book = {
        id: raw.id,
        title: String(raw.title || '').trim() || (mode === 'book' ? 'Kitap' : 'Belge'),
        mode,
        pageCount: 0,
        cover: coverBytes ? new Blob([coverBytes], { type: 'image/jpeg' }) : null,
        coverPageId: typeof raw.coverPageId === 'string' ? raw.coverPageId : null,
        createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : now,
        updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : now,
        language: typeof raw.language === 'string' ? raw.language : 'tr',
      };
      importedBooks.push(book);
      bookById.set(book.id, book);
    }

    const pagesToPut = [];
    const pageById = new Map();
    for (const raw of manifest.pages) {
      if (!raw || typeof raw.id !== 'string' || typeof raw.bookId !== 'string') continue;
      const book = bookById.get(raw.bookId);
      if (!book || pageById.has(raw.id)) continue;
      const imageBytes = typeof raw.imagePath === 'string' ? byName.get(raw.imagePath) : null;
      if (!imageBytes) continue;
      const thumbBytes = typeof raw.thumbPath === 'string' ? byName.get(raw.thumbPath) : null;
      const page = {
        id: raw.id,
        bookId: raw.bookId,
        order: Number.isFinite(raw.order) ? raw.order : 0,
        pageNumber: Number.isFinite(raw.pageNumber) ? raw.pageNumber : null,
        width: Number(raw.width) || 0,
        height: Number(raw.height) || 0,
        image: new Blob([imageBytes], { type: 'image/jpeg' }),
        thumb: thumbBytes ? new Blob([thumbBytes], { type: 'image/jpeg' }) : null,
        mode: raw.mode === 'book' ? 'book' : book.mode,
        createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : now,
      };
      pagesToPut.push(page);
      pageById.set(page.id, page);
    }

    // Her kitabın sayfalarını sıraya diz ve sayacı/kapağı tutarlı hale getir.
    const pagesByBook = new Map();
    for (const page of pagesToPut) {
      if (!pagesByBook.has(page.bookId)) pagesByBook.set(page.bookId, []);
      pagesByBook.get(page.bookId).push(page);
    }
    for (const book of importedBooks) {
      const list = pagesByBook.get(book.id) || [];
      list.sort((a, b) => a.order - b.order || a.createdAt - b.createdAt);
      list.forEach((page, index) => {
        page.order = index;
      });
      book.pageCount = list.length;
      const coverPage = list.find((page) => page.id === book.coverPageId) || list.find((page) => page.thumb) || list[0] || null;
      if (coverPage) {
        if (!book.cover) book.cover = coverPage.thumb || coverPage.image;
        if (!book.coverPageId || !list.some((page) => page.id === book.coverPageId)) book.coverPageId = coverPage.id;
      } else {
        book.cover = null;
        book.coverPageId = null;
      }
    }

    const ocrToPut = [];
    for (const raw of Array.isArray(manifest.ocr) ? manifest.ocr : []) {
      if (!raw || typeof raw.pageId !== 'string') continue;
      const page = pageById.get(raw.pageId);
      if (!page) continue;
      ocrToPut.push({
        pageId: raw.pageId,
        bookId: page.bookId,
        text: String(raw.text ?? ''),
        words: normalizeWordEntries(raw.words),
        status: raw.status || 'ok',
        engine: raw.engine || 'unknown',
        updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : now,
      });
    }

    const tx = this.db.transaction(['books', 'pages', 'ocr'], 'readwrite');
    const bookStore = tx.objectStore('books');
    const pageStore = tx.objectStore('pages');
    const ocrStore = tx.objectStore('ocr');
    for (const book of importedBooks) bookStore.put(book);
    for (const page of pagesToPut) pageStore.put(page);
    for (const record of ocrToPut) ocrStore.put(record);
    await transactionDone(tx);

    return {
      books: importedBooks.length,
      pages: pagesToPut.length,
      ocr: ocrToPut.length,
      skippedBooks,
    };
  }

  async _loadBundle(bookId) {
    const book = await this.getBook(bookId);
    if (!book) throw new Error('Kitap bulunamadı');
    const pages = await this.listPages(bookId);
    const ocrRecords = await this._getAllOcr(bookId);
    const ocrByPage = new Map(ocrRecords.map((record) => [record.pageId, record]));
    return { book, pages, ocrByPage };
  }

  /** Aranabilir PDF (görünmez OCR metin katmanı dâhil) döndürür. */
  async exportPDF(bookId) {
    const { book, pages, ocrByPage } = await this._loadBundle(bookId);
    const bytes = await buildPdfBytes(book, pages, ocrByPage);
    return new Blob([bytes], { type: 'application/pdf' });
  }

  /** EPUB 3 (görüntü sayfaları + gizli OCR metni) döndürür. */
  async exportEPUB(bookId) {
    const { book, pages, ocrByPage } = await this._loadBundle(bookId);
    const bytes = await buildEpubBytes(book, pages, ocrByPage);
    return new Blob([bytes], { type: 'application/epub+zip' });
  }
}

export { DB_NAME };
