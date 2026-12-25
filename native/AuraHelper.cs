using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using Windows.Media.Control;
using Windows.Storage.Streams;

namespace AuraDeskHelper
{
    internal static class Program
    {
        private static readonly object OutputLock = new object();
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024 };

        private static volatile bool _running = true;
        private static volatile string _appFilterMode = "all"; // "all", "smtc", "custom"
        private static volatile string _appFilterTarget = "";  // process name substring
        private static volatile string _currentSmtcApp = "";
        private static volatile int _targetFps = 60;
        private static volatile bool _audioPaused = false;

        // Tracked overlay window for wallpaper parenting & watchdog
        private static IntPtr _overlayHwnd = IntPtr.Zero;
        private static bool _attachedToWallpaper = false;
        private static int _overlayX, _overlayY, _overlayW, _overlayH;
        private static IntPtr _lastWorkerW = IntPtr.Zero;

        // SMTC manager reference for media commands
        private static GlobalSystemMediaTransportControlsSessionManager _smtcManager = null;

        // Audio session monitor cache (updated every ~50ms)
        private static readonly object SessionLock = new object();
        private static float _targetAppPeak = 1.0f;
        private static float _otherAppsPeak = 0.0f;
        private static bool _targetAppFound = false;
        private static List<string> _activeAudioApps = new List<string>();

        [STAThread]
        private static void Main(string[] args)
        {
            // Ensure 1:1 physical pixel coordinates on 125%/150% DPI scaled & multi-monitor Windows 10
            try
            {
                if (!Win32.SetProcessDpiAwarenessContext(new IntPtr(-4)))
                {
                    Win32.SetProcessDPIAware();
                }
            }
            catch
            {
                try { Win32.SetProcessDPIAware(); } catch { }
            }

            Console.InputEncoding = Encoding.UTF8;
            Console.OutputEncoding = Encoding.UTF8;

            Emit(new Dictionary<string, object> {
                { "type", "ready" },
                { "pid", Process.GetCurrentProcess().Id }
            });

            // Start WASAPI Loopback + FFT thread
            Thread audioThread = new Thread(AudioLoop) { IsBackground = true, Name = "WasapiAudio" };
            audioThread.SetApartmentState(ApartmentState.MTA);
            audioThread.Start();

            // Start SMTC media watcher thread
            Thread smtcThread = new Thread(SmtcLoop) { IsBackground = true, Name = "SmtcWatcher" };
            smtcThread.IsBackground = true;
            smtcThread.Start();

            // Start Occlusion + Wallpaper Watchdog thread
            Thread windowThread = new Thread(WindowMonitorLoop) { IsBackground = true, Name = "WindowMonitor" };
            windowThread.IsBackground = true;
            windowThread.Start();

            // Command reader loop on stdin
            try
            {
                string line;
                while (_running && (line = Console.ReadLine()) != null)
                {
                    if (string.IsNullOrWhiteSpace(line)) continue;
                    HandleCommand(line.Trim());
                }
            }
            catch (Exception ex)
            {
                EmitError("stdin", ex.Message);
            }
            finally
            {
                _running = false;
                if (_attachedToWallpaper && _overlayHwnd != IntPtr.Zero)
                {
                    DetachWallpaper(_overlayHwnd, _overlayX, _overlayY, _overlayW, _overlayH, false);
                }
            }
        }

        private static void Emit(Dictionary<string, object> payload)
        {
            try
            {
                string serialized = Json.Serialize(payload);
                lock (OutputLock)
                {
                    Console.WriteLine(serialized);
                    Console.Out.Flush();
                }
            }
            catch { }
        }

        private static void EmitError(string source, string message)
        {
            Emit(new Dictionary<string, object> {
                { "type", "error" },
                { "source", source },
                { "message", message }
            });
        }

        private static void HandleCommand(string line)
        {
            try
            {
                var cmd = Json.Deserialize<Dictionary<string, object>>(line);
                if (cmd == null || !cmd.ContainsKey("cmd")) return;
                string action = Convert.ToString(cmd["cmd"]);

                if (action == "attach_wallpaper")
                {
                    long hwndVal = Convert.ToInt64(cmd["hwnd"]);
                    _overlayHwnd = new IntPtr(hwndVal);
                    _overlayX = Convert.ToInt32(cmd["x"]);
                    _overlayY = Convert.ToInt32(cmd["y"]);
                    _overlayW = Convert.ToInt32(cmd["w"]);
                    _overlayH = Convert.ToInt32(cmd["h"]);
                    bool ok = AttachToWallpaper(_overlayHwnd, _overlayX, _overlayY, _overlayW, _overlayH);
                    _attachedToWallpaper = ok;
                    Emit(new Dictionary<string, object> {
                        { "type", "wallpaper_status" },
                        { "attached", ok },
                        { "workerW", _lastWorkerW.ToInt64() }
                    });
                }
                else if (action == "detach_wallpaper")
                {
                    long hwndVal = Convert.ToInt64(cmd["hwnd"]);
                    IntPtr h = new IntPtr(hwndVal);
                    int x = cmd.ContainsKey("x") ? Convert.ToInt32(cmd["x"]) : _overlayX;
                    int y = cmd.ContainsKey("y") ? Convert.ToInt32(cmd["y"]) : _overlayY;
                    int w = cmd.ContainsKey("w") ? Convert.ToInt32(cmd["w"]) : _overlayW;
                    int ht = cmd.ContainsKey("h") ? Convert.ToInt32(cmd["h"]) : _overlayH;
                    bool topmost = cmd.ContainsKey("topmost") && Convert.ToBoolean(cmd["topmost"]);
                    _attachedToWallpaper = false;
                    DetachWallpaper(h, x, y, w, ht, topmost);
                    Emit(new Dictionary<string, object> {
                        { "type", "wallpaper_status" },
                        { "attached", false }
                    });
                }
                else if (action == "set_filter")
                {
                    _appFilterMode = cmd.ContainsKey("mode") ? Convert.ToString(cmd["mode"]) : "all";
                    _appFilterTarget = cmd.ContainsKey("target") ? Convert.ToString(cmd["target"]) : "";
                }
                else if (action == "set_fps")
                {
                    int fps = Convert.ToInt32(cmd["fps"]);
                    _targetFps = Math.Max(15, Math.Min(120, fps));
                }
                else if (action == "set_audio_paused")
                {
                    _audioPaused = Convert.ToBoolean(cmd["paused"]);
                }
                else if (action == "media_control")
                {
                    string mediaAction = Convert.ToString(cmd["action"]);
                    Task.Run(() => ExecuteMediaControl(mediaAction));
                }
                else if (action == "quit")
                {
                    _running = false;
                }
            }
            catch (Exception ex)
            {
                EmitError("cmd", ex.Message);
            }
        }

