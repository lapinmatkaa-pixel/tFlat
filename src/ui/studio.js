/**
 * studio.js — Kütüphane / Okuyucu Stüdyosu.
 * Tek ekranın üzerine açılan katman: kitaplar → sayfalar → okuyucu.
 * Okuyucu eylemleri: Kopyala, Çeviri, TTS, Aranabilir PDF / EPUB dışa aktarma,
 * isteğe bağlı işaretleme (vurgulama, karartma, serbest çizim / imza).
 * Kütüphane araçları: görsellerden PDF oluşturma, sayfaları kitaba derleme.
 */

import { detectPageNumber } from '../core/ocr-indexer.js';
import { ANNOTATION_TOOLS, createAnnotator } from '../core/annotator.js';
import {
  COMPRESSION_LEVELS,
  buildPdfFromItems,
  createThumbnail,
  formatFileSize,
  isSupportedImage,
  mergeImages,
  suggestPdfFilename,
  splitImageBlob,
} from '../core/pdf-exporter.js';

const TRASH_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2m-8 0 1 12a2 2 0 0 0 2 2h4a2 2 0 0 0 2-2l1-12"/></svg>';

const LIBRARY_PDF_BUTTON =
  '<button type="button" class="tool-btn" data-action="open-pdf" title="Görsellerden PDF oluştur" aria-label="Görsellerden PDF oluştur">PDF</button>';

const LIBRARY_BACKUP_BUTTON =
  '<button type="button" class="tool-btn" data-action="open-backup" title="Kütüphaneyi ZIP olarak yedekle veya geri yükle" aria-label="Yedekleme">Yedek</button>';

const READER_FILTERS = {
  original: { label: 'Orijinal', css: 'none' },
  bright: { label: 'Parlak', css: 'brightness(1.12) contrast(1.08)' },
  contrast: { label: 'Net', css: 'contrast(1.38) brightness(1.06)' },
  bw: { label: 'Siyah-beyaz', css: 'grayscale(1) contrast(1.35) brightness(1.06)' },
};

const TR_LETTERS = /[ğĞşıİöÖçÇüÜ]/g;
const TR_WORDS = new Set([
  've', 'bir', 'bu', 'için', 'ile', 'çok', 'daha', 'değil', 'olarak', 'gibi', 'kadar',
  'sonra', 'ama', 'ancak', 'veya', 'her', 'var', 'yok', 'olan', 'olduğu', 'şey', 'ben', 'sen',
]);
const EN_WORDS = new Set([
  'the', 'and', 'of', 'to', 'in', 'is', 'that', 'for', 'with', 'this', 'are', 'was', 'on',
  'not', 'you', 'it', 'as', 'be', 'have', 'from', 'but', 'they', 'his', 'her',
]);

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[char]));
}

