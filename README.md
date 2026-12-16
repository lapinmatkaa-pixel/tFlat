# tFlat

vFlat'tan ilham alan ama tamamen özgün, karanlık temalı, mobil öncelikli ve sıfır bağımlılıklı kitap/belge tarama uygulaması (PWA).

- Tek ekran: açılışta yalnızca tam ekran **Akıllı Vizör**.
- Üstte 3 öğe: **Kütüphane sayacı**, **Kitap / Belge mod anahtarı**, **Flaş**.
- Altta tek öğe: **akıllı deklanşör** (kalite halkası + otomatik çekim).
- Kütüphane / Okuyucu Stüdyosu aynı ekranın üzerine açılan bir katmandır; sekme çubuğu yoktur.
- Tüm veriler yalnızca cihazda (IndexedDB) saklanır. Ağ isteği yapılmaz; sunucu, hesap veya telemetri yoktur.

## Özellikler

| Alan | Davranış |
| --- | --- |
| Kamera | Arka kamera, 4K'ya kadar ideal çözünürlük, cihaz destekliyorsa flaş |
| Kalite koruması | Bulanıklık (Laplacian varyansı), karanlık (ortalama parlaklık), sayfa yok / sayfa tüm kareyi kaplıyor |
| Otomatik çekim | Sayfa kenarı kararlı ve kalite yeterliyken kendiliğinden çekim; aynı sayfanın üst üste çekilmesini engelleyen imza denetimi |
| Düzeltme | Perspektif (homografi), kitap modunda eğri sayfa düzleştirme (şerit eşleme + ikinci derece eğri), belge modunda ince eğiklik (skew) düzeltme |
| Görüntü geliştirme | Zemin haritasıyla gölge temizleme, beyaz dengesi, kontrast germe, unsharp mask ile keskinleştirme |
| OCR katmanı | Takılabilir motor, sayfa numarası algılama ("Sayfa 12", "s. 7", Arapça-Hint rakamları dâhil), otomatik sıralama, kelime kutulu arama dizini |
| Kitaba derleme | Kütüphanede **Derle** ile kitaplar arası sayfa seçip yeni bir kitapta toplama (metin katmanı ve sayfa numaraları korunur) |
| Depolama | IndexedDB: kitaplar, sayfalar (JPEG görüntü + küçük resim), OCR metin katmanı |
| Okuyucu | Görüntü, düzenlenebilir metin katmanı, Kopyala / Çeviri / TTS / Aranabilir PDF |
| Dışa aktarma | Aranabilir PDF (görünmez OCR metin katmanı ile), EPUB 3 (görüntü sayfaları + gizli OCR metni) |
| PWA | Manifest, service worker ile çevrimdışı uygulama kabuğu, kurulabilir |

## Kurulum ve Çalıştırma

Bağımlılık yoktur, derleme adımı yoktur. Herhangi bir statik dosya sunucusu yeterlidir.

```bash
# Sıfır bağımlılıklı yerel sunucu (Node 18+)
npm run dev            # http://localhost:3000

# Alternatif
python3 -m http.server 3000
```

- **Kamera erişimi** yalnızca güvenli bağlamda çalışır: `https://` veya `http://localhost`.
- Telefonda denemek için projeyi HTTPS üzerinden sunun (ör. bir tünel ya da statik barındırma).
- Tarayıcıda "Ana ekrana ekle" ile PWA olarak kurulabilir; uygulama kabuğu ilk açılıştan sonra çevrimdışı açılır.
- Service worker önbelleğini yenilemek için `sw.js` içindeki `VERSION` değerini artırın.

## Dosya Yapısı

