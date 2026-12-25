@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo ==========================================
echo   AuraDesk - Kurulum ve Baslatma
echo ==========================================

where node >nul 2>&1
if errorlevel 1 (
    echo [HATA] Node.js bulunamadi!
    echo Lutfen once https://nodejs.org adresinden Node.js (LTS) kurup tekrar calistir.
    pause
    exit /b 1
)

if not exist "node_modules" (
    echo [1/3] Bagimliliklar indiriliyor...
    call npm install --no-audit --no-fund
)

if not exist "node_modules\electron\dist\electron.exe" (
    echo [2/3] Electron calistirma dosyasi indiriliyor...
    node node_modules\electron\install.js
)

if not exist "native\AuraHelper.exe" (
    echo [3/3] Yerel Windows ses/duvar kagidi motoru derleniyor...
    powershell -ExecutionPolicy Bypass -File native\build.ps1
    if errorlevel 1 (
        echo [HATA] AuraHelper derlenemedi.
        pause
        exit /b 1
    )
)

echo AuraDesk baslatiliyor...
wscript.exe "%~dp0AuraDesk.vbs"
exit /b 0
