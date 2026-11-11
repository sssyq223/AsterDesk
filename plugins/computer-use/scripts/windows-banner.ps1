# Screen-edge control glow + top caption pill.
#
# Shape: one layered, click-through, never-focused window per monitor. The
# bitmap holds a soft rounded-rect halo that hugs the physical screen edge plus
# one caption pill centred on the primary monitor.
#
# The halo is generated from a signed distance field of a rounded rectangle, not
# from stroked lines: alpha falls off smoothly with distance from the frame, so
# there is no polygon chord and no hard inner rim at any resolution. A low
# frequency noise field modulates the intensity along the edge, which is what
# keeps it from looking like four straight bars of constant brightness meeting
# at square corners.
#
# Cost: the bitmap is rasterised once per monitor into a persistent DIB section.
# A breathing tick only re-issues UpdateLayeredWindow with a different
# SourceConstantAlpha, so no pixels are re-rendered. SetLayeredWindowAttributes
# is deliberately not used: mixing it with UpdateLayeredWindow drops per-pixel
# alpha.
#
# Safety: physical Esc (LLKHF_INJECTED filtered out) writes "esc" to stdout and
# exits; every window asks Windows to exclude itself from capture so our own
# screenshots never contain the overlay.
$ErrorActionPreference = "Stop"
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$OutputEncoding = [Console]::OutputEncoding

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
$bannerReferences = if ($PSVersionTable.PSEdition -eq 'Core') {
  # Use reference assemblies, not a mixture of loaded runtime implementations.
  @((Get-ChildItem (Join-Path $PSHOME 'ref/*.dll')).FullName) +
    @([System.Drawing.Bitmap].Assembly.Location) +
    @((Get-ChildItem (Join-Path $PSHOME 'System.Windows.Forms*.dll')).FullName) +
    @((Get-ChildItem (Join-Path $PSHOME 'System.Private.Windows.*.dll')).FullName)
} else {
  @('System.Windows.Forms', 'System.Drawing')
}

Add-Type -ReferencedAssemblies $bannerReferences @"
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public class OcuLayerForm : Form {
  public OcuLayerForm(int x, int y, int w, int h) {
    FormBorderStyle = FormBorderStyle.None;
    ShowInTaskbar = false;
    TopMost = true;
    StartPosition = FormStartPosition.Manual;
    AutoScaleMode = AutoScaleMode.None;
    Bounds = new Rectangle(x, y, w, h);
    BackColor = Color.Black;
    DoubleBuffered = false;
  }
  protected override bool ShowWithoutActivation { get { return true; } }
  protected override void OnPaintBackground(PaintEventArgs e) { }
  protected override CreateParams CreateParams {
    get {
      CreateParams cp = base.CreateParams;
      cp.ExStyle |= 0x00080000; // WS_EX_LAYERED
      cp.ExStyle |= 0x00000008; // WS_EX_TOPMOST
      cp.ExStyle |= 0x00000080; // WS_EX_TOOLWINDOW
      cp.ExStyle |= 0x08000000; // WS_EX_NOACTIVATE
      cp.ExStyle |= 0x00000020; // WS_EX_TRANSPARENT
      return cp;
    }
  }
}

// A layered window whose pixels live in a persistent DIB section, so animating
// the global alpha costs one UpdateLayeredWindow call and zero re-rasterising.
public class OcuSurface {
  public OcuLayerForm Form;
  IntPtr _screenDc;
  IntPtr _memDc;
  IntPtr _hBmp;
  IntPtr _oldBmp;
  IntPtr _bits;
  int _width;
  int _height;
  bool _ok;

  public bool Create(OcuLayerForm form, Bitmap bitmap) {
    Form = form;
    _width = bitmap.Width;
    _height = bitmap.Height;
    form.Show();
    if (!form.IsHandleCreated) return false;
    _screenDc = OcuBanner.GetDC(IntPtr.Zero);
    _memDc = OcuBanner.CreateCompatibleDC(_screenDc);
    if (_memDc == IntPtr.Zero) return false;

    OcuBanner.BITMAPINFO bi = new OcuBanner.BITMAPINFO();
    bi.bmiHeader.biSize = Marshal.SizeOf(typeof(OcuBanner.BITMAPINFOHEADER));
    bi.bmiHeader.biWidth = _width;
    bi.bmiHeader.biHeight = -_height;
    bi.bmiHeader.biPlanes = 1;
    bi.bmiHeader.biBitCount = 32;
    bi.bmiHeader.biCompression = 0;
    _hBmp = OcuBanner.CreateDIBSection(_memDc, ref bi, 0, out _bits, IntPtr.Zero, 0);
    if (_hBmp == IntPtr.Zero || _bits == IntPtr.Zero) return false;
    WritePixels(bitmap);
    _oldBmp = OcuBanner.SelectObject(_memDc, _hBmp);
    // Keep the overlay out of captures unless explicitly enabled for visual QA.
    bool showInCapture = "1".Equals(Environment.GetEnvironmentVariable("OCU_BANNER_SHOW_IN_CAPTURE"));
    if (!showInCapture) {
      try { OcuBanner.SetWindowDisplayAffinity(form.Handle, OcuBanner.WDA_EXCLUDEFROMCAPTURE); } catch { }
    }
    _ok = true;
    return true;
  }