```
.
├── index.html                 # Tek ekran: vizör + stüdyo katmanı
├── manifest.webmanifest       # PWA manifesti
├── sw.js                      # Uygulama kabuğu service worker'ı
├── styles/app.css             # Karanlık tema, mobil öncelikli stiller
├── icons/                     # SVG + 192/512 PNG uygulama ikonları
├── scripts/serve.mjs          # Sıfır bağımlılıklı yerel önizleme sunucusu
├── package.json               # Yalnızca geliştirme betikleri (bağımlılık yok)
└── src/
    ├── app.js                 # Vizör, çekim hattı ve stüdyo bağlantısı
    ├── core/
    │   ├── camera-guard.js    # Kamera akışı, kalite filtresi, otomatik çekim
    │   ├── dewarp-engine.js   # Perspektif, eğri sayfa düzleştirme, gölge temizleme
    │   ├── ocr-indexer.js     # Sayfa numarası, otomatik sıralama, arama, metin katmanı
    │   └── vault-store.js     # IndexedDB kasası + PDF/EPUB dışa aktarma
    └── ui/
        └── studio.js          # Kütüphane / Okuyucu Stüdyosu arayüzü
```

## Modüler Çekirdek (`src/core/`)

Çekirdek modüller DOM'a (tarayıcı arayüzüne) bağımlı değildir; kamera, IndexedDB ve Blob gibi platform API'leri yalnızca ilgili sınıf/yöntem çağrıldığında kullanılır. Saf hesaplamalar doğrudan Node ile de test edilebilir.

### `camera-guard.js`

- `CameraGuard` sınıfı: `start()`, `stop()`, `setMode(mode)`, `setTorch(on)`, `setBusy(bool)`, `markCaptured()`, `captureFrame()`.
- `analyzeImageData(imageData)`: parlaklık, keskinlik, sayfa köşeleri ve 16×16 parlaklık imzası döndürür.
- `detectPaperQuad(gray, w, h)`: Otsu eşiği + parlak bölge maskesi + köşegen uç noktalarıyla normalize dörtgen.
- Eşikler `MODE_CONFIG` içindedir (`book` / `document`): minimum parlaklık, bulanıklık eşiği, kararlı kare sayısı, köşe oynama sınırı, bekleme süresi.
- Otomatik çekim koşulu: kalite uygun + dörtgen kararlı + bekleme süresi doldu + önceki çekilen sayfayla imza farkı eşiğin üzerinde (`samePageThreshold`). Böylece hareketsiz tutulan aynı sayfa tekrar tekrar çekilmez.
- Analiz 128 px genişliğinde, saniyede yaklaşık 7 karede bir yapılır; çekim anında en fazla 2048 px kenarlı tam kare alınır.

### `dewarp-engine.js`

- `detectQuad(imageData)`: küçük gri kopyada parlak sayfa dörtgenini tahmin eder (normalize köşeler).
- `orderCorners(points)`: köşeleri sol üst → sağ üst → sağ alt → sol alt sırasına koyar.
- `computeHomography(from, to)`: 4 nokta çiftinden 3×3 homografi çözer (Gauss-Jordan).
- `perspectiveCorrect(imageData, corners)`: hedef dikdörtgenden kaynağa ters eşleme + bilineer örnekleme.
- `flattenCurve(imageData)`: sayfayı 20 dikey şeride böler, komşu şerit profillerini korelasyona sokup alt piksel inceliğinde kaymaları biriktirir (satır aralığına kilitlenmez), ağırlıklı ikinci derece eğri oturtur, aykırı şeritleri eler ve kolonları geri kaydırır. Kitap modunda otomatik uygulanır.
- `deskew(imageData)`: belge modunda ±4° ince eğikliği metin satırı izdüşüm keskinliğiyle bulur ve bilineer örneklemeyle döndürür. `{ imageData, applied, angle }` döner.
- `removeShadows(imageData, { target, backgroundPercentile, sharpen, balance })`: hücre bazlı üst yüzdelik zemin haritası (kutu bulanıklığı) ile piksel kazancı, parlak piksellerden beyaz dengesi, histogram germe ve unsharp mask keskinleştirme.
- `process(imageData, { corners, mode, shadow, flatten })`: tam hat; `{ imageData, width, height, meta }` döndürür (`meta`: `perspective`, `flattened`, `curve`, `deskew`, `shadow`, `edges`). Belge modunda eğiklik düzeltilir ve daha güçlü keskinleştirme kullanılır. Çıktı `new ImageData(data, width, height)` ile kullanılabilir.

