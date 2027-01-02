# AuraDesk — Proje Rehberi (`GEMINI.md`)

Bu dosya, AuraDesk projesini yeni sohbetlerde hızlı, tutarlı ve güvenli şekilde sürdürebilmek için temel mimari özeti, komutları ve değişmez kuralları içerir.

## 1. Proje Özeti & Teknoloji Yığını

**AuraDesk**, Windows 10/11 masaüstünde mevcut duvar kağıdına dokunmadan duvar kağıdı ile ikonların arasına (`WorkerW` katmanı) şeffaf şekilde yerleşen, gerçek zamanlı sistem sesine tepki veren müzik görselleştirici, saat, senkron şarkı sözleri ve tam ekran gece modu uygulamasıdır.

- **Uygulama Çatısı:** Electron (Node.js + Chromium şeffaf pencere + System Tray + global kısayollar)
- **Arayüz & Çizim:** Vanilla HTML/CSS/JS + HTML5 Canvas 2D (framework/bundler yok, anında düzenlenir)
- **Yerel Windows Motoru (`native/AuraHelper.cs`):** Harici SDK veya NuGet gerektirmeden Windows'un yerleşik `.NET Framework 4.x` derleyicisi (`csc.exe`) ile derlenen tek dosyalık x64 yardımcı (`AuraHelper.exe`)
  - **Ses:** WASAPI Loopback (`IAudioClient` / `IAudioCaptureClient`) + 1024-noktalı FFT (64 logaritmik bant) + uygulama bazlı ses ölçümü (`IAudioSessionManager2` + `IAudioMeterInformation`)
  - **Medya:** Windows SMTC (`Windows.Media.Control` WinRT) — hesap girişi olmadan şarkı adı, sanatçı, albüm kapağı, zaman çizgisi ve medya kontrolü
  - **Pencere:** Win32 `WorkerW` duvar kağıdı bağlantısı + tam ekran/kapalı masaüstü algılama (`SHQueryUserNotificationState` + `GetForegroundWindow`)
