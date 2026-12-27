param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('preflight', 'compact', 'titles')]
  [string]$Action
)

$ErrorActionPreference = 'Stop'
try { [Console]::InputEncoding = [System.Text.Encoding]::UTF8 } catch {}
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class NativeDesktop {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [StructLayout(LayoutKind.Sequential)]
  public struct LASTINPUTINFO {
    public uint cbSize;
    public uint dwTime;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT {
    public uint type;
    public InputUnion u;
  }

  [StructLayout(LayoutKind.Explicit)]
  public struct InputUnion {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
    [FieldOffset(0)] public HARDWAREINPUT hi;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT {
    public int dx;
    public int dy;
    public uint mouseData;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT {
    public ushort wVk;
    public ushort wScan;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct HARDWAREINPUT {
    public uint uMsg;
    public ushort wParamL;
    public ushort wParamH;
  }

  public const uint INPUT_MOUSE = 0;
  public const uint INPUT_KEYBOARD = 1;
  public const uint KEYEVENTF_KEYUP = 0x0002;
  public const uint KEYEVENTF_UNICODE = 0x0004;
  public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
  public const uint MOUSEEVENTF_LEFTUP = 0x0004;
  public const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
  public const uint MOUSEEVENTF_MOVE = 0x0001;
  public const int SM_CXSCREEN = 0;
  public const int SM_CYSCREEN = 1;
  public const int SW_RESTORE = 9;

  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr hWndParent, EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);

  public static uint GetIdleMs() {
    LASTINPUTINFO info = new LASTINPUTINFO();
    info.cbSize = (uint)Marshal.SizeOf(info);
    if (!GetLastInputInfo(ref info)) return 0;
    unchecked {
      return (uint)Environment.TickCount - info.dwTime;
    }
  }

  public static bool ForceForeground(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return false;
    if (GetForegroundWindow() == hWnd) return true;
    uint fgPid;
    uint fgThread = GetWindowThreadProcessId(GetForegroundWindow(), out fgPid);
    uint curThread = GetCurrentThreadId();
    uint targetPid;
    uint targetThread = GetWindowThreadProcessId(hWnd, out targetPid);
    bool attachedFg = false;
    bool attachedTarget = false;
    try {
      if (fgThread != 0 && fgThread != curThread) {
        attachedFg = AttachThreadInput(curThread, fgThread, true);
      }
      if (targetThread != 0 && targetThread != curThread && targetThread != fgThread) {
        attachedTarget = AttachThreadInput(curThread, targetThread, true);
      }
      BringWindowToTop(hWnd);
      SetForegroundWindow(hWnd);
    } finally {
      if (attachedTarget) AttachThreadInput(curThread, targetThread, false);
      if (attachedFg) AttachThreadInput(curThread, fgThread, false);
    }
    return GetForegroundWindow() == hWnd;
  }

  public static void SendUnicodeText(string text) {
    if (string.IsNullOrEmpty(text)) return;
    var list = new List<INPUT>();
    foreach (char ch in text) {
      var down = new INPUT();
      down.type = INPUT_KEYBOARD;
      down.u.ki.wVk = 0;
      down.u.ki.wScan = (ushort)ch;
      down.u.ki.dwFlags = KEYEVENTF_UNICODE;
      list.Add(down);

      var up = new INPUT();
      up.type = INPUT_KEYBOARD;
      up.u.ki.wVk = 0;
      up.u.ki.wScan = (ushort)ch;
      up.u.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
      list.Add(up);
    }
    SendInput((uint)list.Count, list.ToArray(), Marshal.SizeOf(typeof(INPUT)));
  }

  public static void SendKey(ushort vk) {
    var inputs = new INPUT[2];
    inputs[0].type = INPUT_KEYBOARD;
    inputs[0].u.ki.wVk = vk;
    inputs[1].type = INPUT_KEYBOARD;
    inputs[1].u.ki.wVk = vk;
    inputs[1].u.ki.dwFlags = KEYEVENTF_KEYUP;
    SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void SendCtrlKey(ushort vk) {
    var inputs = new INPUT[4];
    inputs[0].type = INPUT_KEYBOARD;
    inputs[0].u.ki.wVk = 0x11;
    inputs[1].type = INPUT_KEYBOARD;
    inputs[1].u.ki.wVk = vk;
    inputs[2].type = INPUT_KEYBOARD;
    inputs[2].u.ki.wVk = vk;
    inputs[2].u.ki.dwFlags = KEYEVENTF_KEYUP;
    inputs[3].type = INPUT_KEYBOARD;
    inputs[3].u.ki.wVk = 0x11;
    inputs[3].u.ki.dwFlags = KEYEVENTF_KEYUP;
    SendInput(4, inputs, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void ClickPoint(int x, int y) {
    int sw = GetSystemMetrics(SM_CXSCREEN);
    int sh = GetSystemMetrics(SM_CYSCREEN);
    if (sw <= 1 || sh <= 1) return;
    int ax = (int)Math.Round(x * 65535.0 / (sw - 1));
    int ay = (int)Math.Round(y * 65535.0 / (sh - 1));
    var inputs = new INPUT[3];
    inputs[0].type = INPUT_MOUSE;
    inputs[0].u.mi.dx = ax;
    inputs[0].u.mi.dy = ay;
    inputs[0].u.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE;
    inputs[1].type = INPUT_MOUSE;
    inputs[1].u.mi.dwFlags = MOUSEEVENTF_LEFTDOWN;
    inputs[2].type = INPUT_MOUSE;
    inputs[2].u.mi.dwFlags = MOUSEEVENTF_LEFTUP;
    SendInput(3, inputs, Marshal.SizeOf(typeof(INPUT)));
  }
}
"@

function Write-Log {
  param([string]$LogPath, [string]$Message)
  if ([string]::IsNullOrWhiteSpace($LogPath)) { return }
  try {
    $dir = Split-Path -Parent $LogPath
    if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $line = "$(Get-Date -Format 'o') $Message`n"
    [System.IO.File]::AppendAllText($LogPath, $line, [System.Text.Encoding]::UTF8)
  } catch {}
}

function Normalize-TitleText {
  param([string]$Text)
  if ([string]::IsNullOrWhiteSpace($Text)) { return '' }
  $s = $Text.Trim()
  $s = [regex]::Replace($s, '^[^:：]{1,32}[:：]\s*', '')
  $s = [regex]::Replace($s, '\.{2,}$|…+$', '')
  $s = [regex]::Replace($s, '\s+', ' ')
  return $s.Trim().ToLowerInvariant()
}

function Test-TitleMatch {
  param([string]$ExpectedTitle, [string]$WindowTitle, [string]$ConversationLabel)
  $exp = Normalize-TitleText $ExpectedTitle
  if ([string]::IsNullOrEmpty($exp)) { return $true }
  foreach ($candRaw in @($ConversationLabel, $WindowTitle)) {
    $cand = Normalize-TitleText $candRaw
    if ([string]::IsNullOrEmpty($cand)) { continue }
    if ($cand -eq $exp) { return $true }
    if ($cand.Length -ge 4 -and ($exp.StartsWith($cand) -or $cand.StartsWith($exp))) { return $true }
    if ($cand.Length -ge 6 -and ($exp.Contains($cand) -or $cand.Contains($exp))) { return $true }
  }
  return $false
}

function Get-AntigravityWindowTitles {
  $procs = @{}
  Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match '^Antigravity$' } | ForEach-Object {
    $procs[[uint32]$_.Id] = $_.ProcessName
  }
  if ($procs.Count -eq 0) {
    return @{ ok = $false; reason = 'antigravity_not_running'; titles = @() }
  }
  $titles = New-Object System.Collections.ArrayList
  [NativeDesktop]::EnumWindows({
    param($h, $l)
    $pidOut = [uint32]0
    [NativeDesktop]::GetWindowThreadProcessId($h, [ref]$pidOut) | Out-Null
    if (-not $procs.ContainsKey($pidOut)) { return $true }
    if (-not [NativeDesktop]::IsWindowVisible($h)) { return $true }
    if ([NativeDesktop]::IsIconic($h)) { return $true }
    $cls = New-Object System.Text.StringBuilder 256
    [NativeDesktop]::GetClassName($h, $cls, 256) | Out-Null
    if ($cls.ToString() -ne 'Chrome_WidgetWin_1') { return $true }
    $txt = New-Object System.Text.StringBuilder 512
    [NativeDesktop]::GetWindowText($h, $txt, 512) | Out-Null
    $null = $titles.Add($txt.ToString())
    return $true
  }, [IntPtr]::Zero) | Out-Null
  return @{ ok = $true; titles = @($titles) }
}

function Get-ComposerText {
  param([System.Windows.Automation.AutomationElement]$Composer)
  if ($null -eq $Composer) { return '' }
  try {
    $vp = $null
    if ($Composer.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
      $v = $vp.Current.Value
      if ($null -ne $v) { return [string]$v }
    }
  } catch {}
  try {
    $tp = $null
    if ($Composer.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$tp)) {
      $t = $tp.DocumentRange.GetText(4096)
      if ($null -ne $t) { return [string]$t }
    }
  } catch {}
  return ''
}

function Find-AntigravityTarget {
  param([string]$ExpectedTitle = '')

  $fgHwnd = [NativeDesktop]::GetForegroundWindow()
  $procs = @{}
  Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match '^Antigravity$' } | ForEach-Object {
    $procs[[uint32]$_.Id] = $_.ProcessName
  }
  if ($procs.Count -eq 0) {
    return @{ ok = $false; reason = 'antigravity_not_running' }
  }

  $windows = New-Object System.Collections.ArrayList
  [NativeDesktop]::EnumWindows({
    param($h, $l)
    $pidOut = [uint32]0
    [NativeDesktop]::GetWindowThreadProcessId($h, [ref]$pidOut) | Out-Null
    if (-not $procs.ContainsKey($pidOut)) { return $true }
    if (-not [NativeDesktop]::IsWindowVisible($h)) { return $true }
    $cls = New-Object System.Text.StringBuilder 256
    [NativeDesktop]::GetClassName($h, $cls, 256) | Out-Null
    if ($cls.ToString() -ne 'Chrome_WidgetWin_1') { return $true }
    $txt = New-Object System.Text.StringBuilder 512
    [NativeDesktop]::GetWindowText($h, $txt, 512) | Out-Null
    $children = New-Object System.Collections.ArrayList
    [NativeDesktop]::EnumChildWindows($h, {
      param($ch, $cl)
      $ccls = New-Object System.Text.StringBuilder 256
      [NativeDesktop]::GetClassName($ch, $ccls, 256) | Out-Null
      if ($ccls.ToString() -eq 'Chrome_RenderWidgetHostHWND') {
        $null = $children.Add($ch)
      }
      return $true
    }, [IntPtr]::Zero) | Out-Null
    $null = $windows.Add(@{
      hwnd = $h
      iconic = [NativeDesktop]::IsIconic($h)
      isForeground = ($h -eq $fgHwnd)
      title = $txt.ToString()
      renderHosts = @($children)
    })
    return $true
  }, [IntPtr]::Zero) | Out-Null

  if ($windows.Count -eq 0) {
    return @{ ok = $false; reason = 'no_visible_window' }
  }

  $ordered = $windows | Sort-Object -Property @{ Expression = { if ($_.isForeground) { 0 } else { 1 } } }, @{ Expression = { if ($_.iconic) { 1 } else { 0 } } }
  $sawMinimized = $false
  $sawMismatch = $false
  $lastMismatchWindow = ''
  $lastMismatchLabel = ''

  foreach ($win in $ordered) {
    if ($win.iconic) {
      $sawMinimized = $true
      continue
    }
    foreach ($rh in $win.renderHosts) {
      $rootEl = $null
      try { $rootEl = [System.Windows.Automation.AutomationElement]::FromHandle($rh) } catch { continue }
      if ($null -eq $rootEl) { continue }

      $comboCond = New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
        [System.Windows.Automation.ControlType]::ComboBox
      )
      $combos = $rootEl.FindAll([System.Windows.Automation.TreeScope]::Descendants, $comboCond)
      if ($null -eq $combos -or $combos.Count -eq 0) {
        Start-Sleep -Milliseconds 150
        $combos = $rootEl.FindAll([System.Windows.Automation.TreeScope]::Descendants, $comboCond)
      }
      if ($null -eq $combos -or $combos.Count -eq 0) { continue }

      $bestComposer = $null
      foreach ($cb in $combos) {
        $c = $cb.Current
        if (-not $c.IsEnabled -or -not $c.IsKeyboardFocusable -or $c.IsOffscreen) { continue }
        $rect = $c.BoundingRectangle
        if ($rect.IsEmpty -or $rect.Width -lt 120 -or $rect.Height -lt 18) { continue }
        $clsName = [string]$c.ClassName
        if ($clsName -match 'cursor-text' -or $clsName -match 'unicode-bidi:plaintext') {
          $bestComposer = $cb
          break
        }
      }
      if ($null -eq $bestComposer) { continue }

      $compRect = $bestComposer.Current.BoundingRectangle
      $convLabel = ''
      try {
        $textCond = New-Object System.Windows.Automation.PropertyCondition(
          [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
          [System.Windows.Automation.ControlType]::Text
        )
        $texts = $rootEl.FindAll([System.Windows.Automation.TreeScope]::Descendants, $textCond)
        foreach ($t in $texts) {
          $tr = $t.Current.BoundingRectangle
          if ($tr.IsEmpty) { continue }
          if ([Math]::Abs($tr.Left - $compRect.Left) -le 24 -and $tr.Top -ge ($compRect.Top - 4) -and $tr.Top -le ($compRect.Bottom + 36)) {
            $tn = [string]$t.Current.Name
            if ($tn -match '[:：]' -and $tn.Length -ge 4) {
              $convLabel = $tn
              break
            }
          }
        }
      } catch {}

      if (-not (Test-TitleMatch -ExpectedTitle $ExpectedTitle -WindowTitle $win.title -ConversationLabel $convLabel)) {
        $sawMismatch = $true
        $lastMismatchWindow = $win.title
        $lastMismatchLabel = $convLabel
        continue
      }

      $composerText = (Get-ComposerText -Composer $bestComposer).Trim()
      return @{
        ok = $true
        hwnd = $win.hwnd
        hwndInt = $win.hwnd.ToInt64()
        renderHost = $rootEl
        composer = $bestComposer
        windowTitle = $win.title
        conversationLabel = $convLabel
        composerEmpty = [string]::IsNullOrWhiteSpace($composerText)
        composerRect = @{
          left = [int]$compRect.Left
          top = [int]$compRect.Top
          width = [int]$compRect.Width
          height = [int]$compRect.Height
        }
      }
    }
  }

  if ($sawMismatch) {
    return @{
      ok = $false
      reason = 'conversation_mismatch'
      windowTitle = $lastMismatchWindow
      conversationLabel = $lastMismatchLabel
    }
  }
  if ($sawMinimized) { return @{ ok = $false; reason = 'window_minimized' } }
  return @{ ok = $false; reason = 'composer_not_found' }
}

function Test-TypeaheadOpen {
  param([System.Windows.Automation.AutomationElement]$RenderHost)
  if ($null -eq $RenderHost) { return $false }
  try {
    $cond = New-Object System.Windows.Automation.AndCondition(
      (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::List)),
      (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, 'Typeahead menu'))
    )
    $lists = $RenderHost.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
    foreach ($l in $lists) {
      $r = $l.Current.BoundingRectangle
      if (-not $r.IsEmpty -and $r.Width -gt 20 -and $r.Height -gt 12) {
        return $true
      }
    }
  } catch {}
  return $false
}

function Invoke-GetConversation {
  param([string]$LsAddress, [string]$CsrfToken, [string]$ConversationId)
  if ([string]::IsNullOrWhiteSpace($LsAddress) -or [string]::IsNullOrWhiteSpace($CsrfToken)) { return $null }
  try {
    $uri = "http://$LsAddress/product.v1.ConversationService/GetConversation"
    $headers = @{
      'Content-Type' = 'application/json'
      'Connect-Protocol-Version' = '1'
      'x-antigravity-csrf-token' = $CsrfToken
    }
    $body = (@{ conversationId = $ConversationId } | ConvertTo-Json -Compress)
    $resp = Invoke-RestMethod -Uri $uri -Method Post -Headers $headers -Body $body -TimeoutSec 5
    if ($null -ne $resp.conversation) { return $resp.conversation }
    return $resp
  } catch {
    return $null
  }
}

function Invoke-HasActiveChildConversation {
  param([string]$LsAddress, [string]$CsrfToken, [string]$ParentId)
  if ([string]::IsNullOrWhiteSpace($LsAddress) -or [string]::IsNullOrWhiteSpace($CsrfToken) -or [string]::IsNullOrWhiteSpace($ParentId)) {
    return $false
  }
  $uri = "http://$LsAddress/product.v1.ConversationService/ListConversations"
  $headers = @{
    'Content-Type' = 'application/json'
    'Connect-Protocol-Version' = '1'
    'x-antigravity-csrf-token' = $CsrfToken
  }
  $visited = New-Object 'System.Collections.Generic.HashSet[string]'
  $null = $visited.Add($ParentId)
  $queue = New-Object System.Collections.Queue
  $queue.Enqueue(@{ id = $ParentId; depth = 0 })
  $checks = 0
  while ($queue.Count -gt 0 -and $checks -lt 24) {
    $cur = $queue.Dequeue()
    if ($cur.depth -ge 4) { continue }
    $pageToken = ''
    for ($p = 0; $p -lt 3 -and $checks -lt 24; $p++) {
      $checks++
      $req = @{ parentConversationId = $cur.id; pageSize = 50 }
      if (-not [string]::IsNullOrWhiteSpace($pageToken)) { $req.pageToken = $pageToken }
      try {
        $resp = Invoke-RestMethod -Uri $uri -Method Post -Headers $headers -Body ($req | ConvertTo-Json -Compress) -TimeoutSec 5
      } catch {
        return $false
      }
      $list = if ($null -ne $resp.conversations) { @($resp.conversations) } else { @() }
      foreach ($child in $list) {
        $rs = if ($child.state -and $child.state.runState) { [string]$child.state.runState } else { '' }
        if (-not [string]::IsNullOrWhiteSpace($rs) -and $rs -ne 'RUN_STATE_IDLE') {
          return $true
        }
        $cid = if ($child.id) { [string]$child.id } else { '' }
        if (-not [string]::IsNullOrWhiteSpace($cid) -and ($cur.depth + 1) -lt 4 -and $visited.Add($cid)) {
          $queue.Enqueue(@{ id = $cid; depth = ($cur.depth + 1) })
        }
      }
      $pageToken = if ($resp.nextPageToken) { [string]$resp.nextPageToken } else { '' }
      if ([string]::IsNullOrWhiteSpace($pageToken)) { break }
    }
  }
  return $false
}

function Get-CheckpointSnapshot {
  param([string]$TranscriptPath)
  $count = 0
  $lastStepIndex = -1
  if ([string]::IsNullOrWhiteSpace($TranscriptPath) -or -not (Test-Path $TranscriptPath)) {
    return @{ count = 0; lastStepIndex = -1; totalLines = 0 }
  }
  try {
    $lines = [System.IO.File]::ReadAllLines($TranscriptPath, [System.Text.Encoding]::UTF8)
    foreach ($line in $lines) {
      if ([string]::IsNullOrWhiteSpace($line)) { continue }
      if ($line -notmatch '"type"\s*:\s*"CHECKPOINT"') { continue }
      try {
        $obj = $line | ConvertFrom-Json
        if ($obj.type -eq 'CHECKPOINT' -and $obj.status -eq 'DONE') {
          $count++
          if ($null -ne $obj.step_index) { $lastStepIndex = [int]$obj.step_index }
        }
      } catch {}
    }
    return @{ count = $count; lastStepIndex = $lastStepIndex; totalLines = $lines.Length }
  } catch {
    return @{ count = 0; lastStepIndex = -1; totalLines = 0 }
  }
}

function Wait-UserQuietIfOtherWindow {
  param([IntPtr]$TargetHwnd, [int]$QuietMs = 1200, [int]$MaxWaitMs = 8000)
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  while ($sw.ElapsedMilliseconds -lt $MaxWaitMs) {
    if ([NativeDesktop]::GetForegroundWindow() -eq $TargetHwnd) { return }
    if ([NativeDesktop]::GetIdleMs() -ge $QuietMs) { return }
    Start-Sleep -Milliseconds 200
  }
}

function Focus-Composer {
  param($Target)
  [NativeDesktop]::ForceForeground($Target.hwnd) | Out-Null
  Start-Sleep -Milliseconds 100
  try { $Target.composer.SetFocus() } catch {}
  Start-Sleep -Milliseconds 80
  if (-not $Target.composer.Current.HasKeyboardFocus) {
    $r = $Target.composerRect
    $cx = [int]($r.left + [Math]::Min(60, [Math]::Max(16, $r.width / 4)))
    $cy = [int]($r.top + [Math]::Max(10, $r.height / 2))
    [NativeDesktop]::ClickPoint($cx, $cy)
    Start-Sleep -Milliseconds 120
  }
}

function Notify-Complete {
  param($Job, [bool]$Ok, [string]$Reason, [int]$CheckpointStepIndex = -1, [int]$BaselineCheckpointCount = 0)
  if ([string]::IsNullOrWhiteSpace($Job.bridgeUrl) -or [string]::IsNullOrWhiteSpace($Job.bridgeToken)) { return }
  try {
    $headers = @{
      'Content-Type' = 'application/json; charset=utf-8'
      'X-Bridge-Token' = $Job.bridgeToken
    }
    $body = (@{
      conversationId = $Job.conversationId
      ok = $Ok
      reason = $Reason
      triggerType = $Job.triggerType
      oldContextTokens = $Job.contextTokens
      idleMinutes = $Job.idleMinutes
      title = $Job.expectedTitle
      origin = if ($Job.origin) { [string]$Job.origin } else { '' }
      checkpointStepIndex = $CheckpointStepIndex
      baselineCheckpointCount = $BaselineCheckpointCount
    } | ConvertTo-Json -Compress)
    $bodyBytes = [System.Text.Encoding]::UTF8.GetBytes($body)
    Invoke-RestMethod -Uri $Job.bridgeUrl -Method Post -Headers $headers -Body $bodyBytes -TimeoutSec 5 | Out-Null
  } catch {}
}

$stdinText = [Console]::In.ReadToEnd()
$payload = if ([string]::IsNullOrWhiteSpace($stdinText)) { @{} } else { $stdinText | ConvertFrom-Json }

if ($Action -eq 'titles') {
  $res = Get-AntigravityWindowTitles
  $out = @{
    ok = [bool]$res.ok
    reason = if ($res.reason) { [string]$res.reason } else { '' }
    titles = @($res.titles)
  }
  [Console]::Out.WriteLine(($out | ConvertTo-Json -Compress))
  exit 0
}

if ($Action -eq 'preflight') {
  $expectedTitle = if ($payload.expectedTitle) { [string]$payload.expectedTitle } else { '' }
  $res = Find-AntigravityTarget -ExpectedTitle $expectedTitle
  $out = @{
    ok = [bool]$res.ok
    reason = if ($res.reason) { [string]$res.reason } else { '' }
    hwnd = if ($res.hwndInt) { $res.hwndInt } else { 0 }
    windowTitle = if ($res.windowTitle) { [string]$res.windowTitle } else { '' }
    conversationLabel = if ($res.conversationLabel) { [string]$res.conversationLabel } else { '' }
    composerEmpty = if ($res.ContainsKey('composerEmpty')) { [bool]$res.composerEmpty } else { $false }
  }
  [Console]::Out.WriteLine(($out | ConvertTo-Json -Compress))
  exit 0
}

$logPath = if ($payload.logPath) { [string]$payload.logPath } else { '' }
$convId = if ($payload.conversationId) { [string]$payload.conversationId } else { '' }
$expectedTitle = if ($payload.expectedTitle) { [string]$payload.expectedTitle } else { '' }
$txPath = if ($payload.transcriptPath) { [string]$payload.transcriptPath } else { '' }
$lsAddress = if ($payload.lsAddress) { [string]$payload.lsAddress } else { '' }
$csrfToken = if ($payload.csrfToken) { [string]$payload.csrfToken } else { '' }
$userInput = if ($null -ne $payload.currentUserInput) { [string]$payload.currentUserInput } else { '' }
$attachments = if ($null -ne $payload.attachmentPaths) { @($payload.attachmentPaths) } else { @() }
$origin = if ($payload.origin) { [string]$payload.origin } else { 'pre_invocation' }
$baselineCheckpoints = if ($null -ne $payload.baselineCheckpointCount) { [int]$payload.baselineCheckpointCount } else { (Get-CheckpointSnapshot -TranscriptPath $txPath).count }

Write-Log -LogPath $logPath -Message "compact start origin=$origin conv=$convId baselineCheckpoints=$baselineCheckpoints attachments=$($attachments.Count)"

try {
  $idleReady = $false
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Milliseconds 250
    $conv = Invoke-GetConversation -LsAddress $lsAddress -CsrfToken $csrfToken -ConversationId $convId
    if ($null -eq $conv -or $conv.state.runState -eq 'RUN_STATE_IDLE') {
      $idleReady = $true
      break
    }
  }
  if (-not $idleReady) {
    Write-Log -LogPath $logPath -Message "abort: conversation did not reach IDLE"
    Notify-Complete -Job $payload -Ok $false -Reason 'wait_idle_timeout'
    exit 1
  }

  Start-Sleep -Milliseconds 250
  if (Invoke-HasActiveChildConversation -LsAddress $lsAddress -CsrfToken $csrfToken -ParentId $convId) {
    Write-Log -LogPath $logPath -Message "abort pre-compact: active_subagent"
    Notify-Complete -Job $payload -Ok $false -Reason 'active_subagent' -BaselineCheckpointCount $baselineCheckpoints
    exit 1
  }
  $target = Find-AntigravityTarget -ExpectedTitle $expectedTitle
  if (-not $target.ok) {
    Write-Log -LogPath $logPath -Message "abort pre-compact: $($target.reason)"
    Notify-Complete -Job $payload -Ok $false -Reason $target.reason
    exit 1
  }
  if (-not $target.composerEmpty) {
    Write-Log -LogPath $logPath -Message "abort pre-compact: composer_not_empty"
    Notify-Complete -Job $payload -Ok $false -Reason 'composer_not_empty'
    exit 1
  }

  Wait-UserQuietIfOtherWindow -TargetHwnd $target.hwnd
  $prevFg = [NativeDesktop]::GetForegroundWindow()

  Focus-Composer -Target $target
  [NativeDesktop]::SendUnicodeText('/compact')
  Start-Sleep -Milliseconds 350

  if (Test-TypeaheadOpen -RenderHost $target.renderHost) {
    [NativeDesktop]::SendKey(0x0D)
    Start-Sleep -Milliseconds 200
  }
  [NativeDesktop]::SendKey(0x0D)
  Start-Sleep -Milliseconds 250

  if ($prevFg -ne [IntPtr]::Zero -and $prevFg -ne $target.hwnd) {
    [NativeDesktop]::ForceForeground($prevFg) | Out-Null
  }

  Write-Log -LogPath $logPath -Message "sent /compact, waiting for CHECKPOINT"

  $compactDone = $false
  $checkpointStepIndex = -1
  $seenRunning = $false
  $idleTicksWithoutStart = 0

  for ($i = 0; $i -lt 360; $i++) {
    Start-Sleep -Milliseconds 500
    $snap = Get-CheckpointSnapshot -TranscriptPath $txPath
    $conv = Invoke-GetConversation -LsAddress $lsAddress -CsrfToken $csrfToken -ConversationId $convId
    $runState = if ($conv -and $conv.state) { [string]$conv.state.runState } else { 'RUN_STATE_IDLE' }

    if ($runState -ne 'RUN_STATE_IDLE') {
      $seenRunning = $true
      $idleTicksWithoutStart = 0
    }

    if ($snap.count -gt $baselineCheckpoints -and $runState -eq 'RUN_STATE_IDLE') {
      $compactDone = $true
      $checkpointStepIndex = $snap.lastStepIndex
      break
    }

    if (-not $seenRunning -and $snap.count -le $baselineCheckpoints -and $runState -eq 'RUN_STATE_IDLE') {
      $idleTicksWithoutStart++
      if ($idleTicksWithoutStart -ge 16) {
        Write-Log -LogPath $logPath -Message "abort: /compact never started"
        Notify-Complete -Job $payload -Ok $false -Reason 'compact_not_started' -BaselineCheckpointCount $baselineCheckpoints
        exit 1
      }
    }
  }

  if (-not $compactDone) {
    Write-Log -LogPath $logPath -Message "abort: compact timeout"
    Notify-Complete -Job $payload -Ok $false -Reason 'compact_timeout' -BaselineCheckpointCount $baselineCheckpoints
    exit 1
  }

  Write-Log -LogPath $logPath -Message "CHECKPOINT complete at step=$checkpointStepIndex"
  Notify-Complete -Job $payload -Ok $true -Reason 'compacted' -CheckpointStepIndex $checkpointStepIndex -BaselineCheckpointCount $baselineCheckpoints

  $validAttachments = @($attachments | Where-Object { -not [string]::IsNullOrWhiteSpace($_) -and (Test-Path $_) })
  if ([string]::IsNullOrWhiteSpace($userInput) -and $validAttachments.Count -eq 0) {
    Write-Log -LogPath $logPath -Message "done: no user message to resend"
    exit 0
  }

  Start-Sleep -Milliseconds 400
  $target2 = Find-AntigravityTarget -ExpectedTitle $expectedTitle
  if (-not $target2.ok) {
    $detail2 = if ($target2.reason -eq 'conversation_mismatch') {
      "conversation_mismatch (expected=`"$expectedTitle`", label=`"$($target2.conversationLabel)`", win=`"$($target2.windowTitle)`")"
    } else {
      $target2.reason
    }
    Write-Log -LogPath $logPath -Message "resend skipped: $detail2"
    exit 0
  }
  if (-not $target2.composerEmpty) {
    Write-Log -LogPath $logPath -Message "resend skipped: composer_not_empty"
    exit 0
  }

  Wait-UserQuietIfOtherWindow -TargetHwnd $target2.hwnd
  $prevFg2 = [NativeDesktop]::GetForegroundWindow()

  $savedClipText = $null
  $hadClipText = $false
  try {
    if ([System.Windows.Forms.Clipboard]::ContainsText()) {
      $savedClipText = [System.Windows.Forms.Clipboard]::GetText()
      $hadClipText = $true
    }
  } catch {}

  Focus-Composer -Target $target2

  foreach ($attPath in $validAttachments) {
    $ext = [System.IO.Path]::GetExtension($attPath).ToLowerInvariant()
    $pasted = $false
    if ($ext -in @('.png', '.jpg', '.jpeg', '.bmp', '.gif')) {
      try {
        $bytes = [System.IO.File]::ReadAllBytes($attPath)
        $ms = New-Object System.IO.MemoryStream(,$bytes)
        $img = [System.Drawing.Image]::FromStream($ms)
        try {
          [System.Windows.Forms.Clipboard]::SetImage($img)
          $pasted = $true
        } finally {
          $img.Dispose()
          $ms.Dispose()
        }
      } catch {
        $pasted = $false
      }
    }
    if (-not $pasted) {
      try {
        $sc = New-Object System.Collections.Specialized.StringCollection
        $null = $sc.Add($attPath)
        [System.Windows.Forms.Clipboard]::SetFileDropList($sc)
        $pasted = $true
      } catch {}
    }
    if ($pasted) {
      Start-Sleep -Milliseconds 120
      [NativeDesktop]::SendCtrlKey(0x56)
      Start-Sleep -Milliseconds 350
    }
  }

  if (-not [string]::IsNullOrWhiteSpace($userInput)) {
    [System.Windows.Forms.Clipboard]::SetText($userInput)
    Start-Sleep -Milliseconds 100
    [NativeDesktop]::SendCtrlKey(0x56)
    Start-Sleep -Milliseconds 180
  }

  [NativeDesktop]::SendKey(0x0D)
  Start-Sleep -Milliseconds 250

  if ($hadClipText) {
    try { [System.Windows.Forms.Clipboard]::SetText($savedClipText) } catch {}
  }
  if ($prevFg2 -ne [IntPtr]::Zero -and $prevFg2 -ne $target2.hwnd) {
    [NativeDesktop]::ForceForeground($prevFg2) | Out-Null
  }

  Write-Log -LogPath $logPath -Message "resend complete"
  exit 0
} catch {
  Write-Log -LogPath $logPath -Message "unhandled error: $($_.Exception.Message)"
  Notify-Complete -Job $payload -Ok $false -Reason 'exception'
  exit 1
}
