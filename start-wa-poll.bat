@echo off
chcp 65001 >nul
setlocal EnableExtensions EnableDelayedExpansion

title WA Poll to Excel - Auto Setup & Launcher
cd /d "%~dp0"

set "PORT=3000"
if not "%WA_PORT%"=="" set "PORT=%WA_PORT%"
set "RUNTIME_DIR=%~dp0.runtime"
set "PORTABLE_NODE_DIR=%RUNTIME_DIR%\node"
set "NODE_EXE="
set "NPM_CMD="

echo =========================================================
echo   WA Poll to Excel - Auto Setup ^& Launcher (Windows)
echo =========================================================
echo.

REM ---------------------------------------------------------
REM 1. Cek Node.js (>= v22 dibutuhkan untuk node:sqlite)
REM ---------------------------------------------------------
if exist "%PORTABLE_NODE_DIR%\node.exe" (
    set "PATH=%PORTABLE_NODE_DIR%;%PATH%"
    set "NODE_EXE=%PORTABLE_NODE_DIR%\node.exe"
    set "NPM_CMD=%PORTABLE_NODE_DIR%\npm.cmd"
    echo [1/4] Menggunakan Node.js portable lokal...
    goto :check_node_ver
)

where node >nul 2>&1
if not errorlevel 1 (
    for /f "delims=" %%i in ('where node') do (
        if not defined NODE_EXE set "NODE_EXE=%%i"
    )
    for /f "delims=" %%i in ('where npm.cmd 2^>nul') do (
        if not defined NPM_CMD set "NPM_CMD=%%i"
    )
    if not defined NPM_CMD set "NPM_CMD=npm"
)

:check_node_ver
set "NODE_OK=0"
set "NODE_FULL="
set "NODE_MAJOR=0"

if not defined NODE_EXE (
    echo [1/4] Node.js belum terpasang di PC ini.
    goto :download_node
)

for /f "delims=" %%f in ('"!NODE_EXE!" -v 2^>nul') do set "NODE_FULL=%%f"
if not defined NODE_FULL goto :download_node

for /f "tokens=1 delims=." %%v in ("!NODE_FULL!") do (
    set "RAW_MAJOR=%%v"
    set "NODE_MAJOR=!RAW_MAJOR:v=!"
)

if !NODE_MAJOR! GEQ 22 (
    set "NODE_OK=1"
    echo [1/4] Node.js terdeteksi: !NODE_FULL! ^(OK^)
    goto :check_deps
)

echo [1/4] Node.js terdeteksi ^(!NODE_FULL!^), tetapi aplikasi butuh minimal Node.js v22.

:download_node
echo [1/4] Mengunduh Node.js v22 LTS portable otomatis ^(tanpa perlu Admin^)...
if not exist "%RUNTIME_DIR%" mkdir "%RUNTIME_DIR%"

set "ARCH=x64"
if /i "%PROCESSOR_ARCHITECTURE%"=="ARM64" set "ARCH=arm64"
if /i "%PROCESSOR_ARCHITECTURE%"=="x86" if not defined PROCESSOR_ARCHITEW6432 set "ARCH=x86"

powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; $arch=$env:ARCH; $baseUrl='https://nodejs.org/dist/latest-v22.x/'; Write-Host ('      Mencari versi terbaru Node.js v22 LTS (' + $arch + ')...'); $zipName=$null; try { $sums=(Invoke-WebRequest -UseBasicParsing -Uri ($baseUrl + 'SHASUMS256.txt')).Content; $m=[regex]::Match($sums, ('node-v22\.\d+\.\d+-win-' + $arch + '\.zip')); if ($m.Success) { $zipName=$m.Value } } catch {}; if (-not $zipName) { $baseUrl='https://nodejs.org/dist/v22.14.0/'; $zipName='node-v22.14.0-win-' + $arch + '.zip' }; $zipUrl=$baseUrl + $zipName; $zipPath=Join-Path $env:RUNTIME_DIR 'node.zip'; $extractTmp=Join-Path $env:RUNTIME_DIR 'node_extract'; $targetDir=$env:PORTABLE_NODE_DIR; Write-Host ('      Mengunduh ' + $zipUrl + ' ...'); Invoke-WebRequest -UseBasicParsing -Uri $zipUrl -OutFile $zipPath; Write-Host '      Mengekstrak Node.js...'; if (Test-Path $extractTmp) { Remove-Item -Recurse -Force $extractTmp }; if (Test-Path $targetDir) { Remove-Item -Recurse -Force $targetDir }; Expand-Archive -Path $zipPath -DestinationPath $extractTmp -Force; $inner=Get-ChildItem -Directory $extractTmp | Select-Object -First 1; Move-Item -Path $inner.FullName -Destination $targetDir; Remove-Item -Recurse -Force $extractTmp; Remove-Item -Force $zipPath; Write-Host '      Node.js v22 LTS portable siap digunakan!'"

