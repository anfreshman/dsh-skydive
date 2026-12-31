# Windows PowerShell 5.1. Exercise production hook callbacks and input accounting
# with synchronous in-memory hook delivery. No daemon, OS input or desktop.
$ErrorActionPreference = 'Stop'
$src = Get-Content -LiteralPath (Join-Path $PSScriptRoot '../native/SkydiveNative.cs') -Raw -Encoding UTF8
function Get-NativeSection([string]$start, [string]$end) {
    $a = $src.IndexOf($start, [StringComparison]::Ordinal)
    if ($a -lt 0) { throw "Missing $start" }
    $b = $src.IndexOf($end, $a, [StringComparison]::Ordinal)
    if ($b -le $a) { throw "Missing $end" }
    $src.Substring($a, $b - $a)
}
$code = @"
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Threading;
using System.Runtime.InteropServices;
using Request = System.Collections.Generic.Dictionary<string, object>;
#pragma warning disable 0414, 0649, 0420
public static class TakeoverBench {
    $(Get-NativeSection 'private static readonly object GuardLock' 'private static int _currentFrameGen')
    $(Get-NativeSection 'private static volatile int _petVisible' 'private static DesktopPetHost')
    $(Get-NativeSection 'private const int WH_KEYBOARD_LL' '[DllImport')
    $(Get-NativeSection 'private const uint MAPVK_VK_TO_VSC' ';');
    $(Get-NativeSection 'private static readonly Dictionary<string, ushort> KeyMap' 'private static readonly HashSet<ControlType> InteractiveTypes')
    $(Get-NativeSection 'private static IntPtr KeyboardHookCallback' 'private static void FlushPreempts')
    $(Get-NativeSection 'private static void ResetMouseAnchorAfterInject' 'private static Dictionary<string, object> HandleCommand')
    $(Get-NativeSection 'private static void MoveNorm' 'private static IntPtr GetFocusedChildHwnd')
    $(Get-NativeSection 'private static IntPtr TryGetFocusedChildHwnd' 'private static bool IsFocusedControlPasswordOrConsole')
    $(Get-NativeSection 'private static void SendUnicodeTextRaw' 'private static ImageCodecInfo FindJpegCodec')
    $(Get-NativeSection 'private static void SendTextRobust' 'private static void SendUnicodeText')
    $(Get-NativeSection 'private static void SendClipboardPaste' 'private static void SendTextRobust')
    $(Get-NativeSection 'private static int ClampNorm' 'private static Dictionary<string, object> HandlePetUpdate')

    static Request Command(string command, Request req) {
        switch (command) {
            $(Get-NativeSection 'case "arm_guard":' 'case "capture":')
            $(Get-NativeSection 'case "act":' 'case "pet_update":')
            default: throw new ArgumentException(command);
        }
    }
    static Request HandleAction(Request req) {
        string action = GetString(req, "action", "");
        $(Get-NativeSection 'Interlocked.Exchange(ref _injecting, 1);' 'case "select_option":')
            $(Get-NativeSection 'case "drag":' 'case "scroll":')
            $(Get-NativeSection 'case "type":' 'case "wait":')
            case "combo": SendKeyCombo("ctrl+v"); break;
            default: throw new ArgumentException(action);
        }
        CheckTakeover();
        CheckInputCancellation();
        ResetMouseAnchorAfterInject(120);
        } finally { Interlocked.Exchange(ref _injecting, 0); }
        return new Request { { "ok", true } };
    }
