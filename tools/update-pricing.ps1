# Claude Monitor - monthly local price updater (ASCII-only for 5.1/7 compat).
# Asks the claude CLI to web-verify the CURRENT official Claude subscription
# prices (USD/month) as of today and writes ~/.claude/claude-monitor-pricing.json.
# claude gets only WebSearch/WebFetch (no file write). We validate then write.
# Manual test:  pwsh -NoProfile -File update-pricing.ps1

$ErrorActionPreference = "Continue"
# claude CLI を PATH から自動検出（環境非依存）
$claude = (Get-Command claude.cmd -ErrorAction SilentlyContinue).Source
if (-not $claude) { $claude = (Get-Command claude -ErrorAction SilentlyContinue).Source }
$priceFile = Join-Path $env:USERPROFILE ".claude\claude-monitor-pricing.json"
$logFile   = Join-Path $env:USERPROFILE ".claude\claude-monitor-pricing.log"

function Log($m) {
  $line = "{0}  {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $m
  Add-Content -Path $logFile -Value $line -Encoding UTF8
}

$today = Get-Date -Format "yyyy-MM-dd"
Log "=== start $today ==="
if (-not $claude) { Log "claude CLI not found in PATH"; exit 1 }

# Single call: research current official prices via web, end with a simple marker line.
$prompt = @"
Today is $today. Find the CURRENT official Anthropic Claude consumer SUBSCRIPTION plan prices in US dollars per MONTH (standard monthly billing) by searching the web and confirming from official sources (anthropic.com / claude.ai/pricing). Do NOT rely on prior knowledge - verify the live value as of $today. Plans: Claude Pro, Claude Max 5x (lower Max tier), Claude Max 20x (higher Max tier).
After researching, the VERY LAST line of your response MUST be exactly this marker with the real integer USD monthly prices filled in (no extra text on that line):
PRICES Pro=<n> Max5=<n> Max20=<n>
"@
$raw = & $claude -p $prompt --allowed-tools WebSearch 2>$null | Out-String
if ($LASTEXITCODE -ne 0) { Log "claude exit $LASTEXITCODE"; exit 1 }

# Parse the marker (tolerant of order/spacing). Build a pseudo object.
$got = @{}
$mp = [regex]::Match($raw, 'Pro\s*=\s*\$?\s*(\d+(?:\.\d+)?)', 'IgnoreCase')
$m5 = [regex]::Match($raw, 'Max\s*5x?\s*=\s*\$?\s*(\d+(?:\.\d+)?)', 'IgnoreCase')
$m20 = [regex]::Match($raw, 'Max\s*20x?\s*=\s*\$?\s*(\d+(?:\.\d+)?)', 'IgnoreCase')
if ($mp.Success)  { $got.pro   = [double]$mp.Groups[1].Value }
if ($m5.Success)  { $got.max5  = [double]$m5.Groups[1].Value }
if ($m20.Success) { $got.max20 = [double]$m20.Groups[1].Value }
Log "parsed: pro=$($got.pro) max5=$($got.max5) max20=$($got.max20)"
if ($got.Count -eq 0) {
  $tail = $raw.Substring([Math]::Max(0, $raw.Length - 200))
  Log "no marker. tail: $tail"
  exit 1
}

# load current (fallback defaults)
$cur = @{ pro = 18.0; max5 = 110.0; max20 = 220.0 }
if (Test-Path $priceFile) {
  try {
    $j = Get-Content $priceFile -Raw | ConvertFrom-Json
    foreach ($k in @("pro","max5","max20")) { if ($null -ne $j.$k) { $cur[$k] = [double]$j.$k } }
  } catch {}
}

# accept only sane numbers (5..1000)
$changed = @()
foreach ($k in @("pro","max5","max20")) {
  $v = $got[$k]
  if ($null -ne $v -and $v -ge 5 -and $v -le 1000) {
    if ([double]$v -ne [double]$cur[$k]) { $changed += ("{0}: {1} -> {2}" -f $k, $cur[$k], $v) }
    $cur[$k] = [double]$v
  }
}

$out = [ordered]@{
  _comment  = "Plan monthly prices (USD) for Claude Monitor. Auto-updated by update-pricing.ps1."
  pro       = $cur["pro"]
  max5      = $cur["max5"]
  max20     = $cur["max20"]
  updatedAt = $today
  source    = "auto (claude web search)"
}
# UTF-8 without BOM（BOM付きだと拡張側 JSON.parse が失敗するため）
$noBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($priceFile, ($out | ConvertTo-Json), $noBom)

if ($changed.Count -gt 0) { Log ("UPDATED: " + ($changed -join " / ")) }
else { Log "no change (pro=$($cur['pro']) max5=$($cur['max5']) max20=$($cur['max20']))" }
Log "=== done ==="