if errorlevel 1 (
    echo.
    echo [ERROR] Gagal mengunduh Node.js v22 LTS.
    echo         Pastikan koneksi internet aktif, lalu jalankan ulang file .bat ini.
    echo         Atau instal manual dari: https://nodejs.org/
    echo.
    pause
    exit /b 1
)

set "PATH=%PORTABLE_NODE_DIR%;%PATH%"
set "NODE_EXE=%PORTABLE_NODE_DIR%\node.exe"
set "NPM_CMD=%PORTABLE_NODE_DIR%\npm.cmd"
for /f "delims=" %%f in ('"!NODE_EXE!" -v') do echo [1/4] Node.js terpasang: %%f

REM ---------------------------------------------------------
REM 2. Cek & Install Dependensi (npm install)
REM ---------------------------------------------------------
:check_deps
set "NEED_INSTALL=0"
if not exist "%~dp0node_modules\@whiskeysockets\baileys" set "NEED_INSTALL=1"
if not exist "%~dp0node_modules\express" set "NEED_INSTALL=1"
if not exist "%~dp0node_modules\exceljs" set "NEED_INSTALL=1"
if not exist "%RUNTIME_DIR%\deps-win.ok" set "NEED_INSTALL=1"

if "!NEED_INSTALL!"=="0" (
    echo [2/4] Dependensi aplikasi sudah lengkap ^(OK^).
    goto :check_port
)

echo.
echo [2/4] Memasang dependensi aplikasi ^(npm install^)...
echo       Proses ini mungkin memakan waktu 1-2 menit saat pertama kali.
if not exist "%RUNTIME_DIR%" mkdir "%RUNTIME_DIR%"
call "!NPM_CMD!" install --no-audit --no-fund
if errorlevel 1 (
    echo.
    echo [ERROR] Gagal memasang dependensi npm.
    echo         Periksa koneksi internet Anda lalu coba jalankan lagi.
    echo.
    pause
    exit /b 1
)
echo ok > "%RUNTIME_DIR%\deps-win.ok"
echo [2/4] Semua dependensi berhasil dipasang.

REM ---------------------------------------------------------
REM 3. Cek apakah aplikasi sudah berjalan di port target
REM ---------------------------------------------------------
:check_port
echo [3/4] Memeriksa port %PORT%...
powershell -NoProfile -ExecutionPolicy Bypass -Command "try { $r = Invoke-WebRequest -UseBasicParsing -Uri ('http://127.0.0.1:' + $env:PORT + '/api/status') -TimeoutSec 2; if ($r.StatusCode -eq 200) { exit 42 } } catch { exit 0 }"
if !errorlevel!==42 (
    echo [INFO] Aplikasi WA Poll to Excel sudah berjalan di http://localhost:%PORT%
    echo        Membuka browser...
    start "" "http://localhost:%PORT%"
    timeout /t 3 /nobreak >nul
    exit /b 0
)

REM ---------------------------------------------------------
REM 4. Jalankan Server & Buka Browser Otomatis
REM ---------------------------------------------------------
echo [4/4] Menjalankan server WA Poll to Excel di http://localhost:%PORT% ...
echo       Browser akan otomatis terbuka setelah server siap.
echo       Tekan Ctrl+C atau tutup jendela ini untuk menghentikan server.
echo.

start "" /b powershell -NoProfile -ExecutionPolicy Bypass -Command "for ($i=0; $i -lt 45; $i++) { Start-Sleep -Milliseconds 600; try { $r = Invoke-WebRequest -UseBasicParsing -Uri ('http://127.0.0.1:' + $env:PORT + '/api/status') -TimeoutSec 2; if ($r.StatusCode -eq 200) { Start-Process ('http://localhost:' + $env:PORT); break } } catch {} }"

"!NODE_EXE!" --no-warnings src\server.js

set "EXIT_CODE=!errorlevel!"
if not "!EXIT_CODE!"=="0" (
    echo.
    echo [ERROR] Server berhenti dengan kode error !EXIT_CODE!.
    pause
)
exit /b !EXIT_CODE!
