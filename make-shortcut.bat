@echo off
rem Puts a "Charts" shortcut on your desktop that starts the chart server if needed
rem and then opens the charts. Use it instead of the shortcut the browser made.
wscript "%~dp0open-charts.vbs" /shortcut
