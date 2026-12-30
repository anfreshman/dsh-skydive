# Windows PowerShell 5.1. Extract only the transaction under test. Fake window,
# clipboard, memory handles and Ctrl+V. No WinForms or native imports.
$ErrorActionPreference = 'Stop'
$source = Get-Content -LiteralPath (Join-Path $PSScriptRoot '../native/SkydiveNative.cs') -Raw -Encoding UTF8
$a = $source.IndexOf('private sealed class ClipboardSnapshot')
$b = $source.IndexOf('private static void SendTextRobust(')
if ($a -lt 0 -or $b -le $a) { throw 'Clipboard method boundaries changed' }
$methods = $source.Substring($a, $b - $a)
if ($methods -match 'DllImport|extern |System.Windows|SendInput|CreateWindowEx') { throw 'Unexpected native dependency' }

$code = @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;
using System.Diagnostics;

public static class ClipboardChecks {
    $methods

    private const uint CF_BITMAP = 2, CF_DIB = 8, CF_UNICODETEXT = 13, CF_HDROP = 15, CF_DIBV5 = 17,
        GMEM_MOVEABLE = 2, CfPreferredDropEffect = 91, CfPng = 92, CfRtf = 93,
        CfExcludeMonitor = 94, CfCanHistory = 95;
    private static uint CfCanCloud { get { return scenario == "privacy-zero" ? 0u : 96u; } }
    private static readonly Dictionary<IntPtr, int> sizes = new Dictionary<IntPtr, int>();
    private static readonly Dictionary<uint, IntPtr> data = new Dictionary<uint, IntPtr>();
    private static int opens, closes, pastes, windows, clears, checks, restoreFailures, syntheticReleases;
    private static bool ctrlPressed;
    private static string scenario;
    private static uint sequence;
    private static IntPtr clipboardOwner, currentOpenOwner;
    private static bool locked;
    private const ushort VK_CONTROL = 17;
    private struct INPUT { public int value; }
    private static INPUT MakeKeyInput(ushort vk, bool keyUp) { return new INPUT { value = (keyUp ? -1 : 1) * vk }; }
    private static void SendTracked(INPUT[] inputs) {
        if (inputs.Length != 1) throw new Exception("unexpected input batch");
        int value = inputs[0].value;
        if (value == 17) {
            ctrlPressed = true;
            if (scenario == "change-before-v") WriteExternal("new");
        } else if (value == -17) {
            ctrlPressed = false;
            syntheticReleases++;
        } else if (value == 86) {
            Require(ctrlPressed && !locked && ReadText() == "temporary");
            Require(data.ContainsKey(CfExcludeMonitor) && data.ContainsKey(CfCanHistory) && data.ContainsKey(CfCanCloud));
            pastes++;
            if (scenario == "same-owner-edit") sequence++;
            if (scenario == "on-paste") WriteExternal("new");
            if (scenario == "interrupt") throw new OperationCanceledException("input_preempted");
        } else if (value == -86) {
            Require(ctrlPressed);
        } else throw new Exception("unexpected key " + value);
    }
    private static bool ReleaseAllInputs() {
        if (scenario == "release-failed" && syntheticReleases == 0) { syntheticReleases++; return false; }
        if (ctrlPressed) { ctrlPressed = false; syntheticReleases++; }
        return true;
    }
    private static void Require(bool ok) { if (!ok) throw new Exception("Failed: " + scenario); }
    private static void CheckTypeTarget() {
        CheckTakeover();
        if (scenario == "focus-before-clear" && locked || scenario == "focus-before-paste" && !locked)
            throw new OperationCanceledException("input_focus_changed");
    }
    private static class Environment { public static int TickCount; }
    private static class Thread {
        public static void Sleep(int ms) { Environment.TickCount = unchecked(Environment.TickCount + ms); }
    }