        // =========================================================================
        // 1. WIN32 WORKERW WALLPAPER PARENTING & OCCLUSION MONITOR
        // =========================================================================

        private static IntPtr FindOrSpawnWorkerW()
        {
            IntPtr progman = Win32.FindWindow("Progman", null);
            if (progman == IntPtr.Zero) return IntPtr.Zero;

            IntPtr result;
            // Send 0x052C to Progman to spawn the WorkerW behind desktop icons (Windows 10)
            Win32.SendMessageTimeout(progman, 0x052C, new IntPtr(0xD), new IntPtr(1), Win32.SMTO_NORMAL, 1000, out result);
            Win32.SendMessageTimeout(progman, 0x052C, IntPtr.Zero, IntPtr.Zero, Win32.SMTO_NORMAL, 1000, out result);

            IntPtr workerW = IntPtr.Zero;
            Win32.EnumWindows((topHandle, lParam) =>
            {
                IntPtr shellView = Win32.FindWindowEx(topHandle, IntPtr.Zero, "SHELLDLL_DefView", null);
                if (shellView != IntPtr.Zero)
                {
                    workerW = Win32.FindWindowEx(IntPtr.Zero, topHandle, "WorkerW", null);
                }
                return true;
            }, IntPtr.Zero);

            return workerW;
        }

        private static bool AttachToWallpaper(IntPtr hwnd, int screenX, int screenY, int w, int h)
        {
            try
            {
                if (hwnd == IntPtr.Zero || !Win32.IsWindow(hwnd)) return false;

                IntPtr workerW = FindOrSpawnWorkerW();
                if (workerW == IntPtr.Zero) return false;

                _lastWorkerW = workerW;
                Win32.ShowWindow(workerW, Win32.SW_SHOWNOACTIVATE);

                // Ensure toolwindow + noactivate so it stays out of Alt-Tab and taskbar
                IntPtr exStyle = Win32.GetWindowLongPtr(hwnd, Win32.GWL_EXSTYLE);
                long newEx = exStyle.ToInt64() | Win32.WS_EX_TOOLWINDOW | Win32.WS_EX_NOACTIVATE;
                Win32.SetWindowLongPtr(hwnd, Win32.GWL_EXSTYLE, new IntPtr(newEx));

                // Convert screen coordinates to WorkerW client coordinates (crucial for multi-monitor)
                Win32.POINT pt = new Win32.POINT { X = screenX, Y = screenY };
                Win32.ScreenToClient(workerW, ref pt);

                Win32.SetParent(hwnd, workerW);
                Win32.SetWindowPos(
                    hwnd,
                    IntPtr.Zero,
                    pt.X,
                    pt.Y,
                    w,
                    h,
                    Win32.SWP_NOZORDER | Win32.SWP_NOACTIVATE | Win32.SWP_SHOWWINDOW | Win32.SWP_FRAMECHANGED
                );
                return true;
            }
            catch (Exception ex)
            {
                EmitError("wallpaper_attach", ex.Message);
                return false;
            }
        }

        private static void DetachWallpaper(IntPtr hwnd, int screenX, int screenY, int w, int h, bool topmost)
        {
            try
            {
                if (hwnd != IntPtr.Zero && Win32.IsWindow(hwnd))
                {
                    Win32.SetParent(hwnd, IntPtr.Zero);
                    IntPtr zInsert = topmost ? Win32.HWND_TOPMOST : Win32.HWND_NOTOPMOST;
                    Win32.SetWindowPos(
                        hwnd,
                        zInsert,
                        screenX,
                        screenY,
                        w,
                        h,
                        Win32.SWP_SHOWWINDOW | Win32.SWP_FRAMECHANGED
                    );
                }
                if (_lastWorkerW != IntPtr.Zero && Win32.IsWindow(_lastWorkerW))
                {
                    Win32.InvalidateRect(_lastWorkerW, IntPtr.Zero, true);
                    Win32.UpdateWindow(_lastWorkerW);
                }
            }
            catch { }
        }

        private static void WindowMonitorLoop()
        {
            bool lastCovered = false;
            bool lastFullscreen = false;
            int tick = 0;

            while (_running)
            {
                try
                {
                    bool covered = false;
                    bool fullscreen = false;

                    // 1. Check Windows D3D Fullscreen / Presentation notification state
                    int quns;
                    if (Win32.SHQueryUserNotificationState(out quns) == 0)
                    {
                        // 2 = QUNS_BUSY, 3 = QUNS_RUNNING_D3D_FULL_SCREEN, 4 = QUNS_PRESENTATION_MODE
                        if (quns == 2 || quns == 3 || quns == 4)
                        {
                            fullscreen = true;
                            covered = true;
                        }
                    }

                    // 2. Check foreground window covering our overlay monitor
                    IntPtr fg = Win32.GetForegroundWindow();
                    if (fg != IntPtr.Zero && fg != _overlayHwnd)
                    {
                        StringBuilder cls = new StringBuilder(128);
                        Win32.GetClassName(fg, cls, cls.Capacity);
                        string className = cls.ToString();

                        // Ignore desktop shell windows themselves
                        if (className != "Progman" && className != "WorkerW" && className != "Shell_TrayWnd" && className != "Shell_SecondaryTrayWnd")
                        {
                            Win32.RECT rc;
                            if (Win32.GetWindowRect(fg, out rc))
                            {
                                int fw = rc.Right - rc.Left;
                                int fh = rc.Bottom - rc.Top;
                                if (_overlayW > 0 && _overlayH > 0)
                                {
                                    // Check overlap with overlay monitor
                                    int ox1 = Math.Max(rc.Left, _overlayX);
                                    int oy1 = Math.Max(rc.Top, _overlayY);
                                    int ox2 = Math.Min(rc.Right, _overlayX + _overlayW);
                                    int oy2 = Math.Min(rc.Bottom, _overlayY + _overlayH);
                                    long overlapArea = Math.Max(0, ox2 - ox1) * (long)Math.Max(0, oy2 - oy1);
                                    long monitorArea = (long)_overlayW * _overlayH;

                                    if (monitorArea > 0 && overlapArea >= (long)(monitorArea * 0.88))
                                    {
                                        covered = true;
                                        if (fw >= _overlayW && fh >= _overlayH && !Win32.IsZoomed(fg))
                                        {
                                            fullscreen = true;
                                        }
                                    }
                                    else if (Win32.IsZoomed(fg) && overlapArea >= (long)(monitorArea * 0.75))
                                    {
                                        covered = true;
                                    }
                                }
                            }
                        }
                    }

                    if (covered != lastCovered || fullscreen != lastFullscreen)
                    {
                        lastCovered = covered;
                        lastFullscreen = fullscreen;
                        Emit(new Dictionary<string, object> {
                            { "type", "occlusion" },
                            { "covered", covered },
                            { "fullscreen", fullscreen }
                        });
                    }

                    // 3. Wallpaper watchdog every ~3s (uses GetAncestor GA_PARENT which works for WS_POPUP children)
                    tick++;
                    if (_attachedToWallpaper && _overlayHwnd != IntPtr.Zero && tick % 6 == 0)
                    {
                        IntPtr currentParent = Win32.GetAncestor(_overlayHwnd, Win32.GA_PARENT);
                        bool workerValid = (_lastWorkerW != IntPtr.Zero && Win32.IsWindow(_lastWorkerW));
                        if (!workerValid || currentParent != _lastWorkerW)
                        {
                            AttachToWallpaper(_overlayHwnd, _overlayX, _overlayY, _overlayW, _overlayH);
                            Emit(new Dictionary<string, object> {
                                { "type", "wallpaper_reattached" }
                            });
                        }
                    }
                }
                catch { }

                Thread.Sleep(500);
            }
        }