- **Şarkı Sözleri:** [LRCLIB](https://lrclib.net/) API (`.lrc` zaman damgalı) + `%APPDATA%\auradesk\lyrics-cache\` yerel çevrimdışı önbellek

## 2. Klasör & Dosya Mimarisi

```text
.
├── src/
│   ├── main.js          # Electron ana süreç: pencere yaşam döngüsü, WorkerW köprüsü, tray, kısayollar, IPC
│   ├── preload.js       # Güvenli contextBridge (window.aura API)
│   ├── settings.js      # %APPDATA%\auradesk\settings.json yükleme/birleştirme/kaydetme + varsayılanlar
│   └── lyrics.js        # LRCLIB sorgusu, LRC zaman ayrıştırıcı ve çevrimdışı önbellek
├── renderer/
│   ├── engine.js        # Paylaşılan 7 görselleştirici (Ring, Vinyl, Bars, Mirror, Aurora, Waveform, Particles), Mood Sync palet motoru, saat & söz yardımcıları
│   ├── overlay.html     # Şeffaf masaüstü katmanı + Ctrl+Alt+L sürükle/boyutlandır (Edit Mode)
│   ├── settings.html    # Sistem tepsisinden açılan canlı önizlemeli ayarlar paneli
│   └── nightmode.html   # Ctrl+Alt+F tam ekran gece modu
├── native/
│   ├── AuraHelper.cs    # WASAPI + FFT + SMTC + WorkerW + Occlusion yerel C# kaynağı
│   └── build.ps1        # Yerleşik csc.exe ile native/AuraHelper.exe derleyici betiği
├── Baslat.bat           # Son kullanıcı için tek tıkla kurulum + derleme + başlatma
├── AuraDesk.vbs         # Konsol penceresi olmadan sessiz başlatıcı
├── .gitignore           # Gizli anahtarlar, derlenen binary'ler, önbellek ve log koruması
└── package.json
```

## 3. Çalıştırma, Derleme & Doğrulama Komutları

> **Önemli (`npm v11+` notu):** Yeni npm sürümleri Electron'un `postinstall` betiğini atlayabilir; `electron.exe` yoksa ikinci komutla indirilir.

```powershell
# Bağımlılıkları kur
npm install
node node_modules/electron/install.js

# Yerel Windows yardımcısını (native/AuraHelper.exe) derle
npm run build:native

# Uygulamayı başlat
npm start

# JS sözdizimi doğrulaması
node --check src/main.js
node --check src/settings.js
node --check src/lyrics.js
node --check src/preload.js
node --check renderer/engine.js
```

## 4. Dokunulmaması Gereken Kurallar & Kritik Mimari Kararlar

### Güvenlik ve Public Repo Hijyeni
- Bu repo GitHub'da **PUBLIC** durumdadır. Hiçbir dosya veya commit'e şifre, API anahtarı, token, webhook URL, kişisel e-posta/telefon veya makineye özgü mutlak klasör yolu ekleme.
- `.gitignore` içindeki koruma kalıplarını (`.env*`, `*.key`, `*.pem`, `*.exe`, `settings.json`, `lyrics-cache/`, `*.db`, `*.log`, `node_modules/`) gevşetme.
- Yerel `.git/hooks/pre-commit` güvenlik kancası ve GitHub `noreply` commit e-postası kuralını koru; `--no-verify` ile atlama.
- Kullanıcı ayarları ve şarkı sözü önbelleği **asla proje klasörüne değil**, yalnızca `%APPDATA%\auradesk\` altına yazılır.
- Mikrofon erişimi açılmaz; ses analizi yalnızca lokal WASAPI Loopback ile yapılır ve dışarı ses verisi gönderilmez.

### Yerel C# & Windows 10/11 Entegrasyon Kuralları
- **C# 5.0 zorunluluğu (`native/AuraHelper.cs`):** Yerleşik `.NET Framework 4.x csc.exe` kullanıldığı için C# 6+ sözdizimi (`$"..."`, `?.`, `out var`, expression-bodied üyeler) **kullanma**. WinRT `IAsyncOperation<T>` çağrıları için `.AsTask()` yerine mevcut `AwaitOp<T>` yardımcısını kullan.
- **`WorkerW` & Karışık DPI:** `AuraHelper.cs` başında `SetProcessDpiAwarenessContext(-4)` (Per-Monitor V2) korunmalıdır. `WS_POPUP` transparan pencerelerde `GetParent()` her zaman `0` döndürdüğü için watchdog kontrolünde mutlaka **`GetAncestor(hwnd, GA_PARENT)`** kullan (aksi halde masaüstü sürekli yanıp söner).
- **Electron Çoklu Monitör Boyutlandırması:** `overlayWin` üzerinde `resizable: true` korunmalıdır (`resizable: false` Windows'ta `WM_GETMINMAXINFO` yüzünden yüksekliği görev çubuğuna göre kırpar). Fiziksel boyutlar her ekranın kendi `scaleFactor` değeriyle hesaplanmalıdır.

### Performans Kuralları
- Canvas çizim döngülerinde (`renderer/engine.js`) çubuk/parçacık başına **`ctx.shadowBlur` kullanma** (transparan pencerede GPU CPU kullanımını katlar); tek geçişli hafif parıltı ve batched path çizimini koru.
- `renderer/overlay.html` içinde **`backdrop-filter: blur` ekleme**; dirty-rect canvas temizlemeyi ve DOM dirty-check (`lastNpSig`, `lastClockSec`, `lastLyricSignature`) yapısını koru.
- `native/AuraHelper.cs` içinde `PidNameCache` önbelleğini koru; ses oturumu döngüsünde her karede `Process.GetProcessById` çağırma.

## 5. Mevcut Durum & Yol Haritası

- **Tamamlananlar (`origin/main`):**
  - 7 görselleştirici, albüm kapağından Mood Sync, SMTC, LRCLIB çevrimdışı önbellekli senkron şarkı sözleri, 4 saat stili, Sakin Mod, Tam Ekran Gece Modu, uygulama ses filtresi, çoklu monitör + karışık DPI desteği, sürükle/boyutlandır modu (`Ctrl+Alt+L`) ve ~7× CPU optimizasyonu.
- **Sıradaki İyileştirme Fikirleri (Yol Haritası):**
  - PC uyku/uyanma (`powerMonitor`) veya Explorer/duvar kağıdı yenilemesi sonrası kaybolan `overlayWin` penceresini otomatik yeniden oluşturma iyileştirmesinin public `main` dalına temiz bir commit ile alınması
  - Windows 11 24H2+ `WorkerW` katman hiyerarşisi doğrulaması ve fallback desteği
  - İsteğe bağlı yeni görselleştirici stilleri ve `electron-builder` ile taşınabilir kurulum paketi üretimi
  - Render pencerelerine sıkı `Content-Security-Policy` meta başlıkları eklenmesi
