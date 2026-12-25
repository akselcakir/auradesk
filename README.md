# AuraDesk

Windows 10/11 masaüstü duvar kağıdına şeffaf olarak yerleşen, gerçek zamanlı sistem sesine tepki veren müzik görselleştirici, senkron şarkı sözleri, saat ve tam ekran gece modu uygulaması.

> Mevcut duvar kağıdına dokunmaz; duvar kağıdı ile masaüstü ikonlarının arasında (`WorkerW` katmanı) şeffaf şekilde çalışır. Uygulama kapatıldığında geride hiçbir iz kalmaz.

---

## Özellikler

- **7 Görselleştirici Stili:** `Ring` (albüm kapaklı halka), `Vinyl` (dönen plak), `Bars`, `Mirror`, `Aurora`, `Waveform`, `Particles`
- **Albüm Kapağından Otomatik Renk Uyumu (Mood Sync):** Çalan şarkının albüm kapağından renk paleti çıkarıp tüm arayüzü yumuşakça uyarlar (+ 6 hazır tema ve özel renk seçici)
- **Hesap Girişsiz Çalan Şarkı (Windows SMTC):** Spotify, YouTube Music, Apple Music, tarayıcılar ve VLC'den şarkı adı, sanatçı, kapak ve zaman bilgisini otomatik okur
- **Senkron Şarkı Sözleri:** Zaman damgalı `.lrc` sözlerini [LRCLIB](https://lrclib.net/) üzerinden çekip çevrimdışı önbelleğe alır (`Kinetik`, `Yığın`, `Karaoke` stilleri)
- **Masaüstü Saati:** `Minimal`, `Dijital`, `Yığılmış`, `Analog` stilleri
- **Sakin Mod (Ambient Idle):** Müzik durunca seçilen bileşenleri yumuşakça gizleyip yalnızca saati bırakabilir
- **Tam Ekran Gece Modu (`Ctrl + Alt + F`):** Bulanık hareketli albüm ışığı, ortada büyük görselleştirici ve şarkı sözleri
- **Uygulama Filtresi (App Isolation):** Yalnızca çalan medya uygulamasının veya seçtiğin bir uygulamanın (ör. sadece `Spotify`) sesine tepki verme
- **Çift / Çoklu Monitör + Karışık DPI Desteği:** Tek tıkla ekran değiştirme veya tüm ekranlarda birleşik çalışma
- **Akıllı Uyku Modu:** Tam ekran oyun/video veya maksimize pencere varken çizimi otomatik dondurup CPU/GPU tüketimini neredeyse sıfırlar
- **Sürükle & Boyutlandır Modu (`Ctrl + Alt + L`):** Tüm bileşenleri masaüstünde fareyle taşıyıp tekerlekle boyutlandırma

---

## Kurulum (Windows 10 / 11)

**Gereksinimler:** Sadece [Node.js](https://nodejs.org/) (LTS sürümü). Ekstra sanal ses kablosu, sürücü, Rust veya Visual Studio gerekmez — yerel yardımcı modül Windows'un yerleşik `.NET Framework` (`csc.exe`) derleyicisiyle otomatik derlenir.

### Yöntem 1 — Tek Tıkla Başlat (En Kolay)
1. Bu repoyu indir (`Code → Download ZIP` yapıp klasöre çıkar veya `git clone` ile çek).
2. Klasördeki **`Baslat.bat`** dosyasına çift tıkla.
   - İlk çalıştırmada gerekli paketleri indirir, yerel Windows ses/duvar kağıdı motorunu (`AuraHelper.exe`) 1 saniyede derler ve uygulamayı başlatır.
   - Sonraki açılışlarda direkt **`AuraDesk.vbs`** dosyasına çift tıklayarak siyah konsol penceresi olmadan başlatabilirsin.

### Yöntem 2 — Terminal ile
```powershell
git clone https://github.com/akselcakir/auradesk.git
cd auradesk
npm install
node node_modules/electron/install.js
npm run build:native
npm start
```

---

## Kısayollar

| Kısayol | İşlev |
|---|---|
| `Ctrl + Alt + L` | **Masaüstünde Sürükle Modu** (taşı, tekerlekle boyutlandır, `Esc` ile kilitle) |
| `Ctrl + Alt + F` | **Tam Ekran Gece Modu** (`Space` durdur/başlat, `←`/`→` parça değiştir, `V` stil, `Esc` çıkış) |
| `Ctrl + Alt + M` | Masaüstünü anında gizle / göster |

Ayarlar penceresini kapattığında AuraDesk **sistem tepsisinde (sağ alt)** çalışmaya devam eder; simgeye tıklayıp ayarları istediğin zaman tekrar açabilirsin.

---

## Gizlilik & Güvenlik

- **Mikrofon erişimi yok:** Yalnızca hoparlör/kulaklık çıkışını (`WASAPI Loopback`) lokal olarak analiz eder; hiçbir ses kaydı yapmaz, dışarı ses verisi göndermez.
- **Sistem dosyalarına dokunmaz:** Ayarlar yalnızca kullanıcı klasöründe `%APPDATA%\auradesk\settings.json` içinde saklanır.
- **İnternet kullanımı:** Sadece şarkı sözü özelliği açıksa çalan şarkının adını açık LRCLIB servisinden sorgular (Ayarlar'dan tamamen kapatılabilir).

---

## Lisans

MIT