    private class CreateParams { public IntPtr Parent; }
    private class NativeWindow {
        public IntPtr Handle;
        public void CreateHandle(CreateParams p) {
            Require(p.Parent == new IntPtr(-3));
            Handle = new IntPtr(53);
            windows++;
        }
        public void DestroyHandle() { Handle = IntPtr.Zero; windows--; }
    }
    private static IntPtr GlobalAlloc(uint flags, UIntPtr size) {
        if (scenario == "alloc" && sizes.Count == 5) return IntPtr.Zero;
        IntPtr p = Marshal.AllocHGlobal((int)size);
        sizes.Add(p, (int)size);
        return p;
    }
    private static IntPtr GlobalLock(IntPtr p) { Require(sizes.ContainsKey(p)); return p; }
    private static void GlobalUnlock(IntPtr p) { Require(sizes.ContainsKey(p)); }
    private static UIntPtr GlobalSize(IntPtr p) { return (UIntPtr)sizes[p]; }
    private static void GlobalFree(IntPtr p) { Require(sizes.Remove(p)); Marshal.FreeHGlobal(p); }
    private static void Clear() {
        foreach (IntPtr p in data.Values) GlobalFree(p);
        data.Clear();
        sequence++;
    }
    private static void WriteExternal(string s) {
        Require(!locked);
        Clear();
        clipboardOwner = new IntPtr(99);
        byte[] bytes = Encoding.Unicode.GetBytes(s + "\0");
        var p = GlobalAlloc(2, (UIntPtr)bytes.Length);
        Marshal.Copy(bytes, 0, p, bytes.Length);
        data.Add(scenario == "unknown" || scenario == "unknown-multiline" ? 1000u : CF_UNICODETEXT, p);
        if (scenario == "restore-multiformat") { var extra = GlobalAlloc(2, (UIntPtr)bytes.Length); Marshal.Copy(bytes, 0, extra, bytes.Length); data.Add(CF_HDROP, extra); }
    }
    private static string ReadText() {
        foreach (uint fmt in new uint[] { CF_UNICODETEXT, 1000 })
            if (data.ContainsKey(fmt)) return Marshal.PtrToStringUni(data[fmt]);
        return "";
    }
    private static bool IsFocusedControlPasswordOrConsole() { return scenario == "password" || scenario == "password-multiline"; }
    private static void CheckTakeover() {
        checks++;
        if ((scenario == "takeover" && checks == 3) || (scenario == "early" && checks == 2))
            throw new OperationCanceledException("input_preempted");
    }
    private static bool OpenClipboard(IntPtr owner) {
        Require(owner == new IntPtr(53) && !locked);
        opens++;
        if (opens == 2 && (scenario == "restore-blocked" || scenario == "shared-budget")) Require(!ctrlPressed);
        if (scenario == "busy") return false;
        if (scenario == "retry" && opens == 2) { WriteExternal("new"); return false; }
        if (scenario == "restore-blocked" && opens >= 2) return false;
        if ((scenario == "restore-busy" || scenario == "shared-budget") && opens >= 2 && opens < 8) return false;
        locked = true;
        currentOpenOwner = owner;
        return true;
    }
    private static void CloseClipboard() {
        Require(locked);
        locked = false;
        if (++closes == 1 && scenario == "on-close") WriteExternal("new");
        else if (closes == 1 && scenario == "close-synthesized") sequence++;
    }
    private static int CountClipboardFormats() { Require(locked); return scenario == "count-mismatch" ? data.Count + 1 : data.Count; }
    private static uint EnumClipboardFormats(uint last) {
        Require(locked);
        bool next = last == 0;
        foreach (uint fmt in data.Keys) {
            if (next) return fmt;
            if (last == fmt) next = true;
        }
        return 0;
    }
    private static bool IsClipboardFormatAvailable(uint format) { Require(locked); return data.ContainsKey(format); }
    private static IntPtr GetClipboardData(uint fmt) { Require(locked); return data[fmt]; }
    private static bool EmptyClipboard() {
        Require(locked);
        if (scenario == "clear") return false;
        clears++;
        Clear();
        clipboardOwner = currentOpenOwner;
        return true;
    }
    private static IntPtr SetClipboardData(uint fmt, IntPtr p) {
        Require(locked && p != IntPtr.Zero && fmt != 0);
        if ((scenario == "write" && clears == 1 && fmt == CF_UNICODETEXT) ||
            (scenario == "privacy" && clears == 1 && fmt == CfCanCloud) ||
            ((scenario == "restore" || scenario == "shared-budget") && clears == 2) ||
            (scenario == "restore-multiformat" && clears == 2 && fmt == CF_UNICODETEXT && restoreFailures++ == 0) ||
            (scenario == "restore-transient" && clears == 2 && restoreFailures++ < 1)) return IntPtr.Zero;
        data.Add(fmt, p);
        sequence++;
        return p;
    }
    private static uint GetClipboardSequenceNumber() { return scenario == "zero" || scenario == "zero-after-close" && !locked ? 0u : sequence; }
    private static IntPtr GetClipboardOwner() { return clipboardOwner; }