function formatDate(timestamp) {
  if (!timestamp) return '';
  try {
    return new Intl.DateTimeFormat('tr-TR', { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(timestamp));
  } catch {
    return '';
  }
}

function sanitizeFilename(title) {
  const clean = String(title || 'tflat')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
  return clean || 'tflat';
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

async function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // güvenli bağlam dışı: aşağıdaki yedeğe düş
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

/** Basit dil sezgisi: çeviri hedefi ve TTS sesi için. */
export function detectLanguage(text) {
  const sample = String(text || '').slice(0, 2000);
  const letters = (sample.match(/\p{L}/gu) || []).length || 1;
  const trLetters = (sample.match(TR_LETTERS) || []).length;
  if (trLetters / letters > 0.008) return 'tr';
  const tokens = sample.toLowerCase().match(/[a-zçğıöşü]+/g) || [];
  let tr = 0;
  let en = 0;
  for (const token of tokens) {
    if (TR_WORDS.has(token)) tr++;
    if (EN_WORDS.has(token)) en++;
  }
  if (tr > en) return 'tr';
  if (en > tr) return 'en';
  return 'unknown';
}

/**
 * @param {object} options
 * @param {HTMLElement} options.root #studio
 * @param {import('../core/vault-store.js').VaultStore} options.vault
 * @param {object} options.indexer createOcrIndexer() örneği
 * @param {() => void} [options.onClose]
 * @param {(bookId: string) => void} [options.onBookActivated]
 * @param {() => void} [options.onLibraryChanged]
 */
export function createStudio({ root, vault, indexer, onClose, onBookActivated, onLibraryChanged }) {
  const els = {
    back: root.querySelector('#studio-back'),
    title: root.querySelector('#studio-title'),
    tools: root.querySelector('#studio-tools'),
    searchWrap: root.querySelector('#studio-searchwrap'),
    search: root.querySelector('#studio-search'),
    body: root.querySelector('#studio-body'),
    toast: root.querySelector('#studio-toast'),
  };

  const state = {
    open: false,
    level: 'library', // 'library' | 'book' | 'page'
    bookId: null,
    pageId: null,
    book: null,
    pages: [],
    pageOcr: null,
    query: '',
    compileBooks: [],
    compilePages: [],
    compileSelection: new Set(),
    bulkMode: false,
    bulkIds: [],
    bulkTotal: 0,
    selectedBooks: new Set(),
    readerFilter: 'original',
    pdfItems: [],
    pdfCompression: 'balanced',
    pdfScannedCount: 0,
    pdfSeq: 0,
    annotating: false,
    annotateTool: 'highlight',
    annotator: null,
    speaking: false,
    busy: false,
    renderToken: 0,
    urls: [],
    saveChain: Promise.resolve(),
    searchTimer: null,
    saveTimer: null,
    toastTimer: null,
    previousFocus: null,
  };

  function registerUrl(blob) {
    if (!blob) return '';
    const url = URL.createObjectURL(blob);
    state.urls.push(url);
    return url;
  }

  function revokeUrls() {
    for (const url of state.urls) URL.revokeObjectURL(url);
    state.urls = [];
  }

  function stopAnnotating() {
    if (!state.annotator) return;
    try {
      state.annotator.destroy();
    } catch {
      // yoksay
    }
    state.annotator = null;
  }

  function toast(message) {
    if (!els.toast) return;
    els.toast.textContent = message;
    els.toast.hidden = false;
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      els.toast.hidden = true;
    }, 2300);
  }

  // -------------------------------------------------------------------------
  // Üst çubuk
  // -------------------------------------------------------------------------

  function setHeader({ backLabel, title, tools = '', rename = false }) {
    els.back.textContent = backLabel;
    els.tools.innerHTML = tools;
    if (rename) {
      els.title.innerHTML =
        `<button type="button" class="studio-title-btn" data-action="rename-book" title="Yeniden adlandırmak için dokunun">` +
        `<span>${escapeHtml(title)}</span><span class="pencil" aria-hidden="true">✎</span></button>`;
    } else {
      els.title.textContent = title;
    }
  }

  // -------------------------------------------------------------------------
  // Sesli okuma (TTS)
  // -------------------------------------------------------------------------

  function stopSpeech() {
    if (state.speaking || (window.speechSynthesis && window.speechSynthesis.speaking)) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // yoksay
      }
    }
    state.speaking = false;
    updateTtsButton();
  }

  function updateTtsButton() {
    const button = els.body.querySelector('[data-action="tts"]');
    if (!button) return;
    button.textContent = state.speaking ? 'Durdur' : 'TTS';
    button.setAttribute('aria-pressed', String(state.speaking));
  }

  function readerText() {
    const textarea = els.body.querySelector('#reader-text');
    if (textarea) return textarea.value;
    return state.pageOcr ? state.pageOcr.text || '' : '';
  }

  function toggleSpeech() {
    const synth = window.speechSynthesis;
    const Utterance = window.SpeechSynthesisUtterance;
    if (!synth || !Utterance) {
      toast('Sesli okuma bu tarayıcıda desteklenmiyor');
      return;
    }
    if (state.speaking) {
      stopSpeech();
      return;
    }
    const text = readerText().trim();
    if (!text) {
      toast('Önce sayfanın metnini girin veya OCR çalıştırın');
      return;
    }
    const language = detectLanguage(text);
    try {
      synth.cancel();
      const utterance = new Utterance(text);
      utterance.lang = language === 'en' ? 'en-US' : 'tr-TR';
      utterance.rate = 1;
      utterance.onend = () => {
        state.speaking = false;
        updateTtsButton();
      };
      utterance.onerror = () => {
        state.speaking = false;
        updateTtsButton();
      };
      state.speaking = true;
      synth.speak(utterance);
    } catch (error) {
      console.warn('TTS başlatılamadı', error);
      state.speaking = false;
      toast('Sesli okuma başlatılamadı');
    }
    updateTtsButton();
  }

  // -------------------------------------------------------------------------
  // Metin katmanı kaydı
  // -------------------------------------------------------------------------

  function ocrNote(page, ocr) {
    const parts = [];
    if (page && page.pageNumber != null) parts.push(`Sayfa no: ${page.pageNumber}`);
    if (ocr && ocr.status === 'ok') {
      const engine = ocr.engine === 'text-detector' ? 'tarayıcı OCR' : ocr.engine === 'tFlatOCR' ? 'yerel OCR motoru' : ocr.engine;
      parts.push(`Metin katmanı hazır (${engine}) · ${ocr.words ? ocr.words.length : 0} kelime`);
    } else if (ocr && ocr.status === 'manual') {
      parts.push('Metin katmanı elle girildi');
    } else if (ocr && ocr.status === 'error') {
      parts.push('OCR hatası — metni elle yazabilirsiniz');
    } else if (ocr && ocr.status === 'empty') {
      parts.push('Metin katmanı boş');
    } else {
      parts.push('Metin katmanı yok — yazabilir veya yapıştırabilirsiniz');
    }
    return parts.join(' · ');
  }

  function updateReaderNote() {
    const note = els.body.querySelector('#reader-status');
    if (!note) return;
    const index = state.pages.findIndex((page) => page.id === state.pageId);
    note.textContent = ocrNote(state.pages[index], state.pageOcr);
  }

  function refreshReaderHeading() {
    const index = state.pages.findIndex((page) => page.id === state.pageId);
    if (index < 0) return;
    const page = state.pages[index];
    els.title.textContent = `Sayfa ${page.pageNumber != null ? page.pageNumber : index + 1}`;
    const prev = els.tools.querySelector('[data-action="prev-page"]');
    const next = els.tools.querySelector('[data-action="next-page"]');
    if (prev) prev.toggleAttribute('disabled', index === 0);
    if (next) next.toggleAttribute('disabled', index === state.pages.length - 1);
  }

  /** Okuyucudaki metin alanının güncel hâlini kuyruğa alarak kaydeder. */
  function queueSaveText() {
    const textarea = els.body.querySelector('#reader-text');
    if (!textarea) return state.saveChain;
    const pageId = state.pageId;
    const bookId = state.bookId;
    const text = textarea.value;
    state.saveChain = state.saveChain
      .then(async () => {
        const page = await vault.getPage(pageId);
        if (!page) return;
        const existing = (await vault.getOcr(pageId)) || { text: '', words: [], status: 'unavailable', engine: 'none' };
        if (existing.text === text) return;
        const detected = detectPageNumber({ text });
        const payload = {
          text,
          words: [],
          status: text.trim() ? 'manual' : 'empty',
          engine: 'manual',
        };
        if (detected) payload.pageNumber = detected.number;
        const saved = await vault.setPageOcr(pageId, payload);
        await vault.sortPages(bookId);
        if (state.level === 'page' && state.pageId === pageId) {
          state.pageOcr = saved;
          state.pages = await vault.listPages(bookId);
          refreshReaderHeading();
          updateReaderNote();
        }
      })
      .catch((error) => console.warn('Metin kaydedilemedi', error));
    return state.saveChain;
  }

  function scheduleSave() {
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(() => {
      queueSaveText();
    }, 650);
  }

  async function flushText() {
    clearTimeout(state.saveTimer);
    queueSaveText();
    await state.saveChain;
  }

  // -------------------------------------------------------------------------
  // Gezinme
  // -------------------------------------------------------------------------

  function open() {
    if (state.open) return;
    state.previousFocus = document.activeElement;
    state.open = true;
    root.hidden = false;
    resetToLibrary({ silent: true });
  }

  function close() {
    if (!state.open) return;
    stopSpeech();
    clearTimeout(state.saveTimer);
    queueSaveText();
    stopAnnotating();
    state.annotating = false;
    revokeUrls();
    state.open = false;
    els.toast.hidden = true;
    root.hidden = true;
    if (onClose) onClose();
    if (state.previousFocus && typeof state.previousFocus.focus === 'function') {
      try {
        state.previousFocus.focus();
      } catch {
        // yoksay
      }
    }
  }

  function isOpen() {
    return state.open;
  }

  function resetToLibrary({ silent = false } = {}) {
    stopSpeech();
    stopAnnotating();
    state.annotating = false;
    state.pdfItems = [];
    revokeUrls();
    state.renderToken++;
    state.level = 'library';
    state.bookId = null;
    state.pageId = null;
    state.book = null;
    state.pages = [];
    state.pageOcr = null;
    state.query = '';
    state.bulkMode = false;
    state.bulkIds = [];
    state.bulkTotal = 0;
    state.selectedBooks = new Set();
    state.compileSelection = new Set();
    state.compilePages = [];
    state.compileBooks = [];
    els.search.value = '';
    state.searchTimer = null;
    if (!silent) renderLibrary();
    else renderLibrary();
  }

  async function goLibrary() {
    resetToLibrary();
  }

  async function goBook(bookId) {
    stopSpeech();
    stopAnnotating();
    state.annotating = false;
    state.pdfItems = [];
    await flushText();
    revokeUrls();
    const token = ++state.renderToken;
    const [book, pages] = await Promise.all([vault.getBook(bookId), vault.listPages(bookId)]);
    if (token !== state.renderToken) return;
    if (!book) {
      renderLibrary();
      return;
    }
    state.level = 'book';
    state.bookId = bookId;
    state.pageId = null;
    state.book = book;
    state.pages = pages;
    state.pageOcr = null;
    state.query = '';
    els.search.value = '';
    if (onBookActivated) onBookActivated(bookId);
    renderBookView();
  }

  async function goPage(pageId) {
    stopSpeech();
    stopAnnotating();
    state.annotating = false;
    clearTimeout(state.saveTimer);
    revokeUrls();
    const token = ++state.renderToken;
    const page = await vault.getPage(pageId);
    if (token !== state.renderToken) return;
    if (!page) {
      renderBookView();
      return;
    }
    if (!state.pages.length || !state.pages.some((item) => item.id === pageId)) {
      state.pages = await vault.listPages(page.bookId);
      if (token !== state.renderToken) return;
    }
    const ocr = await vault.getOcr(pageId);
    if (token !== state.renderToken) return;
    state.level = 'page';
    state.pageId = pageId;
    state.pageOcr = ocr || { pageId, text: '', words: [], status: 'unavailable', engine: 'none' };
    renderReader();

    // OCR motoru varsa ve sayfada metin yoksa otomatik çalıştır.
    if (indexer && indexer.available && !(state.pageOcr.text || '').trim()) {
      const textareaAtStart = state.pageOcr.text || '';
      runOcrForPage(page).then(async () => {
        if (state.level !== 'page' || state.pageId !== pageId) return;
        const currentTextarea = els.body.querySelector('#reader-text');
        if (currentTextarea && currentTextarea.value !== textareaAtStart) return; // kullanıcı yazmaya başladı
        const fresh = await vault.getOcr(pageId);
        if (!fresh) return;
        state.pageOcr = fresh;
        state.pages = await vault.listPages(state.bookId);
        if (state.level === 'page' && state.pageId === pageId) {
          renderReader();
        }
      }).catch((error) => console.warn('OCR hatası', error));
    }
  }

  async function runOcrForPage(page) {
    if (!page || !page.image || !indexer || !indexer.available) return null;
    let bitmap;
    try {
      bitmap = await createImageBitmap(page.image);
    } catch {
      return null;
    }
    const maxEdge = 2000;
    const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    if (bitmap.close) bitmap.close();
    const result = await indexer.recognizePage({
      canvas,
      width: canvas.width,
      height: canvas.height,
      mode: page.mode,
    });
    if (result.status === 'ok' && (result.text || result.pageNumber)) {
      const payload = { text: result.text, words: result.words, status: 'ok', engine: result.engine };
      if (result.pageNumber) payload.pageNumber = result.pageNumber.number;
      await vault.setPageOcr(page.id, payload);
      await vault.sortPages(page.bookId);
      if (onLibraryChanged) onLibraryChanged();
    }
    return result;
  }

  function back() {
    if (state.level === 'page') {
      queueSaveText();
      stopAnnotating();
      state.annotating = false;
      revokeUrls();
      state.level = 'book';
      state.pageId = null;
      state.pageOcr = null;
      state.renderToken++;
      stopSpeech();
      refreshBookView();
    } else if (state.level === 'compile' || state.level === 'pdf' || state.level === 'backup') {
      goLibrary();
    } else if (state.level === 'book') {
      goLibrary();
    } else {
      close();
    }
  }

  // -------------------------------------------------------------------------
  // Görünüm: Kütüphane
  // -------------------------------------------------------------------------

  function updateBulkToolbar() {
    const count = state.selectedBooks.size;
    const label = els.body.querySelector('.library-count-label');
    if (label && state.bulkMode) {
      label.textContent = `Toplu düzenleme · ${count ? `${count} seçili` : 'kitap seçin'}`;
    }
    const toggleAll = els.body.querySelector('[data-action="bulk-toggle-all"]');
    if (toggleAll) toggleAll.textContent = count > 0 && count === state.bulkTotal ? 'Seçimi kaldır' : 'Tümünü seç';
    for (const button of els.body.querySelectorAll('[data-action="bulk-mode"]')) button.disabled = count === 0;
    const del = els.body.querySelector('[data-action="bulk-delete"]');
    if (del) {
      del.disabled = count === 0;
      del.textContent = `Sil (${count})`;
    }
  }

  async function renderLibrary() {
    stopSpeech();
    revokeUrls();
    state.level = 'library';
    state.bookId = null;
    state.pageId = null;
    state.book = null;
    state.pages = [];
    state.pageOcr = null;
    els.search.placeholder = 'Kitaplarda ara…';
    const token = ++state.renderToken;
    if (!state.bulkMode && state.query.trim().length >= 2) {
      setHeader({ backLabel: '‹ Vizör', title: 'Kütüphane', tools: LIBRARY_PDF_BUTTON + LIBRARY_BACKUP_BUTTON });
      els.searchWrap.hidden = false;
      await performSearch(token);
      return;
    }
    let books = [];
    try {
      books = await vault.listBooks();
    } catch (error) {
      console.warn(error);
    }
    if (token !== state.renderToken) return;
    revokeUrls();
    // Silinen kitaplar seçimden düşsün.
    if (state.selectedBooks.size) {
      const ids = new Set(books.map((book) => book.id));
      for (const id of [...state.selectedBooks]) if (!ids.has(id)) state.selectedBooks.delete(id);
    }
    if (!books.length) {
      state.bulkMode = false;
      setHeader({ backLabel: '‹ Vizör', title: 'Kütüphane', tools: LIBRARY_PDF_BUTTON + LIBRARY_BACKUP_BUTTON });
      els.searchWrap.hidden = false;
      els.body.innerHTML =
        '<div class="empty">' +
        '<span class="empty-mark" aria-hidden="true">＋</span>' +
        '<strong>Henüz tarama yok</strong>' +
        '<span>Vizöre dönüp ilk sayfanızı çekin. Galerideki JPG/PNG görselleri PDF yapmak için sağ üstteki PDF düğmesini, yedekten geri yüklemek için Yedek düğmesini kullanın.</span>' +
        '</div>';
      return;
    }
    setHeader({
      backLabel: '‹ Vizör',
      title: 'Kütüphane',
      tools:
        LIBRARY_PDF_BUTTON +
        '<button type="button" class="tool-btn" data-action="open-compile" title="Sayfaları seçip yeni bir kitapta derle" aria-label="Sayfaları kitaba derle">Derle</button>' +
        LIBRARY_BACKUP_BUTTON,
    });
    els.searchWrap.hidden = state.bulkMode;
    if (state.bulkMode) {
      state.bulkIds = books.map((book) => book.id);
      state.bulkTotal = books.length;
      const selectedCount = state.selectedBooks.size;
      const toolbar =
        '<div class="library-bar">' +
        '<span class="library-count-label">Toplu düzenleme · ' +
        (selectedCount ? `${selectedCount} seçili` : 'kitap seçin') +
        '</span>' +
        '<button type="button" class="mini-btn" data-action="bulk-exit">Bitti</button>' +
        '</div>' +
        '<div class="bulk-toolbar" role="toolbar" aria-label="Toplu düzenleme araçları">' +
        `<button type="button" class="mini-btn" data-action="bulk-toggle-all">${selectedCount > 0 && selectedCount === books.length ? 'Seçimi kaldır' : 'Tümünü seç'}</button>` +
        '<button type="button" class="mini-btn" data-action="bulk-mode" data-mode="book" disabled>Kitap yap</button>' +
        '<button type="button" class="mini-btn" data-action="bulk-mode" data-mode="document" disabled>Belge yap</button>' +
        '<button type="button" class="mini-btn danger" data-action="bulk-delete" disabled>Sil (0)</button>' +
        '</div>';
      const cards = books
        .map((book) => {
          const title = escapeHtml(book.title || 'Kitap');
          const cover = book.cover
            ? `<img class="book-cover" src="${registerUrl(book.cover)}" alt="" loading="lazy">`
            : '<span class="book-cover book-cover--empty" aria-hidden="true">tFlat</span>';
          const selected = state.selectedBooks.has(book.id);
          const modeLabel = book.mode === 'book' ? 'Kitap' : 'Belge';
          return (
            `<button type="button" class="book-card selectable${selected ? ' selected' : ''}" data-action="toggle-book" data-id="${escapeHtml(book.id)}" aria-pressed="${selected}" aria-label="${title} seç">` +
            cover +
            `<span class="book-meta"><strong>${title}</strong>` +
            `<span>${modeLabel} · ${book.pageCount || 0} sayfa · ${escapeHtml(formatDate(book.updatedAt))}</span></span>` +
            '<span class="book-check" aria-hidden="true">✓</span>' +
            '</button>'
          );
        })
        .join('');
      els.body.innerHTML = toolbar + `<div class="book-list">${cards}</div>`;
      updateBulkToolbar();
      return;
    }
    els.body.innerHTML =
      '<div class="library-bar">' +
      `<span class="library-count-label">${books.length} kitap</span>` +
      '<button type="button" class="mini-btn" data-action="bulk-enter" title="Birden çok kitabı seç ve düzenle">Seç</button>' +
      '</div>' +
      `<div class="book-list">${books
        .map((book) => {
          const title = escapeHtml(book.title || 'Kitap');
          const cover = book.cover
            ? `<img class="book-cover" src="${registerUrl(book.cover)}" alt="" loading="lazy">`
            : '<span class="book-cover book-cover--empty" aria-hidden="true">tFlat</span>';
          return (
            `<button type="button" class="book-card" data-action="open-book" data-id="${escapeHtml(book.id)}">` +
            cover +
            `<span class="book-meta"><strong>${title}</strong>` +
            `<span>${book.pageCount || 0} sayfa · ${escapeHtml(formatDate(book.updatedAt))}</span></span>` +
            '</button>'
          );
        })
        .join('')}</div>`;
  }

  function enterBulkMode() {
    state.bulkMode = true;
    state.selectedBooks = new Set();
    state.query = '';
    els.search.value = '';
    renderLibrary();
  }

  function toggleBookSelection(target) {
    const id = target.dataset.id;
    if (!id) return;
    if (state.selectedBooks.has(id)) state.selectedBooks.delete(id);
    else state.selectedBooks.add(id);
    const selected = state.selectedBooks.has(id);
    target.classList.toggle('selected', selected);
    target.setAttribute('aria-pressed', String(selected));
    updateBulkToolbar();
  }

  function toggleAllBooks() {
    if (state.selectedBooks.size > 0 && state.selectedBooks.size === state.bulkTotal) {
      state.selectedBooks = new Set();
    } else {
      state.selectedBooks = new Set(state.bulkIds);
    }
    renderLibrary();
  }

  async function deleteSelectedBooks() {
    if (state.busy) return;
    const ids = [...state.selectedBooks];
    if (!ids.length) return;
    if (!window.confirm(`Seçilen ${ids.length} kitap ve tüm sayfaları silinsin mi? Bu işlem geri alınamaz.`)) return;
    state.busy = true;
    try {
      for (const id of ids) await vault.deleteBook(id);
      state.selectedBooks = new Set();
      if (onLibraryChanged) onLibraryChanged();
      toast(`${ids.length} kitap silindi`);
      await renderLibrary();
    } catch (error) {
      console.warn('Toplu silme hatası', error);
      toast('Kitaplar silinemedi');
    } finally {
      state.busy = false;
    }
  }

  async function changeSelectedBooksMode(mode) {
    if (state.busy) return;
    const ids = [...state.selectedBooks];
    if (!ids.length) return;
    const nextMode = mode === 'book' ? 'book' : 'document';
    state.busy = true;
    try {
      for (const id of ids) await vault.updateBook(id, { mode: nextMode });
      state.selectedBooks = new Set();
      state.bulkMode = false;
      if (onLibraryChanged) onLibraryChanged();
      toast(`${ids.length} kitap ${nextMode === 'book' ? 'Kitap' : 'Belge'} moduna alındı`);
      await renderLibrary();
    } catch (error) {
      console.warn('Toplu düzenleme hatası', error);
      toast('Kitaplar güncellenemedi');
    } finally {
      state.busy = false;
    }
  }

  function hitHtml(hit) {
    const label = hit.pageNumber != null ? `Sayfa ${hit.pageNumber}` : `Sayfa ${hit.pageOrder + 1}`;
    const snippet = hit.snippet ? escapeHtml(hit.snippet) : '…';
    return (
      `<button type="button" class="hit" data-action="open-hit" data-book="${escapeHtml(hit.bookId)}" data-page="${escapeHtml(hit.pageId)}">` +
      `<span class="hit-head"><strong>${escapeHtml(hit.bookTitle || 'Kitap')}</strong><span>${escapeHtml(label)}</span></span>` +
      `<span class="hit-snippet">${snippet}</span>` +
      '</button>'
    );
  }

  async function performSearch(token) {
    const query = state.query.trim();
    let hits = [];
    if (token === state.renderToken) {
      els.body.innerHTML = '<div class="search-summary">Aranıyor…</div>';
    }
    try {
      hits = await vault.search(query, state.level === 'book' && state.bookId ? { bookId: state.bookId } : {});
    } catch (error) {
      console.warn(error);
      hits = [];
    }
    if (token !== state.renderToken) return;
    els.body.innerHTML =
      `<div class="search-summary">“${escapeHtml(query)}” için ${hits.length} sonuç</div>` +
      (hits.length
        ? `<div class="hit-list">${hits.map(hitHtml).join('')}</div>`
        : '<div class="empty"><strong>Sonuç bulunamadı</strong><span>Farklı bir kelime deneyin veya sayfalardaki metin katmanını kontrol edin.</span></div>');
  }

  async function openHit(bookId, pageId) {
    await goBook(bookId);
    if (state.bookId === bookId && state.renderToken) {
      await goPage(pageId);
    }
  }

  // -------------------------------------------------------------------------
  // Görünüm: Kitap
  // -------------------------------------------------------------------------

  async function refreshBookView() {
    const token = ++state.renderToken;
    const [book, pages] = await Promise.all([vault.getBook(state.bookId), vault.listPages(state.bookId)]);
    if (token !== state.renderToken) return;
    if (!book) {
      renderLibrary();
      return;
    }
    state.book = book;
    state.pages = pages;
    renderBookView();
  }

  async function renderBookView() {
    if (!state.bookId) {
      renderLibrary();
      return;
    }
    if (!state.book) {
      await refreshBookView();
      return;
    }
    stopSpeech();
    revokeUrls();
    const book = state.book;
    const pages = state.pages;
    setHeader({
      backLabel: '‹ Kütüphane',
      title: book.title || 'Kitap',
      rename: true,
      tools:
        '<button type="button" class="tool-btn" data-action="export-pdf" title="Aranabilir PDF dışa aktar" aria-label="Aranabilir PDF dışa aktar">PDF</button>' +
        '<button type="button" class="tool-btn" data-action="export-epub" title="EPUB dışa aktar" aria-label="EPUB dışa aktar">EPUB</button>' +
        `<button type="button" class="tool-btn danger" data-action="delete-book" title="Kitabı sil" aria-label="Kitabı sil">${TRASH_ICON}</button>`,
    });
    els.searchWrap.hidden = false;
    els.search.placeholder = 'Bu kitapta ara…';
    if (state.query.trim().length >= 2) {
      const token = ++state.renderToken;
      await performSearch(token);
      return;
    }
    if (!pages.length) {
      els.body.innerHTML =
        '<div class="empty"><strong>Bu kitapta sayfa yok</strong><span>Vizöre dönüp bu kitaba yeni sayfalar ekleyin.</span></div>';
      return;
    }
    els.body.innerHTML = `<div class="page-grid">${pages.map((page, index) => {
      const label = page.pageNumber != null ? page.pageNumber : index + 1;
      const thumb = page.thumb
        ? `<img src="${registerUrl(page.thumb)}" alt="" loading="lazy">`
        : '';
      return (
        `<button type="button" class="page-card" data-action="open-page" data-id="${escapeHtml(page.id)}" aria-label="Sayfa ${escapeHtml(label)}">` +
        thumb +
        `<span class="page-badge">${escapeHtml(label)}</span>` +
        '</button>'
      );
    }).join('')}</div>`;
  }

  // -------------------------------------------------------------------------
  // Görünüm: Kitaba derle (sayfa seçimi)
  // -------------------------------------------------------------------------

  function updateCompileButton() {
    const button = els.tools.querySelector('[data-action="compile-selected"]');
    if (!button) return;
    const count = state.compileSelection.size;
    button.textContent = `Derle (${count})`;
    button.disabled = count === 0;
  }

  function renderCompileView() {
    stopSpeech();
    revokeUrls();
    const books = state.compileBooks;
    const pages = state.compilePages;
    setHeader({
      backLabel: '‹ Kütüphane',
      title: 'Kitaba Derle',
      tools:
        '<button type="button" class="tool-btn" data-action="compile-selected" disabled title="Seçilen sayfaları yeni bir kitapta derle">Derle (0)</button>',
    });
    els.searchWrap.hidden = true;
    if (!pages.length) {
      els.body.innerHTML =
        '<div class="empty"><strong>Derlenecek sayfa yok</strong><span>Vizöre dönüp birkaç sayfa çekin, sonra buradan seçip kitaba dönüştürün.</span></div>';
      return;
    }
    const byId = new Map(books.map((book) => [book.id, book]));
    const groups = new Map();
    for (const page of pages) {
      if (!groups.has(page.bookId)) groups.set(page.bookId, []);
      groups.get(page.bookId).push(page);
    }
    let html = '';
    for (const [bookId, list] of groups) {
      const book = byId.get(bookId);
      html += `<section class="compile-group">`;
      html += `<h2 class="compile-book-title">${escapeHtml(book ? book.title || 'Kitap' : 'Kitap')} · ${list.length} sayfa</h2>`;
      html += '<div class="page-grid">';
      for (const page of list) {
        const label = page.pageNumber != null ? page.pageNumber : page.order + 1;
        const selected = state.compileSelection.has(page.id);
        const thumb = page.thumb ? `<img src="${registerUrl(page.thumb)}" alt="" loading="lazy">` : '';
        html +=
          `<button type="button" class="page-card${selected ? ' selected' : ''}" data-action="toggle-compile" data-id="${escapeHtml(page.id)}" aria-pressed="${selected}" aria-label="Sayfa ${escapeHtml(label)} seç">` +
          thumb +
          `<span class="page-badge">${escapeHtml(label)}</span>` +
          '</button>';
      }
      html += '</div></section>';
    }
    els.body.innerHTML = html;
    updateCompileButton();
  }

  async function openCompile() {
    stopSpeech();
    stopAnnotating();
    state.annotating = false;
    await flushText();
    revokeUrls();
    const token = ++state.renderToken;
    const [books, pages] = await Promise.all([vault.listBooks(), vault.listAllPages()]);
    if (token !== state.renderToken) return;
    if (!pages.length) {
      toast('Önce sayfa tarayın');
      return;
    }
    state.level = 'compile';
    state.bookId = null;
    state.pageId = null;
    state.book = null;
    state.pages = [];
    state.pageOcr = null;
    state.query = '';
    els.search.value = '';
    state.compileBooks = books;
    state.compilePages = pages;
    state.compileSelection = new Set();
    renderCompileView();
  }

  function toggleCompilePage(target) {
    const id = target.dataset.id;
    if (!id) return;
    if (state.compileSelection.has(id)) state.compileSelection.delete(id);
    else state.compileSelection.add(id);
    const selected = state.compileSelection.has(id);
    target.classList.toggle('selected', selected);
    target.setAttribute('aria-pressed', String(selected));
    updateCompileButton();
  }

  async function compileSelected() {
    if (state.busy) return;
    const pageIds = state.compilePages
      .filter((page) => state.compileSelection.has(page.id))
      .map((page) => page.id);
    if (!pageIds.length) {
      toast('Önce sayfa seçin');
      return;
    }
    const entered = window.prompt('Yeni kitabın adı', 'Derlenmiş Kitap');
    if (entered == null) return;
    const title = entered.trim() || 'Derlenmiş Kitap';
    state.busy = true;
    try {
      const book = await vault.compileBook({ title, pageIds });
      state.compileSelection = new Set();
      if (onLibraryChanged) onLibraryChanged();
      toast(`${pageIds.length} sayfa kitaba derlendi ✓`);
      await goBook(book.id);
    } catch (error) {
      console.warn('Derleme hatası', error);
      toast(`Derleme başarısız: ${error && error.message ? error.message : 'bilinmeyen hata'}`);
    } finally {
      state.busy = false;
    }
  }

  // -------------------------------------------------------------------------
  // Görünüm: Yedekleme (ZIP dışa / içe aktarma)
  // -------------------------------------------------------------------------

  async function openBackup() {
    stopSpeech();
    stopAnnotating();
    state.annotating = false;
    await flushText();
    revokeUrls();
    state.level = 'backup';
    state.bookId = null;
    state.pageId = null;
    state.book = null;
    state.pages = [];
    state.pageOcr = null;
    state.query = '';
    els.search.value = '';
    await renderBackupView();
  }

  async function renderBackupView() {
    setHeader({ backLabel: '‹ Kütüphane', title: 'Yedekleme', tools: '' });
    els.searchWrap.hidden = true;
    const token = ++state.renderToken;
    let stats = { books: 0, pages: 0 };
    try {
      stats = await vault.getStats();
    } catch (error) {
      console.warn(error);
    }
    if (token !== state.renderToken || state.level !== 'backup') return;
    els.body.innerHTML =
      '<section class="backup-view">' +
      '<div class="backup-card">' +
      '<strong>Yedeği indir</strong>' +
      '<p>Tüm kitaplar, sayfalar ve metin katmanı tek ZIP dosyasında saklanır. Dosya cihazından ayrılmaz.</p>' +
      `<p class="pdf-count">${stats.books} kitap · ${stats.pages} sayfa</p>` +
      `<button type="button" class="action-btn backup-export" data-action="backup-export" ${stats.books ? '' : 'disabled'}>Yedeği İndir (ZIP)</button>` +
      '</div>' +
      '<div class="backup-card">' +
      '<strong>Yedekten geri yükle</strong>' +
      '<p>Daha önce indirdiğin tFlat ZIP yedeğini seç. Kütüphanede aynı kitap zaten varsa atlanır; yeni kitaplar sayfalarıyla eklenir.</p>' +
      '<button type="button" class="action-btn" data-action="backup-import">Yedek Dosyası Seç</button>' +
      '</div>' +
      '</section>';
  }

  async function exportBackupAction(button) {
    if (state.busy) return;
    state.busy = true;
    const original = button ? button.textContent : '';
    if (button) {
      button.disabled = true;
      button.textContent = 'Hazırlanıyor…';
    }
    try {
      const blob = await vault.exportBackup();
      const stamp = new Date().toISOString().slice(0, 10);
      downloadBlob(blob, `tflat-yedek-${stamp}.zip`);
      toast(`Yedek indirildi ✓ ${formatFileSize(blob.size)}`);
    } catch (error) {
      console.warn('Yedekleme hatası', error);
      toast(`Yedek indirilemedi: ${error && error.message ? error.message : 'bilinmeyen hata'}`);
    } finally {
      state.busy = false;
      if (button && button.isConnected) {
        button.disabled = false;
        button.textContent = original;
      }
    }
  }

  function pickBackupFile() {
    if (state.busy) return;
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.zip,application/zip,application/x-zip-compressed';
    input.style.display = 'none';
    document.body.appendChild(input);
    input.addEventListener('change', async () => {
      const file = (input.files && input.files[0]) || null;
      input.remove();
      if (file) await importBackupFile(file);
    });
    input.addEventListener('cancel', () => input.remove());
    input.click();
  }

  async function importBackupFile(file) {
    if (state.busy) return;
    state.busy = true;
    try {
      const result = await vault.importBackup(file);
      if (onLibraryChanged) onLibraryChanged();
      if (!result.books) {
        if (result.skippedBooks) toast(`Yeni kitap yok · ${result.skippedBooks} kitap zaten kütüphanede`);
        else toast('Yedekte içe aktarılacak kitap yok');
      } else {
        const skipped = result.skippedBooks ? ` · ${result.skippedBooks} kitap atlandı` : '';
        toast(`${result.books} kitap, ${result.pages} sayfa geri yüklendi ✓${skipped}`);
      }
      state.bulkMode = false;
      state.selectedBooks = new Set();
      await renderLibrary();
    } catch (error) {
      console.warn('Geri yükleme hatası', error);
      toast(`Geri yükleme başarısız: ${error && error.message ? error.message : 'bilinmeyen hata'}`);
    } finally {
      state.busy = false;
    }
  }

  // -------------------------------------------------------------------------
  // Görünüm: Görsellerden PDF (taranan sayfalar + galeri JPG/PNG)
  // -------------------------------------------------------------------------

  function pdfThumbUrl(item) {
    return registerUrl(item.thumb || item.blob);
  }

  async function openPdf() {
    stopSpeech();
    stopAnnotating();
    state.annotating = false;
    await flushText();
    revokeUrls();
    const token = ++state.renderToken;
    let pages = [];
    try {
      pages = await vault.listAllPages();
    } catch (error) {
      console.warn('Sayfalar okunamadı', error);
    }
    if (token !== state.renderToken) return;
    state.level = 'pdf';
    state.bookId = null;
    state.pageId = null;
    state.book = null;
    state.pages = [];
    state.pageOcr = null;
    state.query = '';
    els.search.value = '';
    state.pdfItems = [];
    if (!COMPRESSION_LEVELS[state.pdfCompression]) state.pdfCompression = 'balanced';
    state.pdfScannedCount = pages.length;
    renderPdfView();
  }

  function renderPdfView() {
    stopSpeech();
    revokeUrls();
    const items = state.pdfItems;
    setHeader({
      backLabel: '‹ Kütüphane',
      title: 'PDF Oluştur',
      tools:
        `<button type="button" class="tool-btn" data-action="pdf-build" ${items.length && !state.busy ? '' : 'disabled'} title="Görselleri tek PDF yap" aria-label="PDF oluştur">PDF</button>`,
    });
    els.searchWrap.hidden = true;
    const activePreset = COMPRESSION_LEVELS[state.pdfCompression] || COMPRESSION_LEVELS.balanced;
    const compressionButtons = Object.values(COMPRESSION_LEVELS)
      .map((preset) => {
        const active = activePreset.id === preset.id;
        return (
          `<button type="button" class="seg-btn${active ? ' active' : ''}" data-action="pdf-compression" data-level="${preset.id}" aria-pressed="${active}" title="${escapeHtml(preset.hint)}">${escapeHtml(preset.label)}</button>`
        );
      })
      .join('');

    let html = '<section class="pdf-view">';
    html +=
      '<div class="pdf-options">' +
      `<div class="pdf-options-head"><span class="pdf-label">Sıkıştırma</span><span class="pdf-hint">${escapeHtml(activePreset.hint)}</span></div>` +
      `<div class="seg" role="group" aria-label="Sıkıştırma seviyesi">${compressionButtons}</div>` +
      '</div>';
    html += '<div class="pdf-source-actions">';
    html += '<button type="button" class="action-btn" data-action="pdf-add-gallery">Galeriden JPG/PNG Seç</button>';
    html += `<button type="button" class="action-btn" data-action="pdf-add-scanned" ${state.pdfScannedCount ? '' : 'disabled'}>Taranan Sayfaları Ekle</button>`;
    html += '</div>';
    if (!items.length) {
      html +=
        '<div class="empty"><strong>Henüz görsel yok</strong>' +
        '<span>Galeriden JPG/PNG seçin veya taranan sayfaları ekleyin. Sonra sağ üstteki PDF düğmesine bir kez dokunun.</span></div>';
    } else {
      html += `<p class="pdf-count">${items.length} görsel · sırayla tek PDF sayfası olur</p>`;
      html += '<div class="pdf-list">';
      items.forEach((item, index) => {
        const thumb = pdfThumbUrl(item);
        const rotation = Number(item.rotation) || 0;
        const isLast = index === items.length - 1;
        html +=
          `<div class="pdf-item" data-id="${escapeHtml(item.id)}">` +
          `<div class="pdf-thumb"><img src="${thumb}" alt="" class="pdf-thumb-img" style="transform: rotate(${rotation}deg)">` +
          `<span class="page-badge">${index + 1}</span></div>` +
          '<div class="pdf-item-tools">' +
          `<button type="button" class="mini-btn" data-action="pdf-rotate" data-id="${escapeHtml(item.id)}" title="90° döndür" aria-label="${index + 1}. görseli 90° döndür">↻ 90°</button>` +
          `<button type="button" class="mini-btn" data-action="pdf-split" data-id="${escapeHtml(item.id)}" title="Sayfayı ortadan ikiye böl" aria-label="${index + 1}. görseli ikiye böl">⧉ Böl</button>` +
          `<button type="button" class="mini-btn" data-action="pdf-merge" data-id="${escapeHtml(item.id)}" ${isLast ? 'disabled' : ''} title="Sonraki görselle tek sayfada birleştir" aria-label="${index + 1}. görseli sonrakiyle birleştir">⇄ Birleştir</button>` +
          `<button type="button" class="mini-btn danger" data-action="pdf-remove" data-id="${escapeHtml(item.id)}" title="Listeden kaldır" aria-label="${index + 1}. görseli kaldır">✕</button>` +
          '</div></div>';
      });
      html += '</div>';
    }
    html += '</section>';
    els.body.innerHTML = html;
  }

  function openGalleryPicker() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/jpeg,image/png';
    input.multiple = true;
    input.style.display = 'none';
    document.body.appendChild(input);
    input.addEventListener('change', async () => {
      const files = Array.from(input.files || []);
      input.remove();
      if (files.length) await addGalleryImages(files);
    });
    input.addEventListener('cancel', () => input.remove());
    input.click();
  }

  async function addGalleryImages(files) {
    if (state.busy) return;
    const accepted = files.filter((file) => isSupportedImage(file));
    if (!accepted.length) {
      toast('Yalnızca JPG ve PNG görseller desteklenir');
      return;
    }
    state.busy = true;
    let added = 0;
    try {
      for (const file of accepted) {
        try {
          const prepared = await createThumbnail(file, { maxEdge: 320, quality: 0.8 });
          state.pdfItems.push({
            id: `galeri-${Date.now().toString(36)}-${++state.pdfSeq}`,
            name: file.name || 'Görsel',
            blob: file,
            thumb: prepared.thumb,
            width: prepared.width,
            height: prepared.height,
            rotation: 0,
            source: 'gallery',
          });
          added++;
        } catch (error) {
          console.warn('Görsel eklenemedi', error);
        }
      }
    } finally {
      state.busy = false;
    }
    if (state.level !== 'pdf') return;
    if (added < accepted.length) toast(`${added} görsel eklendi, ${accepted.length - added} görsel açılamadı`);
    else toast(`${added} görsel eklendi`);
    renderPdfView();
  }

  async function addScannedToPdf() {
    if (state.busy) return;
    state.busy = true;
    let added = 0;
    try {
      const [books, pages] = await Promise.all([vault.listBooks(), vault.listAllPages()]);
      if (state.level !== 'pdf') return;
      state.pdfScannedCount = pages.length;
      const bookMap = new Map(books.map((book) => [book.id, book]));
      const existing = new Set(
        state.pdfItems.filter((item) => item.sourcePageId).map((item) => item.sourcePageId),
      );
      for (const page of pages) {
        if (!page.image || existing.has(page.id)) continue;
        const book = bookMap.get(page.bookId);
        const bookTitle = book && book.title ? book.title : 'Kitap';
        const label = page.pageNumber != null ? page.pageNumber : page.order + 1;
        state.pdfItems.push({
          id: `sayfa-${page.id}`,
          name: `${bookTitle} · Sayfa ${label}`,
          blob: page.image,
          thumb: page.thumb || null,
          width: page.width,
          height: page.height,
          rotation: 0,
          source: 'scan',
          sourcePageId: page.id,
        });
        added++;
      }
    } catch (error) {
      console.warn('Taranan sayfalar eklenemedi', error);
      toast('Taranan sayfalar eklenemedi');
      return;
    } finally {
      state.busy = false;
    }
    if (state.level !== 'pdf') return;
    toast(added ? `${added} taranan sayfa eklendi` : 'Taranan sayfalar zaten ekli');
    renderPdfView();
  }

  function setPdfCompression(level) {
    if (!COMPRESSION_LEVELS[level]) return;
    state.pdfCompression = level;
    renderPdfView();
  }

  function rotatePdfItem(id) {
    const item = state.pdfItems.find((entry) => entry.id === id);
    if (!item) return;
    item.rotation = ((Number(item.rotation) || 0) + 90) % 360;
    renderPdfView();
  }

  function removePdfItem(id) {
    state.pdfItems = state.pdfItems.filter((item) => item.id !== id);
    renderPdfView();
  }

  async function splitPdfItem(id) {
    if (state.busy) return;
    const index = state.pdfItems.findIndex((entry) => entry.id === id);
    if (index < 0) return;
    const item = state.pdfItems[index];
    state.busy = true;
    try {
      const parts = await splitImageBlob(item.blob, { axis: 'vertical', rotation: item.rotation || 0 });
      const replacements = [];
      for (let partIndex = 0; partIndex < parts.length; partIndex++) {
        const part = parts[partIndex];
        let thumb = part.blob;
        try {
          thumb = (await createThumbnail(part.blob, { maxEdge: 320, quality: 0.8 })).thumb;
        } catch {
          // küçük resim üretilemezse ham görsel kullanılır
        }
        replacements.push({
          id: `${item.id}-b${++state.pdfSeq}`,
          name: `${item.name} (${partIndex + 1})`,
          blob: part.blob,
          thumb,
          width: part.width,
          height: part.height,
          rotation: 0,
          source: item.source,
        });
      }
      const currentIndex = state.pdfItems.findIndex((entry) => entry.id === id);
      if (currentIndex >= 0) state.pdfItems.splice(currentIndex, 1, ...replacements);
      toast('Görsel ortadan ikiye bölündü');
    } catch (error) {
      console.warn('Bölme hatası', error);
      toast('Görsel bölünemedi');
    } finally {
      state.busy = false;
    }
    if (state.level === 'pdf') renderPdfView();
  }

  async function mergePdfItem(id) {
    if (state.busy) return;
    const index = state.pdfItems.findIndex((entry) => entry.id === id);
    if (index < 0 || index >= state.pdfItems.length - 1) return;
    const first = state.pdfItems[index];
    const second = state.pdfItems[index + 1];
    state.busy = true;
    try {
      const merged = await mergeImages(first, second, { direction: 'horizontal' });
      let thumb = merged.blob;
      try {
        thumb = (await createThumbnail(merged.blob, { maxEdge: 320, quality: 0.8 })).thumb;
      } catch {
        // küçük resim üretilemezse ham görsel kullanılır
      }
      const currentIndex = state.pdfItems.findIndex((entry) => entry.id === id);
      if (currentIndex >= 0 && currentIndex < state.pdfItems.length - 1) {
        state.pdfItems.splice(currentIndex, 2, {
          id: `${first.id}-m${++state.pdfSeq}`,
          name: `${first.name} + ${second.name}`,
          blob: merged.blob,
          thumb,
          width: merged.width,
          height: merged.height,
          rotation: 0,
          source: first.source,
        });
      }
      toast('İki görsel tek sayfada birleştirildi');
    } catch (error) {
      console.warn('Birleştirme hatası', error);
      toast('Görseller birleştirilemedi');
    } finally {
      state.busy = false;
    }
    if (state.level === 'pdf') renderPdfView();
  }

  async function buildPdf(button) {
    if (state.busy) return;
    if (!state.pdfItems.length) {
      toast('Önce görsel ekleyin');
      return;
    }
    state.busy = true;
    const items = state.pdfItems.slice();
    const original = button ? button.textContent : '';
    if (button) {
      button.disabled = true;
      button.textContent = 'Hazırlanıyor…';
    }
    try {
      const result = await buildPdfFromItems(items, { title: 'tFlat', compression: state.pdfCompression });
      downloadBlob(result.blob, suggestPdfFilename('tFlat'));
      toast(`${result.pageCount} sayfalık PDF hazır ✓ ${formatFileSize(result.bytes)}`);
    } catch (error) {
      console.warn('PDF oluşturma hatası', error);
      toast(`PDF oluşturulamadı: ${error && error.message ? error.message : 'bilinmeyen hata'}`);
    } finally {
      state.busy = false;
      if (button && button.isConnected) {
        button.disabled = false;
        button.textContent = original;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Görünüm: Okuyucu (metin + isteğe bağlı işaretleme)
  // -------------------------------------------------------------------------

  function renderReader() {
    stopSpeech();
    stopAnnotating();
    revokeUrls();
    const pages = state.pages;
    const index = pages.findIndex((page) => page.id === state.pageId);
    const page = pages[index];
    if (!page) {
      goBook(state.bookId);
      return;
    }
    const label = page.pageNumber != null ? page.pageNumber : index + 1;
    const ocr = state.pageOcr || { text: '', words: [], status: 'unavailable', engine: 'none' };
    const imageUrl = page.image ? registerUrl(page.image) : '';
    const annotating = state.annotating && Boolean(imageUrl);
    setHeader({
      backLabel: '‹ Kitap',
      title: `Sayfa ${label}`,
      tools:
        `<button type="button" class="tool-btn" data-action="prev-page" aria-label="Önceki sayfa" ${index === 0 ? 'disabled' : ''}>‹</button>` +
        `<button type="button" class="tool-btn" data-action="next-page" aria-label="Sonraki sayfa" ${index === pages.length - 1 ? 'disabled' : ''}>›</button>` +
        `<button type="button" class="tool-btn danger" data-action="delete-page" title="Sayfayı sil" aria-label="Sayfayı sil">${TRASH_ICON}</button>`,
    });
    els.searchWrap.hidden = true;

    const filter = READER_FILTERS[state.readerFilter] || READER_FILTERS.original;
    const filterStyle = filter.css === 'none' ? '' : ` style="filter:${filter.css}"`;
    const imageBlock = imageUrl
      ? annotating
        ? '<div class="reader-imagewrap annotating"><canvas id="annotate-canvas" class="annotate-canvas" aria-label="Sayfayı işaretleme alanı"></canvas></div>'
        : `<div class="reader-imagewrap"><img class="reader-image"${filterStyle} src="${imageUrl}" alt="Sayfa ${escapeHtml(label)}"></div>`
      : '';

    const filterBlock = imageUrl && !annotating
      ? '<div class="reader-filters" role="group" aria-label="Görüntü filtresi">' +
        Object.entries(READER_FILTERS)
          .map(([id, item]) => {
            const active = state.readerFilter === id;
            return `<button type="button" class="action-btn reader-filter" data-action="reader-filter" data-filter="${id}" aria-pressed="${active}">${escapeHtml(item.label)}</button>`;
          })
          .join('') +
        '</div>'
      : '';

    const annotateBlock = annotating
      ? '<div class="annotate-bar" role="toolbar" aria-label="İşaretleme araçları">' +
        Object.values(ANNOTATION_TOOLS)
          .map((tool) => {
            const active = state.annotateTool === tool.id;
            return `<button type="button" class="action-btn annotate-tool" data-action="annotate-tool" data-tool="${tool.id}" aria-pressed="${active}">${escapeHtml(tool.label)}</button>`;
          })
          .join('') +
        '<button type="button" class="action-btn" data-action="annotate-undo" disabled>Geri</button>' +
        '</div>' +
        '<div class="annotate-actions">' +
        '<button type="button" class="action-btn" data-action="annotate-cancel">Vazgeç</button>' +
        '<button type="button" class="action-btn annotate-save" data-action="annotate-save">Kaydet</button>' +
        '</div>' +
        '<p class="reader-note" id="annotate-hint">Parmağınla sayfanın üzerine çiz. Vurgula: sarı fosforlu; Karart: kalıcı siyah bant; Çiz / İmza: serbest çizim. Kaydetmeden önce Geri ile son çizgiyi silebilirsin.</p>'
      : '';

    const textBlock = annotating
      ? ''
      : '<div class="reader-actions" role="group" aria-label="Metin eylemleri">' +
        '<button type="button" class="action-btn" data-action="copy">Kopyala</button>' +
        '<button type="button" class="action-btn" data-action="translate">Çeviri</button>' +
        `<button type="button" class="action-btn" data-action="tts" aria-pressed="false">${state.speaking ? 'Durdur' : 'TTS'}</button>` +
        '<button type="button" class="action-btn" data-action="export-pdf" title="Aranabilir PDF dışa aktar">Aranabilir PDF</button>' +
        '<button type="button" class="action-btn" data-action="annotate" title="Vurgula, karart veya imza ekle">İşaretle</button>' +
        '</div>' +
        '<label class="reader-textlabel" for="reader-text">Metin katmanı</label>' +
        '<textarea id="reader-text" class="reader-text" rows="7" spellcheck="false" autocapitalize="sentences" ' +
        'placeholder="Bu sayfada henüz metin katmanı yok. Sayfanın metnini buraya yazabilir veya yapıştırabilirsiniz.">' +
        escapeHtml(ocr.text || '') +
        '</textarea>' +
        `<p class="reader-note" id="reader-status">${escapeHtml(ocrNote(page, ocr))}</p>`;

    els.body.innerHTML = `<article class="reader">${filterBlock}${imageBlock}${annotateBlock}${textBlock}</article>`;

    const textarea = els.body.querySelector('#reader-text');
    if (textarea) {
      textarea.addEventListener('input', scheduleSave);
      textarea.addEventListener('blur', () => {
        queueSaveText();
      });
    }
    if (annotating) {
      startAnnotation(page).catch((error) => {
        console.warn('İşaretleme açılamadı', error);
        toast('İşaretleme açılamadı');
        state.annotating = false;
        if (state.level === 'page' && state.pageId === page.id) renderReader();
      });
    }
  }

  async function startAnnotation(page) {
    const canvas = els.body.querySelector('#annotate-canvas');
    if (!canvas || !page || !page.image) return;
    const pageId = page.id;
    const annotator = await createAnnotator({
      canvas,
      blob: page.image,
      tool: state.annotateTool,
      onChange: (count) => {
        const undo = els.body.querySelector('[data-action="annotate-undo"]');
        if (undo) undo.disabled = count === 0;
      },
    });
    if (state.annotating && state.level === 'page' && state.pageId === pageId) {
      state.annotator = annotator;
    } else {
      annotator.destroy();
    }
  }

  async function saveAnnotation(button) {
    if (state.busy) return;
    if (!state.annotator) {
      toast('İşaretleme alanı hazır değil');
      return;
    }
    if (!state.annotator.hasStrokes()) {
      toast('Önce sayfayı işaretleyin');
      return;
    }
    const pageId = state.pageId;
    state.busy = true;
    const original = button ? button.textContent : '';
    if (button) {
      button.disabled = true;
      button.textContent = 'Kaydediliyor…';
    }
    try {
      const result = await state.annotator.render();
      await vault.updatePageImage(pageId, result);
      if (state.bookId) state.pages = await vault.listPages(state.bookId);
      if (onLibraryChanged) onLibraryChanged();
      state.annotating = false;
      stopAnnotating();
      toast('İşaretleme sayfaya kalıcı olarak kaydedildi ✓');
      if (state.level === 'page' && state.pageId === pageId) renderReader();
      else if (state.level === 'book') refreshBookView();
    } catch (error) {
      console.warn('İşaretleme kaydedilemedi', error);
      toast(`İşaretleme kaydedilemedi: ${error && error.message ? error.message : 'bilinmeyen hata'}`);
      if (button && button.isConnected) {
        button.disabled = false;
        button.textContent = original;
      }
    } finally {
      state.busy = false;
    }
  }

  // -------------------------------------------------------------------------
  // Eylemler
  // -------------------------------------------------------------------------

  async function exportBook(kind, button) {
    if (state.busy) return;
    if (!state.bookId) {
      toast('Önce bir kitap açın');
      return;
    }
    state.busy = true;
    const original = button ? button.textContent : '';
    if (button) {
      button.disabled = true;
      button.textContent = 'Hazırlanıyor…';
    }
    try {
      await flushText();
      const book = (await vault.getBook(state.bookId)) || state.book;
      const blob = kind === 'epub' ? await vault.exportEPUB(state.bookId) : await vault.exportPDF(state.bookId);
      const filename = `${sanitizeFilename(book ? book.title : 'tflat')}.${kind === 'epub' ? 'epub' : 'pdf'}`;
      downloadBlob(blob, filename);
      toast(kind === 'epub' ? 'EPUB dışa aktarıldı ✓' : 'Aranabilir PDF dışa aktarıldı ✓');
    } catch (error) {
      console.warn('Dışa aktarma hatası', error);
      toast(`Dışa aktarma başarısız: ${error && error.message ? error.message : 'bilinmeyen hata'}`);
    } finally {
      state.busy = false;
      if (button && button.isConnected) {
        button.disabled = false;
        button.textContent = original;
      }
    }
  }

  async function handleAction(action, target) {
    switch (action) {
      case 'back':
        back();
        break;
      case 'open-book': {
        const id = target.dataset.id;
        if (id) goBook(id);
        break;
      }
      case 'open-hit': {
        const { book, page } = target.dataset;
        if (book && page) openHit(book, page);
        break;
      }
      case 'open-page': {
        const id = target.dataset.id;
        if (id) goPage(id);
        break;
      }
      case 'open-compile':
        openCompile();
        break;
      case 'toggle-compile':
        toggleCompilePage(target);
        break;
      case 'compile-selected':
        compileSelected();
        break;
      case 'bulk-enter':
        enterBulkMode();
        break;
      case 'bulk-exit':
        state.bulkMode = false;
        state.selectedBooks = new Set();
        renderLibrary();
        break;
      case 'toggle-book':
        toggleBookSelection(target);
        break;
      case 'bulk-toggle-all':
        toggleAllBooks();
        break;
      case 'bulk-mode':
        changeSelectedBooksMode(target.dataset.mode);
        break;
      case 'bulk-delete':
        deleteSelectedBooks();
        break;
      case 'open-backup':
        openBackup();
        break;
      case 'backup-export':
        exportBackupAction(target);
        break;
      case 'backup-import':
        pickBackupFile();
        break;
      case 'reader-filter': {
        const id = target.dataset.filter;
        if (!READER_FILTERS[id]) break;
        state.readerFilter = id;
        const image = els.body.querySelector('.reader-image');
        if (image) image.style.filter = READER_FILTERS[id].css === 'none' ? '' : READER_FILTERS[id].css;
        els.body.querySelectorAll('.reader-filter').forEach((button) => {
          button.setAttribute('aria-pressed', String(button.dataset.filter === id));
        });
        break;
      }
      case 'open-pdf':
        openPdf();
        break;
      case 'pdf-compression':
        setPdfCompression(target.dataset.level);
        break;
      case 'pdf-add-gallery':
        openGalleryPicker();
        break;
      case 'pdf-add-scanned':
        addScannedToPdf();
        break;
      case 'pdf-rotate':
        rotatePdfItem(target.dataset.id);
        break;
      case 'pdf-split':
        splitPdfItem(target.dataset.id);
        break;
      case 'pdf-merge':
        mergePdfItem(target.dataset.id);
        break;
      case 'pdf-remove':
        removePdfItem(target.dataset.id);
        break;
      case 'pdf-build':
        buildPdf(target);
        break;
      case 'annotate': {
        if (!state.pageId) break;
        const index = state.pages.findIndex((page) => page.id === state.pageId);
        const page = state.pages[index];
        if (!page || !page.image) {
          toast('Bu sayfada görüntü yok');
          break;
        }
        state.annotating = true;
        renderReader();
        break;
      }
      case 'annotate-tool': {
        const nextTool = target.dataset.tool;
        if (!ANNOTATION_TOOLS[nextTool]) break;
        state.annotateTool = nextTool;
        if (state.annotator) state.annotator.setTool(nextTool);
        els.body.querySelectorAll('.annotate-tool').forEach((button) => {
          button.setAttribute('aria-pressed', String(button.dataset.tool === nextTool));
        });
        break;
      }
      case 'annotate-undo': {
        if (state.annotator) state.annotator.undo();
        break;
      }
      case 'annotate-cancel':
        state.annotating = false;
        stopAnnotating();
        renderReader();
        break;
      case 'annotate-save':
        saveAnnotation(target);
        break;
      case 'prev-page':
      case 'next-page': {
        if (target.disabled) break;
        queueSaveText();
        const step = action === 'prev-page' ? -1 : 1;
        const index = state.pages.findIndex((page) => page.id === state.pageId);
        const nextIndex = index + step;
        if (nextIndex >= 0 && nextIndex < state.pages.length) {
          const nextId = state.pages[nextIndex].id;
          stopSpeech();
          state.level = 'book';
          goPage(nextId);
        }
        break;
      }
      case 'rename-book': {
        if (!state.book) break;
        const next = window.prompt('Kitap adı', state.book.title || '');
        if (next == null) break;
        const clean = next.trim();
        if (!clean) break;
        try {
          const updated = await vault.renameBook(state.bookId, clean);
          state.book = updated;
          setHeader({
            backLabel: '‹ Kütüphane',
            title: updated.title,
            rename: true,
            tools: els.tools.innerHTML,
          });
          if (onLibraryChanged) onLibraryChanged();
        } catch (error) {
          console.warn(error);
          toast('Yeniden adlandırılamadı');
        }
        break;
      }
      case 'delete-book': {
        if (!state.book) break;
        const title = state.book.title || 'Kitap';
        if (!window.confirm(`"${title}" kitabı ve tüm sayfaları silinsin mi? Bu işlem geri alınamaz.`)) break;
        try {
          clearTimeout(state.saveTimer);
          const bookId = state.bookId;
          state.renderToken++;
          revokeUrls();
          await vault.deleteBook(bookId);
          if (onLibraryChanged) onLibraryChanged();
          await goLibrary();
          toast('Kitap silindi');
        } catch (error) {
          console.warn(error);
          toast('Kitap silinemedi');
        }
        break;
      }
      case 'delete-page': {
        if (!state.pageId) break;
        if (!window.confirm('Bu sayfa silinsin mi?')) break;
        try {
          clearTimeout(state.saveTimer);
          const bookId = state.bookId;
          const pageId = state.pageId;
          state.renderToken++;
          await vault.deletePage(pageId);
          if (onLibraryChanged) onLibraryChanged();
          const pages = await vault.listPages(bookId);
          state.pages = pages;
          state.pageId = null;
          state.pageOcr = null;
          state.level = 'book';
          await refreshBookView();
          toast('Sayfa silindi');
        } catch (error) {
          console.warn(error);
          toast('Sayfa silinemedi');
        }
        break;
      }
      case 'export-pdf':
        exportBook('pdf', target);
        break;
      case 'export-epub':
        exportBook('epub', target);
        break;
      case 'copy': {
        const text = readerText();
        if (!text.trim()) {
          toast('Kopyalanacak metin yok');
          break;
        }
        const ok = await copyText(text);
        toast(ok ? 'Metin kopyalandı ✓' : 'Kopyalama başarısız');
        break;
      }
      case 'translate': {
        const text = readerText().trim();
        if (!text) {
          toast('Çevrilecek metin yok');
          break;
        }
        const language = detectLanguage(text);
        const targetLang = language === 'tr' ? 'en' : 'tr';
        const url = `https://translate.google.com/?sl=auto&tl=${targetLang}&op=translate&text=${encodeURIComponent(text.slice(0, 4500))}`;
        const opened = window.open(url, '_blank', 'noopener,noreferrer');
        if (!opened) toast('Çeviri penceresi açılamadı');
        break;
      }
      case 'tts':
        toggleSpeech();
        break;
      default:
        break;
    }
  }

  // -------------------------------------------------------------------------
  // Olaylar
  // -------------------------------------------------------------------------

  root.addEventListener('click', (event) => {
    const target = event.target.closest('[data-action]');
    if (!target || !root.contains(target)) return;
    handleAction(target.dataset.action, target);
  });

  els.search.addEventListener('input', () => {
    state.query = els.search.value;
    clearTimeout(state.searchTimer);
    if (state.query.trim().length < 2) {
      if (state.level === 'book') refreshBookView();
      else renderLibrary();
      return;
    }
    state.searchTimer = setTimeout(() => {
      const token = ++state.renderToken;
      performSearch(token);
    }, 180);
  });

  els.search.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      els.search.value = '';
      state.query = '';
      clearTimeout(state.searchTimer);
      if (state.level === 'book') refreshBookView();
      else renderLibrary();
      els.search.blur();
    }
  });

  window.addEventListener('pagehide', () => {
    stopSpeech();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopSpeech();
  });

  return {
    open,
    close,
    isOpen,
    goBook,
    toast,
  };
}
