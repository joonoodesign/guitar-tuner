@echo off
cd /d "%~dp0"
echo ========================================================
echo Guitar Tuner Mobile PWA - GitHub Pages Deploy
echo ========================================================
if not exist ".git" (
  git init
  git branch -M main
)
git remote get-url origin >nul 2>&1
if errorlevel 1 (
  git remote add origin https://github.com/joonoodesign/guitar-tuner.git
)
git add .
git commit -m "Deploy Guitar Tuner Mobile PWA" 2>nul
git push -u origin main
echo.
echo Push complete: https://joonoodesign.github.io/guitar-tuner/
pause