  void WritePixels(Bitmap bitmap) {
    BitmapData data = bitmap.LockBits(new Rectangle(0, 0, _width, _height),
      ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
    byte[] row = new byte[_width * 4];
    try {
      for (int y = 0; y < _height; y++) {
        IntPtr src = new IntPtr(data.Scan0.ToInt64() + (long)y * data.Stride);
        Marshal.Copy(src, row, 0, _width * 4);
        // UpdateLayeredWindow with AC_SRC_ALPHA wants premultiplied colour.
        for (int x = 0; x < _width; x++) {
          int i = x * 4;
          int a = row[i + 3];
          if (a == 255) continue;
          if (a == 0) {
            row[i] = 0;
            row[i + 1] = 0;
            row[i + 2] = 0;
            continue;
          }
          row[i] = (byte)((row[i] * a + 127) / 255);
          row[i + 1] = (byte)((row[i + 1] * a + 127) / 255);
          row[i + 2] = (byte)((row[i + 2] * a + 127) / 255);
        }
        IntPtr dst = new IntPtr(_bits.ToInt64() + (long)y * _width * 4);
        Marshal.Copy(row, 0, dst, _width * 4);
      }
    } finally {
      bitmap.UnlockBits(data);
    }
  }

  public void UpdatePixels(Bitmap bitmap) {
    if (!_ok || bitmap.Width != _width || bitmap.Height != _height)
      throw new InvalidOperationException("Persistent surface dimensions must not change");
    WritePixels(bitmap);
    Present(255);
  }

  public void Present(int alpha) {
    if (!_ok || Form == null || !Form.IsHandleCreated) return;
    if (alpha < 0) alpha = 0;
    if (alpha > 255) alpha = 255;
    OcuBanner.POINT dst;
    dst.x = Form.Left;
    dst.y = Form.Top;
    OcuBanner.SIZE size;
    size.cx = _width;
    size.cy = _height;
    OcuBanner.POINT src;
    src.x = 0;
    src.y = 0;
    OcuBanner.BLENDFUNCTION blend;
    blend.BlendOp = OcuBanner.AC_SRC_OVER;
    blend.BlendFlags = 0;
    blend.SourceConstantAlpha = (byte)alpha;
    blend.AlphaFormat = OcuBanner.AC_SRC_ALPHA;
    OcuBanner.UpdateLayeredWindow(Form.Handle, _screenDc, ref dst, ref size,
      _memDc, ref src, 0, ref blend, OcuBanner.ULW_ALPHA);
  }

  public void Dispose() {
    if (_memDc != IntPtr.Zero && _oldBmp != IntPtr.Zero) OcuBanner.SelectObject(_memDc, _oldBmp);
    if (_hBmp != IntPtr.Zero) OcuBanner.DeleteObject(_hBmp);
    if (_memDc != IntPtr.Zero) OcuBanner.DeleteDC(_memDc);
    if (_screenDc != IntPtr.Zero) OcuBanner.ReleaseDC(IntPtr.Zero, _screenDc);
    _hBmp = IntPtr.Zero;
    _bits = IntPtr.Zero;
    _memDc = IntPtr.Zero;
    _screenDc = IntPtr.Zero;
    _ok = false;
  }
}

public static class OcuBanner {
  const int WH_KEYBOARD_LL = 13;
  const int WM_KEYDOWN = 0x0100;
  const int WM_SYSKEYDOWN = 0x0104;
  const uint LLKHF_INJECTED = 0x10;
  const uint VK_ESCAPE = 0x1B;
  const uint SWP_NOSIZE = 0x0001;
  const uint SWP_NOMOVE = 0x0002;
  const uint SWP_NOACTIVATE = 0x0010;
  public const int ULW_ALPHA = 2;
  public const int AC_SRC_OVER = 0;
  public const int AC_SRC_ALPHA = 1;
  public const uint WDA_EXCLUDEFROMCAPTURE = 0x00000011;
  const int TICK_MS = 55;
  const double BREATH_PERIOD_MS = 2800.0;
  static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);