    private static void Run(string name, string error, int expectedPastes, string after) {
        scenario = name;
        int start = Environment.TickCount = int.MaxValue - 100;
        opens = closes = pastes = clears = checks = restoreFailures = syntheticReleases = 0;
        ctrlPressed = false;
        sequence = 1;
        clipboardOwner = IntPtr.Zero;
        if (name != "empty") WriteExternal("original");
        string actual;
        string input = name == "password-multiline" || name == "unknown-multiline" ? "one\ntwo" : (name == "nul" ? "bad\0text" : "temporary");
        try { actual = TryPasteTextViaClipboard(input, 20) ? "ok" : "fallback"; }
        catch (OperationCanceledException ex) { actual = ex.Message; }
        Require(actual == error && expectedPastes == pastes && ReadText() == after);
        if (name == "shared-budget" || name == "restore-blocked")
            Require(unchecked(Environment.TickCount - start) == 1520);
        if (name == "restore-multiformat") Require(clears == 2 && data.ContainsKey(CF_HDROP) && data.Count == 2);
        if (name == "focus-before-clear" || name == "early") Require(clears == 0);
        if (name == "focus-before-paste" || name == "takeover") Require(clears == 2);
        Require(!locked && windows == 0);
        if (name == "release-failed") Require(ctrlPressed && ReleaseAllInputs());
        Require(!ctrlPressed);
        Clear();
        Require(sizes.Count == 0);
        Console.WriteLine("PASS " + name);
    }
    public static void Test() {
        Run("roundtrip", "ok", 1, "original");
        Run("release-failed", "input_release_failed", 1, "original");
        Run("change-before-v", "input_clipboard_changed", 0, "new");
        Run("empty", "ok", 1, "");
        Run("password", "fallback", 0, "original");
        Run("password-multiline", "input_clipboard_format", 0, "original");
        Run("nul", "input_clipboard_nul", 0, "original");
        Run("unknown", "fallback", 0, "original");
        Run("unknown-multiline", "input_clipboard_format", 0, "original");
        Run("count-mismatch", "fallback", 0, "original");
        Run("privacy-zero", "input_clipboard_privacy", 0, "original");
        Run("clear", "input_clipboard_clear", 0, "original");
        Run("alloc", "input_clipboard_alloc", 0, "original");
        Run("busy", "input_clipboard_busy", 0, "original");
        Run("write", "input_clipboard_write", 0, "original");
        Run("privacy", "input_clipboard_write", 0, "original");
        Run("early", "input_preempted", 0, "original");
        Run("takeover", "input_preempted", 0, "original");
        Run("focus-before-clear", "input_focus_changed", 0, "original");
        Run("focus-before-paste", "input_focus_changed", 0, "original");
        Run("zero", "input_clipboard_sequence", 0, "original");
        Run("zero-after-close", "input_clipboard_sequence", 0, "original");
        Run("same-owner-edit", "input_clipboard_changed", 1, "temporary");
        Run("interrupt", "input_preempted", 1, "original");
        Run("close-synthesized", "ok", 1, "original");
        Run("on-close", "input_clipboard_changed", 0, "new");
        Run("on-paste", "input_clipboard_changed", 1, "new");
        Run("retry", "input_clipboard_changed", 1, "new");
        Run("restore-transient", "ok", 1, "original");
        Run("restore-multiformat", "ok", 1, "original");
        Run("restore", "input_clipboard_restore", 1, "");
        Run("restore-busy", "ok", 1, "original");
        Run("restore-blocked", "input_clipboard_restore", 1, "temporary");
        Run("shared-budget", "input_clipboard_restore", 1, "");
    }
}
"@
$options = [CodeDom.Compiler.CompilerParameters]::new()
$options.GenerateInMemory = $true
Add-Type -TypeDefinition $code -CompilerParameters $options
[ClipboardChecks]::Test()