"@
$code += @'
    static IntPtr _kbHook = new IntPtr(1), _msHook = new IntPtr(2);
    static IntPtr fakeFg = new IntPtr(100), fakeFocus = new IntPtr(200);
    const uint WM_IME_CONTROL = 0, SMTO_ABORTIFHUNG = 0;
    const int IMC_GETOPENSTATUS = 1, IMC_SETOPENSTATUS = 2, IMC_GETCONVERSIONMODE = 3;
    static bool usePaste = false, changeFocusDuringPaste = false, useTrackedPaste = false;
    static IntPtr GetForegroundWindow() { return fakeFg; }
    struct GUITHREADINFO { public int cbSize; public IntPtr hwndFocus; }
    static bool queryFails, loseForeground;
    static uint fakeTid;
    static int focusQueryDelayMs;
    static IntPtr fakeClipboardOwner = new IntPtr(53);
    static uint fakeClipboardSequence = 9;
    static IntPtr GetClipboardOwner() { return fakeClipboardOwner; }
    static uint GetClipboardSequenceNumber() { return fakeClipboardSequence; }
    static uint fakePid = 17;
    static uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid) { pid = fakePid; return fakeTid; }
    static bool GetGUIThreadInfo(uint tid, ref GUITHREADINFO info) {
        Thread.Sleep(focusQueryDelayMs);
        info.hwndFocus = fakeFocus;
        if (loseForeground) fakeFg = new IntPtr(101);
        return !queryFails;
    }
    static bool IsFocusedControlPasswordOrConsole() { return false; }
    static bool TryPasteTextViaClipboard(string text, int settleMs) {
        if (!usePaste) return false;
        if (useTrackedPaste) SendClipboardPaste(new IntPtr(53), 9);
        else SendKeyCombo("ctrl+v");
        Thread.Sleep(settleMs);
        if (changeFocusDuringPaste) { fakeFocus = new IntPtr(201); changeFocusDuringPaste = false; }
        return true;
    }
    static IntPtr fakeImeWnd = new IntPtr(300);
    static bool fakeImeAvailable = true, failImeSet, failImeRestore, fakeImeSetResultZero;
    static int ignoreImeSetCall;
    static int fakeImeOpen = 1, fakeImeMode = 7, imeSetCalls;
    static IntPtr ImmGetDefaultIMEWnd(IntPtr focus) { return fakeImeAvailable && focus != IntPtr.Zero ? fakeImeWnd : IntPtr.Zero; }
    static IntPtr SendMessageTimeout(IntPtr hwnd, uint msg, IntPtr w, IntPtr l, uint flags, uint timeout, out IntPtr result) {
        result = IntPtr.Zero;
        if (msg != WM_IME_CONTROL || hwnd != fakeImeWnd) throw new Exception("wrong IME target");
        if (w.ToInt32() == IMC_GETOPENSTATUS) result = new IntPtr(fakeImeOpen);
        else if (w.ToInt32() == IMC_GETCONVERSIONMODE) result = new IntPtr(fakeImeMode);
        else if (w.ToInt32() == IMC_SETOPENSTATUS) {
            imeSetCalls++;
            result = fakeImeSetResultZero ? IntPtr.Zero : new IntPtr(1);
            if (failImeSet || (failImeRestore && l.ToInt32() == 1)) return IntPtr.Zero;
            if (imeSetCalls != ignoreImeSetCall) fakeImeOpen = l.ToInt32();
        } else throw new Exception("unexpected IME operation");
        return new IntPtr(1);
    }
    static Rectangle _lastMonitorBounds = new Rectangle(0, 0, 1001, 1001);
    class Overlay { public void Clear(string name) {} }
    static Overlay _overlayHost = null;
    static long nowMs = 5000;
    static class DateTimeOffset {
        public static Clock UtcNow = new Clock();
        public class Clock { public long ToUnixTimeMilliseconds() { return nowMs; } }
    }
    static class Thread { public static void Sleep(int ms) { nowMs += ms; } }
    static class Monitor {
        public static bool Wait(object gate, int ms) { Thread.Sleep(ms); return false; }
        public static void PulseAll(object gate) { }
    }
    static Queue<WaitCallback> queue = new Queue<WaitCallback>();
    static class ThreadPool {
        public static void QueueUserWorkItem(WaitCallback work) { queue.Enqueue(work); }
    }
    static List<Request> notices = new List<Request>();
    static void FlushPreempts() {
        while (PendingPreempts.Count > 0) notices.Add(PendingPreempts.Dequeue());
    }
    static void Drain() { while (queue.Count > 0) queue.Dequeue()(null); }
    static HashSet<int> held = new HashSet<int>();
    static short GetAsyncKeyState(int id) { return held.Contains(id) ? short.MinValue : (short)0; }
    static int GetSystemMetrics(int id) { return id >= SM_CXVIRTUALSCREEN ? 1001 : 0; }
    static int keyMapDelayMs;
    static uint MapVirtualKey(uint vk, uint mode) { Thread.Sleep(keyMapDelayMs); return vk; }
    static IntPtr CallNextHookEx(IntPtr hook, int n, IntPtr w, IntPtr l) { return IntPtr.Zero; }

    static bool Deliver(int msg, object info) {
        IntPtr p = Marshal.AllocHGlobal(Marshal.SizeOf(info));
        try {
            Marshal.StructureToPtr(info, p, false);
            IntPtr result = info is KBDLLHOOKSTRUCT ?
                KeyboardHookCallback(0, new IntPtr(msg), p) :
                MouseHookCallback(0, new IntPtr(msg), p);
            return result == IntPtr.Zero;
        } finally { Marshal.FreeHGlobal(p); }
    }
    static void Key(uint vk) {
        if (!Deliver(WM_KEYDOWN, new KBDLLHOOKSTRUCT { vkCode = vk }))
            throw new Exception("external key swallowed");
        held.Add(NormalizeKey((int)vk));
    }
    static void Mouse(int msg, int x = 0) {
        if (!Deliver(msg, new MSLLHOOKSTRUCT { pt = new POINT { x = x } }))
            throw new Exception("external mouse swallowed");
    }

    // Simulated OS acceptance and delivery are separate. Even a suppressed
    // event counts towards the accepted prefix, never towards observed output.
    static List<string> delivered = new List<string>();
    static int limit = -1, calls, refusals;
    static Action<int, int> before, after;
    static uint SendInput(uint count, INPUT[] inputs, int size) {
        int call = ++calls;
        if (refusals > 0) { refusals--; return 0; }
        int n = limit < 0 ? inputs.Length : Math.Min(limit, inputs.Length);
        limit = -1;
        for (int i = 0; i < n; ++i) {
            if (before != null) before(call, i);
            INPUT input = inputs[i];
            int id = InputId(input);
            bool up = IsRelease(input);
            bool allowed;
            if (input.type == INPUT_KEYBOARD) {
                var k = input.u.ki;
                allowed = Deliver(up ? WM_KEYUP : WM_KEYDOWN, new KBDLLHOOKSTRUCT {
                    vkCode = (uint)(id >= 256 ? 0xE7 : k.wVk == VK_CONTROL ? 0xA2 : k.wVk),
                    scanCode = k.wScan, flags = LLKHF_INJECTED, dwExtraInfo = k.dwExtraInfo });
            } else {
                var m = input.u.mi;
                int msg = id == 1 ? (up ? WM_LBUTTONUP : WM_LBUTTONDOWN) :
                    id == 2 ? (up ? WM_RBUTTONUP : WM_RBUTTONDOWN) :
                    id == 4 ? (up ? WM_MBUTTONUP : WM_MBUTTONDOWN) : WM_MOUSEMOVE;
                allowed = Deliver(msg, new MSLLHOOKSTRUCT {
                    pt = new POINT { x = (int)Math.Round(m.dx * 1000.0 / 65535),
                                     y = (int)Math.Round(m.dy * 1000.0 / 65535) },
                    flags = LLMHF_INJECTED, dwExtraInfo = m.dwExtraInfo });
            }
            if (allowed) delivered.Add(id == 0 ? "move" : (up ? "-" : "+") + id);
            if (after != null) after(call, i);
        }
        return (uint)n;
    }

    static List<string> passed = new List<string>();
    static void Check(bool ok, string name) {
        if (!ok) throw new Exception(name + " failed, output=" + Output);
        passed.Add(name);
    }
    static string Output { get { return string.Join(",", delivered); } }
    static bool Clean() { return OwnedReleases.Count == 0 && Array.IndexOf(Reserved, 1) == -1; }
    static Request Arm(int id = 41, bool enabled = true) {
        return Command("arm_guard", new Request { {"id", id}, {"nativeTakeover", enabled}, {"mouseThresholdPx", 40} });
    }
    static void Start(bool enabled = true) {
        before = after = null;
        fakeFg = new IntPtr(100); fakeFocus = new IntPtr(200);
        fakeTid = 42; fakePid = 17; queryFails = loseForeground = false;
        focusQueryDelayMs = keyMapDelayMs = 0;
        usePaste = changeFocusDuringPaste = useTrackedPaste = false;
        fakeImeWnd = new IntPtr(300); fakeImeAvailable = false; failImeSet = false; failImeRestore = false;
        fakeImeOpen = 1; fakeImeMode = 7; imeSetCalls = 0; fakeImeSetResultZero = false;
        ignoreImeSetCall = 0;
        Drain();
        if (!Clean()) throw new Exception("unexpected residual ownership");
        held.Clear(); delivered.Clear(); notices.Clear(); calls = 0;
        if (!(bool)Arm(41, enabled)["ok"]) throw new Exception("arm failed");
    }
    static Request Act(string action, int id = 41) {
        Request req = new Request { {"action", action}, {"x2", 900} };
        if (id != 0) req["guardId"] = id;
        return Command("act", req);
    }
    static Request TypeText(string text, long budget, bool enter = false) {
        return Command("act", new Request {
            {"action", "type"}, {"text", text}, {"guardId", 41}, {"enter", enter},
            {"inputDeadlineMs", nowMs + budget}, {"expectedFgHandle", "100"}
        });
    }
    static Request TimedAct(string action, long budget) {
        return Command("act", new Request {
            {"action", action}, {"guardId", 41}, {"inputDeadlineMs", nowMs + budget},
            {"combo", "ctrl+v"}, {"x", 200}, {"y", 300}, {"x2", 900}
        });
    }
    static Request QueuedAct(string action, int id = 51, int guard = 41) {
        return Command("act", new Request {
            {"action", action}, {"id", id}, {"guardId", guard}, {"inputDeadlineMs", nowMs + 5000},
            {"combo", "ctrl+v"}, {"text", "abc"}, {"expectedFgHandle", "100"}, {"x2", 900}
        });
    }
    // Simulate the reader seeing a later cancellation while the serial worker
    // is still busy. The serial acknowledgment is deliberately a separate step.
    static Request ReadCancel(int id = 52, int guard = 41) {
        var req = new Request { {"cmd", "cancel_inputs"}, {"id", id}, {"guardId", guard} };
        ObserveInputCancel(req);
        return req;
    }
    static void TestInputCancellation() {
        foreach (string action in new [] { "key", "click", "type", "drag" }) {
            Start();
            Check((bool)QueuedAct(action)["ok"] && calls > 0 && Clean(),
                "unexpired queued " + action + " sends input without cancellation");
            Start();
            Request cancel = ReadCancel();
            Request result = QueuedAct(action);
            Check(Error(result, "input_cancelled") && (bool)result["released"] &&
                calls == 0 && Clean(), "reader blocks queued " + action + " before deadline and serial acknowledgment");
            Request ack = Command("cancel_inputs", cancel);
            Check((bool)ack["ok"] && (bool)ack["released"] && calls == 0 && Clean(),
                "serial cancellation acknowledges " + action + " without synthetic input");
        }
        Start();
        Request earlier = ReadCancel(48);
        Request later = ReadCancel(52);
        Check((bool)Command("cancel_inputs", earlier)["ok"] &&
            Error(QueuedAct("key"), "input_cancelled") && calls == 0 && Clean(),
            "older serial acknowledgment cannot erase a newer cancellation");
        Check((bool)Command("cancel_inputs", later)["ok"] && (bool)QueuedAct("key", 53)["ok"] &&
            Output == "+17,+86,-86,-17" && Clean(), "fresh action runs under the same guard after cancellation");
        Start();
        fakeImeAvailable = true;
        bool releasedBeforeRestore = false;
        after = (call, i) => {
            if (call == 1) ReadCancel();
            if (call == 2) releasedBeforeRestore = fakeImeOpen == 0;
        };
        long downAt = nowMs;
        Request enter = Command("act", new Request {
            {"action", "type"}, {"id", 51}, {"guardId", 41}, {"enter", true}
        });
        Check(Error(enter, "input_cancelled") && (bool)enter["released"] &&
            releasedBeforeRestore && nowMs == downAt && Output == "+13,-13" && fakeImeOpen == 1 && Clean(),
            "cancelled single key releases before IME restoration without waiting out its hold");
        Start();
        // Both immediate cleanup and the outer action handler try to release.
        after = (call, i) => { if (call == 1) { ReadCancel(); refusals = 2; } };
        Request blockedKey = Command("act", new Request {
            {"action", "key"}, {"id", 51}, {"guardId", 41}, {"combo", "enter"}
        });
        Check(Error(blockedKey, "input_release_failed") && !(bool)blockedKey["released"] &&
            Output == "+13" && IsReserved(13), "cancelled single key reports an unconfirmed release");
        Check((bool)Command("cancel_inputs", ReadCancel(53))["ok"] && Output == "+13,-13" && Clean(),
            "cancel retry releases the held key exactly once");
        Start();
        after = (call, i) => { if (call == 1 && i == 1) ReadCancel(); };
        fakeImeAvailable = true;
        Request text = QueuedAct("type");
        Check(Error(text, "input_cancelled") && (bool)text["released"] && Output == "+353,-353" &&
            fakeImeOpen == 1 && imeSetCalls == 2 && Clean(), "cancel between characters restores IME and blocks remaining text");
        Start();
        after = (call, i) => { if (call == 1 && i == 1) ReadCancel(); };
        fakeImeAvailable = true; failImeRestore = true;
        Check(Error(QueuedAct("type"), "input_ime_restore_unconfirmed") &&
            Output == "+353,-353" && Clean(), "cancellation cannot mask a failed IME restore");
        Start();
        usePaste = useTrackedPaste = true;
        after = (call, i) => { if (call == 1) ReadCancel(); };
        Request paste = QueuedAct("type");
        Check(Error(paste, "input_cancelled") && (bool)paste["released"] && Output == "+17,-17" && Clean(),
            "cancel during paste releases Ctrl without sending V");
        Start();
        after = (call, i) => { if (call == 3) ReadCancel(); };
        Request drag = QueuedAct("drag");
        Check(Error(drag, "input_cancelled") && (bool)drag["released"] &&
            Output == "move,+1,move,-1" && Clean(), "cancel during drag stops movement and releases the owned button");
        Start();
        after = (call, i) => { if (call == 3) ReadCancel(); };
        before = (call, i) => { if (call == 4) Mouse(WM_LBUTTONDOWN); };
        Request claimed = QueuedAct("drag");
        Drain();
        Check(Error(claimed, "input_cancelled") && Output == "move,+1,move" && Clean(),
            "human press during cancellation cleanup suppresses synthetic button up");
        Start();
        Request retry = null;
        after = (call, i) => { if (call == 3) { retry = ReadCancel(); limit = 0; } };
        Request blocked = QueuedAct("drag");
        Check(Error(blocked, "input_cancelled") && !(bool)blocked["released"] &&
            Output == "move,+1,move" && IsReserved(1), "failed cancellation cleanup retains the button");
        limit = 0;
        Request failed = Command("cancel_inputs", retry);
        Check(Error(failed, "input_release_failed") && !(bool)failed["released"] && IsReserved(1),
            "serial cancellation cannot confirm a failed release");
        Check((bool)Command("cancel_inputs", ReadCancel(53))["ok"] &&
            (bool)Command("release_inputs", new Request())["ok"] && Output == "move,+1,move,-1" && Clean(),
            "retry releases the owned button exactly once");
        Start();
        Check((bool)QueuedAct("mouse_down")["ok"] && IsReserved(1), "button held across commands before cancellation");
        Request release = ReadCancel();
        Check(Output == "+1" && IsReserved(1) && (bool)Command("cancel_inputs", release)["ok"] &&
            Output == "+1,-1" && Clean(), "only serial cancellation releases a previously held button");
        Start();
        ReadCancel();
        Check((bool)Arm(60)["ok"] && (bool)QueuedAct("mouse_down", 61, 60)["ok"], "replacement guard accepts new button down");
        Request stale = ReadCancel(64, 41);
        Check(!(bool)Command("cancel_inputs", stale)["ok"] && Output == "+1" && IsReserved(1),
            "stale cancellation cannot release a new guard's button");
        Check((bool)QueuedAct("mouse_up", 62, 60)["ok"] && Output == "+1,-1" && Clean(),
            "stale cancellation cannot revoke the replacement guard's input");
    }
    static bool Error(Request result, string error) {
        return !(bool)result["ok"] && (string)result["error"] == error;
    }
    static bool Cancelled(Action action, string reason) {
        try { action(); }
        catch (OperationCanceledException ex) { return ex.Message == reason; }
        return false;
    }
    static Request CloseWindow(string expectedHandle, int expectedPid) {
        return Command("act", new Request {
            {"action", "key"}, {"combo", "ctrl+w"}, {"guardId", 41},
            {"expectedFgHandle", expectedHandle}, {"expectedFgPid", expectedPid}
        });
    }
    public static string[] Run() {
        TestInputCancellation();
        Start();
        fakeImeAvailable = true;
        IntPtr imeWnd; int imeOpen, imeMode;
        bool imeChanged = SuspendForegroundIme(out imeWnd, out imeOpen, out imeMode);
        Check(imeChanged && imeWnd == fakeImeWnd && imeOpen == 1 && imeMode == 7 && fakeImeOpen == 0 && imeSetCalls == 1,
            "IME open state suspended while conversion mode is preserved");
        RestoreForegroundIme(imeWnd, imeOpen, imeMode);
        Check(fakeImeOpen == 1 && imeSetCalls == 2, "IME restored for unchanged focus target");
        Start();
        fakeImeAvailable = true; fakeImeSetResultZero = true;
        imeChanged = SuspendForegroundIme(out imeWnd, out imeOpen, out imeMode);
        Check(imeChanged && fakeImeOpen == 0 && imeSetCalls == 1,
            "IME suspension accepts zero setter result when read-back confirms state");
        RestoreForegroundIme(imeWnd, imeOpen, imeMode);
        Check(fakeImeOpen == 1 && imeSetCalls == 2,
            "IME restoration accepts zero setter result when read-back confirms state");
        Start();
        fakeImeAvailable = true;
        imeChanged = SuspendForegroundIme(out imeWnd, out imeOpen, out imeMode);
        fakeFocus = new IntPtr(201);
        RestoreForegroundIme(imeWnd, imeOpen, imeMode);
        Check(imeChanged && fakeImeOpen == 0 && imeSetCalls == 1, "IME not restored to a changed focus target");
        Start();
        fakeImeAvailable = true;
        imeChanged = SuspendForegroundIme(out imeWnd, out imeOpen, out imeMode);
        fakeImeOpen = 1;
        RestoreForegroundIme(imeWnd, imeOpen, imeMode);
        Check(imeChanged && fakeImeOpen == 1 && imeSetCalls == 1, "IME restore preserves a user reopen");
        Start();
        fakeImeAvailable = true;
        after = (call, i) => { fakeImeWnd = new IntPtr(301); };
        Check((bool)TypeText("a", 500)["ok"] && imeSetCalls == 1 && Output == "+353,-353" && Clean(),
            "replacement IME on the same focus is untouched");
        Start();
        fakeImeAvailable = true; failImeSet = true;
        Check(Error(TypeText("a", 500), "input_ime_unconfirmed") && calls == 0 && imeSetCalls == 1 && Clean(),
            "unconfirmed IME suspension blocks the text");
        Start();
        fakeImeAvailable = usePaste = true; ignoreImeSetCall = 1;
        Check(Error(TypeText("abc", 500), "input_ime_unconfirmed") && fakeImeOpen == 1 && calls == 0 && Clean(),
            "acknowledged but ineffective IME suspension blocks paste");
        Start();
        fakeImeAvailable = usePaste = true; ignoreImeSetCall = 2;
        Check(Error(TypeText("abc", 500), "input_ime_restore_unconfirmed") && fakeImeOpen == 0 &&
            Output == "+17,+86,-86,-17" && Clean(), "ineffective IME restore reports failure without replaying paste");
        Start();
        fakeImeAvailable = true; fakeImeOpen = 0;
        Check((bool)TypeText("a", 500)["ok"] && imeSetCalls == 0 && Output == "+353,-353" && Clean(),
            "initially closed IME is untouched");
        Start();
        fakeImeAvailable = true; failImeRestore = true;
        Check(Error(TypeText("a", 500), "input_ime_restore_unconfirmed") && fakeImeOpen == 0 &&
            Output == "+353,-353" && Clean(), "restore timeout fails closed");
        Start();
        fakeImeAvailable = true;
        after = (call, i) => { if (i == 1) queryFails = true; };
        Check(Error(TypeText("a", 500), "input_ime_restore_unconfirmed") && fakeImeOpen == 0 &&
            Output == "+353,-353" && Clean(), "restore query failure fails closed");
        Start();
        fakeImeAvailable = true;
        after = (call, i) => { if (i == 1) Key(65); };
        Check(Error(TypeText("ab", 500), "input_preempted") && fakeImeOpen == 1 && imeSetCalls == 2 &&
            Output == "+353,-353" && Clean(), "takeover restores IME without sending another character");
        Start();
        fakeImeAvailable = true; failImeRestore = true;
        after = (call, i) => { if (i == 1) Key(65); };
        Check(Error(TypeText("ab", 500), "input_preempted") && fakeImeOpen == 0 &&
            Output == "+353,-353" && Clean(), "preemption error wins over restore failure");
        Start();
        Check((bool)CloseWindow("100", 17)["ok"] && Output == "+17,+87,-87,-17" && Clean(), "matching foreground HWND and PID accepted");
        Start();
        fakeFg = new IntPtr(101);
        Check(Error(CloseWindow("100", 17), "fg_window_changed") && calls == 0 && Clean(), "same-PID foreground HWND switch rejected");
        Check((bool)CloseWindow("101", 17)["ok"] && Output == "+17,+87,-87,-17" && Clean(), "updated HWND in same PID accepted");
        Start();
        fakePid = 18;
        Check(Error(CloseWindow("100", 17), "fg_window_changed") && calls == 0 && Clean(), "different foreground PID rejected");
        Check((bool)CloseWindow("", 18)["ok"] && Output == "+17,+87,-87,-17" && Clean(), "PID-only foreground guard accepted");
        Start();
        Check(Error(TypeText("abc", 0), "input_deadline_exceeded") && calls == 0 && Clean(),
            "queued typing at deadline produces no input");
        Check((bool)Act("move")["ok"] && Output == "move", "expired deadline cleared for next action");
        foreach (string action in new [] { "move", "key", "drag", "click", "mouse_down" }) {
            Start();
            Request timeout = TimedAct(action, 0);
            Check(Error(timeout, "input_deadline_exceeded") && (bool)timeout["released"] &&
                calls == 0 && Clean(), "queued " + action + " at deadline sends nothing");
        }
        Check((bool)TimedAct("key", 500)["ok"] && Output == "+17,+86,-86,-17" && Clean(),
            "fresh combo accepted after expired actions");
        Start();
        keyMapDelayMs = 1;
        Check(Error(TimedAct("key", 2), "input_deadline_exceeded") && calls == 0 && Clean(),
            "combo expires during key mapping before OS submission");
        Start();
        long beganAt = nowMs;
        Request singleKey = new Request { {"action", "key"}, {"combo", "enter"},
            {"guardId", 41}, {"inputDeadlineMs", nowMs + 1} };
        Check((bool)Command("act", singleKey)["ok"] && nowMs - beganAt == 28 &&
            Output == "+13,-13" && Clean(),
            "single key keeps its normal hold and releases even if its deadline passes");
        Start();
        beganAt = nowMs;
        Check(Error(TimedAct("click", 1), "input_deadline_exceeded") && nowMs - beganAt == 1 &&
            Output == "move" && Clean(), "click positioning wait ends at deadline before button down");
        Start();
        beganAt = nowMs;
        Request untimedClick = new Request { {"action", "click"}, {"guardId", 41}, {"x", 200}, {"y", 300} };
        Check((bool)Command("act", untimedClick)["ok"] && nowMs - beganAt == 12 && Output == "move,+1,-1" && Clean(),
            "click without a deadline keeps the normal positioning wait");
        Start();
        Check(Error(TimedAct("double_click", 36), "input_deadline_exceeded") &&
            Output == "move,+1,-1" && Clean(), "expired double click stops after first complete click");
        Start();
        Check(Error(TimedAct("drag", 15), "input_deadline_exceeded") && Output == "move" && Clean(),
            "drag expires before button down");
        Start();
        beganAt = nowMs;
        Request dragTimeout = TimedAct("drag", 43);
        Check(Error(dragTimeout, "input_deadline_exceeded") && (bool)dragTimeout["released"] &&
            nowMs - beganAt == 43 && Output == "move,+1,move,-1" && Clean(),
            "drag wait ends at the deadline and releases only the owned button");
        Check((bool)TimedAct("move", 1)["ok"] && Output == "move,+1,move,-1,move" && Clean(),
            "next movement has its own deadline after a partial drag");
        Start();
        before = (call, i) => { if (call == 4) Mouse(WM_LBUTTONDOWN); };
        Request claimedDrag = TimedAct("drag", 43);
        Drain();
        Check(Error(claimedDrag, "input_deadline_exceeded") && Output == "move,+1,move" && Clean(),
            "human button press during deadline cleanup suppresses the synthetic release");
        Start();
        after = (call, i) => { if (call == 3) limit = 0; };
        Request blockedDrag = TimedAct("drag", 43);
        Check(Error(blockedDrag, "input_deadline_exceeded") && !(bool)blockedDrag["released"] &&
            Output == "move,+1,move" && IsReserved(1), "failed deadline cleanup retains button for retry");
        Request oldRequest = new Request { {"inputDeadlineMs", nowMs - 1} };
        Check((bool)Command("release_inputs", oldRequest)["ok"] && (bool)Command("release_inputs", oldRequest)["ok"] &&
            Output == "move,+1,move,-1" && Clean(), "release_inputs ignores stale deadlines and releases exactly once");
        Start();
        fakeFg = new IntPtr(101);
        Check(Error(TypeText("abc", 500), "input_focus_changed") && calls == 0, "foreground changed in queue");
        Start();
        fakeFocus = IntPtr.Zero;
        Check(Error(TypeText("abc", 500), "input_focus_changed") && calls == 0, "missing child blocks typing");
        Start();
        fakeTid = 0;
        Check(Error(TypeText("abc", 500), "input_focus_changed") && calls == 0, "unknown window thread blocks typing");
        Start();
        queryFails = true;
        Check(Error(TypeText("abc", 500), "input_focus_changed") && calls == 0, "failed focus query blocks typing");
        Start();
        loseForeground = true;
        Check(Error(TypeText("abc", 500), "input_focus_changed") && calls == 0, "foreground switch during query blocks typing");
        Start();
        after = (call, i) => { if (i == 1) queryFails = true; };
        Check(Error(TypeText("abc", 500), "input_focus_changed") && Output == "+353,-353" && Clean(),
            "lost focus information between Unicode sends");
        Start();
        after = (call, i) => { if (call == 1) focusQueryDelayMs = 50; };
        Check(Error(TypeText("ab", 50), "input_deadline_exceeded") && Output == "+353,-353" && Clean(),
            "deadline reached while verifying focus prevents the next character");
        Start();
        before = (call, i) => { if (call == 1 && i == 1) fakeFocus = new IntPtr(201); };
        Check(Error(TypeText("abc", 500), "input_focus_changed") && Output == "+353,-353" && Clean(),
            "child changed between Unicode sends");
        Start();
        Check(Error(TypeText("abcde", 2), "input_deadline_exceeded") && Output == "+353,-353,+354,-354" && Clean(),
            "Unicode stops at deadline between characters");
        Start();
        Act("mouse_down");
        Request expired = TypeText("abc", -1);
        Check(Error(expired, "input_deadline_exceeded") && (bool)expired["released"] && Output == "+1,-1" && Clean(),
            "queued deadline still releases owned button");
        Start();
        usePaste = changeFocusDuringPaste = true;
        Check(Error(TypeText("abc", 500, true), "input_focus_changed") && Output == "+17,+86,-86,-17" && Clean(),
            "focus switch after paste prevents Enter");
        Start();
        usePaste = true;
        Check(Error(TypeText("abc", 80, true), "input_deadline_exceeded") && Output == "+17,+86,-86,-17" && Clean(),
            "deadline during pre-Enter delay prevents submission");
        Start();
        before = (call, i) => { if (call == 1 && i == 0) fakeClipboardOwner = new IntPtr(54); };
        Check(Cancelled(() => SendClipboardPaste(new IntPtr(53), 9), "input_clipboard_changed") &&
            Output == "+17,-17" && Clean(), "clipboard change after Ctrl-down releases before V");
        fakeClipboardOwner = new IntPtr(53);
        Start();
        after = (call, i) => { if (call == 3) limit = 0; };
        Check(Cancelled(() => SendClipboardPaste(new IntPtr(53), 9), "input_release_failed") &&
            Output == "+17,+86,-86" && IsReserved(17) && ReleaseAllInputs() &&
            Output == "+17,+86,-86,-17" && Clean(), "failed paste release stops input and preserves Ctrl for retry");
        Start();
        after = (call, i) => { if (call == 2) fakeFg = new IntPtr(101); };
        Check((bool)TypeText("a", 26, true)["ok"] && Output == "+353,-353,+13,-13" && Clean(),
            "Enter release survives resulting focus change and deadline");
        Start();
        held.Add(VK_CONTROL);
        Check(Error(Act("move"), "input_already_held") && calls == 0, "pre-held control blocks movement");
        Start();
        held.Add(1);
        Check(Error(Act("move"), "input_already_held") && calls == 0, "pre-held button blocks movement");
        Start();
        SendTracked(new [] {MakeKeyInput(65, false)});
        Key(65); Drain();
        Check(Output == "+65" && Clean(), "physical key takes ownership before cleanup");
        Start();
        Act("mouse_down");
        before = (call, i) => Mouse(WM_LBUTTONDOWN);
        Check(ReleaseAllInputs() && Output == "+1" && Clean(), "physical press inside cleanup suppresses synthetic release");

        string[] prefix = {"", "+17,-17", "+17,+86,-86,-17", "+17,+86,-86,-17"};
        for (int i = 0; i < 4; ++i) {
            Start();
            limit = i;
            Request result = Act("combo");
            Check(Error(result, "input_incomplete") && (bool)result["released"] &&
                Output == prefix[i] && Clean(), "partial chord length " + i);
        }
        Start();
        Act("mouse_down");
        limit = 0;
        Check(!ReleaseAllInputs() && IsReserved(1) && OwnedReleases.Count == 1, "failed release retained");
        limit = 0;
        Check(Error(Arm(42), "input_release_failed"), "cannot arm over failed release");
        Check(ReleaseAllInputs() && Clean() && Output == "+1,-1", "retry releases exactly once");

        Start();
        before = (call, i) => { if (i == 1) Key(0xA2); };
        Check(Error(Act("combo"), "input_preempted") && Output == "+17" && Clean(), "physical left Ctrl wins inside chord");
        Start();
        before = (call, i) => { if (call == 4) Key(65); };
        Check(Error(Act("drag"), "input_preempted") && Output == "move,+1,move,-1" && Clean(),
            "interrupted drag blocks in-flight movement and releases only owned button");
        Check(Error(Act("move"), "input_guard_expired") && calls == 5, "cancelled queue blocked");
        Start();
        SendUnicodeTextRaw("\uD83D\uDE00");
        Check(calls == 1 && Output == "+55613,+57088,-55613,-57088" && Clean(), "surrogate pair packet order");
        Start();
        limit = 3;
        Check(Cancelled(() => SendUnicodeTextRaw("\uD83D\uDE00"), "input_incomplete") &&
            OwnedReleases.Count == 1 && ReleaseAllInputs() &&
            Output == "+55613,+57088,-55613,-57088" && Clean(), "partial surrogate pair release");

        Start();
        Check(Error(Act("move", 40), "input_guard_expired") && Error(Act("move", 0), "input_guard_expired")
            && calls == 0, "stale and missing guard IDs refused");
        Key(65);
        Arm(42);
        Act("mouse_down", 42);
        Drain();
        Check(IsReserved(1) && Output == "+1" && (int)notices[0]["guardId"] == 41, "late worker isolated");
        Check((bool)Command("disarm_guard", new Request())["ok"] && Clean() &&
            Error(Act("move", 42), "input_guard_expired"), "disarm seals old guard");
        Start();
        Key(VK_ESCAPE); Drain();
        Check((string)notices[0]["reason"] == "esc_abort", "escape abort");
        Start();
        _injecting = 1;
        Key(0xA2); Key(0xA0); Key(VK_SPACE);
        _injecting = 0;
        Drain();
        Check(notices.Count == 2 && (bool)notices[1]["upgrade"] &&
            (string)notices[1]["reason"] == "hotkey_abort", "stop chord upgrades pause");
        Start();
        Key(65); nowMs += 1201; Key(0xA2); Key(0xA0); Key(VK_SPACE); Drain();
        Check(notices.Count == 1, "expired stop chord ignored");
        Start();
        MoveNorm(100, 0); MoveNorm(500, 0);
        Mouse(WM_MOUSEMOVE, 520);
        MoveNorm(800, 0);
        Mouse(WM_MOUSEMOVE, 819);
        Check(_armed == 1, "synthetic displacement excluded");
        Mouse(WM_MOUSEMOVE, 820);
        Check(_armed < 0, "human displacement accumulated across synthetic motion");
        Start();
        Mouse(WM_MOUSEWHEEL);
        Check(_armed < 0, "wheel during grace");
        Start(false);
        Key(65); Mouse(WM_LBUTTONDOWN);
        Check((bool)Act("combo", 0)["ok"] && calls == 4 && Output == "+17,+86,-86,-17" && Clean(),
            "legacy grace and split combo without guard ID");
        _kbHook = IntPtr.Zero;
        Check(Error(Arm(), "input_guard_unavailable"), "missing hook refuses protection");
        return passed.ToArray();
    }
}
'@
if ($code -match 'DllImport|\bextern\b') { throw 'Unsafe extraction, refusing to compile' }
Add-Type -TypeDefinition $code -ReferencedAssemblies System.Drawing,System.Core,System
$cases = [TakeoverBench]::Run()
[pscustomobject]@{
    scope = 'Production guard, callbacks and send methods. Simulated OS, focus, IME, clipboard, clock and deferred workers.'
    passed = $cases.Count
    cases = $cases
} | ConvertTo-Json -Depth 3