### `ocr-indexer.js`

- `parsePageToken("– 12 –")`, `detectPageNumber({ words, text })`: Arap ve Roma rakamlarını, `Sayfa 12` / `s. 7` / `p. 12` etiketlerini, Arapça-Hint/Farsça/tam genişlikli rakamları (`normalizeDigits`) çözer; üst/alt kenar bölgesindeki konum ve ortalanma puanına göre değerlendirir; düz metin için ilk/son satır yedeği vardır.
- `inferMissingNumbers(pages)`: numarasız sayfaları komşu numaralı sayfalardan türetir.
- `autoOrderPages(pages)`: algılanan sayfa numaralarına göre sıralar; numarasız sayfalar yakalama sırasını korur ve komşu numaralı sayfaların arasına orantılı yerleşir.
- `buildSearchIndex(pages)`, `searchIndex(index, query)`, `searchPages(pages, query)`: Türkçe diakritikleri sadeleştiren (İ/I/ı, ğ, ş, ç, ö, ü) ters dizin; tüm sorgu kelimelerini içeren sayfaları puanlar, eşleşen kelime kutularını ve bağlam parçasını döndürür.
- `synthesizeWords(text)`: kelime kutusu olmayan düz metin için yaklaşık kutular üretir (aranabilir PDF katmanı için).
- `createOcrIndexer()`: `available`, `engineName`, `setAdapter()`, `recognizePage({ canvas, width, height, mode })`.

#### OCR Adaptör Sözleşmesi

Uygulama harici OCR kütüphanesi içermez. Motor şu sırayla seçilir:

1. `createOcrIndexer({ adapter })` ile verilen adaptör,
2. `window.tFlatOCR` (fonksiyon ya da `recognize`/`detect` yöntemi olan nesne),
3. Tarayıcının deneysel `TextDetector` (Shape Detection) API'si,
4. Hiçbiri yoksa: sayfa kaydedilir, metin katmanı boş kalır; okuyucuda elle yazılıp düzeltilebilir.

Adaptör, görüntü tuvalini alır ve kelime kutularını **piksel** koordinatıyla döndürür:

```js
// Örnek: kendi yerel OCR motorunuzu bağlama (sayfa açılırken çalışır)
window.tFlatOCR = async ({ canvas, width, height }) => {
  const result = await myLocalOcrEngine(canvas); // ör. kendi barındırdığınız bir motor
  return {
    text: result.text,
    words: result.words.map((w) => ({
      text: w.text, x: w.x, y: w.y, w: w.width, h: w.height, confidence: w.confidence,
    })),
    width,
    height,
  };
};
```

Adaptör `status: 'ok'` döndürdüğünde metin, kelime kutuları ve sayfa numarası kasaya yazılır; sayfa numarası bulunduysa kitap otomatik sıralanır. Okuyucudaki metin alanı her zaman düzenlenebilirdir; elle değiştirilen metin `manual` durumuyla kaydedilir, arama dizinine girer ve PDF/EPUB dışa aktarmasına eklenir.

### `vault-store.js`

IndexedDB veritabanı: `tflat-vault` (sürüm 1).

| Depo | Anahtar | İçerik |
| --- | --- | --- |
| `books` | `id` | `title`, `mode`, `pageCount`, `cover`, `coverPageId`, `createdAt`, `updatedAt`, `language` |
| `pages` | `id` | `bookId`, `order`, `pageNumber`, `width`, `height`, `image` (JPEG Blob), `thumb` (Blob), `mode`, `createdAt` — dizinler: `bookId`, `bookId_order` |
| `ocr` | `pageId` | `bookId`, `text`, `words` (normalize kutular), `status`, `engine`, `updatedAt` — dizin: `bookId` |

