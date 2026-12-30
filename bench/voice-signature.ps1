# Windows PowerShell 5.1. Compile only the two bitmap methods from the bridge.
# No Program initializer, daemon, capture, UI Automation or input devices.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$source = Get-Content -LiteralPath (Join-Path $PSScriptRoot '../native/SkydiveNative.cs') -Raw -Encoding UTF8
$start = $source.IndexOf('private static ulong ComputeDHash(Bitmap bmp)')
$end = $source.IndexOf('private static ulong ComputeRegionDHash(')
if ($start -lt 0 -or $end -le $start) { throw 'Native bitmap method boundaries changed' }
$methods = $source.Substring($start, $end - $start).Replace('private static', 'public static')
$code = @"
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
public static class VoiceBitmapTest {
    $methods
}
"@
$options = [CodeDom.Compiler.CompilerParameters]::new()
$options.GenerateInMemory = $true
$options.CompilerOptions = '/optimize+'
$null = $options.ReferencedAssemblies.Add('System.Drawing.dll')
Add-Type -TypeDefinition $code -CompilerParameters $options

function New-ButtonBitmap([int]$width, [int]$height, [int]$position) {
    $bitmap = [Drawing.Bitmap]::new($width, $height, [Drawing.Imaging.PixelFormat]::Format24bppRgb)
    $canvas = [Drawing.Graphics]::FromImage($bitmap)
    try {
        $canvas.Clear([Drawing.Color]::White)
        $canvas.FillRectangle([Drawing.Brushes]::RoyalBlue, $position, 174, 24, 12)
    } finally { $canvas.Dispose() }
    return $bitmap
}
function Test-BitmapChange($original, $changed, $name, $expected) {
    $before = [VoiceBitmapTest]::ComputeVoiceSignature($original)
    $after = [VoiceBitmapTest]::ComputeVoiceSignature($changed)
    $sameCoarse = [VoiceBitmapTest]::ComputeDHash($original) -eq [VoiceBitmapTest]::ComputeDHash($changed)
    if (($before -ne $after) -ne $expected) { throw "Incorrect change result for $name" }
    [pscustomobject]@{ case = $name; sameDHash = $sameCoarse; differentSignature = $before -ne $after }
}
$cases = foreach ($width in 1280, 1281, 1282, 1283) {
    $a = New-ButtonBitmap $width 720 200
    $b = New-ButtonBitmap $width 720 200
    $moved = New-ButtonBitmap $width 720 232
    try {
        Test-BitmapChange $a $b "identical-$width" $false
        Test-BitmapChange $a $moved "button-move-$width" $true
        foreach ($color in @([Drawing.Color]::FromArgb(254,255,255), [Drawing.Color]::FromArgb(255,254,255), [Drawing.Color]::FromArgb(255,255,254))) {
            $b.SetPixel($width - 1, 719, $color)
            Test-BitmapChange $a $b "bottom-right-$width-$($color.Name)" $true
        }
    } finally { $a.Dispose(); $b.Dispose(); $moved.Dispose() }
}
if (-not ($cases | Where-Object { $_.sameDHash -and $_.case -like 'button-move-*' })) {
    throw 'Did not exercise the identical coarse hash case for a moved button'
}
$timings = foreach ($width in 800, 1280, 1920) {
    $height = [int]($width * 9 / 16)
    $bitmap = New-ButtonBitmap $width $height 200
    try {
        $samples = foreach ($i in 1..31) {
            $timer = [Diagnostics.Stopwatch]::StartNew()
            $null = [VoiceBitmapTest]::ComputeVoiceSignature($bitmap)
            $timer.Stop()
            $timer.Elapsed.TotalMilliseconds
        }
        $ordered = @($samples | Sort-Object)
        [pscustomobject]@{ width = $width; height = $height; n = $samples.Count
            medianMs = [Math]::Round($ordered[15], 3); p95Ms = [Math]::Round($ordered[29], 3) }
    } finally { $bitmap.Dispose() }
}
[pscustomobject]@{ scope = 'In-memory RGB data, native C# method bodies only. Timings exclude screen capture and IPC.'
    cases = $cases; timings = $timings } | ConvertTo-Json -Depth 5