        // =========================================================================
        // 2. WASAPI LOOPBACK AUDIO CAPTURE + FFT + PER-APP SESSION METERING
        // =========================================================================

        // PID -> ProcessName cache so we NEVER call Process.GetProcessById 30 times/sec!
        private static readonly Dictionary<uint, string> PidNameCache = new Dictionary<uint, string>();

        private static string GetCachedProcessName(uint pid)
        {
            string name;
            if (PidNameCache.TryGetValue(pid, out name)) return name;
            try
            {
                using (Process p = Process.GetProcessById((int)pid))
                {
                    name = p.ProcessName ?? "";
                }
            }
            catch
            {
                name = "";
            }
            if (PidNameCache.Count > 256) PidNameCache.Clear();
            PidNameCache[pid] = name;
            return name;
        }

        private static void AudioLoop()
        {
            const int FftSize = 1024;
            const int BandCount = 64;
            float[] ring = new float[FftSize];
            int ringPos = 0;

            double[] real = new double[FftSize];
            double[] imag = new double[FftSize];
            double[] hann = new double[FftSize];
            for (int i = 0; i < FftSize; i++)
            {
                hann[i] = 0.5 * (1.0 - Math.Cos(2.0 * Math.PI * i / (FftSize - 1)));
            }

            float[] smoothBands = new float[BandCount];
            float smoothBass = 0f;
            float avgBassEnergy = 0.05f;
            int sessionPollCounter = 0;
            int deviceCheckCounter = 0;
            int appsEmitCounter = 999; // emit quickly on first poll
            int silentFrames = 0;
            StringBuilder sb = new StringBuilder(512);

            while (_running)
            {
                IMMDeviceEnumerator enumerator = null;
                IMMDevice device = null;
                IAudioClient audioClient = null;
                IAudioCaptureClient captureClient = null;
                IAudioSessionManager2 sessionManager = null;
                IntPtr mixFormatPtr = IntPtr.Zero;
                string activeDeviceId = null;

                try
                {
                    Type enumType = Type.GetTypeFromCLSID(new Guid("BCDE0395-E52F-467C-8E3D-C4579291692E"));
                    enumerator = (IMMDeviceEnumerator)Activator.CreateInstance(enumType);
                    // eRender = 0, eConsole = 0
                    int hr = enumerator.GetDefaultAudioEndpoint(0, 0, out device);
                    if (hr != 0 || device == null)
                    {
                        Thread.Sleep(1500);
                        continue;
                    }

                    device.GetId(out activeDeviceId);

                    Guid iidAudioClient = new Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2");
                    object audioClientObj;
                    hr = device.Activate(ref iidAudioClient, 23, IntPtr.Zero, out audioClientObj);
                    if (hr != 0 || audioClientObj == null)
                    {
                        Thread.Sleep(1500);
                        continue;
                    }
                    audioClient = (IAudioClient)audioClientObj;

                    // Activate Session Manager for per-app metering (best-effort)
                    try
                    {
                        Guid iidSessionMgr2 = new Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F");
                        object smObj;
                        if (device.Activate(ref iidSessionMgr2, 23, IntPtr.Zero, out smObj) == 0 && smObj != null)
                        {
                            sessionManager = (IAudioSessionManager2)smObj;
                        }
                    }
                    catch { }

                    hr = audioClient.GetMixFormat(out mixFormatPtr);
                    if (hr != 0 || mixFormatPtr == IntPtr.Zero)
                    {
                        Thread.Sleep(1500);
                        continue;
                    }

                    WAVEFORMATEX fmt = (WAVEFORMATEX)Marshal.PtrToStructure(mixFormatPtr, typeof(WAVEFORMATEX));
                    bool isFloat = (fmt.wFormatTag == 3);
                    if (fmt.wFormatTag == 0xFFFE && fmt.cbSize >= 22)
                    {
                        // WAVEFORMATEXTENSIBLE SubFormat GUID starts at offset 24
                        byte[] subGuidBytes = new byte[16];
                        Marshal.Copy(IntPtr.Add(mixFormatPtr, 24), subGuidBytes, 0, 16);
                        Guid subFormat = new Guid(subGuidBytes);
                        isFloat = (subFormat == new Guid("00000003-0000-0010-8000-00AA00389B71"));
                    }

                    int channels = Math.Max(1, (int)fmt.nChannels);
                    int sampleRate = Math.Max(8000, (int)fmt.nSamplesPerSec);
                    int bitsPerSample = fmt.wBitsPerSample;

                    Guid emptyGuid = Guid.Empty;
                    // AUDCLNT_SHAREMODE_SHARED = 0, AUDCLNT_STREAMFLAGS_LOOPBACK = 0x00020000
                    hr = audioClient.Initialize(0, 0x00020000, 1000000, 0, mixFormatPtr, ref emptyGuid);
                    if (hr != 0)
                    {
                        EmitError("wasapi_init", "Initialize failed: 0x" + hr.ToString("X"));
                        Thread.Sleep(2000);
                        continue;
                    }

                    Guid iidCaptureClient = new Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317");
                    object capObj;
                    hr = audioClient.GetService(ref iidCaptureClient, out capObj);
                    if (hr != 0 || capObj == null)
                    {
                        Thread.Sleep(1500);
                        continue;
                    }
                    captureClient = (IAudioCaptureClient)capObj;

                    hr = audioClient.Start();
                    if (hr != 0)
                    {
                        Thread.Sleep(1500);
                        continue;
                    }

                    // Precompute logarithmic frequency bin boundaries for BandCount
                    int[] bandStart = new int[BandCount];
                    int[] bandEnd = new int[BandCount];
                    double minFreq = 24.0;
                    double maxFreq = Math.Min(16000.0, sampleRate * 0.45);
                    for (int b = 0; b < BandCount; b++)
                    {
                        double f0 = minFreq * Math.Pow(maxFreq / minFreq, (double)b / BandCount);
                        double f1 = minFreq * Math.Pow(maxFreq / minFreq, (double)(b + 1) / BandCount);
                        int k0 = Math.Max(1, (int)Math.Floor(f0 * FftSize / sampleRate));
                        int k1 = Math.Max(k0, Math.Min(FftSize / 2 - 1, (int)Math.Ceiling(f1 * FftSize / sampleRate)));
                        bandStart[b] = k0;
                        bandEnd[b] = k1;
                    }

                    Stopwatch emitWatch = Stopwatch.StartNew();
                    byte[] rawBuf = new byte[65536];

                    while (_running)
                    {
                        if (_audioPaused)
                        {
                            // Drain buffer without processing to save CPU
                            uint pkt = 0;
                            if (captureClient.GetNextPacketSize(out pkt) != 0) break;
                            while (pkt > 0)
                            {
                                IntPtr pData;
                                uint frames, flags;
                                ulong dp, qp;
                                if (captureClient.GetBuffer(out pData, out frames, out flags, out dp, out qp) != 0) break;
                                captureClient.ReleaseBuffer(frames);
                                if (captureClient.GetNextPacketSize(out pkt) != 0) break;
                            }
                            Thread.Sleep(120);
                            continue;
                        }

                        uint packetLength;
                        hr = captureClient.GetNextPacketSize(out packetLength);
                        if (hr != 0) break; // Device disconnected/invalidated

                        bool gotSamples = false;
                        while (packetLength > 0)
                        {
                            IntPtr dataPtr;
                            uint numFrames, flags;
                            ulong devPos, qpcPos;
                            hr = captureClient.GetBuffer(out dataPtr, out numFrames, out flags, out devPos, out qpcPos);
                            if (hr != 0) break;

                            bool isSilent = (flags & 0x2) != 0; // AUDCLNT_BUFFERFLAGS_SILENT
                            int byteCount = (int)numFrames * fmt.nBlockAlign;

                            if (isSilent || dataPtr == IntPtr.Zero)
                            {
                                for (uint f = 0; f < numFrames; f++)
                                {
                                    ring[ringPos] = 0f;
                                    ringPos = (ringPos + 1) % FftSize;
                                }
                            }
                            else
                            {
                                if (rawBuf.Length < byteCount) rawBuf = new byte[byteCount];
                                Marshal.Copy(dataPtr, rawBuf, 0, byteCount);

                                int bytesPerSample = bitsPerSample / 8;
                                for (int f = 0; f < (int)numFrames; f++)
                                {
                                    int frameOff = f * fmt.nBlockAlign;
                                    float sum = 0f;
                                    for (int c = 0; c < channels; c++)
                                    {
                                        int off = frameOff + c * bytesPerSample;
                                        if (isFloat && bitsPerSample == 32)
                                        {
                                            sum += BitConverter.ToSingle(rawBuf, off);
                                        }
                                        else if (bitsPerSample == 16)
                                        {
                                            sum += BitConverter.ToInt16(rawBuf, off) / 32768f;
                                        }
                                        else if (bitsPerSample == 32)
                                        {
                                            sum += BitConverter.ToInt32(rawBuf, off) / 2147483648f;
                                        }
                                    }
                                    ring[ringPos] = sum / channels;
                                    ringPos = (ringPos + 1) % FftSize;
                                }
                            }

                            captureClient.ReleaseBuffer(numFrames);
                            gotSamples = true;

                            hr = captureClient.GetNextPacketSize(out packetLength);
                            if (hr != 0) break;
                        }

                        if (!gotSamples)
                        {
                            // Gently decay ring when Windows sends no audio packets (idle)
                            for (int i = 0; i < 64; i++)
                            {
                                ring[ringPos] = 0f;
                                ringPos = (ringPos + 1) % FftSize;
                            }
                        }

                        // Poll per-app audio sessions only when needed (~6 Hz if filtering, else every ~3s for UI list)
                        sessionPollCounter++;
                        int pollInterval = (_appFilterMode != "all") ? 10 : 180;
                        if (sessionManager != null && sessionPollCounter >= pollInterval)
                        {
                            sessionPollCounter = 0;
                            PollAudioSessions(sessionManager);

                            appsEmitCounter++;
                            if (_appFilterMode == "all" || appsEmitCounter >= 12)
                            {
                                appsEmitCounter = 0;
                                List<string> copy;
                                lock (SessionLock) { copy = new List<string>(_activeAudioApps); }
                                Emit(new Dictionary<string, object> {
                                    { "type", "audio_apps" },
                                    { "apps", copy }
                                });
                            }
                        }

                        // Check if user switched default audio output device every ~2 seconds
                        deviceCheckCounter++;
                        if (deviceCheckCounter >= 120)
                        {
                            deviceCheckCounter = 0;
                            IMMDevice curDev = null;
                            try
                            {
                                if (enumerator.GetDefaultAudioEndpoint(0, 0, out curDev) == 0 && curDev != null)
                                {
                                    string curId;
                                    curDev.GetId(out curId);
                                    if (curId != activeDeviceId)
                                    {
                                        Marshal.ReleaseComObject(curDev);
                                        break; // Reinitialize on new audio device
                                    }
                                    Marshal.ReleaseComObject(curDev);
                                }
                            }
                            catch { }
                        }

                        // Drop to 12 FPS when completely silent to save CPU
                        int effectiveFps = (silentFrames > 40) ? Math.Min(12, _targetFps) : _targetFps;
                        double minFrameMs = (1000.0 / Math.Max(10, effectiveFps)) - 2.0;
                        if (emitWatch.Elapsed.TotalMilliseconds >= minFrameMs)
                        {
                            emitWatch.Restart();

                            // Compute app-isolation gate scale
                            float appGate = 1.0f;
                            if (_appFilterMode != "all")
                            {
                                lock (SessionLock)
                                {
                                    if (!_targetAppFound || _targetAppPeak < 0.0015f)
                                    {
                                        appGate = 0.0f;
                                    }
                                    else if (_otherAppsPeak > 0.002f)
                                    {
                                        float ratio = _targetAppPeak / (_targetAppPeak + _otherAppsPeak);
                                        appGate = Math.Max(0.15f, Math.Min(1.0f, ratio * 1.35f));
                                    }
                                }
                            }

                            // Prepare windowed FFT input & compute RMS
                            double sumSq = 0.0;
                            float peak = 0f;
                            for (int i = 0; i < FftSize; i++)
                            {
                                float s = ring[(ringPos + i) % FftSize] * appGate;
                                sumSq += s * s;
                                float absS = Math.Abs(s);
                                if (absS > peak) peak = absS;
                                real[i] = s * hann[i];
                                imag[i] = 0.0;
                            }
                            float rms = (float)Math.Sqrt(sumSq / FftSize);

                            if (peak < 0.0005f) silentFrames = Math.Min(100, silentFrames + 1);
                            else silentFrames = 0;

                            float bass = 0f, mid = 0f, treble = 0f;
                            float beat = 0f;

                            if (silentFrames > 45)
                            {
                                // Skip FFT completely during sustained silence
                                for (int b = 0; b < BandCount; b++) smoothBands[b] = 0f;
                            }
                            else
                            {
                                Fft(real, imag);

                                int bassN = 0, midN = 0, trebN = 0;
                                for (int b = 0; b < BandCount; b++)
                                {
                                    double maxMag = 0.0;
                                    double avgMag = 0.0;
                                    int cnt = bandEnd[b] - bandStart[b] + 1;
                                    for (int k = bandStart[b]; k <= bandEnd[b]; k++)
                                    {
                                        double mag = Math.Sqrt(real[k] * real[k] + imag[k] * imag[k]) / (FftSize * 0.25);
                                        if (mag > maxMag) maxMag = mag;
                                        avgMag += mag;
                                    }
                                    double val = (maxMag * 0.65 + (avgMag / cnt) * 0.35);

                                    double tilt = 1.0 + (b / (double)BandCount) * 2.2;
                                    double db = 20.0 * Math.Log10(val * tilt + 1e-6);
                                    float norm = (float)Math.Max(0.0, Math.Min(1.0, (db + 54.0) / 50.0));

                                    float prev = smoothBands[b];
                                    float blended = norm > prev ? (prev * 0.25f + norm * 0.75f) : (prev * 0.68f + norm * 0.32f);
                                    smoothBands[b] = blended;

                                    if (b < 10) { bass += blended; bassN++; }
                                    else if (b < 36) { mid += blended; midN++; }
                                    else { treble += blended; trebN++; }
                                }

                                bass = bassN > 0 ? bass / bassN : 0f;
                                mid = midN > 0 ? mid / midN : 0f;
                                treble = trebN > 0 ? treble / trebN : 0f;

                                smoothBass = smoothBass * 0.6f + bass * 0.4f;
                                avgBassEnergy = avgBassEnergy * 0.96f + bass * 0.04f;
                                beat = (bass > avgBassEnergy * 1.28f && bass > 0.22f) ? Math.Min(1f, (bass - avgBassEnergy) * 2.5f) : 0f;
                            }

                            // Fast zero-reflection JSON emission
                            sb.Length = 0;
                            sb.Append("{\"type\":\"audio\",\"b\":[");
                            for (int b = 0; b < BandCount; b++)
                            {
                                if (b > 0) sb.Append(',');
                                sb.Append((int)Math.Round(smoothBands[b] * 1000f));
                            }
                            sb.Append("],\"bass\":");
                            sb.Append(bass.ToString("0.###", System.Globalization.CultureInfo.InvariantCulture));
                            sb.Append(",\"mid\":");
                            sb.Append(mid.ToString("0.###", System.Globalization.CultureInfo.InvariantCulture));
                            sb.Append(",\"treble\":");
                            sb.Append(treble.ToString("0.###", System.Globalization.CultureInfo.InvariantCulture));
                            sb.Append(",\"rms\":");
                            sb.Append(rms.ToString("0.####", System.Globalization.CultureInfo.InvariantCulture));
                            sb.Append(",\"peak\":");
                            sb.Append(peak.ToString("0.####", System.Globalization.CultureInfo.InvariantCulture));
                            sb.Append(",\"beat\":");
                            sb.Append(beat.ToString("0.###", System.Globalization.CultureInfo.InvariantCulture));
                            sb.Append('}');

                            lock (OutputLock)
                            {
                                Console.WriteLine(sb.ToString());
                                Console.Out.Flush();
                            }
                        }

                        Thread.Sleep(silentFrames > 40 ? 35 : 8);
                    }
                }
                catch (Exception ex)
                {
                    EmitError("audio", ex.Message);
                    Thread.Sleep(1500);
                }
                finally
                {
                    if (mixFormatPtr != IntPtr.Zero) Marshal.FreeCoTaskMem(mixFormatPtr);
                    if (audioClient != null) { try { audioClient.Stop(); } catch { } Marshal.ReleaseComObject(audioClient); }
                    if (captureClient != null) Marshal.ReleaseComObject(captureClient);
                    if (sessionManager != null) Marshal.ReleaseComObject(sessionManager);
                    if (device != null) Marshal.ReleaseComObject(device);
                    if (enumerator != null) Marshal.ReleaseComObject(enumerator);
                }
            }
        }

