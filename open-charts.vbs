' One-click launcher for Windows. Double-click it, or run it from a shortcut.
' It starts the chart server if it isn't already running (in a minimized window
' named "Charts server"), waits until the server answers, then opens the charts:
' the installed Chrome/Edge app if you installed one, otherwise an app window.
'
' make-shortcut.bat runs it with /shortcut, which puts a "Charts" shortcut on
' your desktop that points here.

Option Explicit
Dim sh, fso, dir, port, url, lnk, browser, i
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = dir

port = ReadPort()
url = "http://localhost:" & port

If WScript.Arguments.Count > 0 Then
  If LCase(WScript.Arguments(0)) = "/shortcut" Then MakeShortcut : WScript.Quit
End If

If Not ServerUp() Then
  ' The Windows download includes Node.js in the "node" folder; otherwise use the installed one.
  Dim node : node = "node"
  If fso.FileExists(dir & "\node\node.exe") Then
    node = """" & dir & "\node\node.exe"""
  ElseIf sh.Run("cmd /c where node", 0, True) <> 0 Then
    MsgBox "Node.js is not installed. Get the LTS version from https://nodejs.org and try again, or download the Windows version of the app that includes it.", 16, "Charts"
    WScript.Quit 1
  End If
  ' 7 = minimized, not focused. Close that window to stop the server.
  sh.Run "cmd /c title Charts server & " & node & " server.js", 7, False
  For i = 1 To 60
    WScript.Sleep 250
    If ServerUp() Then Exit For
  Next
  If Not ServerUp() Then
    MsgBox "The chart server didn't start. Run start-windows.bat to see the error.", 48, "Charts"
    WScript.Quit 1
  End If
End If

lnk = InstalledApp()
If lnk <> "" Then
  sh.Run """" & lnk & """", 1, False
Else
  browser = FindBrowser()
  If browser <> "" Then
    sh.Run """" & browser & """ --app=" & url, 1, False
  Else
    sh.Run url, 1, False
  End If
End If

Function ServerUp()
  Dim http
  ServerUp = False
  On Error Resume Next
  Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  http.setTimeouts 1000, 1000, 1000, 1000
  http.Open "GET", "http://127.0.0.1:" & port & "/", False
  http.Send
  If Err.Number = 0 Then ServerUp = True
  Err.Clear
  On Error GoTo 0
End Function

' Same port as server.js: config.json "port", else 8787.
Function ReadPort()
  Dim f, text, re, m
  ReadPort = "8787"
  If Not fso.FileExists(dir & "\config.json") Then Exit Function
  Set f = fso.OpenTextFile(dir & "\config.json", 1)
  text = f.ReadAll : f.Close
  Set re = New RegExp
  re.Pattern = """port""\s*:\s*(\d+)"
  Set m = re.Execute(text)
  If m.Count > 0 Then ReadPort = m(0).SubMatches(0)
End Function

' The Start-menu shortcut Chrome or Edge made when you installed the charts as an app.
Function InstalledApp()
  Dim p, cands, c
  p = sh.ExpandEnvironmentStrings("%APPDATA%") & "\Microsoft\Windows\Start Menu\Programs\"
  cands = Array(p & "Chrome Apps\Charts.lnk", p & "Charts.lnk")
  InstalledApp = ""
  For Each c In cands
    If fso.FileExists(c) Then
      ' Skip a shortcut that points back at this launcher.
      If InStr(1, sh.CreateShortcut(c).Arguments, "open-charts.vbs", 1) = 0 Then InstalledApp = c : Exit Function
    End If
  Next
End Function

Function FindBrowser()
  Dim cands, c
  cands = Array( _
    sh.ExpandEnvironmentStrings("%ProgramFiles%\Google\Chrome\Application\chrome.exe"), _
    sh.ExpandEnvironmentStrings("%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"), _
    sh.ExpandEnvironmentStrings("%LocalAppData%\Google\Chrome\Application\chrome.exe"), _
    sh.ExpandEnvironmentStrings("%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"), _
    sh.ExpandEnvironmentStrings("%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"))
  FindBrowser = ""
  For Each c In cands
    If fso.FileExists(c) Then FindBrowser = c : Exit Function
  Next
End Function

' Puts a "Charts" shortcut on the desktop that runs this launcher, with the
' installed app's icon when there is one. Replaces an existing desktop "Charts" shortcut.
Sub MakeShortcut()
  Dim path, s, app, icon
  path = sh.SpecialFolders("Desktop") & "\Charts.lnk"
  app = InstalledApp()
  icon = ""
  If app <> "" Then icon = sh.CreateShortcut(app).IconLocation
  If icon = "" And fso.FileExists(path) Then
    If InStr(1, sh.CreateShortcut(path).Arguments, "open-charts.vbs", 1) = 0 Then icon = sh.CreateShortcut(path).IconLocation
  End If
  Set s = sh.CreateShortcut(path)
  s.TargetPath = sh.ExpandEnvironmentStrings("%SystemRoot%\System32\wscript.exe")
  s.Arguments = """" & WScript.ScriptFullName & """"
  s.WorkingDirectory = dir
  s.Description = "Start the chart server if needed and open the charts"
  If icon <> "" And icon <> ",0" Then s.IconLocation = icon
  s.Save
  MsgBox "Made a Charts shortcut on your desktop. Right-click it to pin it to the taskbar or Start.", 64, "Charts"
End Sub
