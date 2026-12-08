@echo off
cd /d "%~dp0"
echo Updating yt-dlp (keeps TikTok/Instagram downloads working)...
python -m pip install --quiet --upgrade yt-dlp
python helper.py
pause