        private static void PollAudioSessions(IAudioSessionManager2 sessionManager)
        {
            IAudioSessionEnumerator sessionEnum = null;
            try
            {
                if (sessionManager.GetSessionEnumerator(out sessionEnum) != 0 || sessionEnum == null) return;
                int count;
                if (sessionEnum.GetCount(out count) != 0) return;

                string desired = "";
                if (_appFilterMode == "smtc") desired = _currentSmtcApp ?? "";
                else if (_appFilterMode == "custom") desired = _appFilterTarget ?? "";
                desired = desired.ToLowerInvariant().Replace(".exe", "").Trim();

                float targetPeak = 0f;
                float otherPeak = 0f;
                bool foundTarget = false;
                HashSet<string> appNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

                for (int i = 0; i < count; i++)
                {
                    IAudioSessionControl ctrl = null;
                    try
                    {
                        if (sessionEnum.GetSession(i, out ctrl) != 0 || ctrl == null) continue;
                        IAudioSessionControl2 ctrl2 = ctrl as IAudioSessionControl2;
                        IAudioMeterInformation meter = ctrl as IAudioMeterInformation;
                        if (ctrl2 == null || meter == null) continue;

                        uint pid;
                        ctrl2.GetProcessId(out pid);
                        if (pid == 0) continue;

                        string procName = GetCachedProcessName(pid);
                        if (string.IsNullOrEmpty(procName)) continue;
                        appNames.Add(procName);

                        float peak = 0f;
                        meter.GetPeakValue(out peak);

                        string lowerProc = procName.ToLowerInvariant();
                        bool isMatch = false;
                        if (!string.IsNullOrEmpty(desired))
                        {
                            isMatch = lowerProc.Contains(desired) || desired.Contains(lowerProc);
                        }

                        if (isMatch)
                        {
                            foundTarget = true;
                            if (peak > targetPeak) targetPeak = peak;
                        }
                        else
                        {
                            if (peak > otherPeak) otherPeak = peak;
                        }
                    }
                    catch { }
                    finally
                    {
                        if (ctrl != null) Marshal.ReleaseComObject(ctrl);
                    }
                }

                List<string> sorted = new List<string>(appNames);
                sorted.Sort(StringComparer.OrdinalIgnoreCase);

                lock (SessionLock)
                {
                    _targetAppPeak = targetPeak;
                    _otherAppsPeak = otherPeak;
                    _targetAppFound = foundTarget;
                    _activeAudioApps = sorted;
                }
            }
            catch { }
            finally
            {
                if (sessionEnum != null) Marshal.ReleaseComObject(sessionEnum);
            }
        }

