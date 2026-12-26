@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ========================================================
echo 🚀 휴대폰 기타튜너 PWA (guitar-tuner) GitHub Pages 배포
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
echo ✅ 푸시 완료! GitHub 저장소 Settings - Pages 에서 main / root 활성화 후 접속하세요.
echo 🌐 휴대폰 접속 주소: https://joonoodesign.github.io/guitar-tuner/
pause
