/**
 * studio.js — Kütüphane / Okuyucu Stüdyosu.
 * Tek ekranın üzerine açılan katman: kitaplar → sayfalar → okuyucu.
 * Okuyucu eylemleri: Kopyala, Çeviri, TTS, Aranabilir PDF / EPUB dışa aktarma.
 */

import { detectPageNumber } from '../core/ocr-indexer.js';

const TRASH_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2m-8 0 1 12a2 2 0 0 0 2 2h4a2 2 0 0 0 2-2l1-12"/></svg>';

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
    revokeUrls();
    state.renderToken++;
    state.level = 'library';
    state.bookId = null;
    state.pageId = null;
    state.book = null;
    state.pages = [];
    state.pageOcr = null;
    state.query = '';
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
      revokeUrls();
      state.level = 'book';
      state.pageId = null;
      state.pageOcr = null;
      state.renderToken++;
      stopSpeech();
      refreshBookView();
    } else if (state.level === 'compile') {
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

  async function renderLibrary() {
    stopSpeech();
    revokeUrls();
    state.level = 'library';
    state.bookId = null;
    state.pageId = null;
    state.book = null;
    state.pages = [];
    state.pageOcr = null;
    setHeader({ backLabel: '‹ Vizör', title: 'Kütüphane', tools: '' });
    els.searchWrap.hidden = false;
    els.search.placeholder = 'Kitaplarda ara…';
    const token = ++state.renderToken;
    if (state.query.trim().length >= 2) {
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
    if (!books.length) {
      els.body.innerHTML =
        '<div class="empty">' +
        '<span class="empty-mark" aria-hidden="true">＋</span>' +
        '<strong>Henüz tarama yok</strong>' +
        '<span>Vizöre dönüp ilk sayfanızı çekin. Taranan kitaplar ve belgeler yalnızca bu cihazda saklanır.</span>' +
        '</div>';
      return;
    }
    setHeader({
      backLabel: '‹ Vizör',
      title: 'Kütüphane',
      tools:
        '<button type="button" class="tool-btn" data-action="open-compile" title="Sayfaları seçip yeni bir kitapta derle" aria-label="Sayfaları kitaba derle">Derle</button>',
    });
    els.body.innerHTML = `<div class="book-list">${books.map((book) => {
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
    }).join('')}</div>`;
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
  // Görünüm: Okuyucu
  // -------------------------------------------------------------------------

  function renderReader() {
    stopSpeech();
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
    setHeader({
      backLabel: '‹ Kitap',
      title: `Sayfa ${label}`,
      tools:
        `<button type="button" class="tool-btn" data-action="prev-page" aria-label="Önceki sayfa" ${index === 0 ? 'disabled' : ''}>‹</button>` +
        `<button type="button" class="tool-btn" data-action="next-page" aria-label="Sonraki sayfa" ${index === pages.length - 1 ? 'disabled' : ''}>›</button>` +
        `<button type="button" class="tool-btn danger" data-action="delete-page" title="Sayfayı sil" aria-label="Sayfayı sil">${TRASH_ICON}</button>`,
    });
    els.searchWrap.hidden = true;
    els.body.innerHTML =
      '<article class="reader">' +
      (imageUrl ? `<div class="reader-imagewrap"><img class="reader-image" src="${imageUrl}" alt="Sayfa ${escapeHtml(label)}"></div>` : '') +
      '<div class="reader-actions" role="group" aria-label="Metin eylemleri">' +
      '<button type="button" class="action-btn" data-action="copy">Kopyala</button>' +
      '<button type="button" class="action-btn" data-action="translate">Çeviri</button>' +
      `<button type="button" class="action-btn" data-action="tts" aria-pressed="false">${state.speaking ? 'Durdur' : 'TTS'}</button>` +
      '<button type="button" class="action-btn" data-action="export-pdf" title="Aranabilir PDF dışa aktar">Aranabilir PDF</button>' +
      '</div>' +
      '<label class="reader-textlabel" for="reader-text">Metin katmanı</label>' +
      '<textarea id="reader-text" class="reader-text" rows="7" spellcheck="false" autocapitalize="sentences" ' +
      'placeholder="Bu sayfada henüz metin katmanı yok. Sayfanın metnini buraya yazabilir veya yapıştırabilirsiniz.">' +
      escapeHtml(ocr.text || '') +
      '</textarea>' +
      `<p class="reader-note" id="reader-status">${escapeHtml(ocrNote(page, ocr))}</p>` +
      '</article>';

    const textarea = els.body.querySelector('#reader-text');
    if (textarea) {
      textarea.addEventListener('input', scheduleSave);
      textarea.addEventListener('blur', () => {
        queueSaveText();
      });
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
