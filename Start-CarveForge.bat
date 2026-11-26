@echo off
setlocal
cd /d "%~dp0"

echo ==================================================
echo   CarveForge Studio - Local Launcher
echo ==================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js 20+ was not found on PATH.
  echo Install it from https://nodejs.org/ and run this script again.
  pause
  exit /b 1
)

where cargo >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Rust / Cargo was not found on PATH.
  echo Install it from https://rustup.rs/ and run this script again.
  pause
  exit /b 1
)

if not exist "apps\ui\node_modules" (
  echo [1/4] Installing UI dependencies (first run only)...
  pushd "apps\ui"
  call npm install
  if errorlevel 1 (
    popd
    echo [ERROR] npm install failed.
    pause
    exit /b 1
  )
  popd
)

echo [2/4] Starting Software CNC emulator (tcp://127.0.0.1:7411)...
start "CarveForge Software CNC (:7411)" cmd /k "cd /d ""%~dp0"" && cargo run --release -p cnc-virtual-machine"

echo [3/4] Starting CarveForge safety-checked daemon (http://127.0.0.1:7410)...
start "CarveForge Daemon (:7410)" cmd /k "cd /d ""%~dp0"" && cargo run --release -p cnc-daemon"

echo [4/4] Starting CarveForge Studio UI (http://localhost:5173)...
start "CarveForge Studio UI (:5173)" cmd /k "cd /d ""%~dp0apps\ui"" && npm run dev"

echo.
echo Opening http://localhost:5173/ in your browser in 4 seconds...
echo (First-time Rust compile may take ~30-60 seconds before the daemon shows Online.)
timeout /t 4 /nobreak >nul
start "" "http://localhost:5173/"
echo.
echo Close the three CarveForge terminal windows when you are finished.
endlocal
