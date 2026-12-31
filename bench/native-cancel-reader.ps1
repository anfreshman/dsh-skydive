# Windows PowerShell 5.1. Run only the production reader, dispatch and guard checks.
# -Pipe uses real stdin/stdout. All input and release calls are always simulated.
param([switch]$Pipe, [ValidateRange(1,1000)][int]$Repeat = 1)
$ErrorActionPreference = 'Stop'
$src = Get-Content -LiteralPath (Join-Path $PSScriptRoot '../native/SkydiveNative.cs') -Raw -Encoding UTF8
function Get-ReaderSection([string]$start, [string]$end) {
    $a = $src.IndexOf($start, [StringComparison]::Ordinal)
    if ($a -lt 0) { throw "Missing $start" }
    $b = $src.IndexOf($end, $a, [StringComparison]::Ordinal)
    if ($b -le $a) { throw "Missing $end" }
    $src.Substring($a, $b - $a)
}
$code = @"
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Threading;
using System.Web.Script.Serialization;
using Request = System.Collections.Generic.Dictionary<string, object>;
#pragma warning disable 0414, 0649, 0420, 0169
public static class ReaderBench {
    $(Get-ReaderSection 'private static readonly JavaScriptSerializer Json' 'private static int _currentFrameGen')
    $(Get-ReaderSection 'private static void ServeCommands' 'private static void RunHookLoop')
    $(Get-ReaderSection 'private static void CheckTakeover' 'private static void CheckTypeTarget')
    $(Get-ReaderSection 'private static string GetString' 'private static Dictionary<string, object> HandlePetUpdate')
    static Request HandleCommand(string cmd, Request req) {
        switch (cmd) {
            $(Get-ReaderSection 'case "arm_guard":' 'case "capture":')
            $(Get-ReaderSection 'case "act":' 'case "pet_update":')
            case "ping": case "shutdown": return new Request { { "ok", true } };
            default: throw new ArgumentException(cmd);
        }
    }
"@
$code += @'
    static IntPtr _kbHook = new IntPtr(1), _msHook = new IntPtr(1);
    static void CheckTypeTarget() { throw new NotSupportedException(); }
    static IntPtr TryGetFocusedChildHwnd(out IntPtr fg) { throw new NotSupportedException(); }
'@
if ($Pipe) {
    $code += @'
    static int sends, releases;
    static bool held;
    static Request HandleAction(Request req) {
        if (GetString(req, "action", "") == "drag") {
            held = true;
            bool wake = GetBool(req, "wake", false);
            Emit(new Request { { "event", "pet_action" }, { "action", "fixture_drag_started" } });
            int steps = GetInt(req, "steps", -1);
            if (steps < -1 || steps > 100) throw new ArgumentOutOfRangeException("steps");
            int count = steps == -1 ? 4 : steps + 2;
            for (int i = 0; i < count; i++) {
                int ms = i == 0 ? 20 : (steps >= 0 && i == count - 1 ? 18 : 8);
                if (wake) WaitInputDelay(ms);
                else Thread.Sleep(ms);
                CheckInputDeadline();
            }
            held = false;
        }
        CheckInputDeadline();
        sends++;
        return new Request { { "ok", true } };
    }
    static bool ReleaseAllInputs() {
        if (held) releases++;
        held = false;
        return true;
    }
    static void Emit(Request result) {
        result["sends"] = sends;
        result["held"] = held;
        result["releases"] = releases;
        Console.WriteLine(Json.Serialize(result));
        Console.Out.Flush();
    }
    public static void RunPipe() {
        Emit(new Request { { "event", "ready" }, { "fixture", "simulated-input" } });
        ServeCommands();
    }
}
'@
    if ($code -match 'DllImport|\bextern\b|SendInput\(') { throw 'Unsafe extraction, refusing to compile' }
    Add-Type -TypeDefinition $code -ReferencedAssemblies System,System.Core,System.Web.Extensions
    [ReaderBench]::RunPipe()
    return
}
$code += @'
    static readonly ManualResetEventSlim blocked = new ManualResetEventSlim();
    static readonly ManualResetEventSlim queued = new ManualResetEventSlim();
    static readonly ManualResetEventSlim finished = new ManualResetEventSlim();
    static readonly ConcurrentQueue<string> trace = new ConcurrentQueue<string>();
    static int dispatcher, line;
    static string scenario;
    static long deadline;

    // The second read waits until action 2 is executing. The action itself
    // cannot advance until the reader has ingested the entire remaining queue.
    static class Console {
        public static string ReadLine() {
            if (Thread.CurrentThread.ManagedThreadId == dispatcher) {
                trace.Enqueue("reader-on-dispatcher");
                return null;
            }
            int id = ++line;
            if (id == 3 && !blocked.Wait(3000)) {
                trace.Enqueue("dispatcher-stalled");
                return null;
            }
            if (id == 6 && scenario != "overflow") {
                if (scenario == "eof") return null;
                if (scenario == "io") throw new IOException();
                if (scenario != "shutdown") {
                    queued.Set();
                    if (!finished.Wait(3000)) throw new IOException();
                }
                return "{\"id\":6,\"cmd\":\"shutdown\"}";
            }
            if (id > 259) return null;
            return new JavaScriptSerializer().Serialize(new Request {
                { "id", id }, { "guardId", 1 }, { "cmd", id != 4 ? "act" : scenario == "cancel" ? "cancel_inputs" : "ping" },
                { "action", id == 2 ? "drag" : "click" }, { "inputDeadlineMs", deadline }
            });
        }
    }
    static void Record(string value) {
        if (Thread.CurrentThread.ManagedThreadId != dispatcher) trace.Enqueue("wrong-thread");
        trace.Enqueue(value);
    }
    static Request HandleAction(Request req) {
        int id = GetInt(req, "id", 0);
        if (id == 2) {
            Record("drag-start");
            blocked.Set();
            if (scenario == "control" || scenario == "cancel") {
                if (!queued.Wait(3000)) throw new TimeoutException();
            } else if (!SpinWait.SpinUntil(() => _inputStreamFailure != null, 3000)) throw new TimeoutException();
        }
        CheckInputDeadline();
        Record("send-" + id);
        return new Request { { "ok", true } };
    }
    static bool ReleaseAllInputs() {
        Record("release");
        return true;
    }
    static void Emit(Request result) {
        string status = GetBool(result, "ok", false) ? "ok" : GetString(result, "error", "unknown");
        if (GetBool(result, "released", false)) status += "-released";
        Record("ack-" + GetInt(result, "id", 0) + "-" + status);
        if (GetInt(result, "id", 0) == 5) finished.Set();
    }
    public static string[] Run(string mode) {
        dispatcher = Thread.CurrentThread.ManagedThreadId;
        _running = 1;
        _inputStreamFailure = null;
        HandleCommand("arm_guard", new Request { { "id", 1 }, { "nativeTakeover", true } });
        string ignored;
        while (trace.TryDequeue(out ignored)) {}
        blocked.Reset();
        queued.Reset();
        finished.Reset();
        line = 1;
        scenario = mode;
        deadline = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 10000;
        ServeCommands();
        if (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() >= deadline) throw new TimeoutException();
        return trace.ToArray();
    }
}
'@
if ($code -match 'DllImport|\bextern\b|System\.Console|SendInput\(') { throw 'Unsafe extraction, refusing to compile' }
Add-Type -TypeDefinition $code -ReferencedAssemblies System,System.Core,System.Web.Extensions
$control = [ReaderBench]::Run('control')
$cancelled = [ReaderBench]::Run('cancel')
if (($control -join ',') -cne 'drag-start,send-2,ack-2-ok,send-3,ack-3-ok,ack-4-ok,send-5,ack-5-ok,ack-6-ok') {
    throw "Unexpected control trace $control"
}
if (($cancelled -join ',') -cne 'drag-start,release,ack-2-input_cancelled-released,release,ack-3-input_cancelled-released,release,ack-4-ok-released,send-5,ack-5-ok,ack-6-ok') {
    throw "Unexpected cancellation trace $cancelled"
}
$failures = [ordered]@{}
foreach ($mode in 'eof','io','shutdown','overflow') {
    $failure = switch ($mode) {
        'overflow' { 'input_queue_full-released' }
        'shutdown' { 'input_shutdown-released,ack-6-ok' }
        default { 'input_disconnected-released' }
    }
    $trace = [ReaderBench]::Run($mode)
    if (($trace -join ',') -cne "drag-start,release,ack-2-$failure") {
        throw "Unexpected $mode trace $trace"
    }
    $failures[$mode] = $trace
}
for ($iteration = 1; $iteration -lt $Repeat; ++$iteration) {
    foreach ($mode in 'control','cancel','eof','io','shutdown','overflow') {
        $expected = if ($mode -eq 'control') { $control } elseif ($mode -eq 'cancel') { $cancelled } else { $failures[$mode] }
        if (([ReaderBench]::Run($mode) -join ',') -cne ($expected -join ',')) {
            throw "Inconsistent $mode trace on repeat $iteration"
        }
    }
}
[pscustomobject]@{
    scope = 'Production concurrent reader and serial dispatcher with in-memory lines, fake drag, clicks and release.'
    passed = 6
    repeats = $Repeat
    control = $control
    cancelled = $cancelled
    interruptions = $failures
} | ConvertTo-Json -Depth 3