        // Iterative Cooley-Tukey Radix-2 FFT
        private static void Fft(double[] real, double[] imag)
        {
            int n = real.Length;
            int j = 0;
            for (int i = 0; i < n; i++)
            {
                if (i < j)
                {
                    double tr = real[i]; real[i] = real[j]; real[j] = tr;
                    double ti = imag[i]; imag[i] = imag[j]; imag[j] = ti;
                }
                int m = n >> 1;
                while (m >= 1 && j >= m)
                {
                    j -= m;
                    m >>= 1;
                }
                j += m;
            }

            for (int len = 2; len <= n; len <<= 1)
            {
                double ang = -2.0 * Math.PI / len;
                double wlenR = Math.Cos(ang);
                double wlenI = Math.Sin(ang);
                int half = len >> 1;

                for (int i = 0; i < n; i += len)
                {
                    double wR = 1.0, wI = 0.0;
                    for (int k = 0; k < half; k++)
                    {
                        int u = i + k;
                        int v = u + half;
                        double vR = real[v] * wR - imag[v] * wI;
                        double vI = real[v] * wI + imag[v] * wR;
                        real[v] = real[u] - vR;
                        imag[v] = imag[u] - vI;
                        real[u] += vR;
                        imag[u] += vI;

                        double nextWR = wR * wlenR - wI * wlenI;
                        wI = wR * wlenI + wI * wlenR;
                        wR = nextWR;
                    }
                }
            }
        }

