# tFlat

vFlat'tan ilham alan ama tamamen özgün, karanlık temalı, mobil öncelikli ve sıfır bağımlılıklı kitap/belge tarama uygulaması (PWA).

- Tek ekran: açılışta yalnızca tam ekran **Akıllı Vizör**.
- Üstte 3 öğe: **Kütüphane sayacı**, **Kitap / Belge mod anahtarı**, **Flaş + kamera çevirme** (aynı küçük kümede iki simge düğme).
- Altta tek öğe: **akıllı deklanşör** (kalite halkası + otomatik çekim).
- Kütüphane / Okuyucu Stüdyosu aynı ekranın üzerine açılan bir katmandır; sekme çubuğu yoktur.
- Tüm veriler yalnızca cihazda (IndexedDB) saklanır. Ağ isteği yapılmaz; sunucu, hesap veya telemetri yoktur.

## Özellikler

| Alan | Davranış |
| --- | --- |
| Kamera | Arka kamera varsayılan, 4K'ya kadar ideal çözünürlük; tek dokunuşla ön/arka kamera geçişi; cihaz destekliyorsa flaş; açılışta sürekli odaklama / pozlama / beyaz dengesi; önizlemeye dokunarak o noktaya odaklanma; destekliyorsa karanlık karede kademeli pozlama telafisi |
| Kalite koruması | Bulanıklık (Laplacian varyansı), karanlık (ortalama parlaklık), sayfa yok / sayfa tüm kareyi kaplıyor |
| Otomatik çekim | Sayfa kenarı kararlı ve kalite yeterliyken kendiliğinden çekim; aynı sayfanın üst üste çekilmesini engelleyen imza denetimi |
| Çift sayfa ayırma | Kitap modunda iki sayfalık açılım algılanırsa cilt oluğu ortadan bölünür; iki yarı ayrı ayrı düzeltilip iki sayfa olarak kaydedilir |
| Düzeltme | Perspektif (homografi), kitap modunda eğri sayfa düzleştirme (şerit eşleme + ikinci derece eğri), belge modunda ince eğiklik (skew) düzeltme |
| Görüntü geliştirme | Zemin haritasıyla gölge temizleme, beyaz dengesi, kontrast germe, unsharp mask ile keskinleştirme |
| OCR katmanı | Takılabilir motor, sayfa numarası algılama ("Sayfa 12", "s. 7", Arapça-Hint rakamları dâhil), otomatik sıralama, kelime kutulu arama dizini |
| Kitaba derleme | Kütüphanede **Derle** ile kitaplar arası sayfa seçip yeni bir kitapta toplama (metin katmanı ve sayfa numaraları korunur) |
| Kütüphane toplu düzenleme | Kitaplar listesinde **Seç** ile çoklu seçim: Tümünü seç / kaldır, seçilenleri **Kitap yap** veya **Belge yap**, seçilenleri topluca sil |
| Yedekleme | Kütüphanede **Yedek** ile tüm kitaplar, sayfalar, görüntüler ve metin katmanı tek ZIP dosyasına indirilir; aynı ZIP **Yedek Dosyası Seç** ile geri yüklenir. Aynı kimlikte var olan kitaplar atlanır |
| Görsellerden PDF | Kütüphanede **PDF** ile taranan sayfaları veya galeriden seçilen JPG/PNG görsellerini tek dokunuşla PDF'e dönüştürme; Düşük / Dengeli / Yüksek sıkıştırma, 90° döndürme, sayfayı ikiye bölme, iki görseli tek sayfada birleştirme |
| İşaretleme | Okuyucuda **İşaretle** ile açılan araçlar: sarı vurgulayıcı, kalıcı siyah bantla karartma, serbest çizim / e-imza; kaydedince görüntünün üzerine kalıcı işlenir |
| Depolama | IndexedDB: kitaplar, sayfalar (JPEG görüntü + küçük resim), OCR metin katmanı |
| Okuyucu | Görüntü, görüntü filtreleri (Orijinal / Parlak / Net / Siyah-beyaz), düzenlenebilir metin katmanı, Kopyala / Çeviri / TTS / Aranabilir PDF / İşaretle |
| Dışa aktarma | Aranabilir PDF (görünmez OCR metin katmanı ile), EPUB 3 (görüntü sayfaları + gizli OCR metni), görsellerden sade PDF |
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
    │   ├── pdf-exporter.js    # Görsellerden PDF (sıkıştırma, döndürme, bölme, birleştirme)
    │   ├── annotator.js       # Vurgulama, karartma, serbest çizim / imza
    │   └── vault-store.js     # IndexedDB kasası + PDF/EPUB dışa aktarma
    └── ui/
        └── studio.js          # Kütüphane / Okuyucu Stüdyosu arayüzü
