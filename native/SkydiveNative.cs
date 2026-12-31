using System;
using System.Collections.Generic;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using System.Windows.Forms;
using Microsoft.Win32;

namespace SkydiveNative
{
    internal static class Program
    {
        private static readonly object StdoutLock = new object();
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 32 * 1024 * 1024 };

        // Only short state transitions here. Hooks never wait on stdout or SendInput.
        private static readonly object GuardLock = new object();
        // stdin is observed independently so a cancel request can mark the
        // currently running action while the serial command worker is busy.
        private static volatile int _cancelGuardId = 0;
        private static volatile int _cancelBeforeId = 0;
        private static int _currentActionId = 0;
        private static volatile string _inputStreamFailure;
        private static readonly Queue<Dictionary<string, object>> PendingPreempts = new Queue<Dictionary<string, object>>();
        private static int _guardId;
        private static long _stopChordUntil;
        private static volatile int _armed = 0;
        private static volatile bool _nativeTakeover = false;
        private static volatile int _injecting = 0;
        private static volatile int _running = 1;
        private static volatile int _mouseThresholdPx = 150;
        private static int _anchorMouseX = 0;
        private static int _anchorMouseY = 0;
        private static int _previousMouseX, _previousMouseY;
        private static int _hasMouseAnchor = 0;
        private static long _anchorWindowStartMs = 0;
        private static long _mouseGraceUntilMs = 0;
        private static long _inputDeadlineMs = 0;
        private static string _typeExpectedFgHandle = "";
        private static IntPtr _typeExpectedFocus = IntPtr.Zero;

        private static int _currentFrameGen = 0;
        private static string _lastMonitorKey = "";
        private static Rectangle _lastMonitorBounds = Rectangle.Empty;
        private static ulong _lastDHash = 0;
        private static bool _hasLastDHash = false;
        private static IntPtr _lastCaptureFgHwnd = IntPtr.Zero;
        private static bool _hasLastCaptureFgHash = false;
        private static Rectangle _lastCaptureFgPhysRect = Rectangle.Empty;
        private static Rectangle _lastCaptureFgDstRect = Rectangle.Empty;
        private static ulong _lastCaptureFgDHash = 0;
        private static int _lastCaptureMaxWidth = 1280;
        private static byte[] _lastGray = null;
        private static int _lastGrayW = 0;
        private static int _lastGrayH = 0;
        private static volatile int _petVisible = 0;
        private static volatile int _annotateInteractive = 0;
        private static Rectangle _petScreenBounds = Rectangle.Empty;
        private static readonly object PetBoundsLock = new object();
        private static DesktopPetHost _petHost = null;
        private static ScreenOverlayHost _overlayHost = null;

        private static IntPtr _kbHook = IntPtr.Zero;
        private static IntPtr _msHook = IntPtr.Zero;
        private static LowLevelProc _kbProc;
        private static LowLevelProc _msProc;
        private static uint _hookThreadId = 0;

        private static ImageCodecInfo _jpegCodec;

        private delegate IntPtr LowLevelProc(int nCode, IntPtr wParam, IntPtr lParam);

        private const int WH_KEYBOARD_LL = 13;
        private const int WH_MOUSE_LL = 14;
        private const int WM_KEYDOWN = 0x0100;
        private const int WM_KEYUP = 0x0101;
        private const int WM_SYSKEYDOWN = 0x0104;
        private const int WM_SYSKEYUP = 0x0105;
        private const int WM_MOUSEMOVE = 0x0200;
        private const int WM_LBUTTONDOWN = 0x0201;
        private const int WM_RBUTTONDOWN = 0x0204;
        private const int WM_MBUTTONDOWN = 0x0207;
        private const int WM_LBUTTONUP = 0x0202;
        private const int WM_RBUTTONUP = 0x0205;
        private const int WM_MBUTTONUP = 0x0208;
        private const int WM_MOUSEWHEEL = 0x020A;
        private const int WM_MOUSEHWHEEL = 0x020E;
        private const int WM_QUIT = 0x0012;
        private const uint LLKHF_INJECTED = 0x00000010;
        private const uint LLMHF_INJECTED = 0x00000001;
        private static readonly IntPtr SKYD_EXTRA_TAG = new IntPtr(0x534B5944); // "SKYD" 合成事件专属指纹
        private const int VK_ESCAPE = 0x1B;
        private const int VK_SPACE = 0x20;
        private const int VK_CONTROL = 0x11;
        private const int VK_SHIFT = 0x10;
        private const int SRCCOPY = 0x00CC0020;

        private const uint INPUT_MOUSE = 0;
        private const uint INPUT_KEYBOARD = 1;
        private const uint MOUSEEVENTF_MOVE = 0x0001;
        private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        private const uint MOUSEEVENTF_LEFTUP = 0x0004;
        private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
        private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
        private const uint MOUSEEVENTF_WHEEL = 0x0800;
        private const uint MOUSEEVENTF_HWHEEL = 0x01000;
        private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
        private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
        private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
        private const uint KEYEVENTF_KEYUP = 0x0002;
        private const uint KEYEVENTF_UNICODE = 0x0004;

        private const int SM_XVIRTUALSCREEN = 76;
        private const int SM_YVIRTUALSCREEN = 77;
        private const int SM_CXVIRTUALSCREEN = 78;
        private const int SM_CYVIRTUALSCREEN = 79;

        [StructLayout(LayoutKind.Sequential)]
        private struct POINT { public int x; public int y; }

        [StructLayout(LayoutKind.Sequential)]
        private struct RECT { public int left; public int top; public int right; public int bottom; }