        // =========================================================================
        // 3. WINDOWS SMTC (NOW PLAYING, ALBUM ART, TIMELINE, MEDIA CONTROLS)
        // =========================================================================

        private static T AwaitOp<T>(Windows.Foundation.IAsyncOperation<T> op)
        {
            if (op == null) return default(T);
            using (ManualResetEventSlim ev = new ManualResetEventSlim(false))
            {
                op.Completed = delegate(Windows.Foundation.IAsyncOperation<T> info, Windows.Foundation.AsyncStatus st)
                {
                    try { ev.Set(); } catch { }
                };
                if (op.Status == Windows.Foundation.AsyncStatus.Started)
                {
                    ev.Wait(5000);
                }
                if (op.Status == Windows.Foundation.AsyncStatus.Completed)
                {
                    return op.GetResults();
                }
                return default(T);
            }
        }

        private static void SmtcLoop()
        {
            string lastTrackKey = "";
            string lastThumbnailDataUrl = "";
            string lastStateSig = "";

            while (_running)
            {
                try
                {
                    if (_smtcManager == null)
                    {
                        _smtcManager = AwaitOp(GlobalSystemMediaTransportControlsSessionManager.RequestAsync());
                    }

                    var session = _smtcManager != null ? _smtcManager.GetCurrentSession() : null;
                    if (session == null)
                    {
                        _currentSmtcApp = "";
                        if (lastStateSig != "none")
                        {
                            lastStateSig = "none";
                            lastTrackKey = "";
                            lastThumbnailDataUrl = "";
                            Emit(new Dictionary<string, object> {
                                { "type", "media" },
                                { "active", false }
                            });
                        }
                        Thread.Sleep(700);
                        continue;
                    }

                    string appId = session.SourceAppUserModelId ?? "";
                    _currentSmtcApp = NormalizeAppId(appId);

                    var playback = session.GetPlaybackInfo();
                    string status = playback != null ? playback.PlaybackStatus.ToString() : "Closed";
                    bool isPlaying = (status == "Playing");

                    var timeline = session.GetTimelineProperties();
                    double posSec = timeline != null ? timeline.Position.TotalSeconds : 0.0;
                    double endSec = timeline != null ? timeline.EndTime.TotalSeconds : 0.0;
                    long lastUpdatedMs = 0;
                    if (timeline != null && timeline.LastUpdatedTime.Year > 1970)
                    {
                        lastUpdatedMs = timeline.LastUpdatedTime.ToUnixTimeMilliseconds();
                    }
                    else
                    {
                        lastUpdatedMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                    }

                    var props = AwaitOp(session.TryGetMediaPropertiesAsync());
                    string title = props != null ? (props.Title ?? "") : "";
                    string artist = props != null ? (props.Artist ?? "") : "";
                    string album = props != null ? (props.AlbumTitle ?? "") : "";

                    string trackKey = string.Format("{0}|{1}|{2}|{3}", appId, title, artist, album);
                    if (trackKey != lastTrackKey)
                    {
                        lastTrackKey = trackKey;
                        lastThumbnailDataUrl = ReadThumbnailDataUrl(props != null ? props.Thumbnail : null);
                    }

                    // Emit whenever track, status, or timeline updates meaningfully
                    string sig = string.Format("{0}|{1}|{2:F1}|{3:F1}|{4}", trackKey, status, posSec, endSec, lastUpdatedMs);
                    if (sig != lastStateSig)
                    {
                        lastStateSig = sig;
                        Emit(new Dictionary<string, object> {
                            { "type", "media" },
                            { "active", !string.IsNullOrEmpty(title) || !string.IsNullOrEmpty(artist) },
                            { "title", title },
                            { "artist", artist },
                            { "album", album },
                            { "appId", _currentSmtcApp },
                            { "rawAppId", appId },
                            { "status", status },
                            { "isPlaying", isPlaying },
                            { "position", Math.Round(posSec, 3) },
                            { "duration", Math.Round(endSec, 3) },
                            { "lastUpdatedMs", lastUpdatedMs },
                            { "thumbnail", lastThumbnailDataUrl }
                        });
                    }
                }
                catch (Exception ex)
                {
                    _smtcManager = null;
                    EmitError("smtc", ex.Message);
                    Thread.Sleep(1500);
                }

                Thread.Sleep(550);
            }
        }

