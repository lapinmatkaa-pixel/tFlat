/**
 * ocr-indexer.js — Sayfa numarası algılama, otomatik sıralama,
 * arama dizini ve aranabilir metin katmanı.
 *
 * OCR motoru takılabilirdir (harici bağımlılık yoktur):
 *   1. options.adapter / window.tFlatOCR (kullanıcı kendi yerel motorunu bağlar)
 *   2. Tarayıcının deneysel Shape Detection API'si (TextDetector)
 *   3. Hiçbiri yoksa sayfa yine kaydedilir, metin katmanı boş kalır
 *      (okuyucuda elle yazılıp düzenlenebilir).
 *
 * Adaptör sözleşmesi: async ({ canvas, width, height, mode }) => {
 *   text?: string,
 *   words?: [{ text, x, y, w, h, confidence? }], // piksel kutusu
 *   normalized?: boolean,                        // true ise kutular 0..1
 *   width?: number, height?: number
 * }
 */

const ROMAN_VALUES = { i: 1, v: 5, x: 10, l: 50, c: 100, d: 500, m: 1000 };

function clamp01(value) {
  return Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));
}

/** Arama için metni sadeleştirir: küçük harf, Türkçe diakritiklerden arındırılmış. */
export function normalizeForSearch(text) {
  return String(text ?? '')
    .replace(/İ/g, 'i')
    .replace(/I/g, 'i')
    .replace(/ı/g, 'i')
    .toLocaleLowerCase('tr-TR')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function tokenizeForSearch(text) {
  const normalized = normalizeForSearch(text);
  return normalized ? normalized.split(' ') : [];
}

function intToRoman(value) {
  const table = [
    [1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'],
    [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i'],
  ];
  let remaining = value;
  let out = '';
  for (const [amount, numeral] of table) {
    while (remaining >= amount) {
      out += numeral;
      remaining -= amount;
    }
  }
  return out;
}

function romanToInt(str) {
  let total = 0;
  const lower = str.toLowerCase();
  for (let i = 0; i < lower.length; i++) {
    const current = ROMAN_VALUES[lower[i]] || 0;
    const next = ROMAN_VALUES[lower[i + 1]] || 0;
    if (current < next) total -= current;
    else total += current;
  }
  return total;
}

/** Arapça-Hint, Farsça ve tam genişlikli rakamları ASCII'ye çevirir. */
export function normalizeDigits(value) {
  return String(value ?? '')
    .replace(/[\u0660-\u0669]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[\u06f0-\u06f9]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0))
    .replace(/[\uff10-\uff19]/g, (digit) => String(digit.charCodeAt(0) - 0xff10));
}

function stripPagePunctuation(value) {
  return String(value ?? '')
    .trim()
    .replace(/^[\s\-–—.·•()\[\]{}|_]+|[\s\-–—.·•()\[\]{}|_]+$/g, '');
}

const PAGE_LABEL_PREFIX = /^(?:sayfa|syf|sf|s|page|p|no|num|nr)\s*[.:#\-]?\s*(?=[0-9ivxlcdm])/i;

/** "12", "Sayfa 12", "s. 7", "- 3 -", "xiv", "(3)", "١٢" gibi sayfa numarası belirteçlerini çözer. */
export function parsePageToken(raw) {
  let token = stripPagePunctuation(normalizeDigits(raw));
  if (!token) return null;
  let labeled = false;
  const prefix = PAGE_LABEL_PREFIX.exec(token);
  if (prefix) {
    labeled = true;
    token = stripPagePunctuation(token.slice(prefix[0].length));
    if (!token) return null;
  }
  if (/^\d{1,4}$/.test(token)) {
    const number = parseInt(token, 10);
    if (number >= 1 && number <= 9999) return { number, kind: 'arabic', token, labeled };
    return null;
  }
  if (/^[ivxlcdm]{2,7}$/i.test(token) && (/^[ivxlcdm]+$/.test(token) || /^[IVXLCDM]+$/.test(token))) {
    const lower = token.toLowerCase();
    const number = romanToInt(lower);
    if (number >= 1 && number <= 399 && intToRoman(number) === lower) {
      return { number, kind: 'roman', token: lower, labeled };
    }
  }
  return null;
}

function wordBox(word) {
  return {
    x: clamp01(word.x ?? 0),
    y: clamp01(word.y ?? 0),
    w: clamp01(word.w ?? 0),
    h: clamp01(word.h ?? 0.02),
  };
}

/**
 * Sayfa numarasını OCR kelimelerinden (öncelikle üst/alt kenar bölgesi)
 * veya düz metnin ilk/son satırından çıkarır.
 * Dönüş: { number, kind, roman, confidence, zone, box } veya null.
 */
export function detectPageNumber(ocr = {}, options = {}) {
  const zone = options.zone ?? 0.2;
  const words = Array.isArray(ocr.words) ? ocr.words : [];
  const candidates = [];
  for (const word of words) {
    if (!word || !word.text) continue;
    const box = wordBox(word);
    const cy = box.y + box.h / 2;
    const cx = box.x + box.w / 2;
    const inTop = cy <= zone;
    const inBottom = cy >= 1 - zone;
    if (!inTop && !inBottom) continue;
    const parsed = parsePageToken(word.text);
    if (!parsed) continue;
    // Tek karakterlik büyük Roma harfleri (I, V, X, C, D, M) başlık olabilir; en az 2 karakter ara.
    if (parsed.kind === 'roman' && parsed.token.length < 2) continue;
    let score = 1;
    if (inBottom) score += 1.5;
    if (Math.abs(cx - 0.5) <= 0.2) score += 1.25;
    if (parsed.kind === 'arabic') score += 0.5;
    if (parsed.labeled) score += 0.75;
    if (word.confidence != null) score += clamp01(word.confidence) * 0.25;
    candidates.push({ ...parsed, score, zone: inBottom ? 'bottom' : 'top', box, origin: 'words' });
  }

  if (!candidates.length) {
    const text = String(ocr.text ?? '').trim();
    if (text) {
      const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const edgeLines = [];
      if (lines.length) edgeLines.push({ line: lines[0], zone: 'top', alone: lines.length === 1 });
      if (lines.length > 1) edgeLines.push({ line: lines[lines.length - 1], zone: 'bottom', alone: false });
      for (const entry of edgeLines) {
        const tokens = entry.line.split(/\s+/).filter(Boolean);
        if (tokens.length > 4) continue;
        // "Sayfa 12", "s. 7" gibi etiketli tam satır en güçlü adaydır.
        const whole = parsePageToken(entry.line);
        if (whole && (whole.labeled || tokens.length === 1)) {
          candidates.push({
            ...whole,
            score: (entry.zone === 'bottom' ? 4 : 3) + (whole.labeled ? 0.4 : 0),
            zone: entry.zone,
            box: null,
            origin: 'text',
          });
        }
        for (let i = 0; i < tokens.length; i++) {
          const parsed = parsePageToken(tokens[i]);
          if (!parsed) continue;
          if (parsed.kind === 'roman' && parsed.token.length < 2) continue;
          let score = entry.zone === 'bottom' ? 1.5 : 0.5;
          if (tokens.length === 1) score += 1;
          if (i === 0) score += 0.25;
          if (parsed.labeled) score += 0.75;
          const othersPunctuation = tokens.every(
            (token, j) => j === i || /^[\s\-–—.·•()\[\]{}|_]+$/.test(token),
          );
          if (othersPunctuation && tokens.length > 1) score += 0.5;
          candidates.push({ ...parsed, score, zone: entry.zone, box: null, origin: 'text' });
        }
      }
    }
  }

  if (!candidates.length) return null;
  candidates.sort((a, b) => b.score - a.score || a.number - b.number);
  const best = candidates[0];
  const threshold = best.origin === 'text' ? 1.5 : 2.5;
  if (best.score < threshold) return null;
  const confidence = best.score >= 4 ? 'high' : best.score >= 2.5 ? 'medium' : 'low';
  return {
    number: best.number,
    kind: best.kind,
    roman: best.kind === 'roman' ? best.token : null,
    confidence,
    zone: best.zone,
    box: best.box,
  };
}

/**
 * Kelime kutuları olmayan düz metin için yaklaşık kelime kutuları üretir
 * (aranabilir PDF metin katmanı ve arama kutuları için yeterlidir).
 */
export function synthesizeWords(text, dims = {}) {
  const tokens = String(text ?? '').split(/\s+/).filter(Boolean);
  if (!tokens.length) return [];
  const charsPerLine = 52;
  const charWidth = 0.86 / charsPerLine;
  const lineHeight = 0.028;
  const startX = 0.07;
  const maxX = 0.93;
  const startY = 0.07;
  const words = [];
  let x = startX;
  let y = startY;
  for (const token of tokens) {
    const width = Math.min(0.85, Math.max(charWidth, token.length * charWidth));
    if (x + width > maxX && x > startX) {
      x = startX;
      y += lineHeight;
    }
    if (y + lineHeight > 0.94) y = startY; // taşma: başa sar (kutu yerleşimi yaklaşıktır)
    words.push({ text: token, x, y, w: width, h: lineHeight * 0.72, confidence: null });
    x += width + charWidth * 0.45;
  }
  return words;
}

/** Kelimeleri satır düzenine göre birleştirip düz metin üretir. */
export function wordsToText(words) {
  if (!words || !words.length) return '';
  const sorted = [...words].sort((a, b) => a.y - b.y || a.x - b.x);
  const lines = [];
  let current = [];
  let lineY = null;
  for (const word of sorted) {
    if (lineY == null || Math.abs(word.y - lineY) <= Math.max(word.h || 0.02, 0.012) * 0.7) {
      if (lineY == null) lineY = word.y;
      current.push(word);
    } else {
      lines.push(current);
      current = [word];
      lineY = word.y;
    }
  }
  if (current.length) lines.push(current);
  return lines
    .map((line) => [...line].sort((a, b) => a.x - b.x).map((word) => word.text).join(' '))
    .filter(Boolean)
    .join('\n');
}

/**
 * Adaptör çıktısını { text, words } biçimine normalize eder.
 * words yoksa metinden yaklaşık kutular üretir.
 */
export function normalizeAdapterResult(result, dims = {}) {
  if (!result) return { text: '', words: [] };
  const src = result.data && !result.words ? result.data : result;
  const rawWords = Array.isArray(src.words) ? src.words : [];
  const width = Number(result.width || src.width || dims.width || 0);
  const height = Number(result.height || src.height || dims.height || 0);
  const alreadyNormalized = src.normalized === true;
  const words = [];
  for (const item of rawWords) {
    if (!item) continue;
    const text = String(item.text ?? item.rawText ?? '').trim();
    if (!text) continue;
    let x = Number(item.x ?? item.left ?? NaN);
    let y = Number(item.y ?? item.top ?? NaN);
    let w = Number(item.w ?? item.width ?? NaN);
    let h = Number(item.h ?? item.height ?? NaN);
    if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) continue;
    if (!alreadyNormalized) {
      if (!width || !height) continue;
      x /= width;
      w /= width;
      y /= height;
      h /= height;
    }
    const confidence = item.confidence != null ? Number(item.confidence) : null;
    words.push({
      text,
      x: clamp01(x),
      y: clamp01(y),
      w: clamp01(w),
      h: clamp01(h),
      confidence: Number.isFinite(confidence) ? confidence : null,
    });
  }
  let text = String(src.text ?? result.text ?? '').trim();
  if (!text && words.length) text = wordsToText(words);
  if (!words.length && text) words.push(...synthesizeWords(text));
  return { text, words };
}

/** Tarayıcının deneysel TextDetector'ı için yerleşik adaptör. */
async function textDetectorAdapter({ canvas }) {
  const Detector = globalThis.TextDetector;
  const detector = new Detector();
  const blocks = (await detector.detect(canvas)) || [];
  const words = [];
  const lines = [];
  const width = canvas.width || 1;
  const height = canvas.height || 1;
  for (const block of blocks) {
    const rawText = String(block.rawText ?? block.text ?? '').trim();
    if (!rawText) continue;
    lines.push(rawText);
    const box = block.boundingBox || {};
    const bx = Number(box.x ?? box.left ?? 0);
    const by = Number(box.y ?? box.top ?? 0);
    const bw = Number(box.width ?? 0);
    const bh = Number(box.height ?? 0);
    if (!(bw > 0 && bh > 0)) continue;
    const tokens = rawText.split(/\s+/).filter(Boolean);
    const totalChars = tokens.reduce((acc, token) => acc + token.length, 0) || 1;
    let cursor = bx;
    for (const token of tokens) {
      const tw = (bw * token.length) / totalChars;
      words.push({
        text: token,
        x: cursor,
        y: by,
        w: Math.max(1, tw - 1),
        h: bh / Math.max(1, rawText.split(/\r?\n/).length),
        confidence: null,
      });
      cursor += tw;
    }
  }
  return { text: lines.join('\n'), words, width, height };
}

function wrapAdapter(adapter) {
  if (typeof adapter === 'function') return { name: adapter.name || 'custom', run: adapter };
  if (adapter && typeof adapter.recognize === 'function') {
    return { name: adapter.name || 'custom', run: (input) => adapter.recognize(input) };
  }
  if (adapter && typeof adapter.detect === 'function') {
    return { name: adapter.name || 'custom', run: (input) => adapter.detect(input) };
  }
  return null;
}

/** Eksik sayfa numaralarını komşu numaralı sayfalardan türetir (kopya döner). */
export function inferMissingNumbers(sequence) {
  const seq = sequence.map((page) => ({ ...page }));
  const anchors = [];
  seq.forEach((page, index) => {
    if (Number.isFinite(page.pageNumber)) anchors.push({ index, number: page.pageNumber });
  });
  if (!anchors.length) return seq;
  const inferred = new Set();

  const first = anchors[0];
  if (first.index > 0 && first.number - first.index >= 1) {
    for (let k = 0; k < first.index; k++) {
      seq[k].pageNumber = first.number - first.index + k;
      inferred.add(k);
    }
  }
  for (let a = 0; a < anchors.length - 1; a++) {
    const left = anchors[a];
    const right = anchors[a + 1];
    const gapCount = right.index - left.index - 1;
    const valueGap = right.number - left.number - 1;
    if (gapCount > 0 && valueGap >= gapCount && valueGap > 0) {
      for (let k = 0; k < gapCount; k++) {
        const idx = left.index + 1 + k;
        seq[idx].pageNumber = left.number + 1 + k;
        inferred.add(idx);
      }
    }
  }
  const last = anchors[anchors.length - 1];
  if (last.index < seq.length - 1) {
    for (let k = 1; k <= seq.length - 1 - last.index; k++) {
      const idx = last.index + k;
      const value = last.number + k;
      if (value > 9999) break;
      seq[idx].pageNumber = value;
      inferred.add(idx);
    }
  }
  seq.forEach((page, index) => {
    if (inferred.has(index)) page.inferredNumber = true;
  });
  return seq;
}

/**
 * Sayfaları algılanan sayfa numaralarına göre sıralar.
 * Numarasız sayfalar yakalama sırasını korur ve komşu numaralı sayfaların
 * arasına orantılı olarak yerleştirilir.
 */
export function autoOrderPages(pages) {
  const sortedByCapture = [...pages].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const seq = inferMissingNumbers(sortedByCapture);
  const anchors = [];
  seq.forEach((page, index) => {
    if (Number.isFinite(page.pageNumber)) anchors.push({ index, number: page.pageNumber });
  });
  if (!anchors.length) return seq;
  const first = anchors[0];
  const last = anchors[anchors.length - 1];
  const keyed = seq.map((page, index) => {
    if (Number.isFinite(page.pageNumber)) return { page, key: page.pageNumber, index };
    if (index < first.index) return { page, key: first.number - (first.index - index), index };
    if (index > last.index) return { page, key: last.number + (index - last.index), index };
    let left = null;
    let right = null;
    for (const anchor of anchors) {
      if (anchor.index < index) left = anchor;
      else {
        right = anchor;
        break;
      }
    }
    let key;
    if (left && right && right.number > left.number) {
      key = left.number + ((index - left.index) / (right.index - left.index)) * (right.number - left.number);
    } else if (left) {
      key = left.number + (index - left.index) * 1e-4;
    } else {
      key = index * 1e-4;
    }
    return { page, key, index };
  });
  keyed.sort((a, b) => a.key - b.key || a.index - b.index);
  return keyed.map((entry) => entry.page);
}

/**
 * Sayfalardan ters dizin kurar.
 * pages: [{ id, bookId?, text?, words? }] — words normalize kutular içerir.
 */
export function buildSearchIndex(pages) {
  const docs = [];
  const postings = new Map();
  (pages || []).forEach((page, docIndex) => {
    const tokens = [];
    const words = Array.isArray(page.words) ? page.words : [];
    if (words.length) {
      for (const word of words) {
        if (!word || !word.text) continue;
        for (const token of tokenizeForSearch(word.text)) {
          tokens.push({ token, box: { x: word.x, y: word.y, w: word.w, h: word.h } });
        }
      }
    } else if (page.text) {
      for (const token of tokenizeForSearch(page.text)) tokens.push({ token, box: null });
    }
    docs.push({
      pageId: page.id ?? page.pageId,
      bookId: page.bookId ?? null,
      text: page.text ?? '',
      tokens,
    });
    tokens.forEach((entry, position) => {
      let list = postings.get(entry.token);
      if (!list) {
        list = [];
        postings.set(entry.token, list);
      }
      list.push({ doc: docIndex, position });
    });
  });
  return { docs, postings };
}

function makeSnippet(doc, queryTokens) {
  const wanted = new Set(queryTokens);
  const text = doc.text || '';
  if (text) {
    const regex = /[\p{L}\p{N}]+/gu;
    let match;
    while ((match = regex.exec(text)) !== null) {
      const normalized = normalizeForSearch(match[0]);
      if (wanted.has(normalized)) {
        const start = Math.max(0, match.index - 45);
        const end = Math.min(text.length, match.index + match[0].length + 70);
        return `${start > 0 ? '…' : ''}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${end < text.length ? '…' : ''}`;
      }
    }
  }
  // Metin yoksa kelime kutularından bağlam üret.
  const tokens = doc.tokens || [];
  const hit = tokens.findIndex((entry) => wanted.has(entry.token));
  if (hit === -1) return '';
  const from = Math.max(0, hit - 6);
  const to = Math.min(tokens.length, hit + 7);
  return `${from > 0 ? '…' : ''}${tokens.slice(from, to).map((entry) => entry.token).join(' ')}${to < tokens.length ? '…' : ''}`;
}

/** Ters dizinde arama yapar (tüm sorgu kelimelerini içeren sayfalar). */
export function searchIndex(index, query, options = {}) {
  const limit = options.limit ?? 50;
  const queryTokens = [...new Set(tokenizeForSearch(query))];
  if (!queryTokens.length) return [];
  let candidateDocs = null;
  for (const token of queryTokens) {
    const list = index.postings.get(token);
    if (!list || !list.length) return [];
    const docsWithToken = new Set(list.map((posting) => posting.doc));
    if (!candidateDocs) candidateDocs = docsWithToken;
    else candidateDocs = new Set([...candidateDocs].filter((doc) => docsWithToken.has(doc)));
    if (!candidateDocs.size) return [];
  }
  const results = [];
  for (const docIndex of candidateDocs) {
    const doc = index.docs[docIndex];
    let score = 0;
    let count = 0;
    const boxes = [];
    const seen = new Set();
    for (const token of queryTokens) {
      const list = index.postings.get(token);
      for (const posting of list) {
        if (posting.doc !== docIndex) continue;
        score += 1;
        count += 1;
        const entry = doc.tokens[posting.position];
        if (entry && entry.box) {
          const box = entry.box;
          const key = `${box.x.toFixed(3)}:${box.y.toFixed(3)}:${box.w.toFixed(3)}:${box.h.toFixed(3)}`;
          if (!seen.has(key)) {
            seen.add(key);
            boxes.push({ ...box });
          }
        }
      }
    }
    // Tam ifade bonusu
    const normalizedText = normalizeForSearch(doc.text);
    if (normalizedText && normalizedText.includes(queryTokens.join(' '))) score += queryTokens.length * 2;
    results.push({
      pageId: doc.pageId,
      bookId: doc.bookId,
      score,
      count,
      boxes: boxes.slice(0, 120),
      snippet: makeSnippet(doc, queryTokens),
    });
  }
  results.sort((a, b) => b.score - a.score);
  return results.slice(0, limit);
}

/** Kolaylık: sayfa listesinde doğrudan arama. */
export function searchPages(pages, query, options = {}) {
  return searchIndex(buildSearchIndex(pages), query, options);
}

/**
 * OCR indeksleyici örneği.
 */
export function createOcrIndexer(options = {}) {
  let customAdapter = options.adapter || null;

  function resolveAdapter() {
    if (customAdapter) return wrapAdapter(customAdapter);
    if (typeof globalThis.tFlatOCR === 'function') return wrapAdapter(globalThis.tFlatOCR);
    if (typeof globalThis.tFlatOCR === 'object' && globalThis.tFlatOCR) return wrapAdapter(globalThis.tFlatOCR);
    if (typeof globalThis.TextDetector === 'function') return { name: 'text-detector', run: textDetectorAdapter };
    return null;
  }

  return {
    setAdapter(adapter) {
      customAdapter = adapter || null;
    },
    /** Şu anda çalışabilir bir OCR motoru var mı? */
    get available() {
      return Boolean(resolveAdapter());
    },
    get engineName() {
      const adapter = resolveAdapter();
      return adapter ? adapter.name : 'none';
    },
    /**
     * Bir sayfa görüntüsünde OCR çalıştırır.
     * Dönüş: { status: 'ok'|'unavailable'|'error', engine, text, words, pageNumber }
     */
    async recognizePage({ canvas, width, height, mode = 'document' } = {}) {
      const dims = {
        width: width || (canvas && canvas.width) || 0,
        height: height || (canvas && canvas.height) || 0,
      };
      const adapter = resolveAdapter();
      if (!adapter) {
        return { status: 'unavailable', engine: 'none', text: '', words: [], pageNumber: null };
      }
      if (!canvas) {
        return { status: 'error', engine: adapter.name, text: '', words: [], pageNumber: null, error: 'Görüntü tuvali yok' };
      }
      try {
        const raw = await adapter.run({ canvas, width: dims.width, height: dims.height, mode });
        const { text, words } = normalizeAdapterResult(raw, dims);
        const pageNumber = detectPageNumber({ text, words });
        return { status: 'ok', engine: adapter.name, text, words, pageNumber };
      } catch (error) {
        return {
          status: 'error',
          engine: adapter.name,
          text: '',
          words: [],
          pageNumber: null,
          error: error && error.message ? error.message : String(error),
        };
      }
    },
  };
}