```

## Modüler Çekirdek (`src/core/`)

Çekirdek modüller DOM'a (tarayıcı arayüzüne) bağımlı değildir; kamera, IndexedDB ve Blob gibi platform API'leri yalnızca ilgili sınıf/yöntem çağrıldığında kullanılır. Saf hesaplamalar doğrudan Node ile de test edilebilir.

### `camera-guard.js`

- `CameraGuard` sınıfı: `start(facing?)`, `stop()`, `listCameras()`, `switchCamera()`, `setMode(mode)`, `setTorch(on)`, `setBusy(bool)`, `markCaptured()`, `captureFrame()`. `facing` özelliği etkin yönü tutar (`environment` arka, `user` ön); `guessFacing(label)` cihaz etiketinden yön tahmin eder.
- Ön/arka geçişi: yeni kamera önce yön (`facingMode: { exact }`) ile istenir; bu telefonlarda en güvenilir yoldur. Masaüstü veya çok kameralı cihazlarda yedek olarak `enumerateDevices` listesinden diğer kamera `deviceId` ile açılır. Yeni kamera açılamazsa eski kamera geri açılır ve vizör boş kalmaz; cihazda tek kamera varsa geçiş düğmesi gizlenir.
- Ön kamera görüntüsü aynalanmaz; böylece önizleme ile çekilen sayfa aynı yönde ve metin okunur olur. Kamera değişince aynı-sayfa imzası sıfırlanır, flaş kapanır.
- `focusAt(x, y)`: önizlemede dokunulan normalize noktayı destekleyen cihazlarda `pointsOfInterest` + tek kare odaklama ile odaklar, kısa süre sonra sürekli odaklamaya döner. `{ ok, metering, mode }` veya `{ ok: false, reason }` döner.
- Açılışta `_applyDefaults` cihazın izin verdiği sürekli odaklama (`focusMode: continuous`), pozlama (`exposureMode: continuous`) ve beyaz dengesini (`whiteBalanceMode: continuous`) açar. `exposureCompensation` destekleniyorsa karanlık karede (ortalama parlaklık eşiğin altında) 1,4 sn arayla pozlama telafisi kademeli açılır, görüntü çok parlaksa 0'a doğru geri çekilir; cihaz reddederse bu yardım kapanır.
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
- `detectGutter(imageData)`: iki sayfalık açılımın ortasındaki cilt oluğunu arar. Orta bölgede (%36–%64 genişlik) sayfa zemininden en az 26 ve zemine göre %16 daha koyu, genişliği %16'yı geçmeyen dar bir dikey vadi arar; vadinin iki yanı da sayfa zeminine yakın olmalıdır. Dönüş: oluğun normalize x konumu ya da açılım değilse `null`.
- `splitSpread(imageData, gutterX)`: görüntüyü oluktan iki sayfaya böler, oluk çevresinden küçük bir gölge payı atar; `[sol, sağ]` `{ data, width, height }` döndürür.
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

`VaultStore` API'si: `VaultStore.open()`, `listBooks()`, `getBook()`, `createBook()`, `updateBook()`, `renameBook()`, `deleteBook()`, `listPages()`, `getPage()`, `listAllPages()`, `addPage()`, `deletePage()`, `updatePageImage(pageId, { image, thumb?, width?, height? })`, `compileBook({ title, pageIds, mode? })`, `getOcr()`, `setPageOcr()`, `sortPages()`, `search(query, { bookId })`, `getStats()`, `exportPDF(bookId)`, `exportEPUB(bookId)`, `exportBackup()`, `importBackup(file | bytes)`, `close()`.

Kütüphane yedeği (saf JavaScript, sıfır bağımlılık):

- `exportBackup()`: tüm kitapları, sayfaları (JPEG görüntü + küçük resim), kapakları ve OCR metin katmanını bir ZIP'e yazar (`manifest.json`, `covers/`, `pages/`, `thumbs/`). ZIP sıkıştırmasız (stored) üretilir; dosya cihazda kalır.
- `importBackup(file | bytes)`: `readZipEntries` ile ZIP'i okur, `manifest.json` içeriğini doğrular, kütüphanede aynı kimlikle var olan kitapları atlar (`skippedBooks`) ve yenileri sayfaları + metin katmanıyla ekler. Sonuç: `{ books, pages, ocr, skippedBooks }`. Bozuk veya farklı ZIP'lerde açıklayıcı hata verir.
- `readZipEntries(bytes)`: sıkıştırmasız ZIP girdilerini okur (`[{ name, data }]`); CRC32 denetimi yapar.
- Yalnızca tFlat'ın kendi yedek biçimi desteklenir; sıkıştırılmış (deflate) ZIP'ler reddedilir.

Dışa aktarma (saf JavaScript, sıfır bağımlılık):

- **Aranabilir PDF** (`buildPdfBytes`): her sayfa JPEG görüntü olarak `DCTDecode` ile gömülür. OCR kelimeleri görünmez metin (render mode 3) olarak `Identity-H` Type0 font + `ToUnicode` CMap ile eklenir; böylece PDF okuyucularda metin aranabilir ve seçilebilir (Türkçe karakterler dâhil). Kelime kutusu yoksa düz metinden yaklaşık kutular üretilir.
- **EPUB 3** (`buildEpubBytes` + `buildZip`): sıkıştırmasız (stored) ZIP yazıcı, `mimetype`, `META-INF/container.xml`, `content.opf`, `nav.xhtml`, sayfa başına XHTML + JPEG görüntü. OCR metni erişilebilirlik ve arama için gizli `<p class="ocr">` olarak eklenir.
- Kitaplıkta veya okuyucuda **Aranabilir PDF** / **EPUB** düğmesi dosyayı doğrudan indirir.

### `pdf-exporter.js`

Görsellerden sade (metin katmansız) PDF üretir; sıfır bağımlılık, tamamen cihazda çalışır. Yalnızca JPEG ve PNG kabul eder; Office belgeleri (Word/Excel/PPT) dönüştürülmez.

- `COMPRESSION_LEVELS`, `resolveCompression(level)`: `low` (Düşük: yüksek kalite, büyük dosya), `balanced` (Dengeli: önerilen), `high` (Yüksek: en küçük dosya). Her seviye JPEG kalitesi ve en büyük kenar sınırını belirler.
- `buildImagePdfBytes(pages, { title })`: saf JavaScript PDF yazıcı. Sayfalar yönüne göre A4 (dikey/yatay) olur; JPEG görüntü `DCTDecode` ile gömülür ve sayfaya oranı korunarak ortalanır.
- `createThumbnail(blob)`: galeri görseli için küçük resim ve gerçek boyutları döndürür.
- `encodeItem(item, compression)`: görseli 90° katlarıyla döndürür, seçilen seviyeye göre küçültüp JPEG'e kodlar.
- `splitImageBlob(blob, { axis, rotation })`: görseli ortadan ikiye böler (varsayılan dikey kesim: sol/sağ yarı).
- `mergeImages(first, second, { direction })`: iki görseli tek sayfada birleştirir (varsayılan yan yana).
- `buildPdfFromItems(items, { title, compression, onProgress })`: tüm listeyi tek PDF'ye dönüştürür; `{ blob, pageCount, bytes }` döner.
- `suggestPdfFilename(title)`, `formatFileSize(bytes)`, `isSupportedImage(file)`: dosya adı, boyut biçimi ve JPG/PNG doğrulaması.

### `annotator.js`

Okuyucuda yalnızca **İşaretle** düğmesine dokununca açılır. Noktalar 0..1 normalize edilir; önizleme ve kayıt aynı çizim işlevini kullanır.

- `ANNOTATION_TOOLS`: `highlight` (sarı, çarpma karışımı, yarı saydam), `redact` (opak siyah, kalıcı bant), `draw` (serbest çizim / imza).
- `startStroke`, `extendStroke`, `strokeLineWidth`, `applyStrokes`: çizgi verisi ve tuval çizimi (saf işlevler).
- `createAnnotator({ canvas, blob, tool, onChange })`: pointer (dokunma/fare) olaylarını bağlar; `setTool`, `undo`, `clear`, `hasStrokes`.
- `render()`: sayfayı işaretlerle birlikte JPEG'e düzleştirir (`{ image, thumb, width, height, strokeCount }`). Karartma ve diğer işaretler görüntünün içine işlendiği için geri alınamaz biçimde kalıcıdır; kayıt `VaultStore.updatePageImage` ile yapılır.

## Arayüz Akışı

1. **Akıllı Vizör**: kamera görüntüsü, algılanan sayfa dörtgeni (mint çerçeve), deklanşör halkasında kararlılık ilerlemesi. Üstte yalnızca 3 öğe (sayaç, mod, sağda flaş + kamera çevirme simgeleri), altta yalnızca deklanşör ve onun durum ipucu. Kamera çevirme düğmesi ön/arka kamerayı değiştirir ve kısa süre “Ön kamera” / “Arka kamera” yazar.
2. **Çekim**: deklanşöre dokunma veya otomatik tetikleme → perspektif/eğri/gölge düzeltmesi → OCR (varsa) → sayfa numarası → JPEG olarak kasaya kayıt → otomatik sıralama.
3. **Kitaplar**: çekimler moda göre etkin kitaba eklenir (`Kitap N` / `Belge N`). Stüdyoda bir kitap açıldığında o modun etkin kitabı olur. Kitap adına dokunarak yeniden adlandırılır. Kitap modunda iki sayfalık açılım otomatik ayrılır ve iki sayfa kaydedilir (ipucu: “Çift sayfa ayrıldı — 2 sayfa kaydedildi ✓”).
   - **Toplu düzenleme**: kitaplar listesinin üstündeki `Seç` ile toplu seçim açılır. Kartlara dokunarak seçim yapılır; `Tümünü seç / Seçimi kaldır`, `Kitap yap`, `Belge yap`, `Sil (n)` ve `Bitti` düğmeleri kullanılır.
   - **Yedekleme**: kütüphane başlığındaki `Yedek` görünümünde `Yedeği İndir (ZIP)` dosyayı indirir, `Yedek Dosyası Seç` ZIP'ten geri yükler. Kütüphane boşken de `Yedek` düğmesi görünür.
4. **Kitap görünümü**: sayfa ızgarası, `PDF`, `EPUB`, silme; arama bu kitapla sınırlıdır.
   - **Kitaba derle** (kütüphane başlığındaki `Derle`): tüm kitapların sayfaları listelenir; seçilen sayfalar ad verilerek yeni bir kitaba kopyalanır (görüntü, küçük resim, sayfa numarası, metin katmanı), algılanan numaralara göre sıralanır.
   - **Görsellerden PDF** (kütüphane başlığındaki `PDF`): galeriden JPG/PNG seçilir veya taranan sayfalar eklenir; her görselin altında `↻ 90°`, `Böl` (ortadan ikiye), `Birleştir` (sonrakiyle yan yana) ve `✕` vardır. Sıkıştırma `Düşük / Dengeli / Yüksek` olarak seçilir; sağ üstteki `PDF` düğmesi dosyayı indirir.
5. **Okuyucu**: sayfa görüntüsü, görüntü filtreleri, önceki/sonraki, sayfa silme; metin katmanı alanı; **Kopyala**, **Çeviri**, **TTS**, **Aranabilir PDF**, **İşaretle**.
   - **Görüntü filtreleri**: görüntünün üstündeki `Orijinal`, `Parlak`, `Net`, `Siyah-beyaz` düğmeleri yalnızca okuma görünümünü değiştirir; kayıtlı görüntüye, PDF/EPUB dışa aktarmasına yazılmaz.
   - **İşaretle**: yalnızca dokununca açılan araç çubuğu: **Vurgula** (sarı), **Karart** (kalıcı siyah bant), **Çiz / İmza** (serbest çizim), **Geri** (son çizgi), **Vazgeç**, **Kaydet**. Kaydet, işaretleri sayfa görüntüsünün içine işler ve küçük resmi günceller; metin katmanı korunur.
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
- **Tek ekran kuralı**: vizörde üstte yalnızca 3 öğe (kütüphane sayacı, mod anahtarı, flaş + kamera çevirme kümesi) ve altta tek akıllı deklanşör bulunur. Sekme çubuğu, alt menü, ayar ekranı eklenmez. Yeni özellikler mevcut 3 öğenin veya stüdyo katmanının içine yerleştirilir.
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
- Çift sayfa ayırma yalnızca kitap modunda ve çekim sırasında çalışır. Oluğun orta bölgede (%36–%64), dar ve iki yanı sayfa olan koyu bir vadi olması gerekir; eğri/koyu ya da oluk içermeyen açılımlar tek sayfa olarak kalır. Belge modunda bölme yapılmaz. Kitap modunda tek sayfa çekiliyorsa ve ortasında koyu dikey bant varsa yanlış bölme olabilir; bu durumda Belge modu kullanılabilir.
- Dokunarak odaklama ve pozlama telafisi cihazın `getCapabilities` desteğine bağlıdır (genellikle Android Chrome); desteklemeyen cihazlarda “Bu cihazda dokunarak odaklama yok” mesajı çıkar ve sürekli otomatik odaklama/pozlama kullanılır. Önizlemede herhangi bir boş alana dokunmak odak noktasını taşır; üst çubuk, deklanşör ve düğmeler odaklamayı tetiklemez.
- ZIP yedekleri sıkıştırılmaz (boyut görüntü toplamına yakındır); yalnızca tFlat yedeği geri yüklenebilir, aynı kimlikle var olan kitaplar atlanır. Çok büyük kütüphanelerde ZIP bellekte oluşturulur.
- Sayfa numarası algılama üst/alt %20'lik kenar bölgesine ve sezgisel puanlamaya dayanır; başlık/dipnot sayıları yanlış aday olabilir. Sıralama sonucu her zaman okuyucudan kontrol edilebilir; metin düzenlenince numara yeniden çıkarılır.
- PDF metin katmanı görünmezdir ve Helvetica tabanlı, gömülmemiş bir fontla `ToUnicode` eşlemesi kullanılır; görüntü her PDF okuyucuda aynı görünür, metin çıkarımı yaygın okuyucularda çalışır.
- Görsellerden PDF yalnızca JPG/PNG kabul eder; sayfalar A4 ölçüsüne ortalanır ve JPEG olarak gömülür. Office dönüştürücü ve bulut senkronizasyonu bilinçli olarak yoktur.
- İşaretleme kaydedilince görüntünün içine işlenir ve geri alınamaz; kaydetmeden önce **Geri** veya **Vazgeç** kullanılabilir. Karartma sonrası siyah bandın altındaki piksel yeni görüntüde yer almaz.
- Konuşma sentezi (`speechSynthesis`) ve pano API'si tarayıcıya bağlıdır; pano için `execCommand` yedeği vardır.
- Kamera ve service worker için HTTPS (ya da `localhost`) gerekir.
- Ön/arka kamera geçişi cihazın sunduğu kameralara bağlıdır. Tek kameralı cihazlarda geçiş düğmesi gizlenir. Ön kamerada flaş genellikle yoktur; flaş düğmesi bu durumda “Bu cihazda flaş yok” mesajı verir. Ön kamera görüntüsü bilinçli olarak aynalanmaz; aynalı önizleme isteyen selfie kullanımı bu uygulamanın amacı dışındadır.