        private static string NormalizeAppId(string raw)
        {
            if (string.IsNullOrEmpty(raw)) return "";
            string s = raw;
            if (s.Contains("!")) s = s.Substring(0, s.IndexOf('!'));
            if (s.Contains("\\")) s = Path.GetFileNameWithoutExtension(s);
            if (s.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) s = s.Substring(0, s.Length - 4);
            if (s.ToLowerInvariant().Contains("spotify")) return "Spotify";
            if (s.ToLowerInvariant().Contains("chrome")) return "chrome";
            if (s.ToLowerInvariant().Contains("msedge") || s.ToLowerInvariant().Contains("edge")) return "msedge";
            if (s.ToLowerInvariant().Contains("firefox")) return "firefox";
            if (s.ToLowerInvariant().Contains("brave")) return "brave";
            if (s.ToLowerInvariant().Contains("opera")) return "opera";
            if (s.ToLowerInvariant().Contains("vlc")) return "vlc";
            if (s.ToLowerInvariant().Contains("applemusic")) return "AppleMusic";
            return s;
        }

        private static string ReadThumbnailDataUrl(IRandomAccessStreamReference thumbRef)
        {
            if (thumbRef == null) return "";
            try
            {
                using (var stream = AwaitOp(thumbRef.OpenReadAsync()))
                {
                    if (stream == null) return "";
                    ulong size = stream.Size;
                    if (size == 0 || size > 4 * 1024 * 1024) return "";
                    byte[] bytes = new byte[size];
                    using (var reader = new DataReader(stream.GetInputStreamAt(0)))
                    {
                        AwaitOp<uint>(reader.LoadAsync((uint)size));
                        reader.ReadBytes(bytes);
                    }
                    string mime = !string.IsNullOrEmpty(stream.ContentType) ? stream.ContentType : "image/jpeg";
                    return "data:" + mime + ";base64," + Convert.ToBase64String(bytes);
                }
            }
            catch
            {
                return "";
            }
        }