  public delegate IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam);
  public delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdc, ref RECT rect, IntPtr data);

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)]
  struct MONITORINFO {
    public int cbSize;
    public RECT rcMonitor;
    public RECT rcWork;
    public uint dwFlags;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct BLENDFUNCTION {
    public byte BlendOp;
    public byte BlendFlags;
    public byte SourceConstantAlpha;
    public byte AlphaFormat;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct BITMAPINFOHEADER {
    public int biSize;
    public int biWidth;
    public int biHeight;
    public short biPlanes;
    public short biBitCount;
    public int biCompression;
    public int biSizeImage;
    public int biXPelsPerMeter;
    public int biYPelsPerMeter;
    public int biClrUsed;
    public int biClrImportant;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct BITMAPINFO {
    public BITMAPINFOHEADER bmiHeader;
    public int bmiColors;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int x; public int y; }
  [StructLayout(LayoutKind.Sequential)]
  public struct SIZE { public int cx; public int cy; }
  [StructLayout(LayoutKind.Sequential)]
  struct KBDLLHOOKSTRUCT {
    public uint vkCode;
    public uint scanCode;
    public uint flags;
    public uint time;
    public UIntPtr dwExtraInfo;
  }

  [DllImport("user32.dll", SetLastError = true)]
  static extern IntPtr SetWindowsHookEx(int idHook, HookProc lpfn, IntPtr hMod, uint dwThreadId);
  [DllImport("user32.dll", SetLastError = true)]
  static extern bool UnhookWindowsHookEx(IntPtr hhk);
  [DllImport("user32.dll")]
  static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
  [DllImport("kernel32.dll", CharSet = CharSet.Auto)]
  static extern IntPtr GetModuleHandle(string name);
  [DllImport("user32.dll")]
  static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorEnumProc proc, IntPtr data);
  [DllImport("user32.dll", CharSet = CharSet.Auto)]
  static extern bool GetMonitorInfo(IntPtr monitor, ref MONITORINFO info);
  [DllImport("user32.dll")]
  public static extern IntPtr GetDC(IntPtr hWnd);
  [DllImport("user32.dll")]
  public static extern int ReleaseDC(IntPtr hWnd, IntPtr hdc);
  [DllImport("gdi32.dll")]
  public static extern IntPtr CreateCompatibleDC(IntPtr hdc);
  [DllImport("gdi32.dll")]
  public static extern bool DeleteDC(IntPtr hdc);
  [DllImport("gdi32.dll")]
  public static extern IntPtr CreateDIBSection(IntPtr hdc, ref BITMAPINFO info, uint usage, out IntPtr bits, IntPtr section, uint offset);
  [DllImport("gdi32.dll")]
  public static extern IntPtr SelectObject(IntPtr hdc, IntPtr obj);
  [DllImport("gdi32.dll")]
  public static extern bool DeleteObject(IntPtr obj);
  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr hdcDst, ref POINT dst, ref SIZE size,
    IntPtr hdcSrc, ref POINT src, int colorKey, ref BLENDFUNCTION blend, int flags);
  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool SetWindowDisplayAffinity(IntPtr hWnd, uint affinity);
  [DllImport("user32.dll", SetLastError = true)]
  static extern bool SetWindowPos(IntPtr hWnd, IntPtr insertAfter, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")]
  static extern bool SetProcessDPIAware();
  [DllImport("shcore.dll")]
  static extern int SetProcessDpiAwareness(int value);
  static IntPtr _hook = IntPtr.Zero;
  static HookProc _proc;
  static readonly List<OcuSurface> _surfaces = new List<OcuSurface>();
  static OcuSurface _pill;
  // The colour the frame paints with before anything overrides it. This has to be the
  // signed-off blue (#2E7CF6), not a lighter cousin: it was #3EAAEA while ParseAccent
  // fell back to #2E7CF6, so the same code produced two visibly different blues
  // depending on whether OCU_BANNER_ACCENT happened to be set. One default, one look.
  static Color _accent = Color.FromArgb(255, 26, 92, 224);
  static string _text = "";
  static RECT _primary;
  static Timer _tick;
  static DateTime _startedUtc;
  static bool _signaled;
  static IntPtr Hook(int nCode, IntPtr wParam, IntPtr lParam) {
    if (nCode >= 0) {
      int msg = wParam.ToInt32();
      if (msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN) {
        KBDLLHOOKSTRUCT data = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
        // Ignore injected keys so our own input never cancels the session.
        if ((data.flags & LLKHF_INJECTED) == 0 && data.vkCode == VK_ESCAPE && !_signaled) {
          _signaled = true;
          // Recorded the instant it happens. The action itself stops one call later,
          // because the runtime has to read this marker -- but the write is now, so a
          // press is never lost to a process that dies before it can say anything.
          WriteMarker("banner-escape", DateTime.UtcNow.Ticks.ToString());
          ShowStopped();
          DoExit();
          return new IntPtr(1);
        }
      }
    }
    return CallNextHookEx(_hook, nCode, wParam, lParam);
  }

  static void DoExit() {
    // Still on stdout, because a process that is watching gets the press sooner than
    // any file poll. But the marker is the durable record: after a plugin reload this
    // stdout belongs to a dead process, and the marker is all that is left.
    try {
      Console.WriteLine("esc");
      Console.Out.Flush();
    } catch {
    }
    Application.Exit();
  }
  // --- file channel -------------------------------------------------------
  // Everything the frame needs to hear from the runtime is a file in one directory.
  // That is what lets the frame outlive the process that raised it: a replacement
  // process writes the same paths and the frame never notices a change of parent.
  static string _dir = "";
  static int _staleMs = 15000;
  static string _lastText = "";
  static DateTime _lastBeatUtc = DateTime.MinValue;

  static void WriteMarker(string name, string body) {
    if (_dir.Length == 0) return;
    try { System.IO.File.WriteAllText(System.IO.Path.Combine(_dir, name), body); } catch { }
  }

  static string ReadText(string name) {
    if (_dir.Length == 0) return "";
    try {
      string p = System.IO.Path.Combine(_dir, name);
      if (!System.IO.File.Exists(p)) return "";
      return System.IO.File.ReadAllText(p).Trim();
    } catch { return ""; }
  }

  static long ReadTicks(string name) {
    string raw = ReadText(name);
    long v;
    if (!long.TryParse(raw, out v)) return 0;
    // The runtime writes Unix milliseconds. Feeding that straight to the DateTime
    // constructor reads it as 100-nanosecond ticks instead, so a millisecond stamp
    // resolved to a date near year 1 and every frame declared itself stale within a
    // quarter of a second of starting. Convert explicitly.
    return new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc).AddMilliseconds(v).Ticks;
  }

  static void ShowStopped() {
    try {
      if (_surfaces.Count > 0) {
        _text = "AsterDesk 已中断控制";
        _accent = Color.FromArgb(255, 96, 84);
        BuildPill();
        _surfaces[0].Form.Refresh();
      }
    } catch { }
  }

  static void StartFileWatcher(Form anchor) {
    System.Threading.Thread thread = new System.Threading.Thread(delegate() {
      _lastText = _text;
      DateTime started = DateTime.UtcNow;
      for (;;) {
        System.Threading.Thread.Sleep(250);
        try {
          // The runtime asked us to leave.
          if (ReadText("banner-stop").Length > 0) {
            try { Application.Exit(); } catch { }
            return;
          }
          // The runtime is gone for good: no hand-over is in progress any more, and a
          // frame that stayed up would be claiming otherwise.
          long beat = ReadTicks("banner-heartbeat");
          if (beat > 0) {
            _lastBeatUtc = new DateTime(beat, DateTimeKind.Utc);
            TimeSpan age = DateTime.UtcNow - _lastBeatUtc;
            if (age.TotalMilliseconds > _staleMs) {
              try { Application.Exit(); } catch { }
              return;
            }
          } else if ((DateTime.UtcNow - started).TotalMilliseconds > _staleMs * 3) {
            // No heartbeat was ever written. Before the file channel existed this
            // frame would have lived until its parent died; now nothing proves a
            // runtime is still there, so it leaves.
            try { Application.Exit(); } catch { }
            return;
          }
          // Caption changed by a replacement process.
          string next = ReadText("banner-text.txt");
          if (next.Length > 0 && next != _lastText) {
            // Layered windows belong to the message-loop thread. Rebuilding on
            // this polling thread can silently fail or leave an unpumped pill.
            try {
              anchor.BeginInvoke((MethodInvoker)delegate {
                if (_signaled || anchor.IsDisposed || next == _text) return;
                _text = next;
                BuildPill();
              });
              _lastText = next;
            } catch { }
          }
        } catch {
        }
      }
    });
    thread.IsBackground = true;
    thread.Start();
  }

  static Color ParseAccent() {
    try {
      string raw = Environment.GetEnvironmentVariable("OCU_BANNER_ACCENT");
      if (!string.IsNullOrEmpty(raw)) {
        string hex = raw.Trim().TrimStart('#');
        if (hex.Length == 6) {
          int r = Convert.ToInt32(hex.Substring(0, 2), 16);
          int g = Convert.ToInt32(hex.Substring(2, 2), 16);
          int b = Convert.ToInt32(hex.Substring(4, 2), 16);
          return Color.FromArgb(255, r, g, b);
        }
      }
    } catch {
    }
    return Color.FromArgb(255, 26, 92, 224);
  }

  static List<RECT> Screens() {
    List<RECT> list = new List<RECT>();
    MonitorEnumProc proc = delegate(IntPtr monitor, IntPtr hdc, ref RECT rect, IntPtr data) {
      MONITORINFO info = new MONITORINFO();
      info.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
      if (GetMonitorInfo(monitor, ref info)) list.Add(info.rcMonitor);
      else list.Add(rect);
      return true;
    };
    EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, proc, IntPtr.Zero);
    if (list.Count == 0) {
      RECT fallback = new RECT();
      fallback.Left = 0;
      fallback.Top = 0;
      fallback.Right = Screen.PrimaryScreen.Bounds.Width;
      fallback.Bottom = Screen.PrimaryScreen.Bounds.Height;
      list.Add(fallback);
    }
    return list;
  }

  static float SmoothStep(float t) {
    if (t <= 0f) return 0f;
    if (t >= 1f) return 1f;
    return t * t * (3f - 2f * t);
  }

  // Bilinear lookup into a tiny precomputed noise grid. Sampling a grid instead
  // of evaluating sines per pixel keeps a 4K halo under ~40ms while still
  // giving a smooth, irregular intensity along the whole perimeter.
  static int _noiseSize = 24;
  static float[] _noise = null;

  static void BuildNoise() {
    if (_noise != null) return;
    int n = _noiseSize;
    _noise = new float[n * n];
    for (int y = 0; y < n; y++) {
      for (int x = 0; x < n; x++) {
        double u = (double)x / (n - 1);
        double v = (double)y / (n - 1);
        double a = Math.Sin(u * Math.PI * 2.0 * 1.0 + 1.10) * 0.50
                 + Math.Sin(v * Math.PI * 2.0 * 2.0 + 2.70) * 0.30
                 + Math.Sin((u + v) * Math.PI * 2.0 * 3.0 + 0.35) * 0.20;
        _noise[y * n + x] = (float)((a + 1.0) / 2.0);
      }
    }
  }

  static float NoiseAt(float u, float v) {
    int n = _noiseSize;
    float fx = u * (n - 1);
    float fy = v * (n - 1);
    if (fx < 0f) fx = 0f;
    if (fy < 0f) fy = 0f;
    if (fx > n - 1.001f) fx = n - 1.001f;
    if (fy > n - 1.001f) fy = n - 1.001f;
    int x0 = (int)fx;
    int y0 = (int)fy;
    float tx = fx - x0;
    float ty = fy - y0;
    float a = _noise[y0 * n + x0];
    float b = _noise[y0 * n + x0 + 1];
    float c = _noise[(y0 + 1) * n + x0];
    float d = _noise[(y0 + 1) * n + x0 + 1];
    float top = a + (b - a) * tx;
    float bottom = c + (d - c) * tx;
    return top + (bottom - top) * ty;
  }

  // Signed distance to a rounded rectangle centred in the bitmap; negative
  // inside. This is what removes the polygon-chord look of stroked paths.
  static float FrameDistance(float px, float py, float cx, float cy, float halfW, float halfH, float radius) {
    float dx = Math.Abs(px - cx) - (halfW - radius);
    float dy = Math.Abs(py - cy) - (halfH - radius);
    float ax = dx > 0f ? dx : 0f;
    float ay = dy > 0f ? dy : 0f;
    float outside = (float)Math.Sqrt(ax * ax + ay * ay);
    float inside = (dx > dy ? dx : dy);
    if (inside > 0f) inside = 0f;
    return outside + inside - radius;
  }

  // Separable edge falloff: horizontal and vertical bands are computed
  // independently and combined with max(), so the four sides meet in the
  // corners without the diagonal seam that a nearest-edge distance field
  // leaves behind. A single rounded-rect SDF would produce a hard 45° crease
  // exactly at each corner.
  // Edge falloff for the frame glow.
  //
  // NOTE ON THE SIGN: "distance" is the gap from the physical screen edge and
  // grows as you move toward the middle of the display. Earlier revisions only
  // treated distance < 0 as the lit side, so everything past ~7px fell into a
  // tiny outward branch and the glow collapsed into a hairline. Both signs now
  // use the same falloff, which is what keeps the band wide.
  static float BandAlpha(float distance, float span) {
    float depth = distance < 0f ? -distance : distance;
    // Two exponentials: a tight core right at the bezel plus a long tail that
    // still carries visible blue tens of pixels in. The tail is what reads as
    // "wide" on screen; a single steep curve reads as a thin line.
    float core = (float)Math.Exp(-depth / (span * 0.075f));
    float tail = (float)Math.Exp(-depth / (span * 0.26f));
    return 0.84f * core + 0.16f * tail;
  }

  static float HairAlpha(float distance, float sigma) {
    float g = distance / sigma;
    return (float)Math.Exp(-g * g);
  }

  // Renders the full-screen glow once. Horizontal and vertical bands are
  // evaluated independently and screened together with 1-(1-a)(1-b): each side
  // keeps its own falloff, the corners fill in, and there is no 45 degree
  // bisector crease the way a rounded-rect distance field produces.
  static Bitmap RenderHalo(int w, int h, Color accent) {
    Bitmap bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb);
    float minSide = Math.Min(w, h);
    float span = minSide * 0.15f;
    if (span < 120f) span = 120f;
    if (span > 300f) span = 300f;
    float hairSigma = Math.Max(1.6f, minSide * 0.0018f) * 2.6f;
    float inset = 1f;
    bool debug = Environment.GetEnvironmentVariable("OCU_BANNER_DEBUG") == "1";

    BitmapData data = bmp.LockBits(new Rectangle(0, 0, w, h),
      ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
    byte[] row = new byte[w * 4];
    try {
      for (int y = 0; y < h; y++) {
        float fy = y + 0.5f;
        float dy = Math.Min(fy - inset, (h - inset) - fy);
        float bandY = BandAlpha(dy, span);
        float hairY = HairAlpha(dy, hairSigma);
        if (debug && (y % 10) == 0 && y <= 60) {
          Console.WriteLine("row " + y + " dy=" + dy + " span=" + span + " bandY=" + bandY);
        }
        int i = 0;
        for (int x = 0; x < w; x++) {
          float fx = x + 0.5f;
          float dx = Math.Min(fx - inset, (w - inset) - fx);
          float bandX = BandAlpha(dx, span);
          float alpha = 1f - (1f - bandY) * (1f - bandX);
          float hair = Math.Max(hairY, HairAlpha(dx, hairSigma));
          alpha += 0.45f * hair;
          if (alpha <= 0f) {
            row[i] = 0;
            row[i + 1] = 0;
            row[i + 2] = 0;
            row[i + 3] = 0;
          } else {
            if (alpha > 1f) alpha = 1f;
            // Match the denser layered preview with one surface, not duplicate windows.
            alpha = 1f - (1f - alpha) * (1f - alpha);
            row[i] = accent.B;
            row[i + 1] = accent.G;
            row[i + 2] = accent.R;
            row[i + 3] = (byte)(alpha * 255f);
          }
          i += 4;
        }
        IntPtr dst = new IntPtr(data.Scan0.ToInt64() + (long)y * data.Stride);
        Marshal.Copy(row, 0, dst, w * 4);
      }
    } finally {
      bmp.UnlockBits(data);
    }
    return bmp;
  }
  // Which face the caption is drawn in, and at what weight.
  //
  // Keep the compact caption legible with a native bold face where available.
  //
  // Each candidate carries its own weight, because a family that ships one weight must
  // not be thickened into a face it does not have. IsStyleAvailable keeps a missing
  // weight from falling back to GDI synthesised bold.
  static FontFamily PickFamily(bool chinese, out FontStyle weight) {
    string[] familyNames;
    FontStyle[] weights;
    if (chinese) {
      familyNames = new string[] {
        "HarmonyOS Sans SC",
        "MiSans",
        "Source Han Sans SC",
        "Noto Sans SC",
        "Microsoft YaHei UI",
        "Microsoft YaHei",
        "Segoe UI"
      };
      weights = new FontStyle[] {
        FontStyle.Bold, FontStyle.Bold, FontStyle.Bold, FontStyle.Bold,
        FontStyle.Bold, FontStyle.Bold, FontStyle.Bold
      };
    } else {
      familyNames = new string[] {
        "Segoe UI Variable Display",
        "Segoe UI Semibold",
        "Segoe UI"
      };
      weights = new FontStyle[] {
        FontStyle.Regular, FontStyle.Regular, FontStyle.Regular
      };
    }
    for (int i = 0; i < familyNames.Length; i++) {
      try {
        FontFamily candidate = new FontFamily(familyNames[i]);
        FontStyle wanted = weights[i];
        if (!candidate.IsStyleAvailable(wanted)) wanted = FontStyle.Regular;
        if (!candidate.IsStyleAvailable(wanted)) {
          candidate.Dispose();
          continue;
        }
        weight = wanted;
        return candidate;
      } catch {
      }
    }
    weight = FontStyle.Regular;
    return FontFamily.GenericSansSerif;
  }

  static bool NeedsChinese(string text) {
    for (int i = 0; i < text.Length; i++) {
      if (text[i] >= 0x2E80) return true;
    }
    return false;
  }
  // Tuning hooks for comparing a caption size on screen without editing this file.
  static int EnvInt(string name, int fallback) {
    int value;
    if (int.TryParse(Environment.GetEnvironmentVariable(name), out value) && value >= 0) return value;
    return fallback;
  }

  static float EnvFloat(string name, float fallback) {
    float value;
    if (float.TryParse(Environment.GetEnvironmentVariable(name), out value) && value > 0f) return value;
    return fallback;
  }

  // The shadow colour. Not black: over a light page a neutral-black shadow is what reads as
  // dirt. A shadow that leans the same way as the accent reads as depth instead.
  static readonly Color PillShadowTint = Color.FromArgb(255, 9, 14, 26);

  static GraphicsPath RoundedBody(float x, float y, float w, float h, float radius) {
    GraphicsPath path = new GraphicsPath();
    path.AddArc(x, y, radius * 2f, radius * 2f, 180f, 90f);
    path.AddArc(x + w - radius * 2f, y, radius * 2f, radius * 2f, 270f, 90f);
    path.AddArc(x + w - radius * 2f, y + h - radius * 2f, radius * 2f, radius * 2f, 0f, 90f);
    path.AddArc(x, y + h - radius * 2f, radius * 2f, radius * 2f, 90f, 90f);
    path.CloseFigure();
    return path;
  }

  // One shadow component: the body shape filled flat, dropped, then blurred downward only.
  //
  // The vertical mask is the point. A blur spreads in four directions, so a 4px drop still
  // leaves about half of that above the pill -- and grey above the top edge is precisely what
  // reads as grime on a light page: the caption looks dusty rather than lifted. A real light
  // source cannot cast a shadow upward, so the layer is cut at the spot where the body would
  // sit and everything over it fades to nothing.
  static void DrawPillShadow(Graphics g, int bmpW, int bmpH, float w, float h, float radius,
    float margin, float drop, int blurRadius, int alpha) {
    using (Bitmap layer = new Bitmap(bmpW, bmpH, PixelFormat.Format32bppArgb)) {
      using (Graphics lg = Graphics.FromImage(layer)) {
        lg.Clear(Color.Transparent);
        lg.SmoothingMode = SmoothingMode.AntiAlias;
        using (GraphicsPath shape = RoundedBody(margin, margin + drop, w, h, radius)) {
          using (SolidBrush brush = new SolidBrush(Color.FromArgb(alpha, PillShadowTint))) {
            lg.FillPath(brush, shape);
          }
        }
      }
      BlurAlpha(layer, blurRadius, 3);
      // Cut where the body's top edge actually is: the shape was dropped before it was
      // blurred, so the mask has to follow the drop.
      MaskAbove(layer, margin + drop);
      // The layer is built off-screen, so it has to be composited back by hand. Leaving this
      // out is silent: the shape exists, the blur runs, the mask is correct, and the caption
      // still renders with no shadow at all.
      g.DrawImageUnscaled(layer, 0, 0);
    }
  }

  // Fade the shadow layer out above the body's top edge. Three rows of ramp rather than a
  // hard cut, because a step in the alpha is itself visible as a line on a flat background.
  static void MaskAbove(Bitmap bmp, float stopY) {
    int bw = bmp.Width;
    int bh = bmp.Height;
    int ramp = 3;
    int from = (int)Math.Floor(stopY) - ramp;
    BitmapData data = bmp.LockBits(new Rectangle(0, 0, bw, bh), ImageLockMode.ReadWrite, PixelFormat.Format32bppArgb);
    try {
      byte[] buffer = new byte[data.Stride * bh];
      Marshal.Copy(data.Scan0, buffer, 0, buffer.Length);
      for (int y = 0; y < bh; y++) {
        int weight = 255;
        if (y < from) weight = 0;
        else if (y < from + ramp) weight = (y - from) * 255 / ramp;
        if (weight == 255) continue;
        for (int x = 0; x < bw; x++) {
          int at = y * data.Stride + x * 4 + 3;
          buffer[at] = (byte)(buffer[at] * weight / 255);
        }
      }
      Marshal.Copy(buffer, 0, data.Scan0, buffer.Length);
    } finally {
      bmp.UnlockBits(data);
    }
  }

  // Separable box blur over the alpha channel only: the fill is one flat colour, so the RGB
  // is already right wherever the alpha lands. Three passes approximate a Gaussian closely
  // enough that no edge is visible. Out-of-range samples count as zero rather than being
  // clamped, so the tail decays to nothing inside the bitmap instead of being cut off by
  // its edge -- the hard line under the caption was exactly that clip.
  static void BlurAlpha(Bitmap bmp, int blurRadius, int passes) {
    if (blurRadius <= 0 || passes <= 0) return;
    int bw = bmp.Width;
    int bh = bmp.Height;
    BitmapData data = bmp.LockBits(new Rectangle(0, 0, bw, bh), ImageLockMode.ReadWrite, PixelFormat.Format32bppArgb);
    try {
      int stride = data.Stride;
      byte[] buffer = new byte[stride * bh];
      Marshal.Copy(data.Scan0, buffer, 0, buffer.Length);
      byte[] alpha = new byte[bw * bh];
      for (int y = 0; y < bh; y++) {
        for (int x = 0; x < bw; x++) alpha[y * bw + x] = buffer[y * stride + x * 4 + 3];
      }
      byte[] scratch = new byte[bw * bh];
      int span = blurRadius * 2 + 1;
      for (int pass = 0; pass < passes; pass++) {
        for (int y = 0; y < bh; y++) {
          int rowBase = y * bw;
          int sum = 0;
          for (int i = -blurRadius; i <= blurRadius; i++) {
            if (i >= 0 && i < bw) sum += alpha[rowBase + i];
          }
          for (int x = 0; x < bw; x++) {
            scratch[rowBase + x] = (byte)(sum / span);
            int add = x + blurRadius + 1;
            int sub = x - blurRadius;
            if (add < bw) sum += alpha[rowBase + add];
            if (sub >= 0) sum -= alpha[rowBase + sub];
          }
        }
        for (int x = 0; x < bw; x++) {
          int sum = 0;
          for (int i = -blurRadius; i <= blurRadius; i++) {
            if (i >= 0 && i < bh) sum += scratch[i * bw + x];
          }
          for (int y = 0; y < bh; y++) {
            alpha[y * bw + x] = (byte)(sum / span);
            int add = y + blurRadius + 1;
            int sub = y - blurRadius;
            if (add < bh) sum += scratch[add * bw + x];
            if (sub >= 0) sum -= scratch[sub * bw + x];
          }
        }
      }
      for (int y = 0; y < bh; y++) {
        for (int x = 0; x < bw; x++) buffer[y * stride + x * 4 + 3] = alpha[y * bw + x];
      }
      Marshal.Copy(buffer, 0, data.Scan0, buffer.Length);
    } finally {
      bmp.UnlockBits(data);
    }
  }

  static Bitmap RenderPill(string text, Color accent) {
    bool chinese = true;
    FontStyle weight;
    FontFamily family = PickFamily(chinese, out weight);
    // Interruption hint at 1.5 times the compact style's linear dimensions.
    float em = EnvFloat("OCU_BANNER_PILL_EM", chinese ? 30f : 27f);
    const string hint = "· Esc 中断";
    const string baseline = "AsterDesk 正在控制你的电脑";
    // Reserve a stable status slot and a separately anchored interruption hint.
    // Long activity text is ellipsized, never allowed to resize the live window.
    string status = text ?? baseline;
    int hintStart = status.LastIndexOf("·", StringComparison.Ordinal);
    if (hintStart >= 0 && status.Substring(hintStart).Contains("Esc")) status = status.Substring(0, hintStart).TrimEnd();
    if (status == "Esc 中断" || status.Length == 0) status = baseline;
    GraphicsPath glyphs = new GraphicsPath(FillMode.Winding);
    glyphs.AddString(baseline, family, (int)weight, em, PointF.Empty, StringFormat.GenericTypographic);
    RectangleF baselineBounds = glyphs.GetBounds();
    float statusWidth = (float)Math.Ceiling(baselineBounds.Width);
    GraphicsPath hintGlyphs = new GraphicsPath(FillMode.Winding);
    hintGlyphs.AddString(hint, family, (int)weight, em, PointF.Empty, StringFormat.GenericTypographic);
    RectangleF hintBounds = hintGlyphs.GetBounds();
    string clipped = status;
    for (;;) {
      glyphs.Reset();
      // Reset restores Alternate filling; overlapping CJK stroke contours then
      // punch holes in each other. Restore winding before adding glyph outlines.
      glyphs.FillMode = FillMode.Winding;
      glyphs.AddString(clipped == status ? status : clipped + "…", family, (int)weight, em, PointF.Empty, StringFormat.GenericTypographic);
      if (glyphs.GetBounds().Width <= statusWidth || clipped.Length == 0) break;
      clipped = clipped.Substring(0, clipped.Length - 1);
      if (clipped.Length > 0 && char.IsHighSurrogate(clipped[clipped.Length - 1])) clipped = clipped.Substring(0, clipped.Length - 1);
    }
    RectangleF bounds = glyphs.GetBounds();
    int padX = EnvInt("OCU_BANNER_PILL_PADX", 21);
    int padY = EnvInt("OCU_BANNER_PILL_PADY", 15);
    int w = Math.Max(EnvInt("OCU_BANNER_PILL_MINW", 135), (int)Math.Ceiling(statusWidth + em * 0.5f + hintBounds.Width) + padX * 2);
    int h = Math.Max(EnvInt("OCU_BANNER_PILL_MINH", 63), (int)Math.Ceiling(Math.Max(baselineBounds.Height, hintBounds.Height)) + padY * 2);
    float radius = h / 2f;
    // Room for the drop shadow. The shadow is its own layer under the body, not a wider
    // outline: that separation is what gives the pill thickness. An earlier version shrank
    // this to 2 to kill a grey halo, which also removed every trace of the shadow and left
    // the caption reading as a flat card. The halo was the shadow drawn too tight, not the
    // shadow being wrong -- and PillShadowMargin is now sized so the blurred tail reaches
    // zero inside the bitmap instead of stopping at its edge.
    float margin = PillShadowMargin;

    Bitmap bmp = new Bitmap(w + (int)margin * 2, h + (int)margin * 2, PixelFormat.Format32bppArgb);
    using (Graphics g = Graphics.FromImage(bmp)) {
      g.Clear(Color.Transparent);
      g.SmoothingMode = SmoothingMode.AntiAlias;
      g.PixelOffsetMode = PixelOffsetMode.HighQuality;
      g.CompositingQuality = CompositingQuality.HighQuality;
      g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;

      GraphicsPath shell = new GraphicsPath();
      shell.AddArc(margin, margin, radius * 2f, radius * 2f, 180f, 90f);
      shell.AddArc(margin + w - radius * 2f, margin, radius * 2f, radius * 2f, 270f, 90f);
      shell.AddArc(margin + w - radius * 2f, margin + h - radius * 2f, radius * 2f, radius * 2f, 0f, 90f);
      shell.AddArc(margin, margin + h - radius * 2f, radius * 2f, radius * 2f, 90f, 90f);
      shell.CloseFigure();

      RectangleF shellBounds = shell.GetBounds();

      // Two blurred masks, wide then tight, instead of a stack of coats.
      //
      // Coats were the first attempt because GDI+ has no blur brush. They band: every coat
      // is a discrete alpha step, and fourteen of them over a smooth background read as a
      // grey smear rather than a shadow. They also grow in every direction, so a 3px drop
      // left as much grey above the pill as below it -- a shadow along the top edge is
      // exactly what "dirty" looks like, and rings cannot be offset without smearing both
      // sides at once.
      //
      // One radius cannot be both shadows either: a tight contact shadow says the object
      // rests on the surface, a wide ambient one says it is above it. The wide one goes down
      // first so the tight one sits inside it, and both are deliberately weak -- the caption
      // has to stay the darkest thing on screen or the white text loses its contrast.
      DrawPillShadow(g, bmp.Width, bmp.Height, w, h, radius, margin, 4f, 3, 72);
      DrawPillShadow(g, bmp.Width, bmp.Height, w, h, radius, margin, 1f, 1, 58);

      // Background and edge go on top of the shadow. Wide margin on purpose: the pill
      // needs room for the shadow to fade into, and clipping it at the bitmap edge is
      // what made the old 2px margin read as a hard grey outline.
      using (LinearGradientBrush fill = new LinearGradientBrush(
        shellBounds,
        Color.FromArgb(252, 13, 20, 30),
        Color.FromArgb(252, 8, 12, 19),
        90f)) {
        g.FillPath(fill, shell);
      }
      using (Pen edge = new Pen(Color.FromArgb(150, accent), 1.4f)) {
        g.DrawPath(edge, shell);
      }
      shell.Dispose();

      float tx = margin + padX - bounds.X;
      float ty = margin + (h - bounds.Height) / 2f - bounds.Y;

      // One pass of pure white. The old ghost copy underneath rendered as a
      // doubled, slightly blurred glyph, which is what made the caption hard to
      // read against the pill.
      Matrix body = new Matrix();
      body.Translate(tx, ty);
      glyphs.Transform(body);
      using (Matrix hintPosition = new Matrix()) {
        hintPosition.Translate(margin + w - padX - hintBounds.Width - hintBounds.X,
          margin + (h - hintBounds.Height) / 2f - hintBounds.Y);
        hintGlyphs.Transform(hintPosition);
      }
      using (SolidBrush textBrush = new SolidBrush(Color.FromArgb(255, 255, 255, 255))) {
        g.FillPath(textBrush, glyphs);
        g.FillPath(textBrush, hintGlyphs);
      }
      body.Dispose();
    }
    glyphs.Dispose();
    hintGlyphs.Dispose();
    // Exact caption size on stdout when asked: pixel-classifying a preview to find the
    // pill is guesswork, and the two numbers that get compared are the width and height.
    if (Environment.GetEnvironmentVariable("OCU_BANNER_DEBUG_PILL") == "1") {
      Console.WriteLine("pill " + bmp.Width + "x" + bmp.Height + " em=" + em + " pad=" + padX + "x" + padY);
      Console.Out.Flush();
    }
    return bmp;
  }

  static void DumpPreview(string path, string text, Color accent, List<RECT> screens) {
    RECT primary = screens[0];
    int fullW = primary.Right - primary.Left;
    int fullH = primary.Bottom - primary.Top;
    // 1:1 wherever the display fits inside this bound. The canvas used to be scaled down
    // while the pill was drawn unscaled, so the preview misreported the caption size and
    // the gap between caption and band -- the two things it exists to judge.
    int scaleMaxW = 2600;
    double scale = fullW > scaleMaxW ? (double)scaleMaxW / fullW : 1.0;
    int w = (int)Math.Round(fullW * scale);
    int h = (int)Math.Round(fullH * scale);
    // OCU_BANNER_DUMP_BG=light renders the light-wallpaper worst case.
    bool light = "light".Equals(Environment.GetEnvironmentVariable("OCU_BANNER_DUMP_BG"),
      StringComparison.OrdinalIgnoreCase);
    using (Bitmap canvas = new Bitmap(w, h, PixelFormat.Format32bppArgb)) {
      using (Graphics g = Graphics.FromImage(canvas)) {
        g.Clear(Color.FromArgb(255, 26, 27, 31));
        using (LinearGradientBrush backdrop = new LinearGradientBrush(
          new Rectangle(0, 0, w, h),
          light ? Color.FromArgb(255, 244, 246, 249) : Color.FromArgb(255, 34, 37, 46),
          light ? Color.FromArgb(255, 216, 222, 232) : Color.FromArgb(255, 22, 23, 27),
          45f)) {
          g.FillRectangle(backdrop, 0, 0, w, h);
        }
        using (Bitmap halo = RenderHalo(w, h, accent)) {
          g.DrawImageUnscaled(halo, 0, 0);
        }
        Bitmap pill = RenderPill(text, accent);
        g.DrawImageUnscaled(pill, (w - pill.Width) / 2, PillBodyTop(pill.Height));
        pill.Dispose();
      }
      canvas.Save(path, ImageFormat.Png);
    }
  }

  public static void Run(string text) {
    try { SetProcessDpiAwareness(2); } catch {
      try { SetProcessDPIAware(); } catch { }
    }
    Application.EnableVisualStyles();
    Application.SetCompatibleTextRenderingDefault(false);

    if (string.IsNullOrEmpty(text)) {
      text = "AsterDesk 正在控制你的电脑 · Esc 中断";
    }
    _accent = ParseAccent();
    _text = text;
    // The directory, not the parent. Read before anything can paint, so the frame is
    // anchored to a place a replacement process will also find.
    string dir = Environment.GetEnvironmentVariable("OCU_BANNER_DIR");
    if (!string.IsNullOrEmpty(dir)) _dir = dir;
    string stale = Environment.GetEnvironmentVariable("OCU_BANNER_STALE_MS");
    int parsedStale;
    if (!string.IsNullOrEmpty(stale) && int.TryParse(stale, out parsedStale) && parsedStale > 0) {
      _staleMs = parsedStale;
    }
    List<RECT> screens = Screens();
    _primary = screens[0];

    string dump = Environment.GetEnvironmentVariable("OCU_BANNER_DUMP");
    if (!string.IsNullOrEmpty(dump)) {
      try {
        DumpPreview(dump, text, _accent, screens);
      } catch (Exception error) {
        Console.WriteLine("dump-error " + error.ToString());
        return;
      }
      Console.WriteLine("dumped");
      Console.Out.Flush();
      return;
    }

    for (int i = 0; i < screens.Count; i++) {
      RECT screen = screens[i];
      int sw = screen.Right - screen.Left;
      int sh = screen.Bottom - screen.Top;
      if (sw < 8 || sh < 8) continue;
      Bitmap halo = RenderHalo(sw, sh, _accent);
      OcuSurface surface = new OcuSurface();
      if (!surface.Create(new OcuLayerForm(screen.Left, screen.Top, sw, sh), halo)) {
        surface.Dispose();
        halo.Dispose();
        continue;
      }
      // The DIB owns the pixels now; the managed copy is no longer needed.
      halo.Dispose();
      surface.Present(0);
      _surfaces.Add(surface);
    }

    BuildPill();
    if (_surfaces.Count == 0) return;

    _startedUtc = DateTime.UtcNow;
    _tick = new Timer();
    _tick.Interval = TICK_MS;
    _tick.Tick += OnTick;

    Application.ApplicationExit += delegate(object sender, EventArgs e) {
      if (_hook != IntPtr.Zero) {
        UnhookWindowsHookEx(_hook);
        _hook = IntPtr.Zero;
      }
      DropPill();
      for (int i = 0; i < _surfaces.Count; i++) _surfaces[i].Dispose();
      _surfaces.Clear();
    };

    _proc = Hook;
    _hook = SetWindowsHookEx(WH_KEYBOARD_LL, _proc, GetModuleHandle(null), 0);
    _tick.Start();
    _tick.Start();
    StartStdinWatcher(_surfaces[0].Form);
    StartFileWatcher(_surfaces[0].Form);
    Application.Run(_surfaces[0].Form);
  }

  // How far the caption sits below the top of the primary screen: one pill height.
  //
  // It used to be a flat 4px, which put the pill on the brightest part of the edge
  // glow -- and two topmost layered windows cannot overlap without one covering the
  // other, so the caption fought the frame and the blue ate the pill on one breath.
  // The tick now raises the caption last, which fixes the stacking; the number below is
  // about composition, not about winning that race.
  //
  // One pill height of clear space is what makes the caption read as floating over the
  // top edge instead of being pasted onto it, and expressing the gap against the pill
  // rather than as a fixed pixel count keeps that composition when the caption grows a
  // character or the face changes size.
  static int PillTopInset(int pillHeight) {
    int inset = pillHeight;
    if (inset < 6) inset = 6;
    // Tuning hook for previewing a different gap without editing this file.
    int forced;
    if (int.TryParse(Environment.GetEnvironmentVariable("OCU_BANNER_PILL_INSET"), out forced) && forced >= 0) {
      inset = forced;
    }
    return inset;
  }

  // Shadow bleed around the pill body, in pixels. The bitmap is (body + margin * 2) tall,
  // and the caption's top gap is measured against the body, so the two numbers have to
  // agree -- otherwise changing the shadow silently moves the pill.
  //
  // The bleed the shadow needs on every side: a 4px drop plus three sigma of the widest
  // blur (sigma ~3.5 for a 3px box radius over three passes). At 10 the tail was clipped
  // by the bitmap edge, which showed up as a hard line under the caption on light
  // backgrounds. Declared after PillTopInset only so the gap logic reads first.
  const int PillShadowMargin = 14;

  // The bitmap carries PillShadowMargin of transparent bleed on every side, so the body's
  // top edge sits that far below the bitmap's top. Both the live window and the preview
  // have to subtract it -- otherwise adding shadow room silently drags the caption down,
  // which is exactly what happened when the margin went from 2 to 10.
  static int PillBodyTop(int bitmapHeight) {
    return PillTopInset(bitmapHeight - PillShadowMargin * 2) - PillShadowMargin;
  }

  static void BuildPill() {
    Bitmap pillBitmap = RenderPill(_text, _accent);
    if (_pill != null) {
      try { _pill.UpdatePixels(pillBitmap); }
      finally { pillBitmap.Dispose(); }
      return;
    }
    int px = _primary.Left + Math.Max(0, ((_primary.Right - _primary.Left) - pillBitmap.Width) / 2);
    // One pill height below the top edge. The edge halo reaches roughly a fifth of the
    // short side inward (clamped to 120-300px), so the caption still lands on the glow's
    // long tail rather than on its bright core; raising the pill last in the tick is what
    // keeps it readable there. The gap comes from the pill itself so a longer caption or
    // a bigger face does not creep back up onto the edge.
    int py = _primary.Top + PillBodyTop(pillBitmap.Height);
    OcuSurface pill = new OcuSurface();
    if (pill.Create(new OcuLayerForm(px, py, pillBitmap.Width, pillBitmap.Height), pillBitmap)) {
      pill.Present(255);
      _pill = pill;
    } else {
      pill.Dispose();
    }
    pillBitmap.Dispose();
  }

  static void DropPill() {
    if (_pill == null) return;
    try {
      if (_pill.Form != null) {
        _pill.Form.Hide();
        _pill.Form.Close();
        _pill.Form.Dispose();
      }
    } catch {
    }
    _pill.Dispose();
    _pill = null;
  }

  // stdin carries live status lines from the Node side:
  //   text=<caption>   swap the caption without restarting the overlay
  //   quit             tear down
  // PowerShel's own Esc hook still owns the stdout side.
  static void StartStdinWatcher(Form anchor) {
    System.Threading.Thread thread = new System.Threading.Thread(delegate() {
      try {
        for (;;) {
          string line = Console.In.ReadLine();
          if (line == null) return;
          line = line.Trim();
          if (line.Length == 0) continue;
          if (line == "quit") {
            _signaled = true;
            try { anchor.BeginInvoke((MethodInvoker)delegate { Application.Exit(); }); } catch { }
            return;
          }
          if (line.StartsWith("text=")) {
            string next = line.Substring(5);
            if (next.Length == 0 || next == _text) continue;
            _text = next;
            try { anchor.BeginInvoke((MethodInvoker)delegate { BuildPill(); }); } catch { }
          }
        }
      } catch {
      }
    });
    thread.IsBackground = true;
    thread.Start();
  }

  static void OnTick(object sender, EventArgs e) {
    double elapsed = (DateTime.UtcNow - _startedUtc).TotalMilliseconds;
    double phase = (Math.Sin(elapsed / BREATH_PERIOD_MS * Math.PI * 2.0 - Math.PI / 2.0) + 1.0) / 2.0;
    // A slow breath plus a shallow fast shimmer: the edge never sits still,
    // yet the pulsing stays calm enough to work underneath for hours.
    // Never dim below ~78%: the band must keep its width at the trough of the
    // breath, otherwise it reads as a hairline and the frame disappears.
    double eased = 0.78 + 0.22 * phase + 0.03 * Math.Sin(elapsed / 190.0);
    if (eased < 0.05) eased = 0.05;
    if (eased > 1.0) eased = 1.0;
    int haloAlpha = (int)Math.Round(255.0 * eased);
    for (int i = 0; i < _surfaces.Count; i++) {
      OcuSurface surface = _surfaces[i];
      if (surface.Form == null || !surface.Form.IsHandleCreated) continue;
      surface.Present(haloAlpha);
    }
    // Raise the frame first, then the caption. The pill used to re-assert topmost
    // before the surfaces did, so the last call in each tick belonged to the glow and
    // the caption was guaranteed to end up underneath it -- any blue over the pill's
    // area then tinted it, and whether that showed depended on the breath. Ordering the
    // caption last makes the stacking fixed instead of a race.
    if (_surfaces.Count > 0 && _surfaces[0].Form != null && _surfaces[0].Form.IsHandleCreated
        && ((elapsed % 500.0) < TICK_MS)) {
      SetWindowPos(_surfaces[0].Form.Handle, HWND_TOPMOST, 0, 0, 0, 0,
        SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    }
    if (_pill != null && _pill.Form != null && _pill.Form.IsHandleCreated) {
      // The caption stays fully opaque: it has to be readable at a glance.
      _pill.Present(255);
      if ((elapsed % 500.0) < TICK_MS) {
        SetWindowPos(_pill.Form.Handle, HWND_TOPMOST, 0, 0, 0, 0,
          SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
      }
    }
  }
}
"@

$text = $env:OCU_BANNER_TEXT
if ([string]::IsNullOrWhiteSpace($text)) {
  $text = "AsterDesk 正在控制你的电脑 · Esc 中断"
}
[OcuBanner]::Run($text)