        [StructLayout(LayoutKind.Sequential)]
        private struct KBDLLHOOKSTRUCT
        {
            public uint vkCode;
            public uint scanCode;
            public uint flags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MSLLHOOKSTRUCT
        {
            public POINT pt;
            public uint mouseData;
            public uint flags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MSG
        {
            public IntPtr hwnd;
            public uint message;
            public IntPtr wParam;
            public IntPtr lParam;
            public uint time;
            public POINT pt;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct INPUT
        {
            public uint type;
            public InputUnion u;
        }

        [StructLayout(LayoutKind.Explicit)]
        private struct InputUnion
        {
            [FieldOffset(0)] public MOUSEINPUT mi;
            [FieldOffset(0)] public KEYBDINPUT ki;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MOUSEINPUT
        {
            public int dx;
            public int dy;
            public uint mouseData;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct KEYBDINPUT
        {
            public ushort wVk;
            public ushort wScan;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr value);
        [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] private static extern IntPtr GetLastActivePopup(IntPtr hWnd);
        [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);
        private const uint GW_OWNER = 4;
        private const uint GW_ENABLEDPOPUP = 6;
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
        [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
        [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
        [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);
        [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr hWnd);
        [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
        [DllImport("user32.dll", SetLastError = true)] private static extern bool CloseDesktop(IntPtr hDesktop);
        private const uint DESKTOP_READOBJECTS = 0x0001;
        [DllImport("user32.dll")] private static extern bool GetLayeredWindowAttributes(IntPtr hwnd, out uint crKey, out byte bAlpha, out uint dwFlags);
        private const int WS_EX_TRANSPARENT_WIN = 0x00000020;
        private const int WS_EX_TOOLWINDOW_WIN = 0x00000080;
        private const int WS_EX_APPWINDOW_WIN = 0x00040000;
        private const int WS_EX_LAYERED_WIN = 0x00080000;
        private const int WS_EX_NOACTIVATE_WIN = 0x08000000;
        private const uint LWA_ALPHA_WIN = 0x00000002;
        [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);
        [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvRect, int cbAttribute);
        private const int DWMWA_CLOAKED = 14;
        private static Dictionary<int, IntPtr> _lastWindowMap = new Dictionary<int, IntPtr>();
        private static RECT _lastFgWinRect;
        private static bool _hasLastFgWinRect = false;
        private static volatile bool _lastCaptureFocusIsPassword = false;
        private static IntPtr _lastCaptureFocusHwnd = IntPtr.Zero;

        private static bool IsMainWindowChromeControl(System.Windows.Rect rect, string name, bool isOwnedPopup)
        {
            if (isOwnedPopup || !_hasLastFgWinRect) return false;
            double topOffset = rect.Top - _lastFgWinRect.top;
            double rightOffset = _lastFgWinRect.right - rect.Right;
            if (topOffset >= -8 && topOffset <= 125)
            {
                if (rightOffset >= -8 && rightOffset <= 240) return true;
                string trimmed = (name ?? "").Trim();
                if (trimmed.Equals("关闭", StringComparison.OrdinalIgnoreCase) ||
                    trimmed.Equals("Close", StringComparison.OrdinalIgnoreCase) ||
                    trimmed.Equals("最小化", StringComparison.OrdinalIgnoreCase) ||
                    trimmed.Equals("Minimize", StringComparison.OrdinalIgnoreCase) ||
                    trimmed.Equals("最大化", StringComparison.OrdinalIgnoreCase) ||
                    trimmed.Equals("Maximize", StringComparison.OrdinalIgnoreCase) ||
                    trimmed.Equals("还原", StringComparison.OrdinalIgnoreCase) ||
                    trimmed.Equals("Restore", StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
            return false;
        }
        [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hWnd);
        [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
        [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hWnd);
        [DllImport("user32.dll")] private static extern bool BringWindowToTop(IntPtr hWnd);
        [DllImport("user32.dll")] private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
        [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
        private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
        private const int SW_RESTORE = 9;
        private const int SW_SHOW = 5;
        [DllImport("user32.dll")] private static extern bool GetCursorPos(out POINT lpPoint);
        [DllImport("user32.dll")] private static extern int GetSystemMetrics(int nIndex);
        [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int vKey);
        [DllImport("user32.dll", SetLastError = true)] private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
        [DllImport("user32.dll")] private static extern uint MapVirtualKey(uint uCode, uint uMapType);
        private const uint MAPVK_VK_TO_VSC = 0;
        [DllImport("user32.dll")] private static extern bool GetGUIThreadInfo(uint idThread, ref GUITHREADINFO lpgui);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam, uint fuFlags, uint uTimeout, out IntPtr lpdwResult);
        [DllImport("imm32.dll")] private static extern IntPtr ImmGetDefaultIMEWnd(IntPtr hWnd);
        [DllImport("user32.dll", SetLastError = true)] private static extern bool OpenClipboard(IntPtr hWndNewOwner);
        [DllImport("user32.dll", SetLastError = true)] private static extern bool CloseClipboard();
        [DllImport("user32.dll", SetLastError = true)] private static extern bool EmptyClipboard();
        [DllImport("user32.dll")] private static extern uint EnumClipboardFormats(uint format);
        [DllImport("user32.dll")] private static extern int CountClipboardFormats();
        [DllImport("user32.dll")] private static extern IntPtr GetClipboardData(uint uFormat);
        [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr SetClipboardData(uint uFormat, IntPtr hMem);
        [DllImport("user32.dll")] private static extern bool IsClipboardFormatAvailable(uint format);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern uint RegisterClipboardFormat(string lpszFormat);
        [DllImport("user32.dll")] private static extern uint GetClipboardSequenceNumber();
        [DllImport("user32.dll")] private static extern IntPtr GetClipboardOwner();
        [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr GlobalAlloc(uint uFlags, UIntPtr dwBytes);
        [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr GlobalLock(IntPtr hMem);
        [DllImport("kernel32.dll", SetLastError = true)] private static extern bool GlobalUnlock(IntPtr hMem);
        [DllImport("kernel32.dll")] private static extern UIntPtr GlobalSize(IntPtr hMem);
        [DllImport("kernel32.dll")] private static extern IntPtr GlobalFree(IntPtr hMem);

        [StructLayout(LayoutKind.Sequential)]
        private struct GUITHREADINFO
        {
            public int cbSize;
            public uint flags;
            public IntPtr hwndActive;
            public IntPtr hwndFocus;
            public IntPtr hwndCapture;
            public IntPtr hwndMenuOwner;
            public IntPtr hwndMoveSize;
            public IntPtr hwndCaret;
            public RECT rcCaret;
        }

        private const uint WM_IME_CONTROL = 0x0283;
        private const int IMC_GETCONVERSIONMODE = 0x0001;
        private const int IMC_SETCONVERSIONMODE = 0x0002;
        private const int IMC_GETOPENSTATUS = 0x0005;
        private const int IMC_SETOPENSTATUS = 0x0006;
        private const uint SMTO_ABORTIFHUNG = 0x0002;
        private const int GWL_STYLE = -16;
        private const int ES_PASSWORD = 0x0020;
        private const uint EM_GETPASSWORDCHAR = 0x00D2;
        private const uint GMEM_MOVEABLE = 0x0002;
        private const uint CF_BITMAP = 2;
        private const uint CF_DIB = 8;
        private const uint CF_UNICODETEXT = 13;
        private const uint CF_HDROP = 15;
        private const uint CF_DIBV5 = 17;
        private static readonly uint CfPng = RegisterClipboardFormat("PNG");
        private static readonly uint CfRtf = RegisterClipboardFormat("Rich Text Format");
        private static readonly uint CfPreferredDropEffect = RegisterClipboardFormat("Preferred DropEffect");
        private static readonly uint CfExcludeMonitor = RegisterClipboardFormat("ExcludeClipboardContentFromMonitorProcessing");
        private static readonly uint CfCanHistory = RegisterClipboardFormat("CanIncludeInClipboardHistory");
        private static readonly uint CfCanCloud = RegisterClipboardFormat("CanUploadToCloudClipboard");
        [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr SetWindowsHookEx(int idHook, LowLevelProc lpfn, IntPtr hMod, uint dwThreadId);
        [DllImport("user32.dll", SetLastError = true)] private static extern bool UnhookWindowsHookEx(IntPtr hhk);
        [DllImport("user32.dll")] private static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")] private static extern int GetMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);
        [DllImport("user32.dll")] private static extern bool PostThreadMessage(uint threadId, uint msg, IntPtr wParam, IntPtr lParam);
        [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
        [DllImport("kernel32.dll", CharSet = CharSet.Auto)] private static extern IntPtr GetModuleHandle(string lpModuleName);
        [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);
        [DllImport("kernel32.dll", SetLastError = true)] private static extern bool CloseHandle(IntPtr hObject);
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] private static extern bool QueryFullProcessImageName(IntPtr hProcess, int dwFlags, StringBuilder lpExeName, ref int lpdwSize);
        [DllImport("advapi32.dll", SetLastError = true)] private static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);
        [DllImport("advapi32.dll", SetLastError = true)] private static extern bool GetTokenInformation(IntPtr TokenHandle, int TokenInformationClass, out int TokenInformation, int TokenInformationLength, out int ReturnLength);
        private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
        private const uint TOKEN_QUERY = 0x0008;
        private const int TokenElevation = 20;
        private static readonly bool _selfElevated = CheckSelfElevated();

        private static bool CheckSelfElevated()
        {
            IntPtr hTok = IntPtr.Zero;
            try
            {
                if (!OpenProcessToken(Process.GetCurrentProcess().Handle, TOKEN_QUERY, out hTok)) return false;
                int elev = 0, len = 0;
                return GetTokenInformation(hTok, TokenElevation, out elev, sizeof(int), out len) && elev != 0;
            }
            catch { return false; }
            finally { if (hTok != IntPtr.Zero) CloseHandle(hTok); }
        }

        private static bool IsWindowElevatedAboveUs(IntPtr hWnd)
        {
            if (_selfElevated || hWnd == IntPtr.Zero) return false;
            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            if (pid == 0 || pid == (uint)Process.GetCurrentProcess().Id) return false;
            IntPtr hProc = IntPtr.Zero;
            IntPtr hTok = IntPtr.Zero;
            try
            {
                hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
                if (hProc == IntPtr.Zero)
                {
                    return Marshal.GetLastWin32Error() == 5; // ERROR_ACCESS_DENIED => 受保护/高权限进程
                }
                if (!OpenProcessToken(hProc, TOKEN_QUERY, out hTok))
                {
                    return Marshal.GetLastWin32Error() == 5; // Medium 进程查 High 管理员 Token 返回拒绝访问
                }
                int elev = 0, len = 0;
                if (GetTokenInformation(hTok, TokenElevation, out elev, sizeof(int), out len))
                {
                    return elev != 0;
                }
                return false;
            }
            catch { return false; }
            finally
            {
                if (hTok != IntPtr.Zero) CloseHandle(hTok);
                if (hProc != IntPtr.Zero) CloseHandle(hProc);
            }
        }

        [DllImport("user32.dll")] private static extern IntPtr GetDC(IntPtr hWnd);
        [DllImport("user32.dll")] private static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
        [DllImport("gdi32.dll")] private static extern IntPtr CreateCompatibleDC(IntPtr hDC);
        [DllImport("gdi32.dll")] private static extern IntPtr CreateCompatibleBitmap(IntPtr hDC, int nWidth, int nHeight);
        [DllImport("gdi32.dll")] private static extern IntPtr SelectObject(IntPtr hDC, IntPtr hObject);
        [DllImport("gdi32.dll")] private static extern bool BitBlt(IntPtr hdcDest, int xDest, int yDest, int wDest, int hDest, IntPtr hdcSrc, int xSrc, int ySrc, int rop);
        [DllImport("gdi32.dll")] private static extern bool StretchBlt(IntPtr hdcDest, int xDest, int yDest, int wDest, int hDest, IntPtr hdcSrc, int xSrc, int ySrc, int wSrc, int hSrc, int rop);
        [DllImport("gdi32.dll")] private static extern int SetStretchBltMode(IntPtr hdc, int mode);
        [DllImport("gdi32.dll")] private static extern bool SetBrushOrgEx(IntPtr hdc, int nXOrg, int nYOrg, IntPtr lppt);
        [DllImport("gdi32.dll")] private static extern bool DeleteObject(IntPtr hObject);
        [DllImport("gdi32.dll")] private static extern bool DeleteDC(IntPtr hDC);
        [DllImport("user32.dll", SetLastError = true)] private static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr hdcDst, ref POINT pptDst, ref SIZE psize, IntPtr hdcSrc, ref POINT pptSrc, int crKey, ref BLENDFUNCTION pblend, int dwFlags);
        [DllImport("user32.dll")] private static extern bool SetWindowDisplayAffinity(IntPtr hWnd, uint dwAffinity);
        [DllImport("user32.dll", SetLastError = true)] private static extern int GetWindowLong(IntPtr hWnd, int nIndex);
        [DllImport("user32.dll", SetLastError = true)] private static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
        [DllImport("user32.dll", SetLastError = true)] private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
        private static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
        private const int GWL_EXSTYLE = -20;
        private const int SW_SHOWNOACTIVATE = 4;
        private const uint SWP_NOSIZE = 0x0001;
        private const uint SWP_NOMOVE = 0x0002;
        private const uint SWP_NOACTIVATE = 0x0010;
        private const uint SWP_FRAMECHANGED = 0x0020;
        private const uint SWP_SHOWWINDOW = 0x0040;
        private const uint WDA_NONE = 0x00000000;
        private const uint WDA_EXCLUDEFROMCAPTURE = 0x00000011;
        private const int ULW_ALPHA = 0x02;
        private const byte AC_SRC_OVER = 0x00;
        private const byte AC_SRC_ALPHA = 0x01;
        private const int HALFTONE = 4;
        private const int COLORONCOLOR = 3;

        [StructLayout(LayoutKind.Sequential)]
        private struct SIZE { public int cx; public int cy; }

        [StructLayout(LayoutKind.Sequential, Pack = 1)]
        private struct BLENDFUNCTION
        {
            public byte BlendOp;
            public byte BlendFlags;
            public byte SourceConstantAlpha;
            public byte AlphaFormat;
        }

        private static readonly Dictionary<string, ushort> KeyMap = new Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase)
        {
            { "enter", 0x0D }, { "return", 0x0D }, { "esc", 0x1B }, { "escape", 0x1B },
            { "tab", 0x09 }, { "space", 0x20 }, { "backspace", 0x08 }, { "bs", 0x08 },
            { "delete", 0x2E }, { "del", 0x2E }, { "insert", 0x2D }, { "ins", 0x2D },
            { "home", 0x24 }, { "end", 0x23 }, { "pageup", 0x21 }, { "pgup", 0x21 },
            { "pagedown", 0x22 }, { "pgdn", 0x22 },
            { "left", 0x25 }, { "up", 0x26 }, { "right", 0x27 }, { "down", 0x28 },
            { "ctrl", 0x11 }, { "control", 0x11 }, { "alt", 0x12 }, { "shift", 0x10 },
            { "win", 0x5B }, { "meta", 0x5B }, { "cmd", 0x5B },
            { "f1", 0x70 }, { "f2", 0x71 }, { "f3", 0x72 }, { "f4", 0x73 },
            { "f5", 0x74 }, { "f6", 0x75 }, { "f7", 0x76 }, { "f8", 0x77 },
            { "f9", 0x78 }, { "f10", 0x79 }, { "f11", 0x7A }, { "f12", 0x7B },
            { "minus", 0xBD }, { "-", 0xBD }, { "plus", 0xBB }, { "=", 0xBB }, { "+", 0xBB },
            { "capslock", 0x14 }, { "numlock", 0x90 }, { "scrolllock", 0x91 },
            { "printscreen", 0x2C }, { "prtsc", 0x2C }, { "apps", 0x5D }, { "menu", 0x5D }, { "pause", 0x13 },
            { "/", 0xBF }, { "slash", 0xBF },
            { ".", 0xBE }, { "period", 0xBE }, { "dot", 0xBE },
            { ",", 0xBC }, { "comma", 0xBC },
            { ";", 0xBA }, { "semicolon", 0xBA },
            { "[", 0xDB }, { "bracketleft", 0xDB }, { "lbracket", 0xDB },
            { "]", 0xDD }, { "bracketright", 0xDD }, { "rbracket", 0xDD },
            { "\\", 0xDC }, { "backslash", 0xDC },
            { "'", 0xDE }, { "quote", 0xDE }, { "apostrophe", 0xDE },
            { "`", 0xC0 }, { "grave", 0xC0 }, { "backtick", 0xC0 }, { "tilde", 0xC0 }, { "oem_3", 0xC0 },
            { "equal", 0xBB }, { "equals", 0xBB }
        };

        private static readonly HashSet<ushort> ExtendedKeys = new HashSet<ushort>
        {
            0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2D, 0x2E, 0x5B, 0x5C
        };

        private static readonly HashSet<ControlType> InteractiveTypes = new HashSet<ControlType>
        {
            ControlType.Button, ControlType.Edit, ControlType.Hyperlink, ControlType.MenuItem,
            ControlType.TabItem, ControlType.CheckBox, ControlType.RadioButton, ControlType.ComboBox,
            ControlType.ListItem, ControlType.Document, ControlType.TreeItem, ControlType.SplitButton,
            ControlType.Spinner
        };

        [STAThread]
        public static void Main(string[] args)
        {
            Console.InputEncoding = new UTF8Encoding(false);
            Console.OutputEncoding = new UTF8Encoding(false);

            try { SetProcessDpiAwarenessContext(new IntPtr(-4)); }
            catch { try { SetProcessDPIAware(); } catch { } }

            _jpegCodec = FindJpegCodec();

            var hookReady = new ManualResetEventSlim(false);
            var hookThread = new Thread(() => RunHookLoop(hookReady))
            {
                IsBackground = true,
                Name = "SkydivePreemptHook"
            };
            hookThread.Start();
            hookReady.Wait(1500);

            Emit(new Dictionary<string, object>
            {
                { "event", "ready" },
                { "pid", Process.GetCurrentProcess().Id },
                { "monitors", Screen.AllScreens.Length },
                { "virtualScreen", new Dictionary<string, object>
                    {
                        { "left", GetSystemMetrics(SM_XVIRTUALSCREEN) },
                        { "top", GetSystemMetrics(SM_YVIRTUALSCREEN) },
                        { "width", GetSystemMetrics(SM_CXVIRTUALSCREEN) },
                        { "height", GetSystemMetrics(SM_CYVIRTUALSCREEN) }
                    }
                }
            });

            try { ServeCommands(); }
            catch (IOException) { } // stdout can close while reporting a result.
            finally
            {
                _running = 0;
                Interlocked.Exchange(ref _armed, 0);
                ReleaseAllInputs();
                try { if (_overlayHost != null) _overlayHost.Dispose(); } catch { }
                try { if (_petHost != null) _petHost.Dispose(); } catch { }
                if (_hookThreadId != 0)
                {
                    try { PostThreadMessage(_hookThreadId, WM_QUIT, IntPtr.Zero, IntPtr.Zero); } catch { }
                }
            }
        }

        private static void ServeCommands()
        {
            var commands = new BlockingCollection<Dictionary<string, object>>(256);
            var commandReader = new Thread(() => ReadCommands(commands))
            {
                IsBackground = true,
                Name = "SkydiveCommandReader"
            };
            commandReader.Start();

            foreach (var req in commands.GetConsumingEnumerable())
            {
                // Never drain old actions after the parent disappears or the
                // reader can no longer keep up with cancellation requests.
                if (_inputStreamFailure != null && GetString(req, "cmd", "") != "shutdown") continue;
                int reqId = 0;
                try
                {
                    string readerError = GetString(req, "__readerError", "");
                    if (readerError.Length > 0) throw new InvalidOperationException(readerError);
                    reqId = GetInt(req, "id", 0);
                    string cmd = GetString(req, "cmd", "");
                    var result = HandleCommand(cmd, req);
                    result["id"] = reqId;
                    Emit(result);
                }
                catch (Exception ex)
                {
                    Emit(new Dictionary<string, object>
                    {
                        { "id", reqId },
                        { "ok", false },
                        { "error", ex.Message }
                    });
                }
            }
        }

        private static void ReadCommands(BlockingCollection<Dictionary<string, object>> commands)
        {
            try
            {
                var parser = new JavaScriptSerializer { MaxJsonLength = 32 * 1024 * 1024 };
                string line;
                while (_running == 1 && (line = Console.ReadLine()) != null)
                {
                    if (string.IsNullOrWhiteSpace(line)) continue;
                    Dictionary<string, object> req;
                    try
                    {
                        req = parser.Deserialize<Dictionary<string, object>>(line);
                        if (req == null) throw new InvalidOperationException("invalid_request");
                        req.Remove("__readerError");
                        ObserveInputCancel(req);
                    }
                    catch (Exception ex)
                    {
                        req = new Dictionary<string, object>
                        {
                            { "__readerError", ex.Message }, { "id", 0 }
                        };
                    }
                    bool shutdown = GetString(req, "cmd", "") == "shutdown";
                    if (shutdown) _inputStreamFailure = "input_shutdown";
                    if (!commands.TryAdd(req))
                    {
                        _inputStreamFailure = "input_queue_full";
                        break;
                    }
                    if (shutdown) break;
                }
            }
            catch (IOException) { } // A disconnected parent closes the command stream.
            finally
            {
                if (_inputStreamFailure == null) _inputStreamFailure = "input_disconnected";
                lock (GuardLock) { Monitor.PulseAll(GuardLock); }
                commands.CompleteAdding();
            }
        }

        private static void RunHookLoop(ManualResetEventSlim ready)
        {
            _hookThreadId = GetCurrentThreadId();
            _kbProc = KeyboardHookCallback;
            _msProc = MouseHookCallback;
            IntPtr hMod = GetModuleHandle(null);
            _kbHook = SetWindowsHookEx(WH_KEYBOARD_LL, _kbProc, hMod, 0);
            _msHook = SetWindowsHookEx(WH_MOUSE_LL, _msProc, hMod, 0);
            ready.Set();

            MSG msg;
            while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) { }

            if (_kbHook != IntPtr.Zero) UnhookWindowsHookEx(_kbHook);
            if (_msHook != IntPtr.Zero) UnhookWindowsHookEx(_msHook);
        }

        private static IntPtr KeyboardHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0)
            {
                int msg = wParam.ToInt32();
                bool up = msg == WM_KEYUP || msg == WM_SYSKEYUP;
                if (msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN || up)
                {
                    var info = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
                    if (info.dwExtraInfo == SKYD_EXTRA_TAG && (info.flags & LLKHF_INJECTED) != 0)
                    {
                        // VK_PACKET carries UTF-16, not a physical key.
                        int id = info.vkCode == 0xE7 ? 256 + (int)info.scanCode : NormalizeKey((int)info.vkCode);
                        if (SuppressOwnInput(id, up)) return new IntPtr(1);
                    }
                    else if (!up)
                    {
                        YieldInput((int)info.vkCode);
                        if (_annotateInteractive == 1 && info.vkCode == VK_ESCAPE)
                        {
                            try { if (_overlayHost != null) _overlayHost.Clear("annotation"); } catch { }
                            return CallNextHookEx(_kbHook, nCode, wParam, lParam);
                        }
                        bool stopChord = info.vkCode == VK_SPACE &&
                            (GetAsyncKeyState(VK_CONTROL) & 0x8000) != 0 &&
                            (GetAsyncKeyState(VK_SHIFT) & 0x8000) != 0;
                        if (stopChord)
                        {
                            TriggerPreempt("hotkey_abort");
                        }
                        else if (_armed == 1)
                        {
                            if (info.vkCode == VK_ESCAPE)
                            {
                                TriggerPreempt("esc_abort");
                            }
                            else if (_nativeTakeover && (_injecting == 1 || !IsModifierKey(info.vkCode)))
                            {
                                // Leave Ctrl and Shift available for the stop chord while idle.
                                TriggerPreempt("physical_keyboard_takeover");
                            }
                        }
                    }
                }
            }
            return CallNextHookEx(_kbHook, nCode, wParam, lParam);
        }

        private static IntPtr MouseHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0)
            {
                int msg = wParam.ToInt32();
                bool click = msg == WM_LBUTTONDOWN || msg == WM_RBUTTONDOWN || msg == WM_MBUTTONDOWN;
                bool wheel = msg == WM_MOUSEWHEEL || msg == WM_MOUSEHWHEEL;
                bool up = msg == WM_LBUTTONUP || msg == WM_RBUTTONUP || msg == WM_MBUTTONUP;
                if (msg == WM_MOUSEMOVE || click || up || wheel)
                {
                    var info = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
                    if (info.dwExtraInfo == SKYD_EXTRA_TAG && (info.flags & LLMHF_INJECTED) != 0)
                    {
                        int id = msg == WM_LBUTTONUP || msg == WM_LBUTTONDOWN ? 1 :
                                 msg == WM_RBUTTONUP || msg == WM_RBUTTONDOWN ? 2 : up || click ? 4 : 0;
                        if (SuppressOwnInput(id, up)) return new IntPtr(1);
                        if (_nativeTakeover && msg == WM_MOUSEMOVE && _armed == 1)
                        {
                            // Shift the origin by just our displacement. Keep
                            // any human motion accumulated between drag steps.
                            if (_hasMouseAnchor == 0)
                            {
                                _anchorMouseX = info.pt.x;
                                _anchorMouseY = info.pt.y;
                                _anchorWindowStartMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                                _hasMouseAnchor = 1;
                            }
                            else
                            {
                                _anchorMouseX += info.pt.x - _previousMouseX;
                                _anchorMouseY += info.pt.y - _previousMouseY;
                            }
                            _previousMouseX = info.pt.x;
                            _previousMouseY = info.pt.y;
                        }
                    }
                    else if (!up && (!wheel || _nativeTakeover))
                    {
                        if (click) YieldInput(msg == WM_LBUTTONDOWN ? 1 : msg == WM_RBUTTONDOWN ? 2 : 4);
                        if (_armed != 1 || (_injecting == 1 && !_nativeTakeover)) return CallNextHookEx(_msHook, nCode, wParam, lParam);
                        if (msg == WM_MBUTTONDOWN && !_nativeTakeover)
                            return CallNextHookEx(_msHook, nCode, wParam, lParam);
                        if (_annotateInteractive == 1)
                        {
                            return CallNextHookEx(_msHook, nCode, wParam, lParam);
                        }
                        if (_petVisible == 1)
                        {
                            Rectangle pb;
                            lock (PetBoundsLock) { pb = _petScreenBounds; }
                            if (pb.Contains(info.pt.x, info.pt.y))
                            {
                                return CallNextHookEx(_msHook, nCode, wParam, lParam);
                            }
                        }
                        long nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                        if (nowMs < _mouseGraceUntilMs && !_nativeTakeover)
                        {
                            _hasMouseAnchor = 0;
                            return CallNextHookEx(_msHook, nCode, wParam, lParam);
                        }
                        if (click || wheel)
                        {
                            TriggerPreempt("physical_mouse_takeover");
                        }
                        else if (msg == WM_MOUSEMOVE)
                        {
                            _previousMouseX = info.pt.x;
                            _previousMouseY = info.pt.y;
                            if (_hasMouseAnchor == 0 || (nowMs - _anchorWindowStartMs) > 650)
                            {
                                _anchorMouseX = info.pt.x;
                                _anchorMouseY = info.pt.y;
                                _anchorWindowStartMs = nowMs;
                                _hasMouseAnchor = 1;
                            }
                            else
                            {
                                long dx = info.pt.x - _anchorMouseX;
                                long dy = info.pt.y - _anchorMouseY;
                                int th = _mouseThresholdPx;
                                if (dx * dx + dy * dy >= th * th)
                                {
                                    TriggerPreempt("physical_mouse_takeover");
                                }
                            }
                        }
                    }
                }
            }
            return CallNextHookEx(_msHook, nCode, wParam, lParam);
        }

        // Only the serial command loop and the deferred cleanup worker take
        // InputLock. A hook must never wait for the thread inside SendInput.
        private static readonly object InputLock = new object();
        private static readonly List<INPUT> OwnedReleases = new List<INPUT>();
        private static readonly int[] Reserved = new int[256];

        private static bool IsModifierKey(uint vk)
        {
            return vk == VK_SHIFT || vk == VK_CONTROL || (vk >= 0xA0 && vk <= 0xA3);
        }

        private static int NormalizeKey(int vk)
        {
            // The generic modifiers used by MakeKeyInput map to the left keys.
            if (vk == 0xA0) return VK_SHIFT;
            if (vk == 0xA2) return VK_CONTROL;
            if (vk == 0xA4) return 0x12;
            return vk;
        }

        private static bool SuppressOwnInput(int id, bool up)
        {
            // Never block other applications' events. Only our own tagged
            // releases are eligible for suppression after ownership changes.
            if (id > 0 && id < 256 && !IsReserved(id)) return true;
            if (up || _armed >= 0) return false;
            if (id > 0 && id < 256) Interlocked.Exchange(ref Reserved[id], 0);
            return true;
        }

        private static void YieldInput(int vk)
        {
            vk = NormalizeKey(vk);
            if (vk > 0 && vk < Reserved.Length) Interlocked.Exchange(ref Reserved[vk], 0);
        }

        private static int InputId(INPUT input)
        {
            if (input.type == INPUT_KEYBOARD)
                return (input.u.ki.dwFlags & KEYEVENTF_UNICODE) != 0 ? 256 + input.u.ki.wScan : input.u.ki.wVk;
            uint f = input.u.mi.dwFlags;
            if ((f & (MOUSEEVENTF_LEFTDOWN | MOUSEEVENTF_LEFTUP)) != 0) return 1;
            if ((f & (MOUSEEVENTF_RIGHTDOWN | MOUSEEVENTF_RIGHTUP)) != 0) return 2;
            if ((f & (MOUSEEVENTF_MIDDLEDOWN | MOUSEEVENTF_MIDDLEUP)) != 0) return 4;
            return 0;
        }

        private static bool IsRelease(INPUT input)
        {
            return input.type == INPUT_KEYBOARD ? (input.u.ki.dwFlags & KEYEVENTF_KEYUP) != 0
                : (input.u.mi.dwFlags & (MOUSEEVENTF_LEFTUP | MOUSEEVENTF_RIGHTUP | MOUSEEVENTF_MIDDLEUP)) != 0;
        }

        private static void CheckTakeover()
        {
            if (_armed < 0) throw new OperationCanceledException("input_preempted");
        }

        // Called only by the stdin reader. It records intent and never touches
        // SendInput or releases keys. The serial worker performs the release.
        private static void ObserveInputCancel(Dictionary<string, object> req)
        {
            if (!string.Equals(GetString(req, "cmd", ""), "cancel_inputs", StringComparison.Ordinal)) return;
            int guardId = GetInt(req, "guardId", 0);
            int cancelId = GetInt(req, "id", 0);
            if (guardId <= 0 || cancelId <= 0) return;
            lock (GuardLock)
            {
                if (_armed != 1 || _guardId != guardId) return;
                if (_cancelGuardId != guardId || cancelId > _cancelBeforeId)
                {
                    _cancelGuardId = guardId;
                    _cancelBeforeId = cancelId;
                    Monitor.PulseAll(GuardLock);
                }
            }
        }

        private static void CheckInputCancellation()
        {
            string failure = _inputStreamFailure;
            if (failure != null) throw new OperationCanceledException(failure);
            int actionId = _currentActionId;
            if (actionId <= 0) return;
            lock (GuardLock)
            {
                if (_armed == 1 && _cancelGuardId == _guardId && _cancelBeforeId > 0 &&
                    actionId < _cancelBeforeId)
                    throw new OperationCanceledException("input_cancelled");
            }
        }

        private static void CheckInputDeadline(bool releasePending = false)
        {
            CheckTakeover();
            CheckInputCancellation();
            if (!releasePending && _inputDeadlineMs > 0 && DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() >= _inputDeadlineMs)
                throw new OperationCanceledException("input_deadline_exceeded");
        }

        // A wakeup is only a hint. Check the guard and request id under the
        // same lock before sleeping so a cancellation cannot slip through.
        private static void WaitInputDelay(int ms, bool releasePending = false)
        {
            if (!_nativeTakeover)
            {
                Thread.Sleep(ms);
                return;
            }
            int start = Environment.TickCount;
            lock (GuardLock)
            {
                int remaining = ms;
                while (remaining > 0)
                {
                    CheckInputDeadline(releasePending);
                    int waitMs = remaining;
                    if (!releasePending && _inputDeadlineMs > 0)
                    {
                        long budget = _inputDeadlineMs - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                        // Don't sleep beyond the input's deadline. Keep the normal
                        // key hold when the matching key-up is already owed.
                        if (budget <= 0) throw new OperationCanceledException("input_deadline_exceeded");
                        if (budget < waitMs) waitMs = (int)budget;
                    }
                    if (!Monitor.Wait(GuardLock, waitMs) && waitMs == remaining) break;
                    remaining = ms - unchecked(Environment.TickCount - start);
                }
                CheckInputDeadline(releasePending);
            }
        }

        private static void CheckTypeTarget()
        {
            CheckInputDeadline();
            if (_typeExpectedFgHandle.Length == 0) return;
            IntPtr fgHwnd;
            IntPtr focusHwnd = TryGetFocusedChildHwnd(out fgHwnd);
            // A focus lookup can outlast the deadline or a human takeover.
            CheckInputDeadline();
            if (fgHwnd == IntPtr.Zero ||
                !string.Equals(fgHwnd.ToInt64().ToString(), _typeExpectedFgHandle, StringComparison.Ordinal) ||
                focusHwnd == IntPtr.Zero || focusHwnd != _typeExpectedFocus)
                throw new OperationCanceledException("input_focus_changed");
        }

        private static readonly int[] HoldKeys = { VK_CONTROL, VK_SHIFT, 0x12, 0x5B, 0x5C, 1, 2, 4 };

        private static void CheckHeldInputs()
        {
            CheckTakeover();
            if (!_nativeTakeover || _armed != 1) return;
            // A modifier pressed before arming can turn ordinary typing into a
            // shortcut. A held button can turn even a pre-move into a drag.
            foreach (int id in HoldKeys)
            {
                if (IsReserved(id) || (GetAsyncKeyState(id) & 0x8000) == 0) continue;
                TriggerPreempt(id <= 4 ? "physical_mouse_takeover" : "physical_keyboard_takeover");
                throw new OperationCanceledException("input_already_held");
            }
            CheckTakeover();
        }

        private static bool IsReserved(int id)
        {
            return id >= 256 || Interlocked.CompareExchange(ref Reserved[id], 0, 0) == 1;
        }

        private static void RecordAccepted(INPUT input)
        {
            int id = InputId(input);
            if (id == 0) return;
            if (IsRelease(input))
            {
                for (int i = OwnedReleases.Count - 1; i >= 0; --i)
                {
                    if (InputId(OwnedReleases[i]) != id) continue;
                    OwnedReleases.RemoveAt(i);
                    break;
                }
                if (id < 256) Interlocked.Exchange(ref Reserved[id], 0);
                return;
            }
            if (input.type == INPUT_KEYBOARD) input.u.ki.dwFlags |= KEYEVENTF_KEYUP;
            else input.u.mi.dwFlags = id == 1 ? MOUSEEVENTF_LEFTUP : id == 2 ? MOUSEEVENTF_RIGHTUP : MOUSEEVENTF_MIDDLEUP;
            OwnedReleases.Add(input);
        }

        private static void SendTracked(INPUT[] inputs)
        {
            lock (InputLock)
            {
                CheckHeldInputs();
                int prepared = 0;
                int accepted = 0;
                try
                {
                    // Reserve before calling the OS. A physical down in the
                    // hook can revoke ownership even before SendInput returns.
                    for (; prepared < inputs.Length; ++prepared)
                    {
                        INPUT item = inputs[prepared];
                        int id = InputId(item);
                        if (id == 0 || id >= 256) continue;
                        if (IsRelease(item))
                        {
                            if (!IsReserved(id)) throw new OperationCanceledException("input_not_owned");
                        }
                        else if ((GetAsyncKeyState(id) & 0x8000) != 0 ||
                                 Interlocked.CompareExchange(ref Reserved[id], 1, 0) != 0)
                        {
                            if (_armed == 1) TriggerPreempt(item.type == INPUT_KEYBOARD ?
                                "physical_keyboard_takeover" : "physical_mouse_takeover");
                            throw new OperationCanceledException("input_already_held");
                        }
                    }
                    // Enter can legitimately change focus. Always finish the
                    // matching release, even if the input deadline elapsed.
                    if (inputs.Length > 0 && !IsRelease(inputs[0])) CheckTypeTarget();
                    else CheckTakeover();
                    for (int i = 0; i < inputs.Length; ++i)
                    {
                        int id = InputId(inputs[i]);
                        if (id > 0 && !IsReserved(id)) throw new OperationCanceledException("input_not_owned");
                    }
                    accepted = (int)SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
                    for (int i = 0; i < accepted; ++i) RecordAccepted(inputs[i]);
                    if (accepted != inputs.Length) throw new OperationCanceledException("input_incomplete");
                    CheckTakeover();
                }
                finally
                {
                    for (int i = accepted; i < prepared; ++i)
                    {
                        int id = InputId(inputs[i]);
                        if (id > 0 && id < 256 && !IsRelease(inputs[i])) Interlocked.Exchange(ref Reserved[id], 0);
                    }
                }
            }
        }

        private static bool ReleaseAllInputs()
        {
            lock (InputLock)
            {
                for (int i = OwnedReleases.Count - 1; i >= 0; --i)
                {
                    INPUT release = OwnedReleases[i];
                    int id = InputId(release);
                    if (IsReserved(id))
                    {
                        if (SendInput(1, new[] { release }, Marshal.SizeOf(typeof(INPUT))) != 1) continue;
                        if (id < 256) Interlocked.Exchange(ref Reserved[id], 0);
                    }
                    OwnedReleases.RemoveAt(i);
                }
                return OwnedReleases.Count == 0;
            }
        }

        private static void ReleaseIfPreempted()
        {
            lock (InputLock)
            {
                // A delayed worker from a previous task cannot touch a new one.
                if (_armed < 0) ReleaseAllInputs();
            }
        }

        private static void TriggerPreempt(string reason)
        {
            lock (GuardLock)
            {
                long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                bool upgrade = _armed != 1 && reason == "hotkey_abort" && now <= _stopChordUntil;
                if (_armed != 1 && !upgrade) return;
                if (!upgrade) _armed = -1;
                Monitor.PulseAll(GuardLock);
                _stopChordUntil = reason == "physical_keyboard_takeover" ? now + 1200 : 0;
                _hasMouseAnchor = 0;
                PendingPreempts.Enqueue(new Dictionary<string, object>
                {
                    { "event", "preempt" },
                    { "reason", reason },
                    { "guardId", _guardId },
                    { "upgrade", upgrade },
                    { "ts", now }
                });
            }
            ThreadPool.QueueUserWorkItem(_ => ReleaseIfPreempted());
            ThreadPool.QueueUserWorkItem(_ => FlushPreempts());
        }

        private static void FlushPreempts()
        {
            lock (StdoutLock)
            {
                while (true)
                {
                    Dictionary<string, object> evt;
                    lock (GuardLock)
                    {
                        if (PendingPreempts.Count == 0) return;
                        evt = PendingPreempts.Dequeue();
                    }
                    try
                    {
                        Console.Out.WriteLine(new JavaScriptSerializer().Serialize(evt));
                        Console.Out.Flush();
                    }
                    catch (IOException) { return; }
                }
            }
        }

        private static void ResetMouseAnchorAfterInject(int graceMs)
        {
            if (_nativeTakeover) return;
            _hasMouseAnchor = 0;
            long until = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + graceMs;
            if (until > _mouseGraceUntilMs) _mouseGraceUntilMs = until;
        }

        private static Dictionary<string, object> HandleCommand(string cmd, Dictionary<string, object> req)
        {
            switch (cmd)
            {
                case "ping":
                    return new Dictionary<string, object>
                    {
                        { "ok", true },
                        { "ts", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() },
                        { "frameGen", _currentFrameGen },
                        { "armed", _armed == 1 }
                    };

                case "arm_guard":
                    lock (GuardLock) { _armed = 0; _stopChordUntil = 0; }
                    if (!ReleaseAllInputs()) return new Dictionary<string, object> { { "ok", false }, { "error", "input_release_failed" } };
                    _nativeTakeover = GetBool(req, "nativeTakeover", false);
                    if (_nativeTakeover && (_kbHook == IntPtr.Zero || _msHook == IntPtr.Zero))
                        return new Dictionary<string, object> { { "ok", false }, { "error", "input_guard_unavailable" } };
                    _mouseThresholdPx = Math.Max(40, GetInt(req, "mouseThresholdPx", 150));
                    _hasMouseAnchor = 0;
                    _mouseGraceUntilMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + Math.Max(0, GetInt(req, "graceMs", 600));
                    lock (GuardLock)
                    {
                        _guardId = GetInt(req, "id", 0);
                        _cancelGuardId = 0;
                        _cancelBeforeId = 0;
                        _armed = 1;
                    }
                    return new Dictionary<string, object> { { "ok", true }, { "armed", true }, { "guardId", _guardId }, { "nativeTakeover", _nativeTakeover } };

                case "disarm_guard":
                    lock (GuardLock) { _armed = 0; }
                    _hasMouseAnchor = 0;
                    return new Dictionary<string, object> { { "ok", ReleaseAllInputs() }, { "armed", false } };

                case "release_inputs":
                    return new Dictionary<string, object> { { "ok", ReleaseAllInputs() } };

                case "cancel_inputs":
                {
                    if (_armed != 1 || _guardId <= 0 || GetInt(req, "guardId", -1) != _guardId || GetInt(req, "id", 0) <= 0)
                        return new Dictionary<string, object> { { "ok", false }, { "error", "input_guard_expired" } };
                    if (!ReleaseAllInputs())
                        return new Dictionary<string, object> { { "ok", false }, { "released", false }, { "error", "input_release_failed" } };
                    return new Dictionary<string, object> { { "ok", true }, { "released", true } };
                }

                case "capture":
                    return HandleCapture(req);

                case "crop":
                    return HandleCrop(req);

                case "hash":
                    return HandleFastHash(req);

                case "act":
                    try
                    {
                        if ((_nativeTakeover || req.ContainsKey("guardId")) &&
                            (_armed != 1 || _guardId <= 0 || GetInt(req, "guardId", -1) != _guardId))
                            return new Dictionary<string, object> { { "ok", false }, { "error", "input_guard_expired" } };
                        _currentActionId = GetInt(req, "id", 0);
                        string requestedAction = GetString(req, "action", "");
                        // Check the serial queue before any side effect. Every
                        // subsequent non-release SendTracked checks it again.
                        _inputDeadlineMs = GetLong(req, "inputDeadlineMs", 0);
                        CheckInputDeadline();
                        if (requestedAction == "type")
                        {
                            _typeExpectedFgHandle = GetString(req, "expectedFgHandle", "");
                            IntPtr fg;
                            _typeExpectedFocus = TryGetFocusedChildHwnd(out fg);
                            if (fg == IntPtr.Zero || _typeExpectedFocus == IntPtr.Zero)
                                throw new OperationCanceledException("input_focus_changed");
                            if (_typeExpectedFgHandle.Length == 0) _typeExpectedFgHandle = fg.ToInt64().ToString();
                            CheckTypeTarget();
                        }
                        CheckTakeover();
                        return HandleAction(req);
                    }
                    catch (OperationCanceledException ex)
                    {
                        return new Dictionary<string, object> { { "ok", false }, { "error", ex.Message }, { "released", ReleaseAllInputs() } };
                    }
                    catch
                    {
                        ReleaseAllInputs();
                        throw;
                    }
                    finally
                    {
                        _currentActionId = 0;
                        _inputDeadlineMs = 0;
                        _typeExpectedFgHandle = "";
                        _typeExpectedFocus = IntPtr.Zero;
                    }

                case "pet_update":
                    return HandlePetUpdate(req);

                case "pet_hide":
                    return HandlePetHide();

                case "overlay_draw":
                    return HandleOverlayDraw(req);

                case "overlay_annotate":
                    return HandleOverlayAnnotate(req);

                case "overlay_clear":
                    return HandleOverlayClear(req);

                case "overlay_status":
                    return HandleOverlayStatus();

                case "overlay_probe":
                    return HandleOverlayProbe(req);

                case "shutdown":
                    Interlocked.Exchange(ref _armed, 0);
                    try { if (_overlayHost != null) _overlayHost.Clear("all"); } catch { }
                    try { if (_petHost != null) _petHost.HidePet(); } catch { }
                    return new Dictionary<string, object> { { "ok", true } };

                default:
                    return new Dictionary<string, object> { { "ok", false }, { "error", "unknown command: " + cmd } };
            }
        }

        private static bool IsSystemAuxTitle(string title)
        {
            if (string.IsNullOrWhiteSpace(title)) return true;
            string low = title.Trim().ToLowerInvariant();
            return low == "default ime" || low == "msctfime ui" || low == "menu" || low == "hintwnd" || low == "无标题" || low.Contains("_tsf_ui");
        }

        private static string GetProcessExeNameFast(uint pid, Dictionary<uint, string> cache)
        {
            if (pid == 0) return "";
            string cached;
            if (cache != null && cache.TryGetValue(pid, out cached)) return cached;

            string name = "";
            IntPtr hProc = IntPtr.Zero;
            try
            {
                hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
                if (hProc != IntPtr.Zero)
                {
                    var sb = new StringBuilder(512);
                    int size = sb.Capacity;
                    if (QueryFullProcessImageName(hProc, 0, sb, ref size) && size > 0)
                    {
                        name = Path.GetFileNameWithoutExtension(sb.ToString());
                    }
                }
            }
            catch { }
            finally
            {
                if (hProc != IntPtr.Zero) CloseHandle(hProc);
            }
            if (cache != null) cache[pid] = name;
            return name;
        }

        private static string GetWindowClassNameFast(IntPtr hWnd)
        {
            var sb = new StringBuilder(64);
            int len = GetClassName(hWnd, sb, sb.Capacity);
            return len > 0 ? sb.ToString() : "";
        }

        private static bool IsShellDesktopOrTaskbarClass(string cls)
        {
            if (string.IsNullOrEmpty(cls)) return false;
            return cls.Equals("Progman", StringComparison.OrdinalIgnoreCase) ||
                   cls.Equals("WorkerW", StringComparison.OrdinalIgnoreCase) ||
                   cls.Equals("Shell_TrayWnd", StringComparison.OrdinalIgnoreCase) ||
                   cls.Equals("Shell_SecondaryTrayWnd", StringComparison.OrdinalIgnoreCase) ||
                   cls.Equals("NotifyIconOverflowWindow", StringComparison.OrdinalIgnoreCase) ||
                   cls.Equals("TopLevelWindowForOverflowXamlIsland", StringComparison.OrdinalIgnoreCase);
        }

        private static bool IsSecureDesktopActive()
        {
            try
            {
                IntPtr hDesk = OpenInputDesktop(0, false, DESKTOP_READOBJECTS);
                if (hDesk == IntPtr.Zero) return true;
                CloseDesktop(hDesk);
                return false;
            }
            catch { return false; }
        }

        private static bool IsWindowCloaked(IntPtr hWnd)
        {
            try
            {
                int cloaked = 0;
                int hr = DwmGetWindowAttribute(hWnd, DWMWA_CLOAKED, out cloaked, sizeof(int));
                return hr == 0 && cloaked != 0;
            }
            catch { return false; }
        }

        // Standard Windows Alt+Tab / Taskbar eligibility check:
        // Filters out invisible GPU/game overlays (NVIDIA GeForce Overlay, Steam/Discord overlays),
        // non-activatable HUDs, click-through layered windows, and elevated auxiliary toolbars (e.g. ExceptionToolBar*)
        // that would otherwise pollute OPEN_WINDOWS or poison the run with UIPI if switched to.
        private static bool IsUserSwitchableWindow(IntPtr hWnd)
        {
            try
            {
                int ex = GetWindowLong(hWnd, GWL_EXSTYLE);
                bool isAppWindow = (ex & WS_EX_APPWINDOW_WIN) != 0;
                if ((ex & WS_EX_NOACTIVATE_WIN) != 0) return false;
                if ((ex & WS_EX_TOOLWINDOW_WIN) != 0 && !isAppWindow) return false;
                if ((ex & WS_EX_LAYERED_WIN) != 0)
                {
                    if ((ex & WS_EX_TRANSPARENT_WIN) != 0) return false;
                    uint crKey, lwaFlags;
                    byte alpha;
                    if (GetLayeredWindowAttributes(hWnd, out crKey, out alpha, out lwaFlags) &&
                        (lwaFlags & LWA_ALPHA_WIN) != 0 && alpha == 0)
                    {
                        return false;
                    }
                }
                if (!isAppWindow && GetWindow(hWnd, GW_OWNER) != IntPtr.Zero) return false;
                return true;
            }
            catch { return true; }
        }

        private static void ListAppContext(
            IntPtr fgHwnd,
            out List<string> openApps,
            out List<string> trayApps,
            out List<Dictionary<string, object>> openWindows)
        {
            var seenOpen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var seenTray = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var pidCache = new Dictionary<uint, string>();
            openApps = new List<string>();
            trayApps = new List<string>();
            openWindows = new List<Dictionary<string, object>>();
            var winMap = new Dictionary<int, IntPtr>();

            var openList = openApps;
            var trayList = trayApps;
            var winList = openWindows;

            EnumWindows((hWnd, lParam) =>
            {
                var sb = new StringBuilder(160);
                if (GetWindowText(hWnd, sb, sb.Capacity) <= 0) return true;
                string rawTitle = sb.ToString();
                if (IsSystemAuxTitle(rawTitle)) return true;
                string cls = GetWindowClassNameFast(hWnd);
                if (IsShellDesktopOrTaskbarClass(cls)) return true;
                string title = Truncate(rawTitle, 36);
                string winTitle = Truncate(rawTitle, 68);

                uint pid;
                GetWindowThreadProcessId(hWnd, out pid);
                string proc = GetProcessExeNameFast(pid, pidCache);
                if (string.IsNullOrEmpty(proc) || proc == "TextInputHost" || proc == "SystemSettings" || proc == "SkydiveNative") return true;
                if (proc.Equals("explorer", StringComparison.OrdinalIgnoreCase) && !cls.Equals("CabinetWClass", StringComparison.OrdinalIgnoreCase)) return true;

                bool vis = IsWindowVisible(hWnd);
                string key = proc == "ApplicationFrameHost" ? ("UWP:" + title) : proc;
                if (vis)
                {
                    if (!IsUserSwitchableWindow(hWnd)) return true;
                    if (!IsWindowCloaked(hWnd))
                    {
                        bool iconic = IsIconic(hWnd);
                        RECT wr;
                        GetWindowRect(hWnd, out wr);
                        int ww = Math.Max(0, wr.right - wr.left);
                        int wh = Math.Max(0, wr.bottom - wr.top);
                        if ((iconic || (ww >= 120 && wh >= 80)) && winList.Count < 16)
                        {
                            int wid = winList.Count + 1;
                            winMap[wid] = hWnd;
                            winList.Add(new Dictionary<string, object>
                            {
                                { "id", wid },
                                { "handle", hWnd.ToInt64().ToString() },
                                { "process", proc },
                                { "title", winTitle },
                                { "active", hWnd == fgHwnd },
                                { "minimized", iconic }
                            });
                        }
                    }
                    if (seenOpen.Add(key) && openList.Count < 14)
                    {
                        openList.Add(proc + "(" + title + ")");
                    }
                }
                else
                {
                    RECT r;
                    GetWindowRect(hWnd, out r);
                    int w = Math.Max(0, r.right - r.left);
                    int h = Math.Max(0, r.bottom - r.top);
                    if (w >= 120 && h >= 100 && r.left > -10000 && r.top > -10000 &&
                        !proc.Equals("explorer", StringComparison.OrdinalIgnoreCase) &&
                        !proc.Equals("WidgetBoard", StringComparison.OrdinalIgnoreCase) &&
                        !proc.Equals("ApplicationFrameHost", StringComparison.OrdinalIgnoreCase) &&
                        !proc.Equals("ShellExperienceHost", StringComparison.OrdinalIgnoreCase) &&
                        !seenOpen.Contains(key) && seenTray.Add(key) && trayList.Count < 8)
                    {
                        trayList.Add(proc + "(" + title + ")");
                    }
                }
                return true;
            }, IntPtr.Zero);

            _lastWindowMap = winMap;
        }

        private static bool ActivateExistingWindow(IntPtr hWnd)
        {
            if (hWnd == IntPtr.Zero || !IsWindow(hWnd)) return false;
            try
            {
                CheckInputDeadline();
                if (IsIconic(hWnd)) ShowWindow(hWnd, SW_RESTORE);
                else ShowWindow(hWnd, SW_SHOW);

                IntPtr curFg = GetForegroundWindow();
                uint fgTid = 0;
                uint tgtTid = 0;
                uint curTid = GetCurrentThreadId();
                uint tmpPid;
                if (curFg != IntPtr.Zero) fgTid = GetWindowThreadProcessId(curFg, out tmpPid);
                tgtTid = GetWindowThreadProcessId(hWnd, out tmpPid);

                bool attachedFg = false;
                bool attachedTgt = false;
                try
                {
                    if (fgTid != 0 && fgTid != curTid) attachedFg = AttachThreadInput(curTid, fgTid, true);
                    if (tgtTid != 0 && tgtTid != curTid) attachedTgt = AttachThreadInput(curTid, tgtTid, true);
                    CheckInputDeadline();
                    BringWindowToTop(hWnd);
                    CheckInputDeadline();
                    SetForegroundWindow(hWnd);
                }
                finally
                {
                    if (attachedTgt) AttachThreadInput(curTid, tgtTid, false);
                    if (attachedFg) AttachThreadInput(curTid, fgTid, false);
                }
                WaitInputDelay(110);
                return GetForegroundWindow() == hWnd || IsWindowVisible(hWnd);
            }
            catch (OperationCanceledException) { throw; }
            catch { return false; }
        }

        private static Screen ResolveTargetScreen(out IntPtr fgHwnd, out string fgTitle, out string fgProc)
        {
            fgHwnd = GetForegroundWindow();
            fgTitle = "";
            fgProc = "";
            if (fgHwnd != IntPtr.Zero)
            {
                var sb = new StringBuilder(256);
                GetWindowText(fgHwnd, sb, sb.Capacity);
                fgTitle = sb.ToString();
                uint pid;
                GetWindowThreadProcessId(fgHwnd, out pid);
                fgProc = GetProcessExeNameFast(pid, null);
            }

            Screen screen = Screen.PrimaryScreen;
            if (fgHwnd != IntPtr.Zero)
            {
                RECT r;
                if (GetWindowRect(fgHwnd, out r) && (r.right - r.left) > 40 && (r.bottom - r.top) > 40)
                {
                    int cx = (r.left + r.right) / 2;
                    int cy = (r.top + r.bottom) / 2;
                    screen = Screen.FromPoint(new Point(cx, cy));
                }
            }

            Rectangle b = screen.Bounds;
            string key = b.Left + "," + b.Top + "," + b.Width + "," + b.Height;
            if (key != _lastMonitorKey)
            {
                _lastMonitorKey = key;
                _lastMonitorBounds = b;
                _currentFrameGen++;
            }
            return screen;
        }

        private static void CaptureFrameAndOptionalZoom(
            Rectangle bounds,
            int maxWidth,
            bool includeZoom,
            int zoomNormX,
            int zoomNormY,
            out Bitmap scaledBmp,
            out Bitmap zoomPatch)
        {
            int dstW = (maxWidth > 0 && bounds.Width > maxWidth) ? maxWidth : bounds.Width;
            int dstH = (dstW == bounds.Width)
                ? bounds.Height
                : Math.Max(1, (int)Math.Round(bounds.Height * ((double)dstW / bounds.Width)));

            zoomPatch = null;
            IntPtr desktopDc = GetDC(IntPtr.Zero);
            IntPtr memDc = CreateCompatibleDC(desktopDc);
            IntPtr hBitmap = CreateCompatibleBitmap(desktopDc, dstW, dstH);
            IntPtr oldObj = SelectObject(memDc, hBitmap);
            try
            {
                if (dstW == bounds.Width && dstH == bounds.Height)
                {
                    BitBlt(memDc, 0, 0, dstW, dstH, desktopDc, bounds.Left, bounds.Top, SRCCOPY);
                }
                else
                {
                    SetStretchBltMode(memDc, HALFTONE);
                    SetBrushOrgEx(memDc, 0, 0, IntPtr.Zero);
                    StretchBlt(memDc, 0, 0, dstW, dstH, desktopDc, bounds.Left, bounds.Top, bounds.Width, bounds.Height, SRCCOPY);
                }
                scaledBmp = Image.FromHbitmap(hBitmap);

                if (includeZoom && dstW >= 400 && dstH >= 150)
                {
                    const int patchW = 360;
                    const int patchH = 110;
                    int capW = Math.Min(patchW, bounds.Width);
                    int capH = Math.Min(patchH, bounds.Height);
                    int physX = bounds.Left + (int)Math.Round((zoomNormX / 1000.0) * Math.Max(1, bounds.Width - 1));
                    int physY = bounds.Top + (int)Math.Round((zoomNormY / 1000.0) * Math.Max(1, bounds.Height - 1));
                    int srcX = Math.Max(bounds.Left, Math.Min(bounds.Right - capW, physX - capW / 2));
                    int srcY = Math.Max(bounds.Top, Math.Min(bounds.Bottom - capH, physY - capH / 2));

                    IntPtr zBmp = CreateCompatibleBitmap(desktopDc, capW, capH);
                    IntPtr prev = SelectObject(memDc, zBmp);
                    try
                    {
                        BitBlt(memDc, 0, 0, capW, capH, desktopDc, srcX, srcY, SRCCOPY);
                        zoomPatch = Image.FromHbitmap(zBmp);
                    }
                    finally
                    {
                        SelectObject(memDc, prev);
                        DeleteObject(zBmp);
                    }
                }
            }
            finally
            {
                SelectObject(memDc, oldObj);
                DeleteObject(hBitmap);
                DeleteDC(memDc);
                ReleaseDC(IntPtr.Zero, desktopDc);
            }
        }

        private static Bitmap CaptureScaledGdi(Rectangle bounds, int maxWidth)
        {
            Bitmap bmp, unused;
            CaptureFrameAndOptionalZoom(bounds, maxWidth, false, 0, 0, out bmp, out unused);
            return bmp;
        }

        private static ulong ComputeDHash(Bitmap bmp)
        {
            using (var small = new Bitmap(9, 8, PixelFormat.Format24bppRgb))
            {
                using (var g = Graphics.FromImage(small))
                {
                    // HighQualityBilinear performs proper area-averaging so 1280px capture()
                    // and 64px fastHash() produce consistent dHashes on static screens.
                    g.InterpolationMode = InterpolationMode.HighQualityBilinear;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    g.DrawImage(bmp, 0, 0, 9, 8);
                }
                ulong hash = 0;
                int bit = 0;
                for (int y = 0; y < 8; y++)
                {
                    for (int x = 0; x < 8; x++)
                    {
                        Color c1 = small.GetPixel(x, y);
                        Color c2 = small.GetPixel(x + 1, y);
                        int l1 = (c1.R * 299 + c1.G * 587 + c1.B * 114);
                        int l2 = (c2.R * 299 + c2.G * 587 + c2.B * 114);
                        if (l1 > l2) hash |= (1UL << bit);
                        bit++;
                    }
                }
                return hash;
            }
        }

        // Sample every displayed color byte at capture resolution. Ignore row
        // padding and alpha. This is a change detector, with no security claim.
        private static string ComputeVoiceSignature(Bitmap bmp)
        {
            var rect = new Rectangle(0, 0, bmp.Width, bmp.Height);
            BitmapData data = bmp.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
            try
            {
                byte[] row = new byte[bmp.Width * 3];
                ulong signature = 14695981039346656037UL;
                unchecked
                {
                    for (int y = 0; y < bmp.Height; y++)
                    {
                        Marshal.Copy(IntPtr.Add(data.Scan0, y * data.Stride), row, 0, row.Length);
                        for (int x = 0; x < row.Length; x++)
                            signature = (signature ^ row[x]) * 1099511628211UL;
                    }
                }
                return bmp.Width + "x" + bmp.Height + ":" + signature.ToString("x16");
            }
            finally { bmp.UnlockBits(data); }
        }

        private static ulong ComputeRegionDHash(Bitmap source, Rectangle region)
        {
            if (source == null) return 0;
            Rectangle safe = Rectangle.Intersect(new Rectangle(0, 0, source.Width, source.Height), region);
            if (safe.Width <= 0 || safe.Height <= 0) return 0;
            using (var small = new Bitmap(9, 8, PixelFormat.Format24bppRgb))
            {
                using (var g = Graphics.FromImage(small))
                {
                    g.InterpolationMode = InterpolationMode.HighQualityBilinear;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    g.DrawImage(source, new Rectangle(0, 0, 9, 8), safe, GraphicsUnit.Pixel);
                }
                ulong hash = 0;
                int bit = 0;
                for (int y = 0; y < 8; y++)
                {
                    for (int x = 0; x < 8; x++)
                    {
                        Color c1 = small.GetPixel(x, y);
                        Color c2 = small.GetPixel(x + 1, y);
                        int l1 = (c1.R * 299 + c1.G * 587 + c1.B * 114);
                        int l2 = (c2.R * 299 + c2.G * 587 + c2.B * 114);
                        if (l1 > l2) hash |= (1UL << bit);
                        bit++;
                    }
                }
                return hash;
            }
        }

        private static Rectangle GetVisibleWindowRect(IntPtr hWnd)
        {
            RECT r;
            const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;
            int hr = DwmGetWindowAttribute(hWnd, DWMWA_EXTENDED_FRAME_BOUNDS, out r, Marshal.SizeOf(typeof(RECT)));
            if (hr != 0)
            {
                if (!GetWindowRect(hWnd, out r)) return Rectangle.Empty;
            }
            return Rectangle.FromLTRB(r.left, r.top, r.right, r.bottom);
        }

        private static bool RectsClose(Rectangle a, Rectangle b, int tolerance)
        {
            return Math.Abs(a.Left - b.Left) <= tolerance &&
                   Math.Abs(a.Top - b.Top) <= tolerance &&
                   Math.Abs(a.Right - b.Right) <= tolerance &&
                   Math.Abs(a.Bottom - b.Bottom) <= tolerance;
        }

        // Record a 64-bit dHash of ONLY the foreground window region (before overlays are drawn).
        // The post-response stale check compares this scoped signature so background animations
        // cannot falsely reject an action after a slow first response.
        private static void RememberCaptureForegroundSignature(Rectangle monitorBounds, Bitmap resized, IntPtr fgHwnd, int maxWidth)
        {
            _hasLastCaptureFgHash = false;
            _lastCaptureFgHwnd = IntPtr.Zero;
            _lastCaptureFgPhysRect = Rectangle.Empty;
            _lastCaptureFgDstRect = Rectangle.Empty;
            _lastCaptureFgDHash = 0;
            _lastCaptureMaxWidth = maxWidth;
            if (fgHwnd == IntPtr.Zero || resized == null) return;
            Rectangle raw = GetVisibleWindowRect(fgHwnd);
            Rectangle phys = Rectangle.Intersect(monitorBounds, raw);
            if (phys.Width < 40 || phys.Height < 40) return;
            double sx = (double)resized.Width / Math.Max(1, monitorBounds.Width);
            double sy = (double)resized.Height / Math.Max(1, monitorBounds.Height);
            int rx = (int)Math.Floor((phys.Left - monitorBounds.Left) * sx);
            int ry = (int)Math.Floor((phys.Top - monitorBounds.Top) * sy);
            int rw = (int)Math.Ceiling(phys.Width * sx);
            int rh = (int)Math.Ceiling(phys.Height * sy);
            Rectangle dst = Rectangle.Intersect(new Rectangle(0, 0, resized.Width, resized.Height), new Rectangle(rx, ry, rw, rh));
            if (dst.Width < 8 || dst.Height < 8) return;
            _lastCaptureFgHwnd = fgHwnd;
            _lastCaptureFgPhysRect = phys;
            _lastCaptureFgDstRect = dst;
            _lastCaptureFgDHash = ComputeRegionDHash(resized, dst);
            _hasLastCaptureFgHash = true;
        }

        private static int HammingDistance(ulong a, ulong b)
        {
            ulong v = a ^ b;
            int c = 0;
            while (v != 0)
            {
                v &= (v - 1);
                c++;
            }
            return c;
        }

        private static void DrawCoordinateGrid(Bitmap bmp)
        {
            int w = bmp.Width;
            int h = bmp.Height;
            if (w < 320 || h < 200) return;
            using (var g = Graphics.FromImage(bmp))
            using (var gridPen = new Pen(Color.FromArgb(46, 56, 189, 248), 1f))
            using (var tickBg = new SolidBrush(Color.FromArgb(170, 15, 23, 42)))
            using (var tickFg = new SolidBrush(Color.FromArgb(235, 125, 211, 252)))
            using (var font = new Font("Consolas", 8.5f, FontStyle.Bold, GraphicsUnit.Pixel))
            {
                g.TextRenderingHint = TextRenderingHint.SingleBitPerPixelGridFit;
                for (int n = 100; n <= 900; n += 100)
                {
                    int px = (int)Math.Round((n / 1000.0) * Math.Max(1, w - 1));
                    int py = (int)Math.Round((n / 1000.0) * Math.Max(1, h - 1));
                    g.DrawLine(gridPen, px, 0, px, h - 1);
                    g.DrawLine(gridPen, 0, py, w - 1, py);

                    string lbl = n.ToString();
                    g.FillRectangle(tickBg, Math.Max(0, px - 10), 1, 21, 11);
                    g.DrawString(lbl, font, tickFg, Math.Max(0, px - 9), 2);

                    g.FillRectangle(tickBg, 1, Math.Max(0, py - 5), 21, 11);
                    g.DrawString(lbl, font, tickFg, 2, Math.Max(0, py - 4));
                }
            }
        }

        private static void DrawSomBadges(Bitmap bmp, List<Dictionary<string, object>> elements)
        {
            if (elements == null || elements.Count == 0) return;
            int w = bmp.Width;
            int h = bmp.Height;
            var placed = new List<Rectangle>(48);
            using (var g = Graphics.FromImage(bmp))
            using (var boxPen = new Pen(Color.FromArgb(92, 250, 204, 21), 1f))
            using (var modalBoxPen = new Pen(Color.FromArgb(225, 249, 115, 22), 2f))
            using (var badgeBg = new SolidBrush(Color.FromArgb(225, 15, 23, 42)))
            using (var modalBadgeBg = new SolidBrush(Color.FromArgb(235, 234, 88, 12)))
            using (var badgeBorder = new Pen(Color.FromArgb(230, 250, 204, 21), 1f))
            using (var badgeFg = new SolidBrush(Color.FromArgb(255, 254, 240, 138)))
            using (var modalBadgeFg = new SolidBrush(Color.White))
            using (var font = new Font("Consolas", 9.5f, FontStyle.Bold, GraphicsUnit.Pixel))
            {
                g.TextRenderingHint = TextRenderingHint.SingleBitPerPixelGridFit;
                int drawn = 0;
                foreach (var el in elements)
                {
                    if (drawn >= 36) break;
                    int id = GetInt(el, "id", 0);
                    if (id <= 0) continue;
                    int nx = GetInt(el, "x", -1);
                    int ny = GetInt(el, "y", -1);
                    int nw = GetInt(el, "w", 0);
                    int nh = GetInt(el, "h", 0);
                    if (nx < 0 || ny < 0) continue;
                    bool isModal = GetBool(el, "modal", false);

                    int cx = (int)Math.Round((nx / 1000.0) * Math.Max(1, w - 1));
                    int cy = (int)Math.Round((ny / 1000.0) * Math.Max(1, h - 1));
                    int bw = Math.Max(10, (int)Math.Round((nw / 1000.0) * w));
                    int bh = Math.Max(10, (int)Math.Round((nh / 1000.0) * h));
                    int rx = Math.Max(0, Math.Min(w - 2, cx - bw / 2));
                    int ry = Math.Max(0, Math.Min(h - 2, cy - bh / 2));
                    int rw = Math.Min(w - 1 - rx, bw);
                    int rh = Math.Min(h - 1 - ry, bh);

                    // 跳过几乎占满全屏的容器框，只标注具体交互控件
                    if (rw > w * 0.72 && rh > h * 0.72) continue;

                    string tag = id.ToString();
                    int tw = tag.Length >= 2 ? 17 : 12;
                    int th = 12;
                    int bx = Math.Max(22, Math.Min(w - tw - 1, rx));
                    int by = Math.Max(13, Math.Min(h - th - 1, ry - th + 2));
                    if (by < 13) by = Math.Max(13, Math.Min(h - th - 1, ry));
                    var badgeRect = new Rectangle(bx, by, tw, th);

                    bool overlaps = false;
                    for (int i = 0; i < placed.Count; i++)
                    {
                        if (placed[i].IntersectsWith(badgeRect))
                        {
                            overlaps = true;
                            break;
                        }
                    }
                    if (overlaps)
                    {
                        // 尝试右上角放置避免碰撞
                        int altX = Math.Max(22, Math.Min(w - tw - 1, rx + rw - tw));
                        var altRect = new Rectangle(altX, by, tw, th);
                        bool altOverlaps = false;
                        for (int i = 0; i < placed.Count; i++)
                        {
                            if (placed[i].IntersectsWith(altRect)) { altOverlaps = true; break; }
                        }
                        if (altOverlaps) continue;
                        badgeRect = altRect;
                    }

                    placed.Add(badgeRect);
                    g.DrawRectangle(isModal ? modalBoxPen : boxPen, rx, ry, Math.Max(2, rw), Math.Max(2, rh));
                    g.FillRectangle(isModal ? modalBadgeBg : badgeBg, badgeRect);
                    g.DrawRectangle(badgeBorder, badgeRect);
                    g.DrawString(tag, font, isModal ? modalBadgeFg : badgeFg, badgeRect.X + 2, badgeRect.Y + 1);
                    drawn++;
                }
            }
        }

        private static void DrawCursorCrosshair(Bitmap bmp, int normX, int normY)
        {
            int px = (int)Math.Round((normX / 1000.0) * Math.Max(1, bmp.Width - 1));
            int py = (int)Math.Round((normY / 1000.0) * Math.Max(1, bmp.Height - 1));
            using (var g = Graphics.FromImage(bmp))
            using (var whitePen = new Pen(Color.White, 3f))
            using (var redPen = new Pen(Color.FromArgb(240, 239, 68, 68), 1.6f))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.DrawEllipse(whitePen, px - 8, py - 8, 16, 16);
                g.DrawLine(whitePen, px - 13, py, px + 13, py);
                g.DrawLine(whitePen, px, py - 13, px, py + 13);
                g.DrawEllipse(redPen, px - 8, py - 8, 16, 16);
                g.DrawLine(redPen, px - 13, py, px + 13, py);
                g.DrawLine(redPen, px, py - 13, px, py + 13);
            }
        }

        private static void ComputePixelDiff(Bitmap bmp, out int changedPixels, out int[] diffBox)
        {
            int w = bmp.Width;
            int h = bmp.Height;
            int gw = Math.Max(1, w / 2);
            int gh = Math.Max(1, h / 2);
            byte[] gray = new byte[gw * gh];

            var rect = new Rectangle(0, 0, w, h);
            BitmapData data = bmp.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
            try
            {
                int stride = data.Stride;
                int totalBytes = stride * h;
                byte[] raw = new byte[totalBytes];
                Marshal.Copy(data.Scan0, raw, 0, totalBytes);

                int idx = 0;
                for (int gy = 0; gy < gh; gy++)
                {
                    int rowOff = (gy * 2) * stride;
                    for (int gx = 0; gx < gw; gx++)
                    {
                        int off = rowOff + (gx * 2) * 3;
                        int b = raw[off];
                        int g = raw[off + 1];
                        int r = raw[off + 2];
                        gray[idx++] = (byte)((r + (g << 1) + b) >> 2);
                    }
                }
            }
            finally
            {
                bmp.UnlockBits(data);
            }

            changedPixels = 0;
            diffBox = null;
            if (_lastGray != null && _lastGrayW == gw && _lastGrayH == gh)
            {
                int minX = gw, minY = gh, maxX = -1, maxY = -1;
                for (int gy = 0; gy < gh; gy++)
                {
                    int row = gy * gw;
                    for (int gx = 0; gx < gw; gx++)
                    {
                        int d = gray[row + gx] - _lastGray[row + gx];
                        if (d < 0) d = -d;
                        if (d >= 22)
                        {
                            changedPixels++;
                            if (gx < minX) minX = gx;
                            if (gx > maxX) maxX = gx;
                            if (gy < minY) minY = gy;
                            if (gy > maxY) maxY = gy;
                        }
                    }
                }
                if (changedPixels > 0 && maxX >= minX && maxY >= minY)
                {
                    diffBox = new int[]
                    {
                        ClampNorm(minX * 1000.0 / Math.Max(1, gw - 1)),
                        ClampNorm(minY * 1000.0 / Math.Max(1, gh - 1)),
                        ClampNorm(maxX * 1000.0 / Math.Max(1, gw - 1)),
                        ClampNorm(maxY * 1000.0 / Math.Max(1, gh - 1))
                    };
                }
            }
            else
            {
                changedPixels = gw * gh;
            }

            _lastGray = gray;
            _lastGrayW = gw;
            _lastGrayH = gh;
        }

        private static void StampZoomLoupe(Bitmap dst, Bitmap patch, int cursorNormX, int cursorNormY)
        {
            if (patch == null) return;
            int capW = patch.Width;
            int capH = patch.Height;
            bool putLeft = (cursorNormX > 520 && cursorNormY < 340);
            int dstX = putLeft ? 10 : (dst.Width - capW - 10);
            int dstY = 10;

            using (var g = Graphics.FromImage(dst))
            using (var borderPen = new Pen(Color.FromArgb(255, 250, 204, 21), 3f))
            using (var cornerBrush = new SolidBrush(Color.FromArgb(255, 250, 204, 21)))
            {
                g.CompositingQuality = CompositingQuality.HighSpeed;
                g.DrawImage(patch, dstX, dstY, capW, capH);
                g.DrawRectangle(borderPen, dstX, dstY, capW, capH);
                g.FillRectangle(cornerBrush, dstX, dstY, 12, 12);
            }
        }

        private static byte[] EncodeJpeg(Bitmap bmp, long quality)
        {
            using (var ms = new MemoryStream())
            {
                if (_jpegCodec != null)
                {
                    using (var ep = new EncoderParameters(1))
                    {
                        ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, quality);
                        bmp.Save(ms, _jpegCodec, ep);
                    }
                }
                else
                {
                    bmp.Save(ms, ImageFormat.Jpeg);
                }
                return ms.ToArray();
            }
        }

        private static Dictionary<string, object> HandleFastHash(Dictionary<string, object> req)
        {
            var sw = Stopwatch.StartNew();
            IntPtr fgHwnd;
            string fgTitle, fgProc;
            Screen screen = ResolveTargetScreen(out fgHwnd, out fgTitle, out fgProc);
            int voiceWidth = GetInt(req, "voiceWidth", 0);
            if (voiceWidth > 0 && (voiceWidth > 1920 || IsSecureDesktopActive() || IsWindowElevatedAboveUs(fgHwnd)))
                return new Dictionary<string, object> { { "ok", false }, { "error", "voice_probe_unavailable" } };
            string voiceSignature = null;
            ulong dhash;
            using (var bitmap = CaptureScaledGdi(screen.Bounds, voiceWidth > 0 ? voiceWidth : 64))
            {
                dhash = ComputeDHash(bitmap);
                if (voiceWidth > 0) voiceSignature = ComputeVoiceSignature(bitmap);
            }
            int diff = _hasLastDHash ? HammingDistance(_lastDHash, dhash) : 64;
            sw.Stop();
            var result = new Dictionary<string, object>
            {
                { "ok", true },
                { "hash", dhash.ToString("x16") },
                { "hammingDiff", diff },
                { "frameGen", _currentFrameGen },
                { "ms", Math.Round(sw.Elapsed.TotalMilliseconds, 1) }
            };
            if (voiceWidth > 0)
            {
                if (GetForegroundWindow() != fgHwnd || IsSecureDesktopActive())
                    return new Dictionary<string, object> { { "ok", false }, { "error", "voice_probe_changed" } };
                result["foregroundHandle"] = fgHwnd.ToInt64().ToString();
                result["voiceSignature"] = voiceSignature;
            }
            return result;
        }

        private static readonly Condition InteractiveUiaCondition = new OrCondition(
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Hyperlink),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.MenuItem),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.CheckBox),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.RadioButton),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ComboBox),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ListItem),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TreeItem),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.SplitButton),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Spinner)
        );

        private static readonly Condition CheckpointUiaCondition = new OrCondition(
            InteractiveUiaCondition,
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ProgressBar)
        );

        private static readonly Condition DialogContainerCondition = new OrCondition(
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Window),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Custom)
        );

        private static readonly HashSet<string> ModalActionKeywords = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "确定", "确认", "取消", "关闭", "同意", "允许", "拒绝", "继续", "重试", "登录", "重新登录", "立即登录", "知道了", "好的", "忽略", "跳过",
            "ok", "confirm", "cancel", "close", "allow", "deny", "continue", "retry", "login", "sign in", "got it", "yes", "no", "accept"
        };

        private static List<IntPtr> ResolveUiaTargetWindows(IntPtr fgHwnd)
        {
            var result = new List<IntPtr>(4);
            if (fgHwnd == IntPtr.Zero) return result;
            var seen = new HashSet<long>();

            Action<IntPtr> addIfValid = (h) =>
            {
                if (h == IntPtr.Zero || !seen.Add(h.ToInt64())) return;
                if (!IsWindowVisible(h) || IsIconic(h)) return;
                RECT r;
                if (!GetWindowRect(h, out r) || (r.right - r.left) < 40 || (r.bottom - r.top) < 30) return;
                result.Add(h);
            };

            // 1. 优先扫描前台窗口的托管弹出对话框（如 Win32/Qt/Electron 模态弹窗）
            try { addIfValid(GetWindow(fgHwnd, GW_ENABLEDPOPUP)); } catch { }
            try { addIfValid(GetLastActivePopup(fgHwnd)); } catch { }

            // 2. 扫描同进程中位于 Z 序更上方、由 fgHwnd 拥有或属于同进程的可见弹出窗口（最多 2 个）
            uint fgPid = 0;
            try { GetWindowThreadProcessId(fgHwnd, out fgPid); } catch { }
            if (fgPid != 0)
            {
                int foundAbove = 0;
                EnumWindows((h, lp) =>
                {
                    if (h == fgHwnd) return false; // 已到 fgHwnd，停止（只看 Z 序在它上面的弹窗）
                    if (foundAbove >= 2) return false;
                    if (!IsWindowVisible(h) || IsIconic(h)) return true;
                    uint pid = 0;
                    GetWindowThreadProcessId(h, out pid);
                    if (pid == fgPid || GetWindow(h, GW_OWNER) == fgHwnd)
                    {
                        var clsSb = new StringBuilder(64);
                        GetClassName(h, clsSb, clsSb.Capacity);
                        string cls = clsSb.ToString();
                        // 跳过工具提示与阴影层
                        if (cls.IndexOf("tooltip", StringComparison.OrdinalIgnoreCase) >= 0) return true;
                        RECT r;
                        if (GetWindowRect(h, out r) && (r.right - r.left) >= 80 && (r.bottom - r.top) >= 50)
                        {
                            addIfValid(h);
                            foundAbove++;
                        }
                    }
                    return true;
                }, IntPtr.Zero);
            }

            // 3. 最后加入前台主窗口本身
            addIfValid(fgHwnd);
            return result;
        }

        private static Dictionary<string, object> GetVirtualDesktopInfo()
        {
            int count = 1;
            int index = 1;
            try
            {
                using (var key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Explorer\VirtualDesktops", false))
                {
                    if (key != null)
                    {
                        var ids = key.GetValue("VirtualDesktopIDs") as byte[];
                        var cur = key.GetValue("CurrentVirtualDesktop") as byte[];
                        if (ids != null && ids.Length >= 16)
                        {
                            count = ids.Length / 16;
                            if (cur != null && cur.Length == 16)
                            {
                                for (int i = 0; i + 16 <= ids.Length; i += 16)
                                {
                                    bool eq = true;
                                    for (int j = 0; j < 16; j++)
                                    {
                                        if (ids[i + j] != cur[j]) { eq = false; break; }
                                    }
                                    if (eq)
                                    {
                                        index = (i / 16) + 1;
                                        break;
                                    }
                                }
                            }
                        }
                    }
                }
            }
            catch { }
            return new Dictionary<string, object>
            {
                { "index", index },
                { "count", count }
            };
        }

        private static Dictionary<string, object> HandleCrop(Dictionary<string, object> req)
        {
            var sw = Stopwatch.StartNew();
            if (_lastMonitorBounds.IsEmpty)
            {
                IntPtr fg; string t, p;
                ResolveTargetScreen(out fg, out t, out p);
            }
            Rectangle bounds = _lastMonitorBounds;
            int normX = ClampNorm(GetInt(req, "x", 500));
            int normY = ClampNorm(GetInt(req, "y", 500));
            int size = Math.Max(160, Math.Min(1440, GetInt(req, "size", 512)));
            int resizeTo = Math.Max(0, Math.Min(1280, GetInt(req, "resizeTo", 0)));
            long quality = Math.Max(40, Math.Min(95, GetInt(req, "quality", 84)));

            int cw = Math.Min(size, bounds.Width);
            int ch = Math.Min(size, bounds.Height);
            int cx = (int)Math.Round((normX / 1000.0) * Math.Max(1, bounds.Width - 1));
            int cy = (int)Math.Round((normY / 1000.0) * Math.Max(1, bounds.Height - 1));
            int relLeft = Math.Max(0, Math.Min(bounds.Width - cw, cx - cw / 2));
            int relTop = Math.Max(0, Math.Min(bounds.Height - ch, cy - ch / 2));

            int outW = cw;
            int outH = ch;
            if (resizeTo > 0 && Math.Max(cw, ch) != resizeTo)
            {
                double scale = resizeTo / (double)Math.Max(1, Math.Max(cw, ch));
                outW = Math.Max(1, (int)Math.Round(cw * scale));
                outH = Math.Max(1, (int)Math.Round(ch * scale));
            }

            byte[] jpegBytes;
            IntPtr desktopDc = GetDC(IntPtr.Zero);
            IntPtr memDc = CreateCompatibleDC(desktopDc);
            IntPtr hBitmap = CreateCompatibleBitmap(desktopDc, outW, outH);
            IntPtr oldObj = SelectObject(memDc, hBitmap);
            try
            {
                if (outW == cw && outH == ch)
                {
                    BitBlt(memDc, 0, 0, cw, ch, desktopDc, bounds.Left + relLeft, bounds.Top + relTop, SRCCOPY);
                }
                else
                {
                    SetStretchBltMode(memDc, HALFTONE);
                    SetBrushOrgEx(memDc, 0, 0, IntPtr.Zero);
                    StretchBlt(memDc, 0, 0, outW, outH, desktopDc, bounds.Left + relLeft, bounds.Top + relTop, cw, ch, SRCCOPY);
                }
                using (var bmp = Image.FromHbitmap(hBitmap))
                {
                    jpegBytes = EncodeJpeg(bmp, quality);
                }
            }
            finally
            {
                SelectObject(memDc, oldObj);
                DeleteObject(hBitmap);
                DeleteDC(memDc);
                ReleaseDC(IntPtr.Zero, desktopDc);
            }
            sw.Stop();
            return new Dictionary<string, object>
            {
                { "ok", true },
                { "left", relLeft },
                { "top", relTop },
                { "width", cw },
                { "height", ch },
                { "outWidth", outW },
                { "outHeight", outH },
                { "monitorW", bounds.Width },
                { "monitorH", bounds.Height },
                { "bytes", jpegBytes.Length },
                { "jpegBase64", Convert.ToBase64String(jpegBytes) },
                { "ms", Math.Round(sw.Elapsed.TotalMilliseconds, 1) }
            };
        }

        private static Dictionary<string, object> HandleCapture(Dictionary<string, object> req)
        {
            var swTotal = Stopwatch.StartNew();
            int maxWidth = Math.Max(320, Math.Min(1920, GetInt(req, "maxWidth", 1280)));
            long quality = Math.Max(30, Math.Min(95, GetInt(req, "quality", 68)));
            bool includeUia = GetBool(req, "includeUia", true);
            bool includeZoom = GetBool(req, "includeZoom", false);
            bool includeGrid = GetBool(req, "includeGrid", false);
            bool includeSom = GetBool(req, "includeSom", true);
            bool includeCheckpointSignals = includeUia && GetBool(req, "includeCheckpointSignals", false);
            bool includeVoiceSignature = GetBool(req, "includeVoiceSignature", false);
            int uiaMaxNodes = Math.Max(5, Math.Min(80, GetInt(req, "uiaMaxNodes", 48)));
            int uiaBudgetMs = Math.Max(15, Math.Min(250, GetInt(req, "uiaBudgetMs", 55)));

            IntPtr fgHwnd;
            string fgTitle, fgProc;
            Screen screen = ResolveTargetScreen(out fgHwnd, out fgTitle, out fgProc);
            Rectangle bounds = screen.Bounds;

            bool focusIsPassword = false;
            string focusName = "";
            string focusRole = "";
            string focusText = "";
            var uiaLock = new object();
            var elements = new List<Dictionary<string, object>>();
            var dialogTexts = new List<string>();
            bool checkpointBusy = false;
            double uiaMs = 0;

            Thread uiaThread = null;
            if (includeUia)
            {
                IntPtr targetHwnd = fgHwnd;
                Rectangle targetBounds = bounds;
                uiaThread = new Thread(() =>
                {
                    var swUia = Stopwatch.StartNew();
                    AutomationElement focusedEl = null;
                    try
                    {
                        focusedEl = AutomationElement.FocusedElement;
                        if (focusedEl != null)
                        {
                            try { focusIsPassword = focusedEl.Current.IsPassword; } catch { }
                            _lastCaptureFocusIsPassword = focusIsPassword;
                            try { _lastCaptureFocusHwnd = new IntPtr(focusedEl.Current.NativeWindowHandle); } catch { _lastCaptureFocusHwnd = IntPtr.Zero; }
                            try { focusName = Truncate(focusedEl.Current.Name, 60); } catch { }
                            try { focusRole = ShortRole(focusedEl.Current.ControlType); } catch { }
                            if (!focusIsPassword)
                            {
                                try
                                {
                                    object pat;
                                    if (focusedEl.TryGetCurrentPattern(ValuePattern.Pattern, out pat) && pat is ValuePattern)
                                    {
                                        focusText = Truncate(((ValuePattern)pat).Current.Value, 120);
                                    }
                                    else if (focusedEl.TryGetCurrentPattern(TextPattern.Pattern, out pat) && pat is TextPattern)
                                    {
                                        focusText = Truncate(((TextPattern)pat).DocumentRange.GetText(120), 120);
                                    }
                                }
                                catch { }
                            }
                        }
                    }
                    catch { }

                    if (targetHwnd != IntPtr.Zero)
                    {
                        var localEls = new List<Dictionary<string, object>>();
                        var localDialogs = new List<string>();
                        var hwnds = ResolveUiaTargetWindows(targetHwnd);
                        _hasLastFgWinRect = (targetHwnd != IntPtr.Zero && GetWindowRect(targetHwnd, out _lastFgWinRect));

                        Action<AutomationElement> observeNamedProgress = null;
                        Action<AutomationElement> observeDialogProgress = null;
                        if (includeCheckpointSignals)
                        {
                            // The worker is the only writer. Publish the hint immediately so a
                            // later provider call cannot hide it from a capture that reached its join limit.
                            Action<AutomationElement, bool> observeProgress = (progress, isDialog) =>
                            {
                                if (checkpointBusy || !IsCheckpointLoadingProgress(progress, targetBounds, isDialog)) return;
                                lock (uiaLock) { checkpointBusy = true; }
                            };
                            observeNamedProgress = progress => observeProgress(progress, false);
                            observeDialogProgress = progress => observeProgress(progress, true);
                        }

                        Action publishUiaSnapshot = () =>
                        {
                            var snapEls = new List<Dictionary<string, object>>(localEls.Count);
                            for (int k = 0; k < localEls.Count; k++)
                            {
                                snapEls.Add(new Dictionary<string, object>(localEls[k]));
                            }
                            snapEls.Sort((a, b) =>
                            {
                                int pa = GetInt(a, "_prio", 2);
                                int pb = GetInt(b, "_prio", 2);
                                if (pa != pb) return pa.CompareTo(pb);
                                int ya = GetInt(a, "y", 0);
                                int yb = GetInt(b, "y", 0);
                                if (Math.Abs(ya - yb) > 18) return ya.CompareTo(yb);
                                return GetInt(a, "x", 0).CompareTo(GetInt(b, "x", 0));
                            });
                            if (snapEls.Count > uiaMaxNodes) snapEls.RemoveRange(uiaMaxNodes, snapEls.Count - uiaMaxNodes);
                            for (int k = 0; k < snapEls.Count; k++)
                            {
                                snapEls[k].Remove("_prio");
                                snapEls[k]["id"] = k + 1;
                            }
                            lock (uiaLock)
                            {
                                elements.Clear();
                                elements.AddRange(snapEls);
                                dialogTexts.Clear();
                                dialogTexts.AddRange(localDialogs);
                            }
                        };

                        // 1. 优先扫描独立弹出窗口（如 Win32/Qt/Electron 模态对话框；避免对含 Shell 树的大型文件对话框阻塞 FindAll）
                        for (int i = 0; i < hwnds.Count; i++)
                        {
                            if (swUia.ElapsedMilliseconds >= uiaBudgetMs) break;
                            if (hwnds[i] == targetHwnd) continue;
                            try
                            {
                                var clsSb = new StringBuilder(64);
                                GetClassName(hwnds[i], clsSb, clsSb.Capacity);
                                bool isCommonDialog = string.Equals(clsSb.ToString(), "#32770", StringComparison.Ordinal);
                                RECT popRect;
                                bool isTinyPopup = false;
                                if (!isCommonDialog && GetWindowRect(hwnds[i], out popRect))
                                {
                                    double pArea = Math.Max(0, (double)(popRect.right - popRect.left) * Math.Max(0, popRect.bottom - popRect.top));
                                    double mArea = Math.Max(1.0, (double)targetBounds.Width * targetBounds.Height);
                                    isTinyPopup = (pArea > 0 && pArea <= mArea * 0.22);
                                }
                                var rootEl = AutomationElement.FromHandle(hwnds[i]);
                                if (rootEl != null)
                                {
                                    var observeProgress = includeCheckpointSignals && (isCommonDialog || GetWindow(hwnds[i], GW_OWNER) == targetHwnd)
                                        ? observeDialogProgress : observeNamedProgress;
                                    CollectUiaElementsFast(rootEl, targetBounds, localEls, localDialogs, uiaMaxNodes, swUia, uiaBudgetMs, true, isTinyPopup, observeProgress);
                                }
                            }
                            catch { }
                        }
                        if (localEls.Count > 0 || localDialogs.Count > 0) publishUiaSnapshot();

                        // 2. 聚焦子树种子扫描（直击深层 Electron/DOM 模态弹窗及文件对话框内的输入框与按钮）
                        if (focusedEl != null && swUia.ElapsedMilliseconds < uiaBudgetMs)
                        {
                            try
                            {
                                AutomationElement seed = focusedEl;
                                var walker = TreeWalker.ControlViewWalker;
                                for (int up = 0; up < 4; up++)
                                {
                                    var parent = walker.GetParent(seed);
                                    if (parent == null || parent == AutomationElement.RootElement) break;
                                    seed = parent;
                                    var ct = seed.Current.ControlType;
                                    if (ct == ControlType.Window) break;
                                }
                                if (seed != null && seed != AutomationElement.RootElement)
                                {
                                    CollectUiaCachedBfs(seed, targetBounds, localEls, localDialogs, Math.Min(20, uiaMaxNodes), swUia, Math.Min(uiaBudgetMs, (int)swUia.ElapsedMilliseconds + 26), false, true, observeNamedProgress);
                                }
                            }
                            catch { }
                        }
                        if (localEls.Count > 0 || localDialogs.Count > 0) publishUiaSnapshot();

                        // 3. 扫描前台主窗口：仅极小独立弹窗（<=22% 屏幕且非 #32770 文件对话框）走 FindAll，其余统一走预算严格可控的 Cached-Children BFS
                        if (swUia.ElapsedMilliseconds < uiaBudgetMs)
                        {
                            bool isTinyNonFileWindow = false;
                            var fgClsSb = new StringBuilder(64);
                            GetClassName(targetHwnd, fgClsSb, fgClsSb.Capacity);
                            bool fgIsCommonDialog = string.Equals(fgClsSb.ToString(), "#32770", StringComparison.Ordinal);
                            RECT fgRect;
                            if (!fgIsCommonDialog && GetWindowRect(targetHwnd, out fgRect))
                            {
                                double winArea = Math.Max(0, (double)(fgRect.right - fgRect.left) * Math.Max(0, fgRect.bottom - fgRect.top));
                                double monArea = Math.Max(1.0, (double)targetBounds.Width * targetBounds.Height);
                                isTinyNonFileWindow = (winArea > 0 && winArea <= monArea * 0.22);
                            }
                            try
                            {
                                var rootEl = AutomationElement.FromHandle(targetHwnd);
                                if (rootEl != null)
                                {
                                    var observeProgress = includeCheckpointSignals && (fgIsCommonDialog || GetWindow(targetHwnd, GW_OWNER) != IntPtr.Zero)
                                        ? observeDialogProgress : observeNamedProgress;
                                    CollectUiaElementsFast(rootEl, targetBounds, localEls, localDialogs, uiaMaxNodes, swUia, uiaBudgetMs, fgIsCommonDialog, isTinyNonFileWindow, observeProgress);
                                }
                            }
                            catch { }
                        }

                        publishUiaSnapshot();
                    }
                    swUia.Stop();
                    uiaMs = Math.Round(swUia.Elapsed.TotalMilliseconds, 1);
                });
                uiaThread.IsBackground = true;
                uiaThread.Start();
            }

            POINT cursorPt;
            GetCursorPos(out cursorPt);
            int cursorNormX = ClampNorm((cursorPt.x - bounds.Left) * 1000.0 / Math.Max(1, bounds.Width));
            int cursorNormY = ClampNorm((cursorPt.y - bounds.Top) * 1000.0 / Math.Max(1, bounds.Height));

            long captureTs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            var swCap = Stopwatch.StartNew();
            byte[] jpegBytes;
            int outW, outH;
            ulong dhash;
            string voiceSignature = null;
            int changedPixels = 0;
            int[] diffBox = null;
            List<Dictionary<string, object>> elementsSnap;
            List<string> dialogSnap;
            bool checkpointBusySnap;
            Bitmap resized;
            Bitmap zoomPatch;
            CaptureFrameAndOptionalZoom(bounds, maxWidth, includeZoom, cursorNormX, cursorNormY, out resized, out zoomPatch);
            using (resized)
            using (zoomPatch)
            {
                outW = resized.Width;
                outH = resized.Height;
                dhash = ComputeDHash(resized);
                if (includeVoiceSignature) voiceSignature = ComputeVoiceSignature(resized);
                ComputePixelDiff(resized, out changedPixels, out diffBox);
                RememberCaptureForegroundSignature(bounds, resized, fgHwnd, maxWidth);

                // 等待并行 UIA 线程就绪（硬上限 uiaBudgetMs + 20ms，绝不卡死），随后在截屏上绘制标尺网格 + SoM 编号
                if (uiaThread != null) uiaThread.Join(Math.Max(25, uiaBudgetMs + 20));
                lock (uiaLock)
                {
                    elementsSnap = new List<Dictionary<string, object>>(elements);
                    dialogSnap = new List<string>(dialogTexts);
                    checkpointBusySnap = checkpointBusy;
                }

                if (includeGrid)
                {
                    DrawCoordinateGrid(resized);
                }
                if (includeSom && elementsSnap.Count > 0)
                {
                    DrawSomBadges(resized, elementsSnap);
                }
                DrawCursorCrosshair(resized, cursorNormX, cursorNormY);
                if (includeZoom && zoomPatch != null)
                {
                    StampZoomLoupe(resized, zoomPatch, cursorNormX, cursorNormY);
                }
                jpegBytes = EncodeJpeg(resized, quality);
            }
            swCap.Stop();

            int hamming = _hasLastDHash ? HammingDistance(_lastDHash, dhash) : 64;
            _lastDHash = dhash;
            _hasLastDHash = true;

            List<string> openApps, trayApps;
            List<Dictionary<string, object>> openWindows;
            ListAppContext(fgHwnd, out openApps, out trayApps, out openWindows);
            var virtualDesktop = GetVirtualDesktopInfo();

            swTotal.Stop();

            uint fgPid = 0;
            if (fgHwnd != IntPtr.Zero)
            {
                try { GetWindowThreadProcessId(fgHwnd, out fgPid); } catch { }
            }

            var response = new Dictionary<string, object>
            {
                { "ok", true },
                { "frameGen", _currentFrameGen },
                { "captureTs", captureTs },
                { "monitors", Screen.AllScreens.Length },
                { "virtualDesktop", virtualDesktop },
                { "hash", dhash.ToString("x16") },
                { "hammingDiff", hamming },
                { "changedPixels", changedPixels },
                { "diffBox", diffBox },
                { "hasZoom", includeZoom },
                { "hasGrid", includeGrid },
                { "hasSom", includeSom && elementsSnap.Count > 0 },
                { "width", outW },
                { "height", outH },
                { "bytes", jpegBytes.Length },
                { "jpegBase64", Convert.ToBase64String(jpegBytes) },
                { "monitor", new Dictionary<string, object>
                    {
                        { "left", bounds.Left },
                        { "top", bounds.Top },
                        { "width", bounds.Width },
                        { "height", bounds.Height }
                    }
                },
                { "cursor", new Dictionary<string, object> { { "x", cursorNormX }, { "y", cursorNormY } } },
                { "foreground", new Dictionary<string, object>
                    {
                        { "title", Truncate(fgTitle, 100) },
                        { "process", fgProc },
                        { "pid", (int)fgPid },
                        { "handle", fgHwnd.ToInt64().ToString() },
                        { "focusName", focusName },
                        { "focusRole", focusRole },
                        { "focusText", focusText },
                        { "focusIsPassword", focusIsPassword },
                        { "isElevated", IsWindowElevatedAboveUs(fgHwnd) },
                        { "isSecureDesktop", IsSecureDesktopActive() }
                    }
                },
                { "dialogTexts", dialogSnap },
                { "openApps", openApps },
                { "openWindows", openWindows },
                { "trayApps", trayApps },
                { "elements", elementsSnap },
                { "timingMs", new Dictionary<string, object>
                    {
                        { "captureEncode", Math.Round(swCap.Elapsed.TotalMilliseconds, 1) },
                        { "uia", uiaMs },
                        { "total", Math.Round(swTotal.Elapsed.TotalMilliseconds, 1) }
                    }
                }
            };
            if (checkpointBusySnap) response["busy"] = true;
            if (includeVoiceSignature && GetForegroundWindow() == fgHwnd)
                response["voiceSignature"] = voiceSignature;
            return response;
        }

        private static bool IsCheckpointLoadingProgress(AutomationElement el, Rectangle monitorBounds, bool isDialog)
        {
            var info = el.Cached;
            if (info.IsOffscreen) return false;
            var rect = info.BoundingRectangle;
            if (rect.IsEmpty || !(rect.Width >= 8 && rect.Height >= 8) ||
                double.IsInfinity(rect.Width) || double.IsInfinity(rect.Height) ||
                !(rect.Right > monitorBounds.Left && rect.Left < monitorBounds.Right &&
                    rect.Bottom > monitorBounds.Top && rect.Top < monitorBounds.Bottom)) return false;

            // ProgressBar can also mean a persistent meter. Restrict unnamed indicators
            // to dialogs and require that the provider does not expose a numeric range.
            if (!isDialog)
            {
                string name = (info.Name ?? "").Trim().TrimEnd('.', '…', '。', '!', '！').Trim();
                if (!string.Equals(name, "loading", StringComparison.OrdinalIgnoreCase) &&
                    !string.Equals(name, "please wait", StringComparison.OrdinalIgnoreCase) &&
                    name != "加载中" && name != "正在加载" && name != "请稍候" && name != "请稍等") return false;
            }

            object hasRange = el.GetCachedPropertyValue(AutomationElement.IsRangeValuePatternAvailableProperty, true);
            return hasRange is bool && !(bool)hasRange;
        }

        private static void TryAddCachedElement(
            AutomationElement el,
            Rectangle monitorBounds,
            List<Dictionary<string, object>> output,
            List<string> dialogTexts,
            bool isOwnedPopup,
            bool collectDialogTexts)
        {
            var info = el.Cached;
            if (info.IsOffscreen || !info.IsEnabled) return;
            var rect = info.BoundingRectangle;
            if (rect.IsEmpty || double.IsInfinity(rect.Width) || double.IsNaN(rect.Width)) return;
            if (rect.Width < 8 || rect.Height < 8) return;
            if (rect.Right < monitorBounds.Left || rect.Left > monitorBounds.Right ||
                rect.Bottom < monitorBounds.Top || rect.Top > monitorBounds.Bottom) return;

            string name = Truncate(info.Name, 50);
            if (collectDialogTexts && info.ControlType == ControlType.Text && !string.IsNullOrEmpty(name) && dialogTexts.Count < 6)
            {
                if (!dialogTexts.Contains(name)) dialogTexts.Add(name);
                return;
            }

            if (!InteractiveTypes.Contains(info.ControlType) || info.ControlType == ControlType.Document) return;
            bool isEdit = (info.ControlType == ControlType.Edit || info.ControlType == ControlType.ComboBox || info.ControlType == ControlType.Spinner);
            if (string.IsNullOrEmpty(name) && !isEdit && !info.IsPassword) return;

            int cx = ClampNorm(((rect.Left + rect.Width / 2.0) - monitorBounds.Left) * 1000.0 / Math.Max(1, monitorBounds.Width));
            int cy = ClampNorm(((rect.Top + rect.Height / 2.0) - monitorBounds.Top) * 1000.0 / Math.Max(1, monitorBounds.Height));
            int nw = ClampNorm(rect.Width * 1000.0 / Math.Max(1, monitorBounds.Width));
            int nh = ClampNorm(rect.Height * 1000.0 / Math.Max(1, monitorBounds.Height));
            string role = ShortRole(info.ControlType);

            for (int k = 0; k < output.Count; k++)
            {
                if (Math.Abs(GetInt(output[k], "x", -999) - cx) <= 10 &&
                    Math.Abs(GetInt(output[k], "y", -999) - cy) <= 10 &&
                    string.Equals(GetString(output[k], "n", ""), name, StringComparison.Ordinal))
                {
                    return;
                }
            }

            // 零额外 COM 开销读取已缓存的控件实时状态（严禁读取密码框 Value！）
            string val = null;
            string checkedState = null;
            bool selected = false;
            bool expanded = false;
            try
            {
                if (!info.IsPassword && isEdit)
                {
                    object rawVal = el.GetCachedPropertyValue(ValuePattern.ValueProperty, true);
                    string sv = rawVal as string;
                    if (!string.IsNullOrEmpty(sv))
                    {
                        string trimmedVal = sv.Replace("\r", " ").Replace("\n", " ").Trim();
                        if (!string.IsNullOrEmpty(trimmedVal)) val = Truncate(trimmedVal, 48);
                    }
                }
                if (info.ControlType == ControlType.CheckBox || info.ControlType == ControlType.Button || info.ControlType == ControlType.MenuItem)
                {
                    object rawTog = el.GetCachedPropertyValue(TogglePattern.ToggleStateProperty, true);
                    if (rawTog is ToggleState)
                    {
                        ToggleState ts = (ToggleState)rawTog;
                        checkedState = ts == ToggleState.On ? "ON" : (ts == ToggleState.Off ? "OFF" : "MIXED");
                    }
                }
                if (info.ControlType == ControlType.RadioButton || info.ControlType == ControlType.TabItem)
                {
                    object rawSel = el.GetCachedPropertyValue(SelectionItemPattern.IsSelectedProperty, true);
                    if (rawSel is bool)
                    {
                        bool isSel = (bool)rawSel;
                        if (info.ControlType == ControlType.RadioButton) checkedState = isSel ? "ON" : "OFF";
                        else if (isSel) selected = true;
                    }
                }
                if (info.ControlType == ControlType.ComboBox || info.ControlType == ControlType.Button || info.ControlType == ControlType.TreeItem)
                {
                    object rawExp = el.GetCachedPropertyValue(ExpandCollapsePattern.ExpandCollapseStateProperty, true);
                    if (rawExp is ExpandCollapseState)
                    {
                        ExpandCollapseState ecs = (ExpandCollapseState)rawExp;
                        if (ecs == ExpandCollapseState.Expanded || ecs == ExpandCollapseState.PartiallyExpanded)
                        {
                            expanded = true;
                        }
                    }
                }
            }
            catch { }

            bool isTitlebarChrome = IsMainWindowChromeControl(rect, name, isOwnedPopup);
            bool looksModalAction = isOwnedPopup ||
                (!isTitlebarChrome && info.ControlType == ControlType.Button && !string.IsNullOrEmpty(name) && ModalActionKeywords.Contains(name.Trim()));
            bool isFormControl = isEdit || info.ControlType == ControlType.CheckBox || info.ControlType == ControlType.RadioButton;
            int prio = isOwnedPopup ? 0 : (isTitlebarChrome ? 3 : (looksModalAction ? 1 : (isFormControl ? 1 : 2)));

            var item = new Dictionary<string, object>
            {
                { "r", role },
                { "n", name },
                { "x", cx },
                { "y", cy },
                { "w", nw },
                { "h", nh },
                { "pw", info.IsPassword },
                { "modal", looksModalAction },
                { "_prio", prio }
            };
            if (!string.IsNullOrEmpty(val)) item["val"] = val;
            if (!string.IsNullOrEmpty(checkedState)) item["checked"] = checkedState;
            if (selected) item["sel"] = true;
            if (expanded) item["expanded"] = true;
            output.Add(item);
        }

        private static void AddStatePropertiesToCache(CacheRequest cr, bool includeCheckpointSignals)
        {
            cr.Add(AutomationElement.NameProperty);
            cr.Add(AutomationElement.ControlTypeProperty);
            cr.Add(AutomationElement.BoundingRectangleProperty);
            cr.Add(AutomationElement.IsOffscreenProperty);
            cr.Add(AutomationElement.IsEnabledProperty);
            cr.Add(AutomationElement.IsPasswordProperty);
            cr.Add(ValuePattern.ValueProperty);
            cr.Add(TogglePattern.ToggleStateProperty);
            cr.Add(SelectionItemPattern.IsSelectedProperty);
            cr.Add(ExpandCollapsePattern.ExpandCollapseStateProperty);
            if (includeCheckpointSignals) cr.Add(AutomationElement.IsRangeValuePatternAvailableProperty);
        }

        private static void CollectUiaCachedBfs(
            AutomationElement root,
            Rectangle monitorBounds,
            List<Dictionary<string, object>> output,
            List<string> dialogTexts,
            int maxNodes,
            Stopwatch sw,
            int budgetMs,
            bool isOwnedPopup,
            bool collectDialogTexts,
            Action<AutomationElement> observeProgress)
        {
            var cr = new CacheRequest();
            cr.TreeScope = TreeScope.Element | TreeScope.Children;
            cr.TreeFilter = Automation.ControlViewCondition;
            AddStatePropertiesToCache(cr, observeProgress != null);

            var queue = new Queue<AutomationElement>();
            queue.Enqueue(root);
            int expanded = 0;

            while (queue.Count > 0 && output.Count < maxNodes && expanded < 95)
            {
                if (sw.ElapsedMilliseconds >= budgetMs) break;
                var cur = queue.Dequeue();
                expanded++;

                AutomationElement cachedNode = null;
                try
                {
                    cachedNode = cur.GetUpdatedCache(cr);
                }
                catch { continue; }
                if (cachedNode == null) continue;

                AutomationElementCollection children = null;
                try { children = cachedNode.CachedChildren; } catch { continue; }
                if (children == null) continue;

                int limit = Math.Min(children.Count, 120);
                for (int i = 0; i < limit && output.Count < maxNodes; i++)
                {
                    if (sw.ElapsedMilliseconds >= budgetMs) break;
                    try
                    {
                        var child = children[i];
                        var info = child.Cached;
                        if (observeProgress != null && info.ControlType == ControlType.ProgressBar)
                        {
                            observeProgress(child);
                            continue;
                        }
                        TryAddCachedElement(child, monitorBounds, output, dialogTexts, isOwnedPopup, collectDialogTexts);
                        // 跳过已离屏、已禁用或零尺寸/屏幕外容器子树（避免 Chromium/Electron 隐藏后台标签页泄出幽灵控件）
                        var cRect = info.BoundingRectangle;
                        bool containerVisible = !info.IsOffscreen && info.IsEnabled &&
                            !cRect.IsEmpty && !double.IsInfinity(cRect.Width) && !double.IsNaN(cRect.Width) &&
                            cRect.Width >= 10 && cRect.Height >= 10 &&
                            cRect.Right >= monitorBounds.Left && cRect.Left <= monitorBounds.Right &&
                            cRect.Bottom >= monitorBounds.Top && cRect.Top <= monitorBounds.Bottom;
                        if (containerVisible && queue.Count < 180)
                        {
                            var ct = info.ControlType;
                            bool isHeavyList = (ct == ControlType.DataGrid || ct == ControlType.Tree);
                            if (ct == ControlType.Pane || ct == ControlType.Group || ct == ControlType.Window ||
                                ct == ControlType.Custom || ct == ControlType.ToolBar || ct == ControlType.Tab ||
                                ct == ControlType.Menu || ct == ControlType.MenuBar ||
                                ct == ControlType.Document || ct == ControlType.Table || ct == ControlType.DataItem ||
                                (ct == ControlType.List && output.Count < 24) ||
                                (isHeavyList && output.Count < 16))
                            {
                                queue.Enqueue(child);
                            }
                        }
                    }
                    catch { }
                }
            }
        }

        private static void CollectUiaElementsFast(
            AutomationElement root,
            Rectangle monitorBounds,
            List<Dictionary<string, object>> output,
            List<string> dialogTexts,
            int maxNodes,
            Stopwatch sw,
            int budgetMs,
            bool isOwnedPopup,
            bool useDescendantsFindAll,
            Action<AutomationElement> observeProgress)
        {
            if (useDescendantsFindAll)
            {
                var cr = new CacheRequest();
                cr.TreeScope = TreeScope.Element;
                AddStatePropertiesToCache(cr, observeProgress != null);

                if (isOwnedPopup && dialogTexts.Count < 6)
                {
                    try
                    {
                        using (cr.Activate())
                        {
                            var texts = root.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Text));
                            if (texts != null)
                            {
                                for (int i = 0; i < texts.Count && dialogTexts.Count < 6; i++)
                                {
                                    if (sw.ElapsedMilliseconds >= budgetMs) break;
                                    try
                                    {
                                        var tInfo = texts[i].Cached;
                                        if (!tInfo.IsOffscreen)
                                        {
                                            string txt = Truncate(tInfo.Name, 80);
                                            if (!string.IsNullOrEmpty(txt) && !dialogTexts.Contains(txt)) dialogTexts.Add(txt);
                                        }
                                    }
                                    catch { }
                                }
                            }
                        }
                    }
                    catch { }
                }

                AutomationElementCollection found = null;
                try
                {
                    using (cr.Activate())
                    {
                        found = root.FindAll(TreeScope.Descendants, observeProgress == null ? InteractiveUiaCondition : CheckpointUiaCondition);
                    }
                }
                catch { found = null; }

                if (found != null && found.Count > 0)
                {
                    int scanLimit = Math.Min(found.Count, 260);
                    for (int i = 0; i < scanLimit && output.Count < maxNodes; i++)
                    {
                        if (sw.ElapsedMilliseconds >= budgetMs) break;
                        try
                        {
                            var el = found[i];
                            if (observeProgress != null && el.Cached.ControlType == ControlType.ProgressBar)
                            {
                                observeProgress(el);
                                continue;
                            }
                            TryAddCachedElement(el, monitorBounds, output, dialogTexts, isOwnedPopup, false);
                        }
                        catch { }
                    }
                    if (output.Count > 0) return;
                }
            }

            // 大窗口 / Chromium 主窗：预算严格可控的单次批量 Cached-Children BFS
            CollectUiaCachedBfs(root, monitorBounds, output, dialogTexts, maxNodes, sw, budgetMs, isOwnedPopup, isOwnedPopup, observeProgress);
            if (output.Count == 0 && sw.ElapsedMilliseconds < budgetMs)
            {
                CollectUiaElements(root, monitorBounds, output, maxNodes, sw, budgetMs, isOwnedPopup);
            }
        }

        private static void CollectUiaElements(
            AutomationElement root,
            Rectangle monitorBounds,
            List<Dictionary<string, object>> output,
            int maxNodes,
            Stopwatch sw,
            int budgetMs,
            bool isOwnedPopup = false)
        {
            var walker = TreeWalker.ControlViewWalker;
            var queue = new Queue<AutomationElement>();
            queue.Enqueue(root);
            int visited = 0;

            while (queue.Count > 0 && output.Count < maxNodes && visited < 260)
            {
                if (sw.ElapsedMilliseconds >= budgetMs) break;
                var cur = queue.Dequeue();
                visited++;

                AutomationElement child = null;
                try { child = walker.GetFirstChild(cur); } catch { child = null; }

                int siblingCount = 0;
                while (child != null && output.Count < maxNodes && siblingCount < 45)
                {
                    if (sw.ElapsedMilliseconds >= budgetMs) break;
                    siblingCount++;
                    try
                    {
                        var info = child.Current;
                        if (!info.IsOffscreen && info.IsEnabled)
                        {
                            var rect = info.BoundingRectangle;
                            if (!rect.IsEmpty && rect.Width >= 8 && rect.Height >= 8)
                            {
                                bool interesting = InteractiveTypes.Contains(info.ControlType);
                                string name = Truncate(info.Name, 50);
                                if (interesting && (!string.IsNullOrEmpty(name) || info.ControlType == ControlType.Edit || info.ControlType == ControlType.Spinner || info.IsPassword))
                                {
                                    int cx = ClampNorm(((rect.Left + rect.Width / 2.0) - monitorBounds.Left) * 1000.0 / Math.Max(1, monitorBounds.Width));
                                    int cy = ClampNorm(((rect.Top + rect.Height / 2.0) - monitorBounds.Top) * 1000.0 / Math.Max(1, monitorBounds.Height));
                                    int nw = ClampNorm(rect.Width * 1000.0 / Math.Max(1, monitorBounds.Width));
                                    int nh = ClampNorm(rect.Height * 1000.0 / Math.Max(1, monitorBounds.Height));
                                    bool isTitlebarChrome = IsMainWindowChromeControl(rect, name, isOwnedPopup);
                                    bool looksModalAction = isOwnedPopup ||
                                        (!isTitlebarChrome && info.ControlType == ControlType.Button && !string.IsNullOrEmpty(name) && ModalActionKeywords.Contains(name.Trim()));
                                    output.Add(new Dictionary<string, object>
                                    {
                                        { "r", ShortRole(info.ControlType) },
                                        { "n", name },
                                        { "x", cx },
                                        { "y", cy },
                                        { "w", nw },
                                        { "h", nh },
                                        { "pw", info.IsPassword },
                                        { "modal", looksModalAction },
                                        { "_prio", isOwnedPopup ? 0 : (isTitlebarChrome ? 3 : (looksModalAction ? 1 : 2)) }
                                    });
                                }
                                if (queue.Count < 180) queue.Enqueue(child);
                            }
                        }
                    }
                    catch { }

                    try { child = walker.GetNextSibling(child); } catch { child = null; }
                }
            }
        }

        private static readonly Condition OptionItemUiaCondition = new OrCondition(
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ListItem),
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.MenuItem)
        );

        private static bool TrySelectDropdownOption(int x, int y, string optionText, Rectangle monitorBounds, out string method, out string matchedName)
        {
            method = "typeahead_enter";
            matchedName = "";
            if (x >= 0 && y >= 0)
            {
                MoveNorm(x, y);
                WaitInputDelay(15);
                SendMouseClick("left", 1);
                WaitInputDelay(130);
            }

            string target = (optionText ?? "").Trim();
            if (string.IsNullOrEmpty(target)) return false;

            var roots = new List<AutomationElement>();
            var seenHwnds = new HashSet<long>();
            IntPtr fgHwnd = GetForegroundWindow();
            uint fgPid = 0;
            if (fgHwnd != IntPtr.Zero)
            {
                try { GetWindowThreadProcessId(fgHwnd, out fgPid); } catch { }
            }

            // 1. 收集位于前台窗口之上的同进程弹窗及 Win32 ComboLBox（覆盖 Chrome/Edge 原生 <select> 与 Win32 ComboBox）
            EnumWindows((h, lp) =>
            {
                if (roots.Count >= 4) return false;
                if (h == fgHwnd) return false;
                if (!IsWindowVisible(h) || IsIconic(h)) return true;
                uint pid = 0;
                GetWindowThreadProcessId(h, out pid);
                var clsSb = new StringBuilder(64);
                GetClassName(h, clsSb, clsSb.Capacity);
                string cls = clsSb.ToString();
                bool isComboLBox = string.Equals(cls, "ComboLBox", StringComparison.OrdinalIgnoreCase);
                if (isComboLBox || (fgPid != 0 && pid == fgPid && cls.IndexOf("tooltip", StringComparison.OrdinalIgnoreCase) < 0))
                {
                    RECT r;
                    if (GetWindowRect(h, out r) && (r.right - r.left) >= 30 && (r.bottom - r.top) >= 18)
                    {
                        if (seenHwnds.Add(h.ToInt64()))
                        {
                            try
                            {
                                var el = AutomationElement.FromHandle(h);
                                if (el != null) roots.Add(el);
                            }
                            catch { }
                        }
                    }
                }
                return true;
            }, IntPtr.Zero);

            CheckInputDeadline();
            // 2. 收集聚焦控件及其向上 3 层祖先（覆盖页内 React/AntD/MUI/WPF 下拉菜单）
            try
            {
                var focused = AutomationElement.FocusedElement;
                if (focused != null)
                {
                    var walker = TreeWalker.ControlViewWalker;
                    AutomationElement cur = focused;
                    for (int up = 0; up < 3 && cur != null; up++)
                    {
                        roots.Add(cur);
                        var p = walker.GetParent(cur);
                        if (p == null || p == AutomationElement.RootElement) break;
                        cur = p;
                        if (cur.Current.ControlType == ControlType.Window) break;
                    }
                }
            }
            catch { }

            var cr = new CacheRequest();
            cr.TreeScope = TreeScope.Element;
            cr.Add(AutomationElement.NameProperty);
            cr.Add(AutomationElement.ControlTypeProperty);
            cr.Add(AutomationElement.BoundingRectangleProperty);
            cr.Add(AutomationElement.IsOffscreenProperty);
            cr.Add(AutomationElement.IsEnabledProperty);

            int bestScore = 0;
            int bestCx = -1, bestCy = -1;
            string bestName = "";
            var sw = Stopwatch.StartNew();

            for (int rIdx = 0; rIdx < roots.Count && sw.ElapsedMilliseconds < 180; rIdx++)
            {
                CheckInputDeadline();
                AutomationElementCollection items = null;
                try
                {
                    using (cr.Activate())
                    {
                        items = roots[rIdx].FindAll(TreeScope.Descendants, OptionItemUiaCondition);
                    }
                }
                catch { items = null; }
                if (items == null || items.Count == 0) continue;

                int limit = Math.Min(items.Count, 80);
                for (int i = 0; i < limit; i++)
                {
                    try
                    {
                        var info = items[i].Cached;
                        if (info.IsOffscreen || !info.IsEnabled) continue;
                        string n = (info.Name ?? "").Trim();
                        if (string.IsNullOrEmpty(n)) continue;
                        int score = 0;
                        if (string.Equals(n, target, StringComparison.OrdinalIgnoreCase)) score = 3;
                        else if (n.StartsWith(target, StringComparison.OrdinalIgnoreCase)) score = 2;
                        else if (n.IndexOf(target, StringComparison.OrdinalIgnoreCase) >= 0) score = 1;
                        if (score <= bestScore) continue;

                        var rect = info.BoundingRectangle;
                        if (rect.IsEmpty || double.IsInfinity(rect.Width) || double.IsNaN(rect.Width)) continue;
                        if (rect.Width < 8 || rect.Height < 6) continue;
                        if (rect.Right < monitorBounds.Left || rect.Left > monitorBounds.Right ||
                            rect.Bottom < monitorBounds.Top || rect.Top > monitorBounds.Bottom) continue;

                        bestScore = score;
                        bestName = n;
                        bestCx = ClampNorm(((rect.Left + rect.Width / 2.0) - monitorBounds.Left) * 1000.0 / Math.Max(1, monitorBounds.Width));
                        bestCy = ClampNorm(((rect.Top + rect.Height / 2.0) - monitorBounds.Top) * 1000.0 / Math.Max(1, monitorBounds.Height));
                        if (bestScore == 3) break;
                    }
                    catch { }
                }
                if (bestScore == 3) break;
            }

            if (bestScore > 0 && bestCx >= 0 && bestCy >= 0)
            {
                MoveNorm(bestCx, bestCy);
                WaitInputDelay(15);
                SendMouseClick("left", 1);
                method = "uia_popup_click";
                matchedName = bestName;
                return true;
            }

            // 兜底：无 UIA 弹出项（如自绘 Canvas 下拉）时用键盘首词定位 + Enter 确认
            string prefix = target.Length > 12 ? target.Substring(0, 12) : target;
            SendUnicodeText(prefix);
            WaitInputDelay(55);
            SendKeyCombo("enter");
            method = "typeahead_enter";
            matchedName = prefix;
            return true;
        }

        private static Dictionary<string, object> HandleAction(Dictionary<string, object> req)
        {
            var sw = Stopwatch.StartNew();
            int expectedGen = GetInt(req, "expectedFrameGen", 0);
            if (expectedGen > 0 && expectedGen != _currentFrameGen)
            {
                return new Dictionary<string, object>
                {
                    { "ok", false },
                    { "error", "stale_frame_gen" },
                    { "currentFrameGen", _currentFrameGen }
                };
            }

            if (_lastMonitorBounds.IsEmpty)
            {
                IntPtr fg; string t, p;
                ResolveTargetScreen(out fg, out t, out p);
            }

            string action = GetString(req, "action", "");
            long captureTs = GetLong(req, "captureTs", 0);
            int maxStaleMs = GetInt(req, "maxStaleMs", 0);
            if (captureTs > 0 && maxStaleMs > 0 &&
                (action == "click" || action == "double_click" || action == "right_click" || action == "drag"))
            {
                long ageMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - captureTs;
                if (ageMs > maxStaleMs && !_lastMonitorBounds.IsEmpty)
                {
                    if (_hasLastCaptureFgHash && _lastCaptureFgHwnd != IntPtr.Zero)
                    {
                        // Scoped stale check: only the foreground window content/movement matters;
                        // animated pixels elsewhere on the desktop must not reject a valid action.
                        IntPtr curFg = GetForegroundWindow();
                        if (curFg == IntPtr.Zero || curFg != _lastCaptureFgHwnd)
                        {
                            return new Dictionary<string, object>
                            {
                                { "ok", false }, { "error", "stale_frame_changed" },
                                { "ageMs", ageMs }, { "scope", "foreground" }, { "reason", "foreground_changed" }
                            };
                        }
                        Rectangle curPhys = Rectangle.Intersect(_lastMonitorBounds, GetVisibleWindowRect(curFg));
                        if (!RectsClose(curPhys, _lastCaptureFgPhysRect, 2))
                        {
                            return new Dictionary<string, object>
                            {
                                { "ok", false }, { "error", "stale_frame_changed" },
                                { "ageMs", ageMs }, { "scope", "foreground" }, { "reason", "foreground_moved_or_resized" }
                            };
                        }
                        ulong curFgHash;
                        using (var fgSmall = CaptureScaledGdi(curPhys, 64))
                        {
                            curFgHash = ComputeDHash(fgSmall);
                        }
                        int fgDiff = HammingDistance(_lastCaptureFgDHash, curFgHash);
                        if (fgDiff >= 12)
                        {
                            return new Dictionary<string, object>
                            {
                                { "ok", false }, { "error", "stale_frame_changed" },
                                { "ageMs", ageMs }, { "scope", "foreground" }, { "reason", "foreground_content_changed" },
                                { "fgHammingDiff", fgDiff }, { "hammingDiff", fgDiff }
                            };
                        }
                    }
                    else
                    {
                        // Fallback for captures without a usable foreground region signature.
                        ulong curHash;
                        using (var small = CaptureScaledGdi(_lastMonitorBounds, 64))
                        {
                            curHash = ComputeDHash(small);
                        }
                        int diff = _hasLastDHash ? HammingDistance(_lastDHash, curHash) : 0;
                        if (diff >= 14)
                        {
                            return new Dictionary<string, object>
                            {
                                { "ok", false },
                                { "error", "stale_frame_changed" },
                                { "ageMs", ageMs },
                                { "hammingDiff", diff }
                            };
                        }
                    }
                }
            }

            Interlocked.Exchange(ref _injecting, 1);
            try
            {
                CheckHeldInputs();
                switch (action)
                {
                    case "move":
                        MoveNorm(GetInt(req, "x", 500), GetInt(req, "y", 500));
                        break;

                    case "mouse_down":
                    case "mouse_up":
                    {
                        int x = GetInt(req, "x", -1);
                        int y = GetInt(req, "y", -1);
                        if (x >= 0 && y >= 0) MoveNorm(x, y);
                        bool isRight = GetString(req, "button", "left").Equals("right", StringComparison.OrdinalIgnoreCase);
                        bool isDown = action == "mouse_down";
                        if (isRight)
                        {
                            SendMouseFlags(isDown ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP, 0);
                        }
                        else
                        {
                            SendMouseFlags(isDown ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP, 0);
                        }
                        break;
                    }

                    case "click":
                    case "double_click":
                    case "right_click":
                    case "middle_click":
                    {
                        int x = GetInt(req, "x", -1);
                        int y = GetInt(req, "y", -1);
                        if (x >= 0 && y >= 0)
                        {
                            MoveNorm(x, y);
                            WaitInputDelay(12);
                        }
                        string btn = action == "right_click" ? "right" : (action == "middle_click" ? "middle" : GetString(req, "button", "left"));
                        int count = action == "double_click" ? 2 : Math.Max(1, Math.Min(3, GetInt(req, "count", 1)));
                        SendMouseClick(btn, count);
                        break;
                    }

                    case "select_option":
                    {
                        int x = GetInt(req, "x", -1);
                        int y = GetInt(req, "y", -1);
                        string opt = GetString(req, "option", "");
                        string selMethod, selMatched;
                        TrySelectDropdownOption(x, y, opt, _lastMonitorBounds, out selMethod, out selMatched);
                        break;
                    }

                    case "drag":
                    {
                        int x1 = GetInt(req, "x1", 500);
                        int y1 = GetInt(req, "y1", 500);
                        int x2 = GetInt(req, "x2", 500);
                        int y2 = GetInt(req, "y2", 500);
                        int steps = Math.Max(6, Math.Min(24, GetInt(req, "steps", 12)));
                        MoveNorm(x1, y1);
                        WaitInputDelay(15);
                        SendMouseFlags(MOUSEEVENTF_LEFTDOWN, 0);
                        WaitInputDelay(20);
                        for (int i = 1; i <= steps; i++)
                        {
                            CheckTakeover();
                            int ix = x1 + (int)Math.Round((x2 - x1) * (i / (double)steps));
                            int iy = y1 + (int)Math.Round((y2 - y1) * (i / (double)steps));
                            MoveNorm(ix, iy);
                            WaitInputDelay(8);
                        }
                        WaitInputDelay(18);
                        SendMouseFlags(MOUSEEVENTF_LEFTUP, 0);
                        break;
                    }

                    case "scroll":
                    {
                        int x = GetInt(req, "x", -1);
                        int y = GetInt(req, "y", -1);
                        if (x >= 0 && y >= 0)
                        {
                            MoveNorm(x, y);
                        }
                        else
                        {
                            IntPtr fgW = GetForegroundWindow();
                            RECT fr;
                            POINT cp;
                            if (fgW != IntPtr.Zero && GetWindowRect(fgW, out fr) && GetCursorPos(out cp))
                            {
                                bool inside = cp.x >= fr.left + 12 && cp.x <= fr.right - 12 && cp.y >= fr.top + 80 && cp.y <= fr.bottom - 12;
                                if (!inside && (fr.right - fr.left) > 120 && (fr.bottom - fr.top) > 120 && !_lastMonitorBounds.IsEmpty)
                                {
                                    int cx = (fr.left + fr.right) / 2;
                                    int cy = (fr.top + fr.bottom) / 2;
                                    int nx = Math.Max(0, Math.Min(1000, (int)Math.Round((cx - _lastMonitorBounds.Left) * 1000.0 / Math.Max(1, _lastMonitorBounds.Width))));
                                    int ny = Math.Max(0, Math.Min(1000, (int)Math.Round((cy - _lastMonitorBounds.Top) * 1000.0 / Math.Max(1, _lastMonitorBounds.Height))));
                                    MoveNorm(nx, ny);
                                }
                            }
                        }
                        int dy = GetInt(req, "dy", 0);
                        int dx = GetInt(req, "dx", 0);
                        if (dy != 0) SendMouseFlags(MOUSEEVENTF_WHEEL, unchecked((uint)(dy * 120)));
                        if (dx != 0) SendMouseFlags(MOUSEEVENTF_HWHEEL, unchecked((uint)(dx * 120)));
                        break;
                    }

                    case "switch_window":
                    {
                        IntPtr targetHwnd = IntPtr.Zero;
                        string hStr = GetString(req, "handle", "");
                        long hLong;
                        if (!string.IsNullOrEmpty(hStr) && long.TryParse(hStr, out hLong) && hLong != 0)
                        {
                            targetHwnd = new IntPtr(hLong);
                        }
                        else
                        {
                            int wid = GetInt(req, "winId", 0);
                            if (wid > 0 && _lastWindowMap.ContainsKey(wid))
                            {
                                targetHwnd = _lastWindowMap[wid];
                            }
                        }
                        if (targetHwnd == IntPtr.Zero || !IsWindow(targetHwnd))
                        {
                            sw.Stop();
                            return new Dictionary<string, object>
                            {
                                { "ok", false },
                                { "error", "window_not_found" },
                                { "ms", Math.Round(sw.Elapsed.TotalMilliseconds, 1) }
                            };
                        }
                        CheckInputDeadline();
                        bool switched = ActivateExistingWindow(targetHwnd);
                        CheckInputDeadline();
                        sw.Stop();
                        var titleSb = new StringBuilder(160);
                        GetWindowText(targetHwnd, titleSb, titleSb.Capacity);
                        return new Dictionary<string, object>
                        {
                            { "ok", switched },
                            { "action", "switch_window" },
                            { "switchedTo", Truncate(titleSb.ToString(), 80) },
                            { "ms", Math.Round(sw.Elapsed.TotalMilliseconds, 1) }
                        };
                    }

                    case "type_delta":
                    {
                        // Atomic paste avoids fragmenting spreadsheet cells/formulas/URL bars into
                        // multiple Ctrl+V overwrites; engine.js automatically falls back to full atomic `type`.
                        sw.Stop();
                        return new Dictionary<string, object>
                        {
                            { "ok", false },
                            { "error", "atomic_paste_preferred" },
                            { "ms", Math.Round(sw.Elapsed.TotalMilliseconds, 1) }
                        };
                    }

                    case "type":
                    {
                        CheckTypeTarget();
                        string text = GetString(req, "text", "");
                        bool pressEnter = GetBool(req, "enter", false);
                        if (!string.IsNullOrEmpty(text))
                        {
                            SendTextRobust(text, pressEnter, 65);
                        }
                        else if (pressEnter)
                        {
                            IntPtr imeWnd;
                            int prevImeOpen, prevConv;
                            bool imeChanged = SuspendForegroundIme(out imeWnd, out prevImeOpen, out prevConv);
                            Exception primary = null;
                            try
                            {
                                SendKeyCombo("enter");
                                if (imeChanged) Thread.Sleep(25);
                            }
                            catch (Exception ex) { primary = ex; throw; }
                            finally
                            {
                                if (imeChanged)
                                {
                                    try { RestoreForegroundIme(imeWnd, prevImeOpen, prevConv); }
                                    catch { if (primary == null || primary.Message == "input_cancelled") throw; }
                                }
                            }
                        }
                        break;
                    }

                    case "key":
                    {
                        string combo = GetString(req, "combo", "");
                        string expectedFgHandle = GetString(req, "expectedFgHandle", "");
                        int expectedFgPid = GetInt(req, "expectedFgPid", 0);
                        if (!string.IsNullOrEmpty(expectedFgHandle) || expectedFgPid > 0)
                        {
                            IntPtr curFg = GetForegroundWindow();
                            string curHandle = curFg.ToInt64().ToString();
                            uint curPid = 0;
                            if (curFg != IntPtr.Zero)
                            {
                                try { GetWindowThreadProcessId(curFg, out curPid); } catch { }
                            }
                            bool handleMismatch = !string.IsNullOrEmpty(expectedFgHandle) && expectedFgHandle != "0" && !string.Equals(curHandle, expectedFgHandle, StringComparison.Ordinal);
                            bool pidMismatch = expectedFgPid > 0 && (int)curPid != expectedFgPid;
                            // One process may own several windows. A matching PID cannot excuse a different HWND.
                            if (pidMismatch || handleMismatch)
                            {
                                return new Dictionary<string, object>
                                {
                                    { "ok", false },
                                    { "error", "fg_window_changed" },
                                    { "expectedFgHandle", expectedFgHandle },
                                    { "actualFgHandle", curHandle },
                                    { "expectedFgPid", expectedFgPid },
                                    { "actualFgPid", (int)curPid }
                                };
                            }
                        }
                        if (!string.IsNullOrEmpty(combo)) SendKeyCombo(combo);
                        break;
                    }

                    case "wait":
                    {
                        int ms = Math.Max(0, Math.Min(4000, GetInt(req, "ms", 300)));
                        bool smart = GetBool(req, "smart", true);
                        var waitSw = Stopwatch.StartNew();
                        IntPtr startFg = GetForegroundWindow();
                        ulong startHash = 0;
                        bool hasStartHash = false;
                        if (smart && !_lastMonitorBounds.IsEmpty)
                        {
                            using (var initSmall = CaptureScaledGdi(_lastMonitorBounds, 64))
                            {
                                startHash = ComputeDHash(initSmall);
                                hasStartHash = true;
                            }
                        }
                        long lastHashCheckMs = 0;
                        bool wokeEarly = false;
                        bool changeDetected = false;
                        long changeAtMs = 0;
                        ulong prevAnimHash = startHash;

                        while (waitSw.ElapsedMilliseconds < ms)
                        {
                            long rem = ms - waitSw.ElapsedMilliseconds;
                            if (rem <= 0) break;
                            WaitInputDelay((int)Math.Min(25, rem));
                            CheckInputDeadline();

                            if (!smart) continue;

                            // 50ms 起监测前台弹窗/焦点窗口切换；120ms 起监测像素差分；变化后再等一拍动画稳定后早醒
                            if (waitSw.ElapsedMilliseconds >= 50)
                            {
                                if (!changeDetected)
                                {
                                    IntPtr curFg = GetForegroundWindow();
                                    if (curFg != IntPtr.Zero && curFg != startFg)
                                    {
                                        changeDetected = true;
                                        changeAtMs = waitSw.ElapsedMilliseconds;
                                        lastHashCheckMs = changeAtMs;
                                        if (!_lastMonitorBounds.IsEmpty)
                                        {
                                            using (var s0 = CaptureScaledGdi(_lastMonitorBounds, 64)) prevAnimHash = ComputeDHash(s0);
                                        }
                                        continue;
                                    }
                                    if (waitSw.ElapsedMilliseconds >= 120 && hasStartHash && !_lastMonitorBounds.IsEmpty && (waitSw.ElapsedMilliseconds - lastHashCheckMs) >= 100)
                                    {
                                        lastHashCheckMs = waitSw.ElapsedMilliseconds;
                                        using (var small = CaptureScaledGdi(_lastMonitorBounds, 64))
                                        {
                                            ulong ch = ComputeDHash(small);
                                            if (HammingDistance(startHash, ch) >= 4)
                                            {
                                                changeDetected = true;
                                                changeAtMs = waitSw.ElapsedMilliseconds;
                                                prevAnimHash = ch;
                                                continue;
                                            }
                                        }
                                    }
                                }
                                else if ((waitSw.ElapsedMilliseconds - lastHashCheckMs) >= 85)
                                {
                                    lastHashCheckMs = waitSw.ElapsedMilliseconds;
                                    long settleElapsed = waitSw.ElapsedMilliseconds - changeAtMs;
                                    if (_lastMonitorBounds.IsEmpty || settleElapsed >= 240)
                                    {
                                        wokeEarly = true;
                                        break;
                                    }
                                    using (var small = CaptureScaledGdi(_lastMonitorBounds, 64))
                                    {
                                        ulong ch = ComputeDHash(small);
                                        if (HammingDistance(prevAnimHash, ch) <= 2)
                                        {
                                            wokeEarly = true;
                                            break;
                                        }
                                        prevAnimHash = ch;
                                    }
                                }
                            }
                        }
                        CheckInputDeadline();
                        sw.Stop();
                        return new Dictionary<string, object>
                        {
                            { "ok", true },
                            { "action", "wait" },
                            { "wokeEarly", wokeEarly },
                            { "ms", Math.Round(waitSw.Elapsed.TotalMilliseconds, 1) }
                        };
                    }

                    default:
                        return new Dictionary<string, object> { { "ok", false }, { "error", "unknown action: " + action } };
                }
                CheckTakeover();
                CheckInputCancellation();
                ResetMouseAnchorAfterInject(120);
            }
            finally
            {
                Interlocked.Exchange(ref _injecting, 0);
            }

            sw.Stop();
            return new Dictionary<string, object>
            {
                { "ok", true },
                { "action", action },
                { "ms", Math.Round(sw.Elapsed.TotalMilliseconds, 1) }
            };
        }

        private static void MoveNorm(int normX, int normY)
        {
            int nx = ClampNorm(normX);
            int ny = ClampNorm(normY);
            Rectangle b = _lastMonitorBounds;
            int px = b.Left + (int)Math.Round((nx / 1000.0) * Math.Max(1, b.Width - 1));
            int py = b.Top + (int)Math.Round((ny / 1000.0) * Math.Max(1, b.Height - 1));

            int vLeft = GetSystemMetrics(SM_XVIRTUALSCREEN);
            int vTop = GetSystemMetrics(SM_YVIRTUALSCREEN);
            int vW = Math.Max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN));
            int vH = Math.Max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN));

            int absX = (int)Math.Round(((px - vLeft) * 65535.0) / Math.Max(1, vW - 1));
            int absY = (int)Math.Round(((py - vTop) * 65535.0) / Math.Max(1, vH - 1));

            var inp = new INPUT[1];
            inp[0].type = INPUT_MOUSE;
            inp[0].u.mi.dx = absX;
            inp[0].u.mi.dy = absY;
            inp[0].u.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
            inp[0].u.mi.dwExtraInfo = SKYD_EXTRA_TAG;
            SendTracked(inp);
        }

        private static void SendMouseClick(string button, int count)
        {
            uint downFlag = MOUSEEVENTF_LEFTDOWN;
            uint upFlag = MOUSEEVENTF_LEFTUP;
            if (string.Equals(button, "right", StringComparison.OrdinalIgnoreCase))
            {
                downFlag = MOUSEEVENTF_RIGHTDOWN;
                upFlag = MOUSEEVENTF_RIGHTUP;
            }
            else if (string.Equals(button, "middle", StringComparison.OrdinalIgnoreCase))
            {
                downFlag = MOUSEEVENTF_MIDDLEDOWN;
                upFlag = MOUSEEVENTF_MIDDLEUP;
            }

            for (int i = 0; i < count; i++)
            {
                var inp = new INPUT[2];
                inp[0].type = INPUT_MOUSE;
                inp[0].u.mi.dwFlags = downFlag;
                inp[0].u.mi.dwExtraInfo = SKYD_EXTRA_TAG;
                inp[1].type = INPUT_MOUSE;
                inp[1].u.mi.dwFlags = upFlag;
                inp[1].u.mi.dwExtraInfo = SKYD_EXTRA_TAG;
                SendTracked(inp);
                if (i + 1 < count) WaitInputDelay(24);
            }
        }

        private static void SendMouseFlags(uint flags, uint mouseData)
        {
            var inp = new INPUT[1];
            inp[0].type = INPUT_MOUSE;
            inp[0].u.mi.dwFlags = flags;
            inp[0].u.mi.mouseData = mouseData;
            inp[0].u.mi.dwExtraInfo = SKYD_EXTRA_TAG;
            SendTracked(inp);
        }

        private static IntPtr GetFocusedChildHwnd(out IntPtr fgHwnd)
        {
            // Best-effort only for IME and control inspection. Sending text
            // requires a real focus handle even if a foreground window exists.
            IntPtr focus = TryGetFocusedChildHwnd(out fgHwnd);
            return focus == IntPtr.Zero ? fgHwnd : focus;
        }

        private static IntPtr TryGetFocusedChildHwnd(out IntPtr fgHwnd)
        {
            fgHwnd = GetForegroundWindow();
            if (fgHwnd == IntPtr.Zero) return IntPtr.Zero;
            uint pid;
            uint tid = GetWindowThreadProcessId(fgHwnd, out pid);
            if (tid != 0)
            {
                var gui = new GUITHREADINFO { cbSize = Marshal.SizeOf(typeof(GUITHREADINFO)) };
                if (GetGUIThreadInfo(tid, ref gui) && gui.hwndFocus != IntPtr.Zero && GetForegroundWindow() == fgHwnd)
                {
                    return gui.hwndFocus;
                }
            }
            return IntPtr.Zero;
        }

        private static bool SuspendForegroundIme(out IntPtr imeWnd, out int prevOpenStatus, out int prevConvMode)
        {
            imeWnd = IntPtr.Zero;
            prevOpenStatus = prevConvMode = 0;
            IntPtr fg;
            IntPtr focus = TryGetFocusedChildHwnd(out fg);
            if (fg == IntPtr.Zero || focus == IntPtr.Zero) return false;
            IntPtr ime = ImmGetDefaultIMEWnd(focus);
            if (ime == IntPtr.Zero) return false;
            // Only change the open flag. Resetting the conversion mode as well
            // would create a second mutation to undo on timeout or takeover.
            IntPtr open, mode, result;
            if (SendMessageTimeout(ime, WM_IME_CONTROL, new IntPtr(IMC_GETOPENSTATUS), IntPtr.Zero, SMTO_ABORTIFHUNG, 60, out open) == IntPtr.Zero ||
                open != new IntPtr(1) ||
                SendMessageTimeout(ime, WM_IME_CONTROL, new IntPtr(IMC_GETCONVERSIONMODE), IntPtr.Zero, SMTO_ABORTIFHUNG, 60, out mode) == IntPtr.Zero ||
                !IsSameImeTarget(fg, focus, ime)) return false;
            CheckTypeTarget();
            // IMC_SETOPENSTATUS does not promise a meaningful LRESULT. Treat only
            // SendMessageTimeout failure as a transport error, then verify the
            // requested state with IMC_GETOPENSTATUS below.
            if (SendMessageTimeout(ime, WM_IME_CONTROL, new IntPtr(IMC_SETOPENSTATUS), IntPtr.Zero, SMTO_ABORTIFHUNG, 60, out result) == IntPtr.Zero)
                throw new OperationCanceledException("input_ime_unconfirmed");
            if (!IsSameImeTarget(fg, focus, ime) ||
                SendMessageTimeout(ime, WM_IME_CONTROL, new IntPtr(IMC_GETOPENSTATUS), IntPtr.Zero, SMTO_ABORTIFHUNG, 60, out open) == IntPtr.Zero ||
                open != IntPtr.Zero)
                throw new OperationCanceledException("input_ime_unconfirmed");
            _imeFg = fg;
            _imeFocus = focus;
            imeWnd = ime;
            prevOpenStatus = 1;
            prevConvMode = unchecked((int)mode.ToInt64());
            return true;
        }

        // Suspend and restore run synchronously on the same command thread.
        [ThreadStatic] private static IntPtr _imeFg, _imeFocus;

        private static bool IsSameImeTarget(IntPtr fg, IntPtr focus, IntPtr ime)
        {
            IntPtr currentFg;
            IntPtr currentFocus = TryGetFocusedChildHwnd(out currentFg);
            return currentFocus != IntPtr.Zero && currentFg == fg && currentFocus == focus &&
                ImmGetDefaultIMEWnd(currentFocus) == ime;
        }

        private static void RestoreForegroundIme(IntPtr imeWnd, int prevOpenStatus, int prevConvMode)
        {
            IntPtr fg = _imeFg, focus = _imeFocus;
            _imeFg = _imeFocus = IntPtr.Zero;
            if (imeWnd == IntPtr.Zero || prevOpenStatus != 1) return;
            IntPtr currentFg;
            IntPtr currentFocus = TryGetFocusedChildHwnd(out currentFg);
            if (currentFg == IntPtr.Zero || currentFocus == IntPtr.Zero)
                throw new OperationCanceledException("input_ime_restore_unconfirmed");
            // A changed focus or replaced IME belongs to the user. Do not touch it.
            if (currentFg != fg || currentFocus != focus || ImmGetDefaultIMEWnd(currentFocus) != imeWnd) return;
            IntPtr open, result;
            if (SendMessageTimeout(imeWnd, WM_IME_CONTROL, new IntPtr(IMC_GETOPENSTATUS), IntPtr.Zero, SMTO_ABORTIFHUNG, 60, out open) == IntPtr.Zero)
                throw new OperationCanceledException("input_ime_restore_unconfirmed");
            if (open != IntPtr.Zero) return;
            currentFocus = TryGetFocusedChildHwnd(out currentFg);
            if (currentFg == IntPtr.Zero || currentFocus == IntPtr.Zero)
                throw new OperationCanceledException("input_ime_restore_unconfirmed");
            if (currentFg != fg || currentFocus != focus || ImmGetDefaultIMEWnd(currentFocus) != imeWnd) return;
            // The setter's LRESULT is not a success indicator. The read-back
            // immediately below is the authoritative restoration check.
            if (SendMessageTimeout(imeWnd, WM_IME_CONTROL, new IntPtr(IMC_SETOPENSTATUS), new IntPtr(prevOpenStatus), SMTO_ABORTIFHUNG, 60, out result) == IntPtr.Zero)
                throw new OperationCanceledException("input_ime_restore_unconfirmed");
            currentFocus = TryGetFocusedChildHwnd(out currentFg);
            if (currentFg == IntPtr.Zero || currentFocus == IntPtr.Zero)
                throw new OperationCanceledException("input_ime_restore_unconfirmed");
            if (currentFg != fg || currentFocus != focus || ImmGetDefaultIMEWnd(currentFocus) != imeWnd) return;
            if (SendMessageTimeout(imeWnd, WM_IME_CONTROL, new IntPtr(IMC_GETOPENSTATUS), IntPtr.Zero, SMTO_ABORTIFHUNG, 60, out open) == IntPtr.Zero ||
                open != new IntPtr(prevOpenStatus))
                throw new OperationCanceledException("input_ime_restore_unconfirmed");
        }

        private static bool IsFocusedControlPasswordOrConsole()
        {
            IntPtr fgHwnd;
            IntPtr focusHwnd = GetFocusedChildHwnd(out fgHwnd);
            if (focusHwnd != IntPtr.Zero)
            {
                int style = GetWindowLong(focusHwnd, GWL_STYLE);
                if ((style & ES_PASSWORD) != 0) return true;
                IntPtr pwdChar;
                if (SendMessageTimeout(focusHwnd, EM_GETPASSWORDCHAR, IntPtr.Zero, IntPtr.Zero, SMTO_ABORTIFHUNG, 40, out pwdChar) != IntPtr.Zero && pwdChar != IntPtr.Zero)
                {
                    return true;
                }
                if (_lastCaptureFocusIsPassword && _lastCaptureFocusHwnd != IntPtr.Zero &&
                    (_lastCaptureFocusHwnd == focusHwnd || _lastCaptureFocusHwnd == fgHwnd))
                {
                    return true;
                }
            }
            var cls = new StringBuilder(128);
            if (fgHwnd != IntPtr.Zero && GetClassName(fgHwnd, cls, cls.Capacity) > 0)
            {
                string c = cls.ToString();
                if (c.Equals("ConsoleWindowClass", StringComparison.OrdinalIgnoreCase) ||
                    c.Equals("mintty", StringComparison.OrdinalIgnoreCase) ||
                    c.Equals("PuTTY", StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
            return false;
        }

        private sealed class ClipboardSnapshot : IDisposable
        {
            // Allocate all handles before emptying the user's clipboard. Windows
            // takes ownership of each handle only after SetClipboardData succeeds.
            private readonly List<KeyValuePair<uint, IntPtr>> formats = new List<KeyValuePair<uint, IntPtr>>();

            public void Add(uint format, byte[] bytes)
            {
                IntPtr block = GlobalAlloc(GMEM_MOVEABLE, (UIntPtr)bytes.Length);
                if (block == IntPtr.Zero) throw new OperationCanceledException("input_clipboard_alloc");
                try
                {
                    IntPtr dst = GlobalLock(block);
                    if (dst == IntPtr.Zero) throw new OperationCanceledException("input_clipboard_alloc");
                    try { Marshal.Copy(bytes, 0, dst, bytes.Length); }
                    finally { GlobalUnlock(block); }
                    formats.Add(new KeyValuePair<uint, IntPtr>(format, block));
                    block = IntPtr.Zero;
                }
                finally { if (block != IntPtr.Zero) GlobalFree(block); }
            }

            // Called with exclusive clipboard access. Never request arbitrary
            // delayed-rendered OLE formats. Leave unknown data untouched.
            public bool Capture()
            {
                uint[] safe = { CF_UNICODETEXT, CF_HDROP, CfPreferredDropEffect, CF_DIBV5,
                    CF_DIB, CfPng, CfRtf, CfExcludeMonitor, CfCanHistory, CfCanCloud };
                long remaining = 32L * 1024L * 1024L;
                int expectedCount = CountClipboardFormats();
                if (expectedCount < 0) return false;
                int observedCount = 0;
                for (uint fmt = EnumClipboardFormats(0); fmt != 0; fmt = EnumClipboardFormats(fmt))
                {
                    observedCount++;
                    // Windows can synthesize text aliases and CF_BITMAP from DIB.
                    if ((fmt == 1 || fmt == 7 || fmt == 16) && IsClipboardFormatAvailable(CF_UNICODETEXT)) continue;
                    if (fmt == CF_BITMAP && (IsClipboardFormatAvailable(CF_DIB) || IsClipboardFormatAvailable(CF_DIBV5))) continue;
                    if (Array.IndexOf(safe, fmt) < 0) return false;
                }
                if (observedCount != expectedCount) return false;
                foreach (uint fmt in safe)
                {
                    if (fmt == 0 || !IsClipboardFormatAvailable(fmt)) continue;
                    IntPtr data = GetClipboardData(fmt);
                    if (data == IntPtr.Zero) return false;
                    ulong size = GlobalSize(data).ToUInt64();
                    if (size == 0 || size > (ulong)remaining) return false;
                    remaining -= (long)size;
                    IntPtr src = GlobalLock(data);
                    if (src == IntPtr.Zero) return false;
                    var bytes = new byte[(int)size];
                    try { Marshal.Copy(src, bytes, 0, bytes.Length); }
                    finally { GlobalUnlock(data); }
                    Add(fmt, bytes);
                }
                return true;
            }

            public bool Publish(bool restoring)
            {
                bool success = true;
                for (int i = 0; i < formats.Count; i++)
                {
                    var item = formats[i];
                    if (item.Value == IntPtr.Zero) continue;
                    if (SetClipboardData(item.Key, item.Value) == IntPtr.Zero)
                    {
                        if (!restoring) return false;
                        success = false;
                        continue;
                    }
                    formats[i] = default(KeyValuePair<uint, IntPtr>);
                }
                return success;
            }

            public void Restore()
            {
                Restore(unchecked(Environment.TickCount + 1500));
            }

            public void Restore(int deadlineTick)
            {
                if (!EmptyClipboard())
                    throw new OperationCanceledException("input_clipboard_restore");
                int delay = 8;
                while (!Publish(true))
                {
                    int remaining = unchecked(deadlineTick - Environment.TickCount);
                    if (remaining <= 0)
                        throw new OperationCanceledException("input_clipboard_restore");
                    Thread.Sleep(Math.Min(delay, remaining));
                    delay = Math.Min(160, delay * 2);
                }
            }

            public void Dispose()
            {
                foreach (var item in formats)
                    if (item.Value != IntPtr.Zero) GlobalFree(item.Value);
                formats.Clear();
            }
        }

        private static bool OpenClipboardWithRetry(IntPtr owner)
        {
            for (int i = 0; i < 6; i++)
            {
                if (OpenClipboard(owner)) return true;
                Thread.Sleep(8);
            }
            return false;
        }

        private static bool OpenClipboardForRestoreWithRetry(IntPtr owner, int deadlineTick)
        {
            int delay = 8;
            while (unchecked(deadlineTick - Environment.TickCount) > 0)
            {
                if (OpenClipboard(owner)) return true;
                int remaining = unchecked(deadlineTick - Environment.TickCount);
                if (remaining <= 0) break;
                Thread.Sleep(Math.Min(delay, remaining));
                delay = Math.Min(160, delay * 2);
            }
            return false;
        }

        private static bool TryPasteTextViaClipboard(string text, int pasteSettleMs)
        {
            if (text == null) throw new OperationCanceledException("input_clipboard_text");
            if (text.IndexOf('\0') >= 0) throw new OperationCanceledException("input_clipboard_nul");
            string normalized = text.Replace("\r\n", "\n").Replace("\r", "\n").Replace("\n", "\r\n");
            if (IsFocusedControlPasswordOrConsole())
            {
                if (normalized.Contains("\n")) throw new OperationCanceledException("input_clipboard_format");
                return false;
            }
            // EmptyClipboard with a NULL OpenClipboard owner can make
            // SetClipboardData fail. Use a message-only HWND for this transaction.
            var owner = new NativeWindow();
            try
            {
                owner.CreateHandle(new CreateParams { Parent = new IntPtr(-3) });
                if (owner.Handle == IntPtr.Zero) throw new OperationCanceledException("input_clipboard_owner");
                using (var saved = new ClipboardSnapshot())
                using (var temporary = new ClipboardSnapshot())
                {
                    byte[] zeroDword = new byte[4];
                    if (CfExcludeMonitor == 0 || CfCanHistory == 0 || CfCanCloud == 0)
                        throw new OperationCanceledException("input_clipboard_privacy");
                    temporary.Add(CfExcludeMonitor, zeroDword);
                    temporary.Add(CfCanHistory, zeroDword);
                    temporary.Add(CfCanCloud, zeroDword);
                    temporary.Add(CF_UNICODETEXT, Encoding.Unicode.GetBytes(normalized + "\0"));

                    uint sequence;
                    if (!OpenClipboardWithRetry(owner.Handle))
                        throw new OperationCanceledException("input_clipboard_busy");
                    try
                    {
                        CheckTakeover();
                        if (!saved.Capture())
                        {
                            // The Unicode fallback sends a literal Enter for LF.
                            // Avoid turning multi-line paste into multiple submits.
                            if (normalized.Contains("\n")) throw new OperationCanceledException("input_clipboard_format");
                            return false;
                        }
                        CheckTypeTarget();
                        if (!EmptyClipboard()) throw new OperationCanceledException("input_clipboard_clear");
                        try
                        {
                            if (!temporary.Publish(false)) throw new OperationCanceledException("input_clipboard_write");
                            sequence = GetClipboardSequenceNumber();
                            if (sequence == 0) throw new OperationCanceledException("input_clipboard_sequence");
                        }
                        catch
                        {
                            saved.Restore();
                            throw;
                        }
                    }
                    finally { CloseClipboard(); }

                    // Windows may synthesize clipboard formats during CloseClipboard,
                    // advancing the sequence while leaving our owner unchanged.
                    sequence = GetClipboardSequenceNumber();
                    try
                    {
                        if (sequence == 0) throw new OperationCanceledException("input_clipboard_sequence");
                        CheckTypeTarget();
                        if (GetClipboardOwner() != owner.Handle || sequence != GetClipboardSequenceNumber())
                            throw new OperationCanceledException("input_clipboard_changed");
                        SendClipboardPaste(owner.Handle, sequence);
                        Thread.Sleep(Math.Max(20, pasteSettleMs));
                        CheckTakeover();
                    }
                    finally
                    {
                        int restoreDeadline = unchecked(Environment.TickCount + 1500);
                        if (!OpenClipboardForRestoreWithRetry(owner.Handle, restoreDeadline))
                            throw new OperationCanceledException("input_clipboard_restore");
                        try
                        {
                            // Compare after acquiring the lock, even after retries.
                            // A concurrent copy belongs to the user. Never clear it.
                            // If the post-close read failed we never pasted. The
                            // private owner HWND still identifies our publication.
                            if (GetClipboardOwner() != owner.Handle || (sequence != 0 && sequence != GetClipboardSequenceNumber()))
                                throw new OperationCanceledException("input_clipboard_changed");
                            saved.Restore(restoreDeadline);
                        }
                        finally { CloseClipboard(); }
                    }
                    return true;
                }
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex) { throw new OperationCanceledException("input_clipboard_failed", ex); }
            finally { if (owner.Handle != IntPtr.Zero) owner.DestroyHandle(); }
        }

        private static void SendClipboardPaste(IntPtr owner, uint sequence)
        {
            try
            {
                SendTracked(new[] { MakeKeyInput(VK_CONTROL, false) });
                // Recheck after Ctrl-down. Clipboard ownership can change in the
                // gap between the pre-paste check and the actual V keystroke.
                CheckTakeover();
                if (sequence == 0 || GetClipboardOwner() != owner || GetClipboardSequenceNumber() != sequence)
                    throw new OperationCanceledException("input_clipboard_changed");
                SendTracked(new[] { MakeKeyInput((ushort)'V', false) });
                SendTracked(new[] { MakeKeyInput((ushort)'V', true) });
            }
            finally
            {
                // Release tracked synthetic keys before the caller starts its
                // potentially slow clipboard restore retry loop. Ownership checks
                // inside ReleaseAllInputs preserve any physical takeover.
                if (!ReleaseAllInputs()) throw new OperationCanceledException("input_release_failed");
            }
        }

        private static void SendTextRobust(string text, bool pressEnter, int pasteSettleMs)
        {
            if (text == null) throw new OperationCanceledException("input_clipboard_text");
            if (text.IndexOf('\0') >= 0) throw new OperationCanceledException("input_clipboard_nul");
            if (IsFocusedControlPasswordOrConsole() && text.IndexOf('\n') >= 0)
                throw new OperationCanceledException("input_clipboard_format");
            CheckTypeTarget();
            IntPtr imeWnd;
            int prevImeOpen, prevConv;
            bool imeChanged = SuspendForegroundIme(out imeWnd, out prevImeOpen, out prevConv);
            Exception primary = null;
            try
            {
                if (!TryPasteTextViaClipboard(text, pasteSettleMs))
                {
                    SendUnicodeTextRaw(text);
                    if (imeChanged) Thread.Sleep(25);
                }
                if (pressEnter)
                {
                    CheckTypeTarget();
                    // A reopened IME may reflect a user change. Do not force it closed again.
                    WaitInputDelay(25);
                    CheckTypeTarget();
                    SendKeyCombo("enter");
                    if (imeChanged) Thread.Sleep(35);
                }
            }
            catch (Exception ex) { primary = ex; throw; }
            finally
            {
                if (imeChanged)
                {
                    try { RestoreForegroundIme(imeWnd, prevImeOpen, prevConv); }
                    catch { if (primary == null || primary.Message == "input_cancelled") throw; }
                }
            }
        }

        private static void SendUnicodeText(string text)
        {
            IntPtr imeWnd;
            int prevImeOpen, prevConv;
            bool imeChanged = SuspendForegroundIme(out imeWnd, out prevImeOpen, out prevConv);
            Exception primary = null;
            try
            {
                SendUnicodeTextRaw(text);
                // Allow target UI thread message loop to dequeue async SendInput VK_PACKET events
                // BEFORE synchronously restoring IME open status.
                if (imeChanged) Thread.Sleep(25);
            }
            catch (Exception ex) { primary = ex; throw; }
            finally
            {
                if (imeChanged)
                {
                    try { RestoreForegroundIme(imeWnd, prevImeOpen, prevConv); }
                    catch { if (primary == null || primary.Message == "input_cancelled") throw; }
                }
            }
        }

        private static void SendUnicodeTextRaw(string text)
        {
            bool pace = text.Length > 4;
            for (int i = 0; i < text.Length; i++)
            {
                char ch = text[i];
                if (ch == '\r') continue;
                if (ch == '\n')
                {
                    var enterInp = new INPUT[2];
                    enterInp[0].type = INPUT_KEYBOARD;
                    enterInp[0].u.ki.wVk = 0x0D;
                    enterInp[0].u.ki.dwExtraInfo = SKYD_EXTRA_TAG;
                    enterInp[1].type = INPUT_KEYBOARD;
                    enterInp[1].u.ki.wVk = 0x0D;
                    enterInp[1].u.ki.dwFlags = KEYEVENTF_KEYUP;
                    enterInp[1].u.ki.dwExtraInfo = SKYD_EXTRA_TAG;
                    SendTracked(enterInp);
                    if (pace) Thread.Sleep(1);
                    continue;
                }
                // Keep UTF-16 surrogate pairs (e.g. emojis) together in one atomic SendInput call
                if (char.IsHighSurrogate(ch) && i + 1 < text.Length && char.IsLowSurrogate(text[i + 1]))
                {
                    char low = text[++i];
                    var pairInp = new INPUT[4];
                    pairInp[0].type = INPUT_KEYBOARD; pairInp[0].u.ki.wScan = ch; pairInp[0].u.ki.dwFlags = KEYEVENTF_UNICODE; pairInp[0].u.ki.dwExtraInfo = SKYD_EXTRA_TAG;
                    pairInp[1].type = INPUT_KEYBOARD; pairInp[1].u.ki.wScan = low; pairInp[1].u.ki.dwFlags = KEYEVENTF_UNICODE; pairInp[1].u.ki.dwExtraInfo = SKYD_EXTRA_TAG;
                    pairInp[2].type = INPUT_KEYBOARD; pairInp[2].u.ki.wScan = ch; pairInp[2].u.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP; pairInp[2].u.ki.dwExtraInfo = SKYD_EXTRA_TAG;
                    pairInp[3].type = INPUT_KEYBOARD; pairInp[3].u.ki.wScan = low; pairInp[3].u.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP; pairInp[3].u.ki.dwExtraInfo = SKYD_EXTRA_TAG;
                    SendTracked(pairInp);
                    if (pace) Thread.Sleep(1);
                    continue;
                }
                var inp = new INPUT[2];
                inp[0].type = INPUT_KEYBOARD;
                inp[0].u.ki.wScan = ch;
                inp[0].u.ki.dwFlags = KEYEVENTF_UNICODE;
                inp[0].u.ki.dwExtraInfo = SKYD_EXTRA_TAG;
                inp[1].type = INPUT_KEYBOARD;
                inp[1].u.ki.wScan = ch;
                inp[1].u.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
                inp[1].u.ki.dwExtraInfo = SKYD_EXTRA_TAG;
                SendTracked(inp);
                if (pace) Thread.Sleep(1);
            }
        }

        private static INPUT MakeKeyInput(ushort vk, bool keyUp)
        {
            var inp = new INPUT();
            inp.type = INPUT_KEYBOARD;
            inp.u.ki.wVk = vk;
            // Populate real PS/2 Set-1 hardware scan code so DirectInput / RawInput / Unity / Unreal / SDL
            // games and remote desktops recognize injected keys instead of dropping wScan=0 events.
            inp.u.ki.wScan = (ushort)(MapVirtualKey(vk, MAPVK_VK_TO_VSC) & 0xFF);
            uint flags = ExtendedKeys.Contains(vk) ? KEYEVENTF_EXTENDEDKEY : 0u;
            if (keyUp) flags |= KEYEVENTF_KEYUP;
            inp.u.ki.dwFlags = flags;
            inp.u.ki.dwExtraInfo = SKYD_EXTRA_TAG;
            return inp;
        }

        private static void SendKeyCombo(string combo)
        {
            string normalizedCombo = (combo ?? "").Trim();
            if (normalizedCombo.EndsWith("++", StringComparison.Ordinal))
            {
                normalizedCombo = normalizedCombo.Substring(0, normalizedCombo.Length - 1) + "plus";
            }
            string[] parts = normalizedCombo.Split(new[] { '+' }, StringSplitOptions.RemoveEmptyEntries);
            var vks = new List<ushort>();
            foreach (var raw in parts)
            {
                string tok = raw.Trim();
                ushort vk;
                if (KeyMap.TryGetValue(tok, out vk))
                {
                    vks.Add(vk);
                }
                else if (tok.Length == 1)
                {
                    char c = char.ToUpperInvariant(tok[0]);
                    if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9'))
                    {
                        vks.Add((ushort)c);
                    }
                }
            }
            if (vks.Count == 0) return;

            if (_nativeTakeover && vks.Count > 1)
            {
                // One OS submission avoids leaving Ctrl pressed for the
                // duration of the inter-key sleeps while a user takes over.
                var chord = new INPUT[vks.Count * 2];
                for (int i = 0; i < vks.Count; ++i)
                {
                    chord[i] = MakeKeyInput(vks[i], false);
                    chord[chord.Length - 1 - i] = MakeKeyInput(vks[i], true);
                }
                SendTracked(chord);
                return;
            }

            if (vks.Count == 1)
            {
                // Separate key-down and key-up with a 28ms hold (~1.7 frames at 60fps) so frame-polled
                // game engines (Unity/Unreal/DirectInput/XNA) reliably sample the key press.
                SendTracked(new[] { MakeKeyInput(vks[0], false) });
                // The key is already down. A deadline can't undo it, but a
                // cancellation must release it before any slow IME cleanup.
                try { WaitInputDelay(28, true); }
                catch (OperationCanceledException)
                {
                    if (!ReleaseAllInputs()) throw new OperationCanceledException("input_release_failed");
                    throw;
                }
                SendTracked(new[] { MakeKeyInput(vks[0], true) });
                return;
            }

            // Multi-key combo: press modifiers first, pause 8ms so Chromium/Electron/WinUI3/games register
            // modifier state, press & hold main key 18ms, then release modifiers cleanly.
            var modsDown = new INPUT[vks.Count - 1];
            for (int i = 0; i < vks.Count - 1; i++)
            {
                modsDown[i] = MakeKeyInput(vks[i], false);
            }
            SendTracked(modsDown);
            Thread.Sleep(8);

            ushort mainVk = vks[vks.Count - 1];
            SendTracked(new[] { MakeKeyInput(mainVk, false) });
            Thread.Sleep(18);
            SendTracked(new[] { MakeKeyInput(mainVk, true) });
            Thread.Sleep(8);

            var modsUp = new INPUT[vks.Count - 1];
            for (int i = 0; i < vks.Count - 1; i++)
            {
                modsUp[i] = MakeKeyInput(vks[vks.Count - 2 - i], true);
            }
            SendTracked(modsUp);
        }

        private static ImageCodecInfo FindJpegCodec()
        {
            foreach (var c in ImageCodecInfo.GetImageEncoders())
            {
                if (c.MimeType == "image/jpeg") return c;
            }
            return null;
        }

        private static string ShortRole(ControlType ct)
        {
            if (ct == null) return "el";
            string s = ct.ProgrammaticName ?? "";
            int idx = s.LastIndexOf('.');
            return idx >= 0 ? s.Substring(idx + 1) : s;
        }

        private static string Truncate(string s, int max)
        {
            if (string.IsNullOrEmpty(s)) return "";
            s = s.Replace("\r", " ").Replace("\n", " ").Trim();
            return s.Length <= max ? s : s.Substring(0, max);
        }

        private static int ClampNorm(double v)
        {
            int iv = (int)Math.Round(v);
            if (iv < 0) return 0;
            if (iv > 1000) return 1000;
            return iv;
        }

        private static string GetString(Dictionary<string, object> dict, string key, string def)
        {
            object v;
            return dict != null && dict.TryGetValue(key, out v) && v != null ? Convert.ToString(v) : def;
        }

        private static int GetInt(Dictionary<string, object> dict, string key, int def)
        {
            object v;
            if (dict != null && dict.TryGetValue(key, out v) && v != null)
            {
                int res;
                if (int.TryParse(Convert.ToString(v), out res)) return res;
            }
            return def;
        }

        private static long GetLong(Dictionary<string, object> dict, string key, long def)
        {
            object v;
            if (dict != null && dict.TryGetValue(key, out v) && v != null)
            {
                long res;
                if (long.TryParse(Convert.ToString(v), out res)) return res;
            }
            return def;
        }

        private static bool GetBool(Dictionary<string, object> dict, string key, bool def)
        {
            object v;
            if (dict != null && dict.TryGetValue(key, out v) && v != null)
            {
                if (v is bool) return (bool)v;
                bool b;
                if (bool.TryParse(Convert.ToString(v), out b)) return b;
            }
            return def;
        }

        private static Dictionary<string, object> HandlePetUpdate(Dictionary<string, object> req)
        {
            bool visible = GetBool(req, "visible", true);
            if (!visible)
            {
                return HandlePetHide();
            }
            if (_petHost == null)
            {
                _petHost = new DesktopPetHost(Emit, UpdatePetBounds);
            }
            var state = new PetRenderState
            {
                Visible = true,
                SpritePath = GetString(req, "spritePath", ""),
                Tone = GetString(req, "tone", "listen"),
                Badge = GetString(req, "badge", "⚡"),
                Title = GetString(req, "title", "⚡ Skydive 语音小鲸"),
                Body = GetString(req, "body", ""),
                Detail = GetString(req, "detail", ""),
                Sub = GetString(req, "sub", ""),
                ShowRms = GetBool(req, "showRms", false),
                RmsPct = Math.Max(0, Math.Min(100, GetInt(req, "rmsPct", 0))),
                ForceExpand = GetBool(req, "forceExpand", false),
                Buttons = ParseButtons(req)
            };
            _petHost.UpdateState(state);
            return new Dictionary<string, object> { { "ok", true }, { "visible", true } };
        }

        private static Dictionary<string, object> HandlePetHide()
        {
            if (_petHost != null) _petHost.HidePet();
            UpdatePetBounds(false, Rectangle.Empty);
            return new Dictionary<string, object> { { "ok", true }, { "visible", false } };
        }

        private static void UpdatePetBounds(bool visible, Rectangle rect)
        {
            Interlocked.Exchange(ref _petVisible, visible ? 1 : 0);
            lock (PetBoundsLock) { _petScreenBounds = visible ? rect : Rectangle.Empty; }
        }

        private static List<PetButtonSpec> ParseButtons(Dictionary<string, object> req)
        {
            var list = new List<PetButtonSpec>();
            object raw;
            if (req == null || !req.TryGetValue("buttons", out raw) || raw == null) return list;
            var arr = raw as System.Collections.IEnumerable;
            if (arr == null || raw is string) return list;
            foreach (var item in arr)
            {
                var d = item as Dictionary<string, object>;
                if (d == null) continue;
                string id = GetString(d, "id", "");
                string label = GetString(d, "label", "");
                string style = GetString(d, "style", "default");
                if (!string.IsNullOrEmpty(id) && !string.IsNullOrEmpty(label))
                {
                    list.Add(new PetButtonSpec { Id = id, Label = label, Style = style });
                }
            }
            return list;
        }

        internal static bool ApplyLayeredBitmap(IntPtr hwnd, Bitmap bmp, Point screenLocation)
        {
            IntPtr screenDc = GetDC(IntPtr.Zero);
            IntPtr memDc = CreateCompatibleDC(screenDc);
            IntPtr hBitmap = IntPtr.Zero;
            IntPtr oldBitmap = IntPtr.Zero;
            try
            {
                hBitmap = bmp.GetHbitmap(Color.FromArgb(0));
                oldBitmap = SelectObject(memDc, hBitmap);
                var ptSrc = new POINT { x = 0, y = 0 };
                var ptDst = new POINT { x = screenLocation.X, y = screenLocation.Y };
                var sz = new SIZE { cx = bmp.Width, cy = bmp.Height };
                var blend = new BLENDFUNCTION
                {
                    BlendOp = AC_SRC_OVER,
                    BlendFlags = 0,
                    SourceConstantAlpha = 255,
                    AlphaFormat = AC_SRC_ALPHA
                };
                return UpdateLayeredWindow(hwnd, screenDc, ref ptDst, ref sz, memDc, ref ptSrc, 0, ref blend, ULW_ALPHA);
            }
            finally
            {
                if (oldBitmap != IntPtr.Zero) SelectObject(memDc, oldBitmap);
                if (hBitmap != IntPtr.Zero) DeleteObject(hBitmap);
                if (memDc != IntPtr.Zero) DeleteDC(memDc);
                if (screenDc != IntPtr.Zero) ReleaseDC(IntPtr.Zero, screenDc);
            }
        }

        private static readonly bool RecordVisible = string.Equals(Environment.GetEnvironmentVariable("SKYDIVE_RECORD_VISIBLE"), "1", StringComparison.Ordinal);

        internal static void ExcludeFromScreenCapture(IntPtr hwnd)
        {
            try { SetWindowDisplayAffinity(hwnd, RecordVisible ? WDA_NONE : WDA_EXCLUDEFROMCAPTURE); } catch { }
        }

        internal static void SetCaptureExcluded(IntPtr hwnd, bool exclude)
        {
            bool effectiveExclude = exclude && !RecordVisible;
            try { SetWindowDisplayAffinity(hwnd, effectiveExclude ? WDA_EXCLUDEFROMCAPTURE : WDA_NONE); } catch { }
        }

        internal static void SetWindowClickThrough(IntPtr hwnd, bool clickThrough)
        {
            try
            {
                const int WS_EX_TRANSPARENT = 0x00000020;
                int ex = GetWindowLong(hwnd, GWL_EXSTYLE);
                int next = clickThrough ? (ex | WS_EX_TRANSPARENT) : (ex & ~WS_EX_TRANSPARENT);
                if (next != ex)
                {
                    SetWindowLong(hwnd, GWL_EXSTYLE, next);
                    SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED);
                }
            }
            catch { }
        }

        internal static void ShowTopMostNoActivate(IntPtr hwnd, Rectangle bounds)
        {
            try
            {
                SetWindowPos(hwnd, HWND_TOPMOST, bounds.Left, bounds.Top, Math.Max(1, bounds.Width), Math.Max(1, bounds.Height), SWP_NOACTIVATE | SWP_SHOWWINDOW);
            }
            catch { }
        }

        internal static Rectangle ResolveOverlayMonitorBounds()
        {
            if (!_lastMonitorBounds.IsEmpty && _lastMonitorBounds.Width > 0 && _lastMonitorBounds.Height > 0)
            {
                return _lastMonitorBounds;
            }
            return Screen.PrimaryScreen.Bounds;
        }

        internal static Point NormToScreenPoint(int normX, int normY, Rectangle b)
        {
            int nx = ClampNorm(normX);
            int ny = ClampNorm(normY);
            int px = b.Left + (int)Math.Round((nx / 1000.0) * Math.Max(1, b.Width - 1));
            int py = b.Top + (int)Math.Round((ny / 1000.0) * Math.Max(1, b.Height - 1));
            return new Point(px, py);
        }

        internal static Point ScreenToNormPoint(int screenX, int screenY, Rectangle b)
        {
            int nx = ClampNorm((int)Math.Round(((screenX - b.Left) * 1000.0) / Math.Max(1, b.Width - 1)));
            int ny = ClampNorm((int)Math.Round(((screenY - b.Top) * 1000.0) / Math.Max(1, b.Height - 1)));
            return new Point(nx, ny);
        }

        internal static Color ParseOverlayColor(string hex, Color fallback)
        {
            if (string.IsNullOrWhiteSpace(hex)) return fallback;
            string s = hex.Trim();
            if (s.StartsWith("#")) s = s.Substring(1);
            try
            {
                if (s.Length == 6)
                {
                    int r = Convert.ToInt32(s.Substring(0, 2), 16);
                    int g = Convert.ToInt32(s.Substring(2, 2), 16);
                    int b = Convert.ToInt32(s.Substring(4, 2), 16);
                    return Color.FromArgb(255, r, g, b);
                }
                if (s.Length == 8)
                {
                    int a = Convert.ToInt32(s.Substring(0, 2), 16);
                    int r = Convert.ToInt32(s.Substring(2, 2), 16);
                    int g = Convert.ToInt32(s.Substring(4, 2), 16);
                    int b = Convert.ToInt32(s.Substring(6, 2), 16);
                    return Color.FromArgb(a, r, g, b);
                }
            }
            catch { }
            return fallback;
        }

        private static ScreenOverlayHost EnsureOverlayHost()
        {
            if (_overlayHost == null)
            {
                _overlayHost = new ScreenOverlayHost(Emit, (active) =>
                {
                    Interlocked.Exchange(ref _annotateInteractive, active ? 1 : 0);
                });
            }
            return _overlayHost;
        }

        private static List<OverlayShapeSpec> ParseOverlayShapes(Dictionary<string, object> req, Rectangle monBounds, out List<Dictionary<string, object>> mappedPoints)
        {
            mappedPoints = new List<Dictionary<string, object>>();
            var list = new List<OverlayShapeSpec>();
            object raw;
            if (req == null || !req.TryGetValue("shapes", out raw) || raw == null) return list;
            var arr = raw as System.Collections.IEnumerable;
            if (arr == null || raw is string) return list;

            long nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            foreach (var item in arr)
            {
                var d = item as Dictionary<string, object>;
                if (d == null) continue;
                string type = GetString(d, "type", "ripple").Trim().ToLowerInvariant();
                if (string.IsNullOrEmpty(type)) type = "ripple";

                var sp = new OverlayShapeSpec();
                sp.Type = type;
                sp.Label = GetString(d, "label", GetString(d, "text", ""));
                sp.Color = ParseOverlayColor(GetString(d, "color", ""), type == "box" || type == "rect" ? Color.FromArgb(255, 56, 189, 248) : Color.FromArgb(255, 16, 185, 129));
                sp.StrokeWidth = Math.Max(1f, Math.Min(24f, (float)GetDouble(d, "strokeWidth", 3.0)));
                sp.FillAlpha = Math.Max(0, Math.Min(255, GetInt(d, "fillAlpha", type == "dot" ? 255 : 28)));
                sp.RadiusPx = Math.Max(4, Math.Min(300, GetInt(d, "radius", 24)));
                sp.CreatedAtMs = nowMs;
                int ttl = GetInt(d, "ttlMs", 0);
                sp.TtlMs = Math.Max(0, Math.Min(600000, ttl));
                sp.ExpiresAtMs = sp.TtlMs > 0 ? (nowMs + sp.TtlMs) : 0;

                if (type == "box" || type == "rect" || type == "arrow" || type == "line" || type == "drag")
                {
                    int nx1 = ClampNorm(GetInt(d, "x1", GetInt(d, "x", 500)));
                    int ny1 = ClampNorm(GetInt(d, "y1", GetInt(d, "y", 500)));
                    int nx2 = ClampNorm(GetInt(d, "x2", nx1));
                    int ny2 = ClampNorm(GetInt(d, "y2", ny1));
                    Point p1 = NormToScreenPoint(nx1, ny1, monBounds);
                    Point p2 = NormToScreenPoint(nx2, ny2, monBounds);
                    sp.P1 = p1;
                    sp.P2 = p2;
                    sp.NormX1 = nx1; sp.NormY1 = ny1; sp.NormX2 = nx2; sp.NormY2 = ny2;
                    mappedPoints.Add(new Dictionary<string, object>
                    {
                        { "type", type },
                        { "normX1", nx1 }, { "normY1", ny1 }, { "screenX1", p1.X }, { "screenY1", p1.Y },
                        { "normX2", nx2 }, { "normY2", ny2 }, { "screenX2", p2.X }, { "screenY2", p2.Y }
                    });
                }
                else if (type == "polyline")
                {
                    object rawPts;
                    if (d.TryGetValue("points", out rawPts) && rawPts != null)
                    {
                        var ptArr = rawPts as System.Collections.IEnumerable;
                        if (ptArr != null && !(rawPts is string))
                        {
                            foreach (var ptObj in ptArr)
                            {
                                var pd = ptObj as Dictionary<string, object>;
                                if (pd == null) continue;
                                int pnx = ClampNorm(GetInt(pd, "x", 500));
                                int pny = ClampNorm(GetInt(pd, "y", 500));
                                sp.Points.Add(NormToScreenPoint(pnx, pny, monBounds));
                            }
                        }
                    }
                    if (sp.Points.Count < 2) continue;
                }
                else
                {
                    int nx = ClampNorm(GetInt(d, "x", 500));
                    int ny = ClampNorm(GetInt(d, "y", 500));
                    Point p = NormToScreenPoint(nx, ny, monBounds);
                    sp.P1 = p;
                    sp.P2 = p;
                    sp.NormX1 = nx; sp.NormY1 = ny; sp.NormX2 = nx; sp.NormY2 = ny;
                    sp.RxPx = Math.Max(4, Math.Min(400, GetInt(d, "rx", sp.RadiusPx)));
                    sp.RyPx = Math.Max(4, Math.Min(400, GetInt(d, "ry", sp.RadiusPx)));
                    mappedPoints.Add(new Dictionary<string, object>
                    {
                        { "type", type },
                        { "normX", nx }, { "normY", ny }, { "screenX", p.X }, { "screenY", p.Y }
                    });
                }
                list.Add(sp);
            }
            return list;
        }

        private static double GetDouble(Dictionary<string, object> dict, string key, double def)
        {
            object v;
            if (dict != null && dict.TryGetValue(key, out v) && v != null)
            {
                double res;
                if (double.TryParse(Convert.ToString(v, System.Globalization.CultureInfo.InvariantCulture), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out res))
                {
                    return res;
                }
            }
            return def;
        }

        private static Dictionary<string, object> HandleOverlayDraw(Dictionary<string, object> req)
        {
            var sw = Stopwatch.StartNew();
            string layer = GetString(req, "layer", "hud").Trim().ToLowerInvariant();
            bool replace = GetBool(req, "replace", false);
            bool sync = GetBool(req, "sync", false);
            Rectangle monBounds = ResolveOverlayMonitorBounds();
            List<Dictionary<string, object>> mapped;
            var shapes = ParseOverlayShapes(req, monBounds, out mapped);

            var host = EnsureOverlayHost();
            var renderStats = host.DrawShapes(layer, shapes, replace, sync, monBounds);
            sw.Stop();

            return new Dictionary<string, object>
            {
                { "ok", true },
                { "layer", layer },
                { "count", shapes.Count },
                { "sync", sync },
                { "excludeFromCapture", layer != "annotation" },
                { "monitor", new Dictionary<string, object> { { "left", monBounds.Left }, { "top", monBounds.Top }, { "width", monBounds.Width }, { "height", monBounds.Height } } },
                { "mapped", mapped },
                { "renderMs", renderStats.RenderMs },
                { "bitmapWidth", renderStats.BitmapWidth },
                { "bitmapHeight", renderStats.BitmapHeight },
                { "windowLeft", renderStats.WindowLeft },
                { "windowTop", renderStats.WindowTop },
                { "totalMs", Math.Round(sw.Elapsed.TotalMilliseconds, 2) }
            };
        }

        private static Dictionary<string, object> HandleOverlayAnnotate(Dictionary<string, object> req)
        {
            bool active = GetBool(req, "active", true);
            Color color = ParseOverlayColor(GetString(req, "color", "#ef4444"), Color.FromArgb(255, 239, 68, 68));
            float strokeWidth = Math.Max(1.5f, Math.Min(16f, (float)GetDouble(req, "strokeWidth", 4.0)));
            bool autoExit = GetBool(req, "autoExitOnRelease", true);
            Rectangle monBounds = ResolveOverlayMonitorBounds();

            var host = EnsureOverlayHost();
            host.SetAnnotateMode(active, color, strokeWidth, autoExit, monBounds);
            return new Dictionary<string, object>
            {
                { "ok", true },
                { "active", active },
                { "monitor", new Dictionary<string, object> { { "left", monBounds.Left }, { "top", monBounds.Top }, { "width", monBounds.Width }, { "height", monBounds.Height } } }
            };
        }

        private static Dictionary<string, object> HandleOverlayClear(Dictionary<string, object> req)
        {
            string layer = GetString(req, "layer", "all").Trim().ToLowerInvariant();
            if (_overlayHost != null)
            {
                _overlayHost.Clear(layer);
            }
            return new Dictionary<string, object> { { "ok", true }, { "layer", layer } };
        }

        private static Dictionary<string, object> HandleOverlayStatus()
        {
            Rectangle monBounds = ResolveOverlayMonitorBounds();
            float dpiScale = 1.0f;
            try
            {
                using (var g = Graphics.FromHwnd(IntPtr.Zero)) { dpiScale = g.DpiX / 96.0f; }
            }
            catch { }

            var status = _overlayHost != null ? _overlayHost.GetStatus(monBounds) : new Dictionary<string, object>
            {
                { "hudCount", 0 },
                { "annotationCount", 0 },
                { "annotateInteractive", false },
                { "annotations", new List<object>() }
            };
            status["ok"] = true;
            status["dpiScale"] = Math.Round(dpiScale, 2);
            status["monitor"] = new Dictionary<string, object>
            {
                { "left", monBounds.Left },
                { "top", monBounds.Top },
                { "width", monBounds.Width },
                { "height", monBounds.Height }
            };
            return status;
        }

        private static Dictionary<string, object> HandleOverlayProbe(Dictionary<string, object> req)
        {
            var sw = Stopwatch.StartNew();
            Rectangle b = ResolveOverlayMonitorBounds();
            int nx = ClampNorm(GetInt(req, "x", 500));
            int ny = ClampNorm(GetInt(req, "y", 500));
            int radiusPx = Math.Max(8, Math.Min(160, GetInt(req, "radiusPx", 48)));
            Color target = ParseOverlayColor(GetString(req, "color", "#ff00ff"), Color.FromArgb(255, 255, 0, 255));
            int tol = Math.Max(1, Math.Min(120, GetInt(req, "tolerance", 35)));

            Point expected = NormToScreenPoint(nx, ny, b);
            int left = Math.Max(b.Left, expected.X - radiusPx);
            int top = Math.Max(b.Top, expected.Y - radiusPx);
            int right = Math.Min(b.Right, expected.X + radiusPx + 1);
            int bottom = Math.Min(b.Bottom, expected.Y + radiusPx + 1);
            int w = Math.Max(1, right - left);
            int h = Math.Max(1, bottom - top);

            int matched = 0;
            double sumX = 0;
            double sumY = 0;

            IntPtr desktopDc = GetDC(IntPtr.Zero);
            IntPtr memDc = CreateCompatibleDC(desktopDc);
            IntPtr hBmp = CreateCompatibleBitmap(desktopDc, w, h);
            IntPtr oldObj = SelectObject(memDc, hBmp);
            try
            {
                BitBlt(memDc, 0, 0, w, h, desktopDc, left, top, SRCCOPY);
                using (var bmp = Image.FromHbitmap(hBmp))
                {
                    var rect = new Rectangle(0, 0, w, h);
                    BitmapData bd = bmp.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
                    try
                    {
                        int stride = bd.Stride;
                        byte[] buf = new byte[stride * h];
                        Marshal.Copy(bd.Scan0, buf, 0, buf.Length);
                        for (int py = 0; py < h; py++)
                        {
                            int row = py * stride;
                            for (int px = 0; px < w; px++)
                            {
                                int idx = row + px * 4;
                                int cb = buf[idx];
                                int cg = buf[idx + 1];
                                int cr = buf[idx + 2];
                                if (Math.Abs(cr - target.R) <= tol && Math.Abs(cg - target.G) <= tol && Math.Abs(cb - target.B) <= tol)
                                {
                                    matched++;
                                    sumX += (left + px);
                                    sumY += (top + py);
                                }
                            }
                        }
                    }
                    finally
                    {
                        bmp.UnlockBits(bd);
                    }
                }
            }
            finally
            {
                SelectObject(memDc, oldObj);
                DeleteObject(hBmp);
                DeleteDC(memDc);
                ReleaseDC(IntPtr.Zero, desktopDc);
            }

            sw.Stop();
            double cx = matched > 0 ? (sumX / matched) : -1;
            double cy = matched > 0 ? (sumY / matched) : -1;
            double errPx = matched > 0 ? Math.Sqrt((cx - expected.X) * (cx - expected.X) + (cy - expected.Y) * (cy - expected.Y)) : -1;

            return new Dictionary<string, object>
            {
                { "ok", true },
                { "normX", nx },
                { "normY", ny },
                { "expectedScreenX", expected.X },
                { "expectedScreenY", expected.Y },
                { "matchedPixels", matched },
                { "centroidScreenX", matched > 0 ? Math.Round(cx, 2) : -1 },
                { "centroidScreenY", matched > 0 ? Math.Round(cy, 2) : -1 },
                { "errorPx", matched > 0 ? Math.Round(errPx, 3) : -1 },
                { "probeMs", Math.Round(sw.Elapsed.TotalMilliseconds, 2) }
            };
        }

        private static void Emit(Dictionary<string, object> obj)
        {
            string s = Json.Serialize(obj);
            lock (StdoutLock)
            {
                // Publish any already-latched stop before the response to act.
                FlushPreempts();
                Console.Out.WriteLine(s);
                Console.Out.Flush();
            }
        }
    }

    internal sealed class PetButtonSpec
    {
        public string Id;
        public string Label;
        public string Style;
    }

    internal sealed class PetRenderState
    {
        public bool Visible;
        public string SpritePath;
        public string Tone; // listen | speak | run | warn | idle
        public string Badge;
        public string Title;
        public string Body;
        public string Detail;
        public string Sub;
        public bool ShowRms;
        public int RmsPct;
        public bool ForceExpand;
        public List<PetButtonSpec> Buttons = new List<PetButtonSpec>();
    }

    internal sealed class DesktopPetHost : IDisposable
    {
        private readonly Action<Dictionary<string, object>> _emit;
        private readonly Action<bool, Rectangle> _onBounds;
        private Thread _uiThread;
        private SkydivePetForm _form;
        private readonly ManualResetEventSlim _ready = new ManualResetEventSlim(false);
        private bool _disposed;

        public DesktopPetHost(Action<Dictionary<string, object>> emit, Action<bool, Rectangle> onBounds)
        {
            _emit = emit;
            _onBounds = onBounds;
            _uiThread = new Thread(() =>
            {
                Application.EnableVisualStyles();
                _form = new SkydivePetForm(_emit, _onBounds);
                var _ = _form.Handle; // ensure HWND created
                _ready.Set();
                Application.Run();
            });
            _uiThread.SetApartmentState(ApartmentState.STA);
            _uiThread.IsBackground = true;
            _uiThread.Name = "SkydiveDesktopPetUI";
            _uiThread.Start();
            _ready.Wait(2500);
        }

        public void UpdateState(PetRenderState state)
        {
            if (_disposed || _form == null || _form.IsDisposed) return;
            try { _form.BeginInvoke((Action)(() => _form.ApplyState(state))); } catch { }
        }

        public void HidePet()
        {
            if (_disposed || _form == null || _form.IsDisposed) return;
            try { _form.BeginInvoke((Action)(() => _form.HideOverlay())); } catch { }
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            try
            {
                if (_form != null && !_form.IsDisposed)
                {
                    _form.BeginInvoke((Action)(() =>
                    {
                        _form.HideOverlay();
                        _form.Close();
                        Application.ExitThread();
                    }));
                }
            }
            catch { }
        }
    }

    internal sealed class SkydivePetForm : Form
    {
        private const int WS_EX_TOPMOST = 0x00000008;
        private const int WS_EX_TOOLWINDOW = 0x00000080;
        private const int WS_EX_LAYERED = 0x00080000;
        private const int WS_EX_NOACTIVATE = 0x08000000;
        private const int WM_MOUSEACTIVATE = 0x0021;
        private const int MA_NOACTIVATE = 3;

        private readonly Action<Dictionary<string, object>> _emit;
        private readonly Action<bool, Rectangle> _onBounds;
        private readonly Dictionary<string, Bitmap> _spriteCache = new Dictionary<string, Bitmap>(StringComparer.OrdinalIgnoreCase);

        private PetRenderState _state = new PetRenderState();
        private bool _hasPosition = false;
        private bool _collapsed = false;
        private bool _dragging = false;
        private bool _dragMoved = false;
        private Point _dragStartScreen;
        private Point _dragStartForm;
        private string _hoverId = "";

        private Rectangle _avatarHitRect = Rectangle.Empty;
        private Rectangle _bubbleHitRect = Rectangle.Empty;
        private readonly List<KeyValuePair<string, Rectangle>> _hitButtons = new List<KeyValuePair<string, Rectangle>>();

        public SkydivePetForm(Action<Dictionary<string, object>> emit, Action<bool, Rectangle> onBounds)
        {
            _emit = emit;
            _onBounds = onBounds;
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            StartPosition = FormStartPosition.Manual;
            Size = new Size(380, 320);
        }

        protected override bool ShowWithoutActivation { get { return true; } }

        protected override CreateParams CreateParams
        {
            get
            {
                var cp = base.CreateParams;
                cp.ExStyle |= WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
                return cp;
            }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            Program.ExcludeFromScreenCapture(Handle);
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_MOUSEACTIVATE)
            {
                m.Result = new IntPtr(MA_NOACTIVATE);
                return;
            }
            base.WndProc(ref m);
        }

        public void HideOverlay()
        {
            _state.Visible = false;
            _dragging = false;
            if (Visible) Hide();
            _onBounds(false, Rectangle.Empty);
        }

        public void ApplyState(PetRenderState next)
        {
            _state = next ?? new PetRenderState();
            if (_state.ForceExpand) _collapsed = false;
            RenderLayered(ensureVisible: true);
        }

        private float GetDpiScale()
        {
            try
            {
                using (var g = Graphics.FromHwnd(IntPtr.Zero))
                {
                    return Math.Max(1.0f, Math.Min(2.5f, g.DpiX / 96.0f));
                }
            }
            catch { return 1.0f; }
        }

        private Bitmap LoadSprite(string path)
        {
            if (string.IsNullOrEmpty(path)) return null;
            Bitmap cached;
            if (_spriteCache.TryGetValue(path, out cached)) return cached;
            if (!File.Exists(path)) return null;
            try
            {
                using (var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
                using (var img = Image.FromStream(fs))
                {
                    var copy = new Bitmap(img.Width, img.Height, PixelFormat.Format32bppPArgb);
                    using (var g = Graphics.FromImage(copy))
                    {
                        g.DrawImage(img, 0, 0, img.Width, img.Height);
                    }
                    _spriteCache[path] = copy;
                    return copy;
                }
            }
            catch { return null; }
        }

        private static GraphicsPath RoundedRect(RectangleF r, float radius)
        {
            float d = radius * 2f;
            var path = new GraphicsPath();
            path.AddArc(r.X, r.Y, d, d, 180, 90);
            path.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            path.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }

        private Color ToneAccent(string tone)
        {
            switch (tone)
            {
                case "speak": return Color.FromArgb(255, 239, 68, 68);
                case "run": return Color.FromArgb(255, 16, 185, 129);
                case "warn": return Color.FromArgb(255, 245, 158, 11);
                default: return Color.FromArgb(255, 56, 189, 248);
            }
        }

        private void RenderLayered(bool ensureVisible)
        {
            float s = GetDpiScale();
            int pad = (int)Math.Round(10 * s);
            int avatarSize = (int)Math.Round(88 * s);
            int bubbleW = (int)Math.Round(332 * s);
            int tailH = (int)Math.Round(10 * s);
            int gap = (int)Math.Round(6 * s);

            bool showBubble = !_collapsed || _state.ForceExpand;

            Font fTitle = new Font("Microsoft YaHei UI", 13.5f * s, FontStyle.Bold, GraphicsUnit.Pixel);
            Font fBody = new Font("Microsoft YaHei UI", 12.5f * s, FontStyle.Regular, GraphicsUnit.Pixel);
            Font fDetail = new Font("Consolas", 11.5f * s, FontStyle.Regular, GraphicsUnit.Pixel);
            Font fSub = new Font("Microsoft YaHei UI", 11.0f * s, FontStyle.Regular, GraphicsUnit.Pixel);
            Font fBtn = new Font("Microsoft YaHei UI", 11.5f * s, FontStyle.Bold, GraphicsUnit.Pixel);
            Font fBadge = new Font("Microsoft YaHei UI", 10.0f * s, FontStyle.Bold, GraphicsUnit.Pixel);

            try
            {
                int bubbleH = 0;
                int bPadX = (int)Math.Round(14 * s);
                int bPadY = (int)Math.Round(11 * s);
                int textW = bubbleW - bPadX * 2;
                int bodyH = 0, detailH = 0, subH = 0;
                int headerH = (int)Math.Round(22 * s);
                int rmsH = _state.ShowRms ? (int)Math.Round(14 * s) : 0;
                int btnRowH = (_state.Buttons != null && _state.Buttons.Count > 0) ? (int)Math.Round(32 * s) : 0;

                if (showBubble)
                {
                    using (var measureBmp = new Bitmap(16, 16))
                    using (var mg = Graphics.FromImage(measureBmp))
                    {
                        mg.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                        if (!string.IsNullOrEmpty(_state.Body))
                            bodyH = (int)Math.Ceiling(mg.MeasureString(_state.Body, fBody, textW).Height) + (int)Math.Round(4 * s);
                        if (!string.IsNullOrEmpty(_state.Detail))
                            detailH = (int)Math.Ceiling(mg.MeasureString(_state.Detail, fDetail, textW - (int)Math.Round(14 * s)).Height) + (int)Math.Round(14 * s);
                        if (!string.IsNullOrEmpty(_state.Sub))
                            subH = (int)Math.Ceiling(mg.MeasureString(_state.Sub, fSub, textW).Height) + (int)Math.Round(5 * s);
                    }
                    bubbleH = bPadY * 2 + headerH + bodyH + detailH + subH + rmsH + btnRowH + (int)Math.Round(4 * s);
                }

                int totalW = (showBubble ? bubbleW : avatarSize + (int)Math.Round(16 * s)) + pad * 2;
                int totalH = (showBubble ? bubbleH + tailH + gap : 0) + avatarSize + pad * 2;

                // Keep bottom-right anchor stable when bubble expands/collapses
                Point prevBottomRight = new Point(Left + Width, Top + Height);
                Size = new Size(totalW, totalH);

                if (!_hasPosition)
                {
                    var wa = Screen.PrimaryScreen.WorkingArea;
                    Location = new Point(wa.Right - totalW - (int)Math.Round(18 * s), wa.Bottom - totalH - (int)Math.Round(18 * s));
                    _hasPosition = true;
                }
                else
                {
                    Location = new Point(prevBottomRight.X - totalW, prevBottomRight.Y - totalH);
                }
                ClampToWorkingArea();

                _hitButtons.Clear();
                _bubbleHitRect = Rectangle.Empty;

                using (var bmp = new Bitmap(totalW, totalH, PixelFormat.Format32bppPArgb))
                using (var g = Graphics.FromImage(bmp))
                {
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                    g.Clear(Color.Transparent);

                    Color accent = ToneAccent(_state.Tone);

                    // 1. Speech Bubble
                    if (showBubble)
                    {
                        var bRect = new RectangleF(pad, pad, bubbleW, bubbleH);
                        _bubbleHitRect = Rectangle.Round(bRect);
                        float rad = 16f * s;

                        // Soft shadow
                        using (var shPath = RoundedRect(new RectangleF(bRect.X, bRect.Y + 3f * s, bRect.Width, bRect.Height), rad))
                        using (var shBrush = new SolidBrush(Color.FromArgb(95, 2, 6, 23)))
                        {
                            g.FillPath(shBrush, shPath);
                        }

                        // Glass card fill + glowing border
                        using (var bPath = RoundedRect(bRect, rad))
                        using (var bgBrush = new SolidBrush(Color.FromArgb(242, 15, 23, 42)))
                        using (var borderPen = new Pen(Color.FromArgb(215, accent), Math.Max(1.5f, 1.7f * s)))
                        {
                            g.FillPath(bgBrush, bPath);
                            g.DrawPath(borderPen, bPath);
                        }

                        // Cute speech tail pointing toward the whale-girl avatar
                        float tailCenterX = bRect.Right - avatarSize * 0.55f;
                        PointF[] tailPts = {
                            new PointF(tailCenterX - 9f * s, bRect.Bottom - 1f),
                            new PointF(tailCenterX + 9f * s, bRect.Bottom - 1f),
                            new PointF(tailCenterX + 2f * s, bRect.Bottom + tailH)
                        };
                        using (var tBrush = new SolidBrush(Color.FromArgb(242, 15, 23, 42)))
                        using (var tPen = new Pen(Color.FromArgb(215, accent), Math.Max(1.5f, 1.6f * s)))
                        {
                            g.FillPolygon(tBrush, tailPts);
                            g.DrawLine(tPen, tailPts[0], tailPts[2]);
                            g.DrawLine(tPen, tailPts[1], tailPts[2]);
                        }

                        int y = pad + bPadY;
                        int x = pad + bPadX;

                        // Top-right mini icons: collapse (—), console (⚙), dismiss (×)
                        int iconSz = (int)Math.Round(20 * s);
                        int iconGap = (int)Math.Round(4 * s);
                        int rx = pad + bubbleW - bPadX - iconSz;
                        DrawMiniIcon(g, "dismiss", "×", new Rectangle(rx, y - (int)Math.Round(1 * s), iconSz, iconSz), fBtn);
                        rx -= (iconSz + iconGap);
                        DrawMiniIcon(g, "open_console", "⚙", new Rectangle(rx, y - (int)Math.Round(1 * s), iconSz, iconSz), fBtn);
                        rx -= (iconSz + iconGap);
                        if (!_state.ForceExpand)
                        {
                            DrawMiniIcon(g, "_collapse", "—", new Rectangle(rx, y - (int)Math.Round(1 * s), iconSz, iconSz), fBtn);
                        }

                        // Header title
                        using (var titleBrush = new SolidBrush(accent))
                        {
                            var titleRect = new RectangleF(x, y, rx - x - 6 * s, headerH);
                            g.DrawString(_state.Title ?? "", fTitle, titleBrush, titleRect);
                        }
                        y += headerH;

                        // Body text
                        if (bodyH > 0)
                        {
                            using (var bodyBrush = new SolidBrush(Color.FromArgb(250, 248, 250, 252)))
                            {
                                g.DrawString(_state.Body, fBody, bodyBrush, new RectangleF(x, y, textW, bodyH));
                            }
                            y += bodyH;
                        }

                        // Optional monospace detail box (for approval actionText)
                        if (detailH > 0)
                        {
                            var dBox = new RectangleF(x, y + 1 * s, textW, detailH - 4 * s);
                            using (var dPath = RoundedRect(dBox, 7f * s))
                            using (var dBg = new SolidBrush(Color.FromArgb(235, 30, 41, 59)))
                            using (var dBrush = new SolidBrush(Color.FromArgb(255, 56, 189, 248)))
                            {
                                g.FillPath(dBg, dPath);
                                g.DrawString(_state.Detail, fDetail, dBrush, new RectangleF(dBox.X + 7 * s, dBox.Y + 4 * s, dBox.Width - 14 * s, dBox.Height - 6 * s));
                            }
                            y += detailH;
                        }

                        // Subtext
                        if (subH > 0)
                        {
                            using (var subBrush = new SolidBrush(Color.FromArgb(220, 148, 163, 184)))
                            {
                                g.DrawString(_state.Sub, fSub, subBrush, new RectangleF(x, y, textW, subH));
                            }
                            y += subH;
                        }

                        // Live RMS audio meter (smooth, zero flicker)
                        if (rmsH > 0)
                        {
                            var track = new RectangleF(x, y + 3 * s, textW, 5f * s);
                            using (var tp = RoundedRect(track, 2.5f * s))
                            using (var tb = new SolidBrush(Color.FromArgb(200, 30, 41, 59)))
                            {
                                g.FillPath(tb, tp);
                            }
                            float fillW = Math.Max(4f * s, track.Width * (_state.RmsPct / 100f));
                            var fill = new RectangleF(track.X, track.Y, Math.Min(track.Width, fillW), track.Height);
                            using (var fp = RoundedRect(fill, 2.5f * s))
                            using (var fb = new SolidBrush(accent))
                            {
                                g.FillPath(fb, fp);
                            }
                            y += rmsH;
                        }

                        // Action pill buttons
                        if (btnRowH > 0)
                        {
                            int count = _state.Buttons.Count;
                            int bgap = (int)Math.Round(6 * s);
                            int bw = (textW - bgap * (count - 1)) / count;
                            int bh = (int)Math.Round(26 * s);
                            int bx = x;
                            int by = y + (int)Math.Round(3 * s);
                            for (int i = 0; i < count; i++)
                            {
                                var btn = _state.Buttons[i];
                                int wThis = (i == count - 1) ? (x + textW - bx) : bw;
                                DrawPillButton(g, btn, new Rectangle(bx, by, wThis, bh), fBtn, s);
                                bx += wThis + bgap;
                            }
                        }
                    }

                    // 2. Cute Whale-Girl Avatar
                    int avX = totalW - pad - avatarSize - (int)Math.Round(4 * s);
                    int avY = totalH - pad - avatarSize;
                    _avatarHitRect = new Rectangle(avX, avY, avatarSize, avatarSize);

                    // Soft circular halo ring behind whale-girl
                    var ringRect = new RectangleF(avX + 3 * s, avY + 3 * s, avatarSize - 6 * s, avatarSize - 6 * s);
                    using (var glowBrush = new SolidBrush(Color.FromArgb(42, accent)))
                    using (var ringPen = new Pen(Color.FromArgb(195, accent), Math.Max(2f, 2.2f * s)))
                    {
                        g.FillEllipse(glowBrush, ringRect);
                        g.DrawEllipse(ringPen, ringRect);
                    }

                    var sprite = LoadSprite(_state.SpritePath);
                    if (sprite != null)
                    {
                        g.DrawImage(sprite, _avatarHitRect);
                    }
                    else
                    {
                        using (var fallbackBrush = new SolidBrush(accent))
                        {
                            g.FillEllipse(fallbackBrush, ringRect);
                        }
                    }

                    // Mini status badge on top-right of avatar
                    if (!string.IsNullOrEmpty(_state.Badge))
                    {
                        var bSz = g.MeasureString(_state.Badge, fBadge);
                        int bw = Math.Max((int)Math.Round(26 * s), (int)Math.Ceiling(bSz.Width) + (int)Math.Round(10 * s));
                        int bh = (int)Math.Round(17 * s);
                        var badgeRect = new RectangleF(avX + avatarSize - bw + 2 * s, avY - 1 * s, bw, bh);
                        using (var bp = RoundedRect(badgeRect, bh / 2f))
                        using (var bb = new SolidBrush(accent))
                        using (var tb = new SolidBrush(Color.White))
                        using (var sf = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center })
                        {
                            g.FillPath(bb, bp);
                            g.DrawString(_state.Badge, fBadge, tb, badgeRect, sf);
                        }
                    }

                    if (ensureVisible && !Visible) Show();
                    Program.ApplyLayeredBitmap(Handle, bmp, Location);
                    _onBounds(true, new Rectangle(Location, Size));
                }
            }
            finally
            {
                fTitle.Dispose();
                fBody.Dispose();
                fDetail.Dispose();
                fSub.Dispose();
                fBtn.Dispose();
                fBadge.Dispose();
            }
        }

        private void DrawMiniIcon(Graphics g, string id, string sym, Rectangle r, Font font)
        {
            _hitButtons.Add(new KeyValuePair<string, Rectangle>(id, r));
            bool hov = _hoverId == id;
            if (hov)
            {
                using (var bg = new SolidBrush(Color.FromArgb(80, 148, 163, 184)))
                {
                    g.FillEllipse(bg, r);
                }
            }
            using (var tb = new SolidBrush(hov ? Color.White : Color.FromArgb(210, 148, 163, 184)))
            using (var sf = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center })
            {
                g.DrawString(sym, font, tb, r, sf);
            }
        }

        private void DrawPillButton(Graphics g, PetButtonSpec btn, Rectangle r, Font font, float s)
        {
            _hitButtons.Add(new KeyValuePair<string, Rectangle>(btn.Id, r));
            bool hov = _hoverId == btn.Id;
            Color bg, fg;
            switch (btn.Style)
            {
                case "green":
                    bg = hov ? Color.FromArgb(255, 5, 150, 105) : Color.FromArgb(255, 16, 185, 129);
                    fg = Color.White;
                    break;
                case "red":
                    bg = hov ? Color.FromArgb(255, 220, 38, 38) : Color.FromArgb(255, 239, 68, 68);
                    fg = Color.White;
                    break;
                case "primary":
                    bg = hov ? Color.FromArgb(255, 3, 105, 161) : Color.FromArgb(255, 2, 132, 199);
                    fg = Color.White;
                    break;
                case "amber":
                    bg = hov ? Color.FromArgb(255, 217, 119, 6) : Color.FromArgb(255, 245, 158, 11);
                    fg = Color.FromArgb(255, 15, 23, 42);
                    break;
                default:
                    bg = hov ? Color.FromArgb(255, 51, 65, 85) : Color.FromArgb(240, 30, 41, 59);
                    fg = Color.FromArgb(255, 226, 232, 240);
                    break;
            }
            using (var path = RoundedRect(r, r.Height / 2f))
            using (var fill = new SolidBrush(bg))
            using (var border = new Pen(Color.FromArgb(80, 255, 255, 255), 1f))
            using (var textBrush = new SolidBrush(fg))
            using (var sf = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center, Trimming = StringTrimming.EllipsisCharacter, FormatFlags = StringFormatFlags.NoWrap })
            {
                g.FillPath(fill, path);
                g.DrawPath(border, path);
                g.DrawString(btn.Label, font, textBrush, r, sf);
            }
        }

        private void ClampToWorkingArea()
        {
            var center = new Point(Left + Width / 2, Top + Height / 2);
            var wa = Screen.FromPoint(center).WorkingArea;
            int nx = Math.Max(wa.Left + 4, Math.Min(wa.Right - Width - 4, Left));
            int ny = Math.Max(wa.Top + 4, Math.Min(wa.Bottom - Height - 4, Top));
            Location = new Point(nx, ny);
        }

        private string HitTestButton(Point pt)
        {
            for (int i = _hitButtons.Count - 1; i >= 0; i--)
            {
                if (_hitButtons[i].Value.Contains(pt)) return _hitButtons[i].Key;
            }
            return "";
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            base.OnMouseMove(e);
            if (_dragging)
            {
                var cur = Control.MousePosition;
                int dx = cur.X - _dragStartScreen.X;
                int dy = cur.Y - _dragStartScreen.Y;
                if (Math.Abs(dx) > 4 || Math.Abs(dy) > 4) _dragMoved = true;
                if (_dragMoved)
                {
                    Location = new Point(_dragStartForm.X + dx, _dragStartForm.Y + dy);
                    ClampToWorkingArea();
                    _onBounds(true, new Rectangle(Location, Size));
                }
                return;
            }
            string hit = HitTestButton(e.Location);
            Cursor = (!string.IsNullOrEmpty(hit) || _avatarHitRect.Contains(e.Location)) ? Cursors.Hand : (_bubbleHitRect.Contains(e.Location) ? Cursors.SizeAll : Cursors.Default);
            if (hit != _hoverId)
            {
                _hoverId = hit;
                RenderLayered(ensureVisible: false);
            }
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            base.OnMouseDown(e);
            if (e.Button == MouseButtons.Right && (_avatarHitRect.Contains(e.Location) || _bubbleHitRect.Contains(e.Location)))
            {
                if (!_state.ForceExpand)
                {
                    _collapsed = !_collapsed;
                    RenderLayered(ensureVisible: false);
                }
                return;
            }
            if (e.Button != MouseButtons.Left) return;

            string hit = HitTestButton(e.Location);
            if (!string.IsNullOrEmpty(hit))
            {
                if (hit == "_collapse")
                {
                    _collapsed = true;
                    RenderLayered(ensureVisible: false);
                    return;
                }
                _emit(new Dictionary<string, object>
                {
                    { "event", "pet_action" },
                    { "action", hit },
                    { "ts", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() }
                });
                return;
            }

            if (_avatarHitRect.Contains(e.Location) || _bubbleHitRect.Contains(e.Location))
            {
                _dragging = true;
                _dragMoved = false;
                _dragStartScreen = Control.MousePosition;
                _dragStartForm = Location;
                Capture = true;
            }
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            base.OnMouseUp(e);
            if (_dragging)
            {
                _dragging = false;
                Capture = false;
                if (!_dragMoved && _avatarHitRect.Contains(e.Location))
                {
                    if (_collapsed)
                    {
                        _collapsed = false;
                        RenderLayered(ensureVisible: false);
                    }
                    else
                    {
                        _emit(new Dictionary<string, object>
                        {
                            { "event", "pet_action" },
                            { "action", "toggle_mic" },
                            { "ts", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() }
                        });
                    }
                }
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                foreach (var b in _spriteCache.Values) { try { b.Dispose(); } catch { } }
                _spriteCache.Clear();
            }
            base.Dispose(disposing);
        }
    }

    internal sealed class OverlayShapeSpec
    {
        public string Type; // ripple | click | box | rect | circle | ellipse | arrow | line | drag | polyline | text | dot
        public Point P1;
        public Point P2;
        public int NormX1;
        public int NormY1;
        public int NormX2;
        public int NormY2;
        public int RadiusPx;
        public int RxPx;
        public int RyPx;
        public float StrokeWidth;
        public int FillAlpha;
        public Color Color;
        public string Label;
        public long CreatedAtMs;
        public int TtlMs;
        public long ExpiresAtMs;
        public List<Point> Points = new List<Point>();
    }

    internal struct OverlayRenderStats
    {
        public double RenderMs;
        public int BitmapWidth;
        public int BitmapHeight;
        public int WindowLeft;
        public int WindowTop;
    }

    internal sealed class ScreenOverlayHost : IDisposable
    {
        private readonly Action<Dictionary<string, object>> _emit;
        private readonly Action<bool> _onAnnotateInteractive;
        private readonly ManualResetEventSlim _ready = new ManualResetEventSlim(false);
        private Thread _uiThread;
        private LayeredOverlayForm _hudForm;
        private LayeredOverlayForm _annotateForm;
        private bool _disposed;

        public ScreenOverlayHost(Action<Dictionary<string, object>> emit, Action<bool> onAnnotateInteractive)
        {
            _emit = emit;
            _onAnnotateInteractive = onAnnotateInteractive;
            _uiThread = new Thread(() =>
            {
                Application.EnableVisualStyles();
                _hudForm = new LayeredOverlayForm(true, _emit, null);
                _annotateForm = new LayeredOverlayForm(false, _emit, _onAnnotateInteractive);
                IntPtr h1 = _hudForm.Handle;
                IntPtr h2 = _annotateForm.Handle;
                if (h1 == IntPtr.Zero || h2 == IntPtr.Zero) { }
                _ready.Set();
                Application.Run();
            });
            _uiThread.SetApartmentState(ApartmentState.STA);
            _uiThread.IsBackground = true;
            _uiThread.Name = "SkydiveScreenOverlayUI";
            _uiThread.Start();
            _ready.Wait(2500);
        }

        public OverlayRenderStats DrawShapes(string layer, List<OverlayShapeSpec> shapes, bool replace, bool sync, Rectangle monBounds)
        {
            var stats = new OverlayRenderStats();
            if (_disposed) return stats;
            var form = (layer == "annotation") ? _annotateForm : _hudForm;
            if (form == null || form.IsDisposed) return stats;

            if (sync)
            {
                try
                {
                    form.Invoke((Action)(() =>
                    {
                        stats = form.AddOrReplaceShapes(shapes, replace, monBounds);
                    }));
                }
                catch { }
            }
            else
            {
                try
                {
                    form.BeginInvoke((Action)(() =>
                    {
                        form.AddOrReplaceShapes(shapes, replace, monBounds);
                    }));
                }
                catch { }
            }
            return stats;
        }

        public void SetAnnotateMode(bool active, Color color, float strokeWidth, bool autoExit, Rectangle monBounds)
        {
            if (_disposed || _annotateForm == null || _annotateForm.IsDisposed) return;
            try
            {
                _annotateForm.BeginInvoke((Action)(() =>
                {
                    _annotateForm.SetInteractiveDrawing(active, color, strokeWidth, autoExit, monBounds);
                }));
            }
            catch { }
        }

        public void Clear(string layer)
        {
            if (_disposed) return;
            if ((layer == "all" || layer == "hud") && _hudForm != null && !_hudForm.IsDisposed)
            {
                try { _hudForm.BeginInvoke((Action)(() => _hudForm.ClearShapes())); } catch { }
            }
            if ((layer == "all" || layer == "annotation") && _annotateForm != null && !_annotateForm.IsDisposed)
            {
                try { _annotateForm.BeginInvoke((Action)(() => _annotateForm.ClearShapes())); } catch { }
            }
        }

        public Dictionary<string, object> GetStatus(Rectangle monBounds)
        {
            int hudCount = 0;
            int annCount = 0;
            bool interactive = false;
            var annBoxes = new List<Dictionary<string, object>>();
            if (!_disposed && _hudForm != null && !_hudForm.IsDisposed)
            {
                try
                {
                    _hudForm.Invoke((Action)(() =>
                    {
                        hudCount = _hudForm.ActiveShapeCount;
                        annCount = _annotateForm != null ? _annotateForm.ActiveShapeCount : 0;
                        interactive = _annotateForm != null && _annotateForm.InteractiveDrawing;
                        if (_annotateForm != null) annBoxes = _annotateForm.GetNormalizedSummaries(monBounds);
                    }));
                }
                catch { }
            }
            return new Dictionary<string, object>
            {
                { "hudCount", hudCount },
                { "annotationCount", annCount },
                { "annotateInteractive", interactive },
                { "annotations", annBoxes }
            };
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            try
            {
                if (_hudForm != null && !_hudForm.IsDisposed)
                {
                    _hudForm.BeginInvoke((Action)(() =>
                    {
                        if (_annotateForm != null && !_annotateForm.IsDisposed)
                        {
                            _annotateForm.ClearShapes();
                            _annotateForm.Close();
                        }
                        _hudForm.ClearShapes();
                        _hudForm.Close();
                        Application.ExitThread();
                    }));
                }
            }
            catch { }
        }
    }

    internal sealed class LayeredOverlayForm : Form
    {
        private const int WS_EX_TOPMOST = 0x00000008;
        private const int WS_EX_TRANSPARENT = 0x00000020;
        private const int WS_EX_TOOLWINDOW = 0x00000080;
        private const int WS_EX_LAYERED = 0x00080000;
        private const int WS_EX_NOACTIVATE = 0x08000000;
        private const int WM_MOUSEACTIVATE = 0x0021;
        private const int MA_NOACTIVATE = 3;

        private readonly bool _excludeFromCapture;
        private readonly Action<Dictionary<string, object>> _emit;
        private readonly Action<bool> _onInteractiveChanged;
        private readonly List<OverlayShapeSpec> _shapes = new List<OverlayShapeSpec>();
        private readonly System.Windows.Forms.Timer _animTimer;

        private Rectangle _monitorBounds = Screen.PrimaryScreen.Bounds;
        private bool _interactive = false;
        private bool _autoExitOnRelease = true;
        private bool _drawingStroke = false;
        private Color _penColor = Color.FromArgb(255, 239, 68, 68);
        private float _penWidth = 4.0f;
        private OverlayShapeSpec _activeStroke = null;
        private long _lastInteractiveRenderMs = 0;
        private bool _shown = false;

        public int ActiveShapeCount { get { return _shapes.Count; } }
        public bool InteractiveDrawing { get { return _interactive; } }

        public LayeredOverlayForm(bool excludeFromCapture, Action<Dictionary<string, object>> emit, Action<bool> onInteractiveChanged)
        {
            _excludeFromCapture = excludeFromCapture;
            _emit = emit;
            _onInteractiveChanged = onInteractiveChanged;
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            StartPosition = FormStartPosition.Manual;
            Size = new Size(1, 1);

            _animTimer = new System.Windows.Forms.Timer();
            _animTimer.Interval = 33; // ~30fps smooth fade/ripple
            _animTimer.Tick += OnAnimTick;
        }

        protected override bool ShowWithoutActivation { get { return true; } }

        protected override CreateParams CreateParams
        {
            get
            {
                var cp = base.CreateParams;
                cp.ExStyle |= WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
                return cp;
            }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            Program.SetCaptureExcluded(Handle, _excludeFromCapture);
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_MOUSEACTIVATE)
            {
                m.Result = new IntPtr(MA_NOACTIVATE);
                return;
            }
            base.WndProc(ref m);
        }

        public OverlayRenderStats AddOrReplaceShapes(List<OverlayShapeSpec> incoming, bool replace, Rectangle monBounds)
        {
            _monitorBounds = monBounds;
            if (replace) _shapes.Clear();
            if (incoming != null && incoming.Count > 0)
            {
                _shapes.AddRange(incoming);
                if (_shapes.Count > 64)
                {
                    _shapes.RemoveRange(0, _shapes.Count - 64);
                }
            }
            var stats = RenderNow();
            UpdateTimerState();
            return stats;
        }

        public void SetInteractiveDrawing(bool active, Color color, float strokeWidth, bool autoExit, Rectangle monBounds)
        {
            _monitorBounds = monBounds;
            _penColor = color;
            _penWidth = strokeWidth;
            _autoExitOnRelease = autoExit;
            _interactive = active;
            _drawingStroke = false;
            _activeStroke = null;

            Program.SetWindowClickThrough(Handle, !active);
            if (_onInteractiveChanged != null) _onInteractiveChanged(active);

            if (active)
            {
                Cursor = Cursors.Cross;
                RenderNow();
            }
            else
            {
                Cursor = Cursors.Default;
                RenderNow();
            }
            UpdateTimerState();
        }

        public void ClearShapes()
        {
            _shapes.Clear();
            _drawingStroke = false;
            _activeStroke = null;
            if (_interactive)
            {
                _interactive = false;
                Program.SetWindowClickThrough(Handle, true);
                if (_onInteractiveChanged != null) _onInteractiveChanged(false);
            }
            _animTimer.Stop();
            if (_shown)
            {
                _shown = false;
                Hide();
            }
        }

        public List<Dictionary<string, object>> GetNormalizedSummaries(Rectangle monBounds)
        {
            var outList = new List<Dictionary<string, object>>();
            foreach (var sp in _shapes)
            {
                Rectangle r = ComputeShapeScreenRect(sp, 1.0f);
                if (r.IsEmpty) continue;
                Point tl = Program.ScreenToNormPoint(r.Left, r.Top, monBounds);
                Point br = Program.ScreenToNormPoint(r.Right, r.Bottom, monBounds);
                Point ct = Program.ScreenToNormPoint(r.Left + r.Width / 2, r.Top + r.Height / 2, monBounds);
                outList.Add(new Dictionary<string, object>
                {
                    { "type", sp.Type },
                    { "x1", tl.X }, { "y1", tl.Y }, { "x2", br.X }, { "y2", br.Y },
                    { "cx", ct.X }, { "cy", ct.Y },
                    { "label", sp.Label ?? "" }
                });
            }
            return outList;
        }

        private void OnAnimTick(object sender, EventArgs e)
        {
            long nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            int before = _shapes.Count;
            _shapes.RemoveAll(s => s.ExpiresAtMs > 0 && nowMs >= s.ExpiresAtMs);
            if (_shapes.Count == 0 && !_interactive)
            {
                _animTimer.Stop();
                if (_shown)
                {
                    _shown = false;
                    Hide();
                }
                return;
            }
            bool anyAnimated = false;
            foreach (var s in _shapes)
            {
                if (s.ExpiresAtMs > 0) { anyAnimated = true; break; }
            }
            if (anyAnimated || _shapes.Count != before)
            {
                RenderNow();
            }
            if (!anyAnimated)
            {
                _animTimer.Stop();
            }
        }

        private void UpdateTimerState()
        {
            bool needTimer = false;
            foreach (var s in _shapes)
            {
                if (s.ExpiresAtMs > 0) { needTimer = true; break; }
            }
            if (needTimer && !_animTimer.Enabled) _animTimer.Start();
            else if (!needTimer && _animTimer.Enabled) _animTimer.Stop();
        }

        private float GetDpiScale()
        {
            try
            {
                using (var g = Graphics.FromHwnd(IntPtr.Zero))
                {
                    return Math.Max(1.0f, Math.Min(2.5f, g.DpiX / 96.0f));
                }
            }
            catch { return 1.0f; }
        }

        private Rectangle ComputeShapeScreenRect(OverlayShapeSpec sp, float dpi)
        {
            int pad = (int)Math.Ceiling(Math.Max(18f, sp.StrokeWidth * 3f + 12f) * dpi);
            int labelExtraW = string.IsNullOrEmpty(sp.Label) ? 0 : (int)Math.Ceiling((Math.Min(sp.Label.Length, 28) * 14 + 36) * dpi);
            int labelExtraH = string.IsNullOrEmpty(sp.Label) ? 0 : (int)Math.Ceiling(32 * dpi);

            if (sp.Type == "polyline" && sp.Points.Count > 0)
            {
                int minX = int.MaxValue, minY = int.MaxValue, maxX = int.MinValue, maxY = int.MinValue;
                foreach (var pt in sp.Points)
                {
                    if (pt.X < minX) minX = pt.X;
                    if (pt.Y < minY) minY = pt.Y;
                    if (pt.X > maxX) maxX = pt.X;
                    if (pt.Y > maxY) maxY = pt.Y;
                }
                return Rectangle.FromLTRB(minX - pad, minY - pad - labelExtraH, maxX + pad + labelExtraW, maxY + pad);
            }
            if (sp.Type == "box" || sp.Type == "rect" || sp.Type == "arrow" || sp.Type == "line" || sp.Type == "drag")
            {
                int minX = Math.Min(sp.P1.X, sp.P2.X);
                int minY = Math.Min(sp.P1.Y, sp.P2.Y);
                int maxX = Math.Max(sp.P1.X, sp.P2.X);
                int maxY = Math.Max(sp.P1.Y, sp.P2.Y);
                return Rectangle.FromLTRB(minX - pad, minY - pad - labelExtraH, maxX + pad + labelExtraW, maxY + pad);
            }
            if (sp.Type == "circle" || sp.Type == "ellipse")
            {
                int rx = Math.Max(4, sp.RxPx) + pad;
                int ry = Math.Max(4, sp.RyPx) + pad;
                return Rectangle.FromLTRB(sp.P1.X - rx, sp.P1.Y - ry - labelExtraH, sp.P1.X + rx + labelExtraW, sp.P1.Y + ry);
            }
            if (sp.Type == "text")
            {
                int w = Math.Max((int)(120 * dpi), labelExtraW + pad * 2);
                int h = Math.Max((int)(40 * dpi), labelExtraH + pad);
                return new Rectangle(sp.P1.X - pad, sp.P1.Y - h / 2, w, h);
            }
            int r = Math.Max(16, (int)Math.Ceiling(sp.RadiusPx * 1.9f)) + pad;
            return Rectangle.FromLTRB(sp.P1.X - r, sp.P1.Y - r - labelExtraH, sp.P1.X + r + labelExtraW, sp.P1.Y + r);
        }

        private Rectangle ComputeCanvasBounds(float dpi)
        {
            if (_interactive) return _monitorBounds;
            Rectangle union = Rectangle.Empty;
            foreach (var sp in _shapes)
            {
                Rectangle r = ComputeShapeScreenRect(sp, dpi);
                if (r.IsEmpty) continue;
                union = union.IsEmpty ? r : Rectangle.Union(union, r);
            }
            if (union.IsEmpty) return Rectangle.Empty;
            union.Intersect(_monitorBounds);
            if (union.Width < 2 || union.Height < 2) return Rectangle.Empty;
            return union;
        }

        private OverlayRenderStats RenderNow()
        {
            var stats = new OverlayRenderStats();
            var sw = Stopwatch.StartNew();
            float dpi = GetDpiScale();
            Rectangle canvas = ComputeCanvasBounds(dpi);
            if (canvas.IsEmpty)
            {
                if (_shown)
                {
                    _shown = false;
                    Hide();
                }
                sw.Stop();
                stats.RenderMs = Math.Round(sw.Elapsed.TotalMilliseconds, 2);
                return stats;
            }

            long nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            using (var bmp = new Bitmap(canvas.Width, canvas.Height, PixelFormat.Format32bppPArgb))
            {
                using (var g = Graphics.FromImage(bmp))
                {
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                    g.Clear(_interactive ? Color.FromArgb(4, 15, 23, 42) : Color.FromArgb(0, 0, 0, 0));

                    if (_interactive)
                    {
                        using (var borderPen = new Pen(Color.FromArgb(215, 56, 189, 248), Math.Max(3f, 3f * dpi)))
                        {
                            g.DrawRectangle(borderPen, 2, 2, canvas.Width - 5, canvas.Height - 5);
                        }
                        string banner = "✏️ 屏幕画圈模式：按住左键圈出目标 · 松手即让 AI 看见并恢复鼠标穿透 · 右键撤销 · Esc 清空";
                        using (var font = new Font("Microsoft YaHei UI", 12.5f * dpi, FontStyle.Bold, GraphicsUnit.Pixel))
                        {
                            SizeF sz = g.MeasureString(banner, font);
                            float bw = sz.Width + 28 * dpi;
                            float bh = sz.Height + 14 * dpi;
                            float bx = Math.Max(12, (canvas.Width - bw) / 2f);
                            float by = 14 * dpi;
                            using (var bg = new SolidBrush(Color.FromArgb(228, 15, 23, 42)))
                            using (var bd = new Pen(Color.FromArgb(220, 56, 189, 248), 1.5f * dpi))
                            using (var fg = new SolidBrush(Color.FromArgb(255, 241, 245, 249)))
                            {
                                g.FillRectangle(bg, bx, by, bw, bh);
                                g.DrawRectangle(bd, bx, by, bw, bh);
                                g.DrawString(banner, font, fg, bx + 14 * dpi, by + 7 * dpi);
                            }
                        }
                    }

                    g.TranslateTransform(-canvas.Left + 0.5f, -canvas.Top + 0.5f);
                    foreach (var sp in _shapes)
                    {
                        DrawShape(g, sp, nowMs, dpi);
                    }
                }

                if (!_shown)
                {
                    Program.ShowTopMostNoActivate(Handle, canvas);
                    _shown = true;
                }
                Program.ApplyLayeredBitmap(Handle, bmp, canvas.Location);
            }

            sw.Stop();
            stats.RenderMs = Math.Round(sw.Elapsed.TotalMilliseconds, 2);
            stats.BitmapWidth = canvas.Width;
            stats.BitmapHeight = canvas.Height;
            stats.WindowLeft = canvas.Left;
            stats.WindowTop = canvas.Top;
            return stats;
        }

        private void DrawShape(Graphics g, OverlayShapeSpec sp, long nowMs, float dpi)
        {
            float progress = 0f;
            float fade = 1.0f;
            if (sp.ExpiresAtMs > 0 && sp.TtlMs > 0)
            {
                progress = Math.Max(0f, Math.Min(1f, (float)(nowMs - sp.CreatedAtMs) / sp.TtlMs));
                fade = progress < 0.65f ? 1.0f : Math.Max(0.05f, 1.0f - (progress - 0.65f) / 0.35f);
            }
            int alpha = Math.Max(12, Math.Min(255, (int)Math.Round(sp.Color.A * fade)));
            Color mainColor = Color.FromArgb(alpha, sp.Color.R, sp.Color.G, sp.Color.B);
            Color glowColor = Color.FromArgb(Math.Max(8, alpha / 3), sp.Color.R, sp.Color.G, sp.Color.B);

            if (sp.Type == "dot")
            {
                int r = Math.Max(4, sp.RadiusPx);
                using (var br = new SolidBrush(mainColor))
                {
                    g.FillEllipse(br, sp.P1.X - r, sp.P1.Y - r, r * 2, r * 2);
                }
                if (!string.IsNullOrEmpty(sp.Label)) DrawBadge(g, sp.P1.X + r + 6, sp.P1.Y - 12, sp.Label, mainColor, dpi);
                return;
            }

            if (sp.Type == "ripple" || sp.Type == "click")
            {
                float rOuter = sp.RadiusPx * (0.65f + 0.95f * progress);
                float rInner = Math.Max(5f, sp.RadiusPx * 0.32f);
                using (var glowPen = new Pen(glowColor, (sp.StrokeWidth + 5f) * dpi))
                using (var pen = new Pen(mainColor, sp.StrokeWidth * dpi))
                using (var coreBrush = new SolidBrush(mainColor))
                {
                    g.DrawEllipse(glowPen, sp.P1.X - rOuter, sp.P1.Y - rOuter, rOuter * 2f, rOuter * 2f);
                    g.DrawEllipse(pen, sp.P1.X - rOuter, sp.P1.Y - rOuter, rOuter * 2f, rOuter * 2f);
                    g.FillEllipse(coreBrush, sp.P1.X - rInner * 0.5f, sp.P1.Y - rInner * 0.5f, rInner, rInner);
                    float cross = rInner + 6f * dpi;
                    g.DrawLine(pen, sp.P1.X - cross, sp.P1.Y, sp.P1.X - rInner * 0.6f, sp.P1.Y);
                    g.DrawLine(pen, sp.P1.X + rInner * 0.6f, sp.P1.Y, sp.P1.X + cross, sp.P1.Y);
                    g.DrawLine(pen, sp.P1.X, sp.P1.Y - cross, sp.P1.X, sp.P1.Y - rInner * 0.6f);
                    g.DrawLine(pen, sp.P1.X, sp.P1.Y + rInner * 0.6f, sp.P1.X, sp.P1.Y + cross);
                }
                if (!string.IsNullOrEmpty(sp.Label)) DrawBadge(g, sp.P1.X + rOuter + 6, sp.P1.Y - 12 * dpi, sp.Label, mainColor, dpi);
                return;
            }

            if (sp.Type == "box" || sp.Type == "rect")
            {
                int x = Math.Min(sp.P1.X, sp.P2.X);
                int y = Math.Min(sp.P1.Y, sp.P2.Y);
                int w = Math.Max(4, Math.Abs(sp.P2.X - sp.P1.X));
                int h = Math.Max(4, Math.Abs(sp.P2.Y - sp.P1.Y));
                if (sp.FillAlpha > 0)
                {
                    using (var fill = new SolidBrush(Color.FromArgb((int)(sp.FillAlpha * fade), sp.Color.R, sp.Color.G, sp.Color.B)))
                    {
                        g.FillRectangle(fill, x, y, w, h);
                    }
                }
                using (var glow = new Pen(glowColor, (sp.StrokeWidth + 4f) * dpi))
                using (var pen = new Pen(mainColor, sp.StrokeWidth * dpi))
                {
                    g.DrawRectangle(glow, x, y, w, h);
                    g.DrawRectangle(pen, x, y, w, h);
                }
                if (!string.IsNullOrEmpty(sp.Label)) DrawBadge(g, x, y - 24 * dpi, sp.Label, mainColor, dpi);
                return;
            }

            if (sp.Type == "circle" || sp.Type == "ellipse")
            {
                int rx = Math.Max(4, sp.RxPx);
                int ry = Math.Max(4, sp.RyPx);
                if (sp.FillAlpha > 0)
                {
                    using (var fill = new SolidBrush(Color.FromArgb((int)(sp.FillAlpha * fade), sp.Color.R, sp.Color.G, sp.Color.B)))
                    {
                        g.FillEllipse(fill, sp.P1.X - rx, sp.P1.Y - ry, rx * 2, ry * 2);
                    }
                }
                using (var glow = new Pen(glowColor, (sp.StrokeWidth + 4f) * dpi))
                using (var pen = new Pen(mainColor, sp.StrokeWidth * dpi))
                {
                    g.DrawEllipse(glow, sp.P1.X - rx, sp.P1.Y - ry, rx * 2, ry * 2);
                    g.DrawEllipse(pen, sp.P1.X - rx, sp.P1.Y - ry, rx * 2, ry * 2);
                }
                if (!string.IsNullOrEmpty(sp.Label)) DrawBadge(g, sp.P1.X - rx, sp.P1.Y - ry - 24 * dpi, sp.Label, mainColor, dpi);
                return;
            }

            if (sp.Type == "arrow" || sp.Type == "line" || sp.Type == "drag")
            {
                using (var glow = new Pen(glowColor, (sp.StrokeWidth + 4f) * dpi))
                using (var pen = new Pen(mainColor, sp.StrokeWidth * dpi))
                using (var startBr = new SolidBrush(mainColor))
                {
                    glow.StartCap = LineCap.Round;
                    glow.EndCap = LineCap.Round;
                    pen.StartCap = LineCap.Round;
                    pen.EndCap = LineCap.Round;
                    g.DrawLine(glow, sp.P1, sp.P2);
                    g.DrawLine(pen, sp.P1, sp.P2);
                    float sr = Math.Max(4f, sp.StrokeWidth * 1.4f);
                    g.FillEllipse(startBr, sp.P1.X - sr, sp.P1.Y - sr, sr * 2f, sr * 2f);

                    if (sp.Type == "arrow" || sp.Type == "drag")
                    {
                        double angle = Math.Atan2(sp.P2.Y - sp.P1.Y, sp.P2.X - sp.P1.X);
                        double headLen = Math.Max(14.0, sp.StrokeWidth * 4.5) * dpi;
                        double spread = 0.45;
                        PointF tip = new PointF(sp.P2.X, sp.P2.Y);
                        PointF left = new PointF((float)(tip.X - headLen * Math.Cos(angle - spread)), (float)(tip.Y - headLen * Math.Sin(angle - spread)));
                        PointF right = new PointF((float)(tip.X - headLen * Math.Cos(angle + spread)), (float)(tip.Y - headLen * Math.Sin(angle + spread)));
                        g.FillPolygon(startBr, new[] { tip, left, right });
                    }
                }
                if (!string.IsNullOrEmpty(sp.Label))
                {
                    DrawBadge(g, (sp.P1.X + sp.P2.X) / 2f, (sp.P1.Y + sp.P2.Y) / 2f - 22 * dpi, sp.Label, mainColor, dpi);
                }
                return;
            }

            if (sp.Type == "polyline" && sp.Points.Count >= 2)
            {
                Point[] pts = sp.Points.ToArray();
                using (var glow = new Pen(glowColor, (sp.StrokeWidth + 4f) * dpi))
                using (var pen = new Pen(mainColor, sp.StrokeWidth * dpi))
                {
                    glow.LineJoin = LineJoin.Round;
                    glow.StartCap = LineCap.Round;
                    glow.EndCap = LineCap.Round;
                    pen.LineJoin = LineJoin.Round;
                    pen.StartCap = LineCap.Round;
                    pen.EndCap = LineCap.Round;
                    g.DrawLines(glow, pts);
                    g.DrawLines(pen, pts);
                }
                if (!string.IsNullOrEmpty(sp.Label))
                {
                    DrawBadge(g, pts[0].X, pts[0].Y - 24 * dpi, sp.Label, mainColor, dpi);
                }
                return;
            }

            if (sp.Type == "text" && !string.IsNullOrEmpty(sp.Label))
            {
                DrawBadge(g, sp.P1.X, sp.P1.Y - 12 * dpi, sp.Label, mainColor, dpi);
            }
        }

        private void DrawBadge(Graphics g, float x, float y, string text, Color accent, float dpi)
        {
            if (string.IsNullOrWhiteSpace(text)) return;
            using (var font = new Font("Microsoft YaHei UI", 11.5f * dpi, FontStyle.Bold, GraphicsUnit.Pixel))
            {
                SizeF sz = g.MeasureString(text, font);
                float padX = 7f * dpi;
                float padY = 3.5f * dpi;
                float rx = Math.Max(_monitorBounds.Left + 4, Math.Min(_monitorBounds.Right - sz.Width - padX * 2 - 4, x));
                float ry = Math.Max(_monitorBounds.Top + 4, Math.Min(_monitorBounds.Bottom - sz.Height - padY * 2 - 4, y));
                using (var bg = new SolidBrush(Color.FromArgb(Math.Min(230, (int)accent.A), 15, 23, 42)))
                using (var bd = new Pen(accent, 1.4f * dpi))
                using (var fg = new SolidBrush(Color.FromArgb(accent.A, 248, 250, 252)))
                {
                    g.FillRectangle(bg, rx, ry, sz.Width + padX * 2, sz.Height + padY * 2);
                    g.DrawRectangle(bd, rx, ry, sz.Width + padX * 2, sz.Height + padY * 2);
                    g.DrawString(text, font, fg, rx + padX, ry + padY);
                }
            }
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            base.OnMouseDown(e);
            if (!_interactive) return;
            if (e.Button == MouseButtons.Right)
            {
                if (_shapes.Count > 0)
                {
                    _shapes.RemoveAt(_shapes.Count - 1);
                    RenderNow();
                }
                return;
            }
            if (e.Button != MouseButtons.Left) return;

            Point scr = Control.MousePosition;
            _activeStroke = new OverlayShapeSpec
            {
                Type = "polyline",
                Color = _penColor,
                StrokeWidth = _penWidth,
                CreatedAtMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                TtlMs = 0,
                ExpiresAtMs = 0
            };
            _activeStroke.Points.Add(scr);
            _shapes.Add(_activeStroke);
            _drawingStroke = true;
            Capture = true;
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            base.OnMouseMove(e);
            if (!_interactive || !_drawingStroke || _activeStroke == null) return;
            Point scr = Control.MousePosition;
            Point last = _activeStroke.Points[_activeStroke.Points.Count - 1];
            int dx = scr.X - last.X;
            int dy = scr.Y - last.Y;
            if (dx * dx + dy * dy < 9) return; // >= 3px sampling for silky speed
            _activeStroke.Points.Add(scr);
            long nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            if (nowMs - _lastInteractiveRenderMs >= 16)
            {
                _lastInteractiveRenderMs = nowMs;
                RenderNow();
            }
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            base.OnMouseUp(e);
            if (!_interactive || !_drawingStroke) return;
            _drawingStroke = false;
            Capture = false;
            if (_activeStroke != null && _activeStroke.Points.Count < 2)
            {
                _shapes.Remove(_activeStroke);
            }
            _activeStroke = null;

            var summaries = GetNormalizedSummaries(_monitorBounds);
            if (_autoExitOnRelease)
            {
                _interactive = false;
                Program.SetWindowClickThrough(Handle, true);
                Cursor = Cursors.Default;
                if (_onInteractiveChanged != null) _onInteractiveChanged(false);
            }
            RenderNow();

            if (_emit != null)
            {
                _emit(new Dictionary<string, object>
                {
                    { "event", "overlay_annotated" },
                    { "count", summaries.Count },
                    { "annotations", summaries },
                    { "interactive", _interactive },
                    { "ts", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() }
                });
            }
        }

        protected override void OnKeyDown(KeyEventArgs e)
        {
            base.OnKeyDown(e);
            if (_interactive && e.KeyCode == Keys.Escape)
            {
                ClearShapes();
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                try { _animTimer.Stop(); _animTimer.Dispose(); } catch { }
            }
            base.Dispose(disposing);
        }
    }
}