        private static void ExecuteMediaControl(string action)
        {
            try
            {
                if (_smtcManager == null) return;
                var session = _smtcManager.GetCurrentSession();
                if (session == null) return;
                if (action == "toggle") AwaitOp(session.TryTogglePlayPauseAsync());
                else if (action == "next") AwaitOp(session.TrySkipNextAsync());
                else if (action == "prev") AwaitOp(session.TrySkipPreviousAsync());
            }
            catch { }
        }
    }

    // =========================================================================
    // WIN32 & COM INTEROP DECLARATIONS
    // =========================================================================

    internal static class Win32
    {
        public const uint SMTO_NORMAL = 0x0000;
        public const int GWL_EXSTYLE = -20;
        public const long WS_EX_TOOLWINDOW = 0x00000080L;
        public const long WS_EX_NOACTIVATE = 0x08000000L;
        public const int SW_SHOWNOACTIVATE = 4;
        public const uint SWP_NOZORDER = 0x0004;
        public const uint SWP_NOACTIVATE = 0x0010;
        public const uint SWP_FRAMECHANGED = 0x0020;
        public const uint SWP_SHOWWINDOW = 0x0040;
        public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
        public static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);

        public delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential)]
        public struct POINT { public int X; public int Y; }

        [StructLayout(LayoutKind.Sequential)]
        public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

        [DllImport("user32.dll", CharSet = CharSet.Auto)]
        public static extern IntPtr FindWindow(string lpClassName, string lpWindowName);

        [DllImport("user32.dll", CharSet = CharSet.Auto)]
        public static extern IntPtr FindWindowEx(IntPtr parentHandle, IntPtr childAfter, string className, string windowTitle);

        [DllImport("user32.dll", CharSet = CharSet.Auto)]
        public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam, uint fuFlags, uint uTimeout, out IntPtr lpdwResult);

        [DllImport("user32.dll")]
        public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern IntPtr SetParent(IntPtr hWndChild, IntPtr hWndNewParent);

        public const uint GA_PARENT = 1;

        [DllImport("user32.dll")]
        public static extern IntPtr GetParent(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern IntPtr GetAncestor(IntPtr hWnd, uint gaFlags);

        [DllImport("user32.dll")]
        public static extern bool IsWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        public static extern bool ScreenToClient(IntPtr hWnd, ref POINT lpPoint);

        [DllImport("user32.dll")]
        public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

        [DllImport("user32.dll")]
        public static extern bool InvalidateRect(IntPtr hWnd, IntPtr lpRect, bool bErase);

        [DllImport("user32.dll")]
        public static extern bool UpdateWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

        [DllImport("user32.dll")]
        public static extern bool IsZoomed(IntPtr hWnd);

        [DllImport("user32.dll", CharSet = CharSet.Auto)]
        public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

        [DllImport("user32.dll", EntryPoint = "GetWindowLongPtr")]
        public static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int nIndex);

        [DllImport("user32.dll", EntryPoint = "SetWindowLongPtr")]
        public static extern IntPtr SetWindowLongPtr(IntPtr hWnd, int nIndex, IntPtr dwNewLong);

        [DllImport("shell32.dll")]
        public static extern int SHQueryUserNotificationState(out int pquns);

        [DllImport("user32.dll")]
        public static extern bool SetProcessDpiAwarenessContext(IntPtr value);

        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();
    }

    [StructLayout(LayoutKind.Sequential, Pack = 2)]
    internal struct WAVEFORMATEX
    {
        public ushort wFormatTag;
        public ushort nChannels;
        public uint nSamplesPerSec;
        public uint nAvgBytesPerSec;
        public ushort nBlockAlign;
        public ushort wBitsPerSample;
        public ushort cbSize;
    }

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IMMDeviceEnumerator
    {
        [PreserveSig] int EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices);
        [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice endpoint);
        [PreserveSig] int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string id, out IMMDevice device);
        [PreserveSig] int RegisterEndpointNotificationCallback(IntPtr client);
        [PreserveSig] int UnregisterEndpointNotificationCallback(IntPtr client);
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IMMDevice
    {
        [PreserveSig] int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
        [PreserveSig] int OpenPropertyStore(int stgmAccess, out IntPtr ppProperties);
        [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string ppstrId);
        [PreserveSig] int GetState(out int pdwState);
    }

    [ComImport, Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IAudioClient
    {
        [PreserveSig] int Initialize(int ShareMode, int StreamFlags, long hnsBufferDuration, long hnsPeriodicity, IntPtr pFormat, ref Guid AudioSessionGuid);
        [PreserveSig] int GetBufferSize(out uint pNumBufferFrames);
        [PreserveSig] int GetStreamLatency(out long phnsLatency);
        [PreserveSig] int GetCurrentPadding(out uint pNumPaddingFrames);
        [PreserveSig] int IsFormatSupported(int ShareMode, IntPtr pFormat, out IntPtr ppClosestMatch);
        [PreserveSig] int GetMixFormat(out IntPtr ppDeviceFormat);
        [PreserveSig] int GetDevicePeriod(out long phnsDefaultDevicePeriod, out long phnsMinimumDevicePeriod);
        [PreserveSig] int Start();
        [PreserveSig] int Stop();
        [PreserveSig] int Reset();
        [PreserveSig] int SetEventHandle(IntPtr eventHandle);
        [PreserveSig] int GetService(ref Guid riid, [MarshalAs(UnmanagedType.IUnknown)] out object ppv);
    }

    [ComImport, Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IAudioCaptureClient
    {
        [PreserveSig] int GetBuffer(out IntPtr ppData, out uint pNumFramesToRead, out uint pdwFlags, out ulong pu64DevicePosition, out ulong pu64QPCPosition);
        [PreserveSig] int ReleaseBuffer(uint NumFramesRead);
        [PreserveSig] int GetNextPacketSize(out uint pNumFramesInNextPacket);
    }

    [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IAudioSessionManager2
    {
        [PreserveSig] int GetAudioSessionControl(IntPtr AudioSessionGuid, uint StreamFlags, out IntPtr SessionControl);
        [PreserveSig] int GetSimpleAudioVolume(IntPtr AudioSessionGuid, uint StreamFlags, out IntPtr AudioVolume);
        [PreserveSig] int GetSessionEnumerator(out IAudioSessionEnumerator SessionEnum);
    }

    [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IAudioSessionEnumerator
    {
        [PreserveSig] int GetCount(out int SessionCount);
        [PreserveSig] int GetSession(int SessionCount, out IAudioSessionControl Session);
    }

    [ComImport, Guid("F4B1A599-7266-4319-A8CA-E70ACB11E8CD"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IAudioSessionControl
    {
        [PreserveSig] int GetState(out int pRetVal);
        [PreserveSig] int GetDisplayName([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
        [PreserveSig] int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string Value, ref Guid EventContext);
        [PreserveSig] int GetIconPath([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
        [PreserveSig] int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string Value, ref Guid EventContext);
        [PreserveSig] int GetGroupingParam(out Guid pRetVal);
        [PreserveSig] int SetGroupingParam(ref Guid Override, ref Guid EventContext);
        [PreserveSig] int RegisterAudioSessionNotification(IntPtr NewNotifications);
        [PreserveSig] int UnregisterAudioSessionNotification(IntPtr NewNotifications);
    }

    [ComImport, Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IAudioSessionControl2
    {
        // IAudioSessionControl base methods
        [PreserveSig] int GetState(out int pRetVal);
        [PreserveSig] int GetDisplayName([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
        [PreserveSig] int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string Value, ref Guid EventContext);
        [PreserveSig] int GetIconPath([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
        [PreserveSig] int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string Value, ref Guid EventContext);
        [PreserveSig] int GetGroupingParam(out Guid pRetVal);
        [PreserveSig] int SetGroupingParam(ref Guid Override, ref Guid EventContext);
        [PreserveSig] int RegisterAudioSessionNotification(IntPtr NewNotifications);
        [PreserveSig] int UnregisterAudioSessionNotification(IntPtr NewNotifications);
        // IAudioSessionControl2 methods
        [PreserveSig] int GetSessionIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
        [PreserveSig] int GetSessionInstanceIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
        [PreserveSig] int GetProcessId(out uint pRetVal);
        [PreserveSig] int IsSystemSoundsSession();
        [PreserveSig] int SetDuckingPreference(bool optOut);
    }

    [ComImport, Guid("C02216F6-8C67-4B5B-9D00-D008E73E0064"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IAudioMeterInformation
    {
        [PreserveSig] int GetPeakValue(out float pfPeak);
        [PreserveSig] int GetMeteringChannelCount(out uint pnChannelCount);
        [PreserveSig] int GetChannelsPeakValues(uint u32ChannelCount, [Out, MarshalAs(UnmanagedType.LPArray)] float[] afPeakValues);
        [PreserveSig] int QueryHardwareSupport(out uint pdwHardwareSupportMask);
    }
}