`VaultStore` API'si: `VaultStore.open()`, `listBooks()`, `getBook()`, `createBook()`, `updateBook()`, `renameBook()`, `deleteBook()`, `listPages()`, `getPage()`, `listAllPages()`, `addPage()`, `deletePage()`, `compileBook({ title, pageIds, mode? })`, `getOcr()`, `setPageOcr()`, `sortPages()`, `search(query, { bookId })`, `getStats()`, `exportPDF(bookId)`, `exportEPUB(bookId)`, `close()`.

Dışa aktarma (saf JavaScript, sıfır bağımlılık):

- **Aranabilir PDF** (`buildPdfBytes`): her sayfa JPEG görüntü olarak `DCTDecode` ile gömülür. OCR kelimeleri görünmez metin (render mode 3) olarak `Identity-H` Type0 font + `ToUnicode` CMap ile eklenir; böylece PDF okuyucularda metin aranabilir ve seçilebilir (Türkçe karakterler dâhil). Kelime kutusu yoksa düz metinden yaklaşık kutular üretilir.
- **EPUB 3** (`buildEpubBytes` + `buildZip`): sıkıştırmasız (stored) ZIP yazıcı, `mimetype`, `META-INF/container.xml`, `content.opf`, `nav.xhtml`, sayfa başına XHTML + JPEG görüntü. OCR metni erişilebilirlik ve arama için gizli `<p class="ocr">` olarak eklenir.
- Kitaplıkta veya okuyucuda **Aranabilir PDF** / **EPUB** düğmesi dosyayı doğrudan indirir.

## Arayüz Akışı

1. **Akıllı Vizör**: kamera görüntüsü, algılanan sayfa dörtgeni (mint çerçeve), deklanşör halkasında kararlılık ilerlemesi. Üstte yalnızca 3 öğe, altta yalnızca deklanşör ve onun durum ipucu.
2. **Çekim**: deklanşöre dokunma veya otomatik tetikleme → perspektif/eğri/gölge düzeltmesi → OCR (varsa) → sayfa numarası → JPEG olarak kasaya kayıt → otomatik sıralama.
3. **Kitaplar**: çekimler moda göre etkin kitaba eklenir (`Kitap N` / `Belge N`). Stüdyoda bir kitap açıldığında o modun etkin kitabı olur. Kitap adına dokunarak yeniden adlandırılır.
4. **Kitap görünümü**: sayfa ızgarası, `PDF`, `EPUB`, silme; arama bu kitapla sınırlıdır.
   - **Kitaba derle** (kütüphane başlığındaki `Derle`): tüm kitapların sayfaları listelenir; seçilen sayfalar ad verilerek yeni bir kitaba kopyalanır (görüntü, küçük resim, sayfa numarası, metin katmanı), algılanan numaralara göre sıralanır.
5. **Okuyucu**: sayfa görüntüsü, önceki/sonraki, sayfa silme; metin katmanı alanı; **Kopyala**, **Çeviri**, **TTS**, **Aranabilir PDF**.
   - Çeviri, seçili metni Google Çeviri'yi yeni sekmede açar (açık kullanıcı eylemi; çeviri hedefi basit dil sezgisiyle `tr` veya `en` seçilir).
   - TTS tarayıcının `speechSynthesis` API'sini kullanır; dil `tr-TR` / `en-US` sezgisiyle seçilir.
6. **Arama**: kitaplıkta tüm kitaplarda, kitap görünümünde o kitapta aranır; sonuçlar kitap, sayfa ve bağlam parçasıyla listelenir, dokununca okuyucu açılır.

## Gizlilik

- Tarama görüntüleri, küçük resimler ve metin katmanı yalnızca cihazdaki IndexedDB'de tutulur.
- Uygulama hiçbir sunucuya veya analiz servisine istek atmaz; harici font, betik ya da CDN kullanmaz.
- Ağa yalnızca kullanıcı **Çeviri** düğmesine bastığında çıkılır. Dışa aktarma dosyaları tarayıcının indirme mekanizmasıyla cihazda oluşturulur.
- `navigator.storage.persist()` çağrılarak tarayıcının depolamayı temizlememesi istenir.

