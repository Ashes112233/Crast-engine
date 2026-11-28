' Soul boot launcher for scheduled tasks -- zero window, no PowerShell.
'
' Why VBS + direct node:
'   wscript.exe is a Windows GUI program (no console).
'   Task Scheduler -> wscript.exe -> node.exe with window style 0:
'   every link is hidden, so there is no console window to flash.
'   (The old chain used powershell.exe; Task Scheduler can briefly show its
'    PseudoConsoleWindow even with -WindowStyle Hidden.)
'
' Sentinel: if Soul is already listening on 3099, exit immediately.
' Power policy: on battery, stay quiet (desktop/no battery -> treat as AC).
' All paths are derived from this file (parent of Tools\ = Soul root).
Option Explicit

Dim fso, sh, here, root, soul, node, i, cand
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

here = fso.GetParentFolderName(WScript.ScriptFullName)
root = fso.GetParentFolderName(here)
soul = root & "\engine\soul.mjs"
If Not fso.FileExists(soul) Then WScript.Quit 1

' 1) already running? GET /status with short timeout
Dim alive
alive = False
On Error Resume Next
Dim req
Set req = CreateObject("WinHttp.WinHttpRequest.5.1")
req.SetTimeouts 1000, 1000, 1000, 1000
req.Open "GET", "http://127.0.0.1:3099/status", False
req.Send
If Err.Number = 0 Then
  If req.Status = 200 Then alive = True
End If
Err.Clear
On Error GoTo 0
If alive Then WScript.Quit 0

' 2) on battery? (no battery / unreadable -> treat as AC)
On Error Resume Next
Dim wmi, items, bat
Set wmi = GetObject("winmgmts:\\.\root\wmi")
Set items = wmi.ExecQuery("SELECT PowerOnline FROM BatteryStatus")
For Each bat In items
  If bat.PowerOnline = False Then WScript.Quit 0
Next
Err.Clear
On Error GoTo 0

' 3) find node: env var, known locations, PATH fallback
node = ""
cand = sh.ExpandEnvironmentStrings("%DSH_NODE%")
If cand <> "%DSH_NODE%" Then
  If fso.FileExists(cand) Then node = cand
End If
If node = "" Then
  Dim known(2)
  known(0) = sh.ExpandEnvironmentStrings("%USERPROFILE%\.workbuddy\binaries\node\versions\22.22.2-6\node.exe")
  known(1) = sh.ExpandEnvironmentStrings("%ProgramFiles%\nodejs\node.exe")
  known(2) = sh.ExpandEnvironmentStrings("%LOCALAPPDATA%\Programs\nodejs\node.exe")
  For i = 0 To UBound(known)
    If fso.FileExists(known(i)) Then
      node = known(i)
      Exit For
    End If
  Next
End If
If node = "" Then node = "node.exe"   ' let Windows resolve PATH

' 3.5) game mode guard: do NOT start Soul while a game is running.
'      cruise exits by itself on gaming (power.shutdownOnGaming); this stops
'      the 5-min task from re-launching it mid-game. Fail-safe: error -> start.
Dim grc
grc = 1
On Error Resume Next
grc = sh.Run("""" & node & """ """ & root & "\Tools\is-gaming.mjs""", 0, True)
Err.Clear
On Error GoTo 0
If grc = 0 Then WScript.Quit 0   ' gaming -> stay closed; restore after game ends

' 4) launch node fully hidden (0 = SW_HIDE, False = don't wait)
sh.Run """" & node & """ """ & soul & """", 0, False
WScript.Quit 0