## Proje Kuralları

- **Sıfır bağımlılık**: `package.json` bağımlılık içermez; harici kütüphane, CDN, font veya çatı eklenmez. Tüm kod standart JavaScript (ES modülleri) ve CSS'tir.
- **Tek ekran kuralı**: vizörde üstte yalnızca 3 öğe (kütüphane sayacı, mod anahtarı, flaş) ve altta tek akıllı deklanşör bulunur. Sekme çubuğu, alt menü, ayar ekranı eklenmez. Yeni özellikler mevcut 3 öğenin veya stüdyo katmanının içine yerleştirilir.
- **Modüler çekirdek**: kamera, düzeltme, OCR ve depolama yalnızca `src/core/` altında yaşar; birbirlerine yalnızca açık dışa aktarımlarla bağlanır. Arayüz kodunu (DOM) çekirdeğe taşımayın; arayüz `src/app.js` ve `src/ui/` altında kalır.
- **Yerellik**: yeni bir özellik veri göndermek zorundaysa bunu açık bir kullanıcı eylemiyle yapar ve README'de belirtir.
- **Karanlık tema**: renkler `styles/app.css` içindeki CSS değişkenlerinden gelir; sabit renk eklemek yerine değişken kullanın.
- **Erişilebilirlik**: düğmelerde `aria-label` / `aria-pressed`, durum mesajlarında `aria-live` korunur; yeni düğmeler en az 44 px dokunma alanına sahip olmalıdır.
- **Commit düzeni**: `main` dalı korunur; işler `src/core/` değişiklikleri için ayrı, arayüz değişiklikleri için ayrı olacak şekilde kısa ve açıklayıcı commit'lerle ilerler. Doğrudan `main` üzerine plansız değişiklik yapılmaz; önceki çalışan davranış korunur.
- **Gereksiz ekleme yok**: istenmeyen düğme, sekme, yapılandırma veya soyutlama eklemeyin.

## Ayar Noktaları ve Bilinen Sınırlar

- Kamera eşikleri `src/core/camera-guard.js` içindeki `MODE_CONFIG` sabitlerinden, aynı-sayfa imza eşiği `samePageThreshold` değerinden ayarlanır. Farklı ışık koşullarında saha ayarı gerekebilir.
- Parlak sayfa / koyu zemin varsayımı: sayfa algılama parlak bölgeyi arar. Sayfa koyu zemin üzerinde ve ışık yeterliyse en iyi sonucu verir; tüm kare sayfa doluysa tüm kare kullanılır.
- Eğri düzleştirme, satır profili korelasyonuna dayalı ikinci derece bir modeldir; aşırı deforme sayfalarda vFlat benzeri öğrenilmiş bir modelin doğruluğunu vermez. Eğri eşiğin altındaysa görüntüye dokunulmaz.
- OCR kalitesi bağlanan motora bağlıdır; dahili motor yoktur. Okuyucudaki metin alanı her sayfada elle doldurulabilir.
- Kitap modu tek sayfayı düzeltir; iki sayfalık açılımı otomatik ikiye bölmez.
- Sayfa numarası algılama üst/alt %20'lik kenar bölgesine ve sezgisel puanlamaya dayanır; başlık/dipnot sayıları yanlış aday olabilir. Sıralama sonucu her zaman okuyucudan kontrol edilebilir; metin düzenlenince numara yeniden çıkarılır.
- PDF metin katmanı görünmezdir ve Helvetica tabanlı, gömülmemiş bir fontla `ToUnicode` eşlemesi kullanır; görüntü her PDF okuyucuda aynı görünür, metin çıkarımı yaygın okuyucularda çalışır.
- Konuşma sentezi (`speechSynthesis`) ve pano API'si tarayıcıya bağlıdır; pano için `execCommand` yedeği vardır.
- Kamera ve service worker için HTTPS (ya da `localhost`) gerekir.
