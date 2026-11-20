// Windows Graphics Capture without SDK/runtime packages. The WinRT/D3D ABI is
// shared by .NET Framework (PowerShell 5.1) and .NET (PowerShell 7).
// ABI references: microsoft/windows-rs Windows/Graphics/Capture and the Windows
// SDK d3d11.h, windows.graphics.capture.interop.h, windows.graphics.directx.direct3d11.interop.h.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

public static class WindowGraphicsCapture {
    [StructLayout(LayoutKind.Sequential)] public struct Rect {
        public int Left, Top, Right, Bottom;
        public int Width { get { return Right - Left; } }
        public int Height { get { return Bottom - Top; } }
    }
    [StructLayout(LayoutKind.Sequential)] struct Size { public int Width, Height; }
    [StructLayout(LayoutKind.Sequential)] struct TextureDesc {
        public uint Width, Height, MipLevels, ArraySize, Format, SampleCount, SampleQuality;
        public uint Usage, BindFlags, CpuAccessFlags, MiscFlags;
    }
    [StructLayout(LayoutKind.Sequential)] struct Mapped { public IntPtr Data; public uint RowPitch, DepthPitch; }
    public sealed class Result {
        public bool ok;
        public string source, error, detail, png;
        public int width, height;
        public uint pid;
        public long window_id;
        public Rect bounds;
        public Rect visible_bounds;
    }

    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out Rect rect, int size);
    [DllImport("combase.dll")] static extern int RoInitialize(uint type);
    [DllImport("combase.dll")] static extern void RoUninitialize();
    [DllImport("combase.dll", CharSet = CharSet.Unicode)] static extern int WindowsCreateString(string value, int length, out IntPtr result);
    [DllImport("combase.dll")] static extern int WindowsDeleteString(IntPtr value);
    [DllImport("combase.dll")] static extern int RoGetActivationFactory(IntPtr name, ref Guid iid, out IntPtr factory);
    [DllImport("d3d11.dll")] static extern int D3D11CreateDevice(IntPtr adapter, uint driverType, IntPtr software,
        uint flags, IntPtr levels, uint levelCount, uint sdkVersion, out IntPtr device, out uint level, out IntPtr context);
    [DllImport("d3d11.dll")] static extern int CreateDirect3D11DeviceFromDXGIDevice(IntPtr device, out IntPtr result);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetObject(IntPtr self, out IntPtr result);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetSize(IntPtr self, out Size result);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int NoArgs(IntPtr self);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int ForWindow(IntPtr self, IntPtr hwnd, ref Guid iid, out IntPtr item);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int CreatePool(IntPtr self, IntPtr device, int format, int buffers, Size size, out IntPtr pool);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int CreateSession(IntPtr self, IntPtr item, out IntPtr session);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetInterface(IntPtr self, ref Guid iid, out IntPtr result);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void GetDesc(IntPtr self, out TextureDesc desc);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int CreateTexture(IntPtr self, ref TextureDesc desc, IntPtr data, out IntPtr texture);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void CopyResource(IntPtr self, IntPtr destination, IntPtr source);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int Map(IntPtr self, IntPtr resource, uint subresource, uint type, uint flags, out Mapped mapped);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void Unmap(IntPtr self, IntPtr resource, uint subresource);

    static T Method<T>(IntPtr obj, int slot) where T : class {
        return (T)(object)Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(Marshal.ReadIntPtr(obj), slot * IntPtr.Size), typeof(T));
    }
    static void Check(int hr) { Marshal.ThrowExceptionForHR(hr); }
    // Own every successful COM reference, including QueryInterface references.
    sealed class Resources : IDisposable {
        readonly List<IntPtr> references = new List<IntPtr>();
        readonly List<IntPtr> closable = new List<IntPtr>();
        public IntPtr Own(IntPtr value, bool close) {
            if (value == IntPtr.Zero) throw new InvalidOperationException("null_native_object");
            references.Add(value);
            if (close) closable.Add(value);
            return value;
        }
        public IntPtr Query(IntPtr obj, string id) {
            Guid iid = new Guid(id); IntPtr result;
            Check(Marshal.QueryInterface(obj, ref iid, out result));
            return Own(result, false);
        }
        public IntPtr Factory(string name, string id) {
            IntPtr text; Check(WindowsCreateString(name, name.Length, out text));
            try {
                Guid iid = new Guid(id); IntPtr result;
                Check(RoGetActivationFactory(text, ref iid, out result));
                return Own(result, false);
            } finally { WindowsDeleteString(text); }
        }
        public void Dispose() {
            // Close sessions before pools, then release references in reverse order.
            for (int i = closable.Count - 1; i >= 0; i--) {
                Guid iid = new Guid("30d5a829-7fa4-4026-83bb-d75bae4ea99e"); IntPtr close;
                if (Marshal.QueryInterface(closable[i], ref iid, out close) >= 0) {
                    try { Method<NoArgs>(close, 6)(close); } finally { Marshal.Release(close); }
                }
            }
            for (int i = references.Count - 1; i >= 0; i--) Marshal.Release(references[i]);
        }
    }

    static Rect Validate(IntPtr hwnd, uint expectedPid) {
        uint actualPid; Rect rect;
        if (!IsWindow(hwnd) || GetWindowThreadProcessId(hwnd, out actualPid) == 0 || actualPid != expectedPid)
            throw new InvalidOperationException("target_mismatch");
        if (IsIconic(hwnd)) throw new InvalidOperationException("window_minimized");
        if (!IsWindowVisible(hwnd)) throw new InvalidOperationException("window_hidden");
        if (!GetWindowRect(hwnd, out rect) || rect.Width <= 0 || rect.Height <= 0 || (long)rect.Width * rect.Height > 40000000)
            throw new InvalidOperationException("invalid_window_bounds");
        return rect;
    }
    static bool Same(Rect a, Rect b) {
        return a.Left == b.Left && a.Top == b.Top && a.Right == b.Right && a.Bottom == b.Bottom;
    }

    public static Result Capture(long handle, uint processId, int maxDimension, int timeoutMs) {
        Result result = null;
        // WinRT ownership stays on one MTA regardless of the PowerShell host apartment.
        Thread worker = new Thread(delegate() {
            bool initialized = false; IntPtr oldDpi = IntPtr.Zero;
            try {
                Check(RoInitialize(1)); initialized = true;
                oldDpi = SetThreadDpiAwarenessContext(new IntPtr(-4));
                result = CaptureCore(new IntPtr(handle), processId, maxDimension, timeoutMs);
            } catch (Exception error) {
                result = new Result { ok = false, source = "wgc", error = error is InvalidOperationException || error is TimeoutException
                    ? error.Message : "wgc_unavailable", detail = error.GetType().Name + ":0x" + error.HResult.ToString("X8") };
            } finally {
                if (oldDpi != IntPtr.Zero) SetThreadDpiAwarenessContext(oldDpi);
                if (initialized) RoUninitialize();
            }
        });
        worker.SetApartmentState(ApartmentState.MTA);
        worker.Start(); worker.Join(); // The caller also bounds/kills the helper process.
        return result;
    }

    static Result CaptureCore(IntPtr hwnd, uint pid, int maxDimension, int timeoutMs) {
        Rect bounds = Validate(hwnd, pid), visible;
        Check(DwmGetWindowAttribute(hwnd, 9, out visible, Marshal.SizeOf(typeof(Rect))));
        using (Resources r = new Resources()) {
            IntPtr factory = r.Factory("Windows.Graphics.Capture.GraphicsCaptureItem", "3628e81b-3cac-4c60-b7f4-23ce0e0c3356");
            Guid itemId = new Guid("79c3f95b-31f7-4ec2-a464-632ef5d30760"); IntPtr item;
            Check(Method<ForWindow>(factory, 3)(factory, hwnd, ref itemId, out item)); r.Own(item, false);
            Size size; Check(Method<GetSize>(item, 7)(item, out size));
            if (size.Width <= 0 || size.Height <= 0 || (long)size.Width * size.Height > 40000000)
                throw new InvalidOperationException("invalid_capture_size");
            // WGC excludes invisible resize borders. Keep the existing full-window
            // coordinate contract by padding those borders, never stretching them.
            Rect frameBounds = size.Width == bounds.Width && size.Height == bounds.Height ? bounds : visible;
            if (size.Width != frameBounds.Width || size.Height != frameBounds.Height || frameBounds.Left < bounds.Left ||
                frameBounds.Top < bounds.Top || frameBounds.Right > bounds.Right || frameBounds.Bottom > bounds.Bottom)
                throw new InvalidOperationException("capture_geometry_mismatch");

            IntPtr device, context; uint feature;
            int hr = D3D11CreateDevice(IntPtr.Zero, 1, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7, out device, out feature, out context);
            if (hr < 0) {
                if (context != IntPtr.Zero) Marshal.Release(context);
                if (device != IntPtr.Zero) Marshal.Release(device);
                Check(D3D11CreateDevice(IntPtr.Zero, 5, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7, out device, out feature, out context));
            }
            r.Own(device, false); r.Own(context, false);
            IntPtr dxgi = r.Query(device, "54ec77fa-1377-44e6-8c32-88fd5f44c84c"), inspectable;
            Check(CreateDirect3D11DeviceFromDXGIDevice(dxgi, out inspectable)); r.Own(inspectable, false);
            IntPtr winrtDevice = r.Query(inspectable, "a37624ab-8d5f-4650-9d3e-9eae3d9bc670");
            IntPtr poolFactory = r.Factory("Windows.Graphics.Capture.Direct3D11CaptureFramePool", "589b103f-6bbc-5df5-a991-02e28b3b66d5");
            IntPtr pool, session;
            Check(Method<CreatePool>(poolFactory, 6)(poolFactory, winrtDevice, 87, 1, size, out pool)); r.Own(pool, true);
            Check(Method<CreateSession>(pool, 10)(pool, item, out session)); r.Own(session, true);
            Check(Method<NoArgs>(session, 6)(session));
            IntPtr frame = IntPtr.Zero;
            Stopwatch clock = Stopwatch.StartNew();
            while (frame == IntPtr.Zero) {
                Check(Method<GetObject>(pool, 7)(pool, out frame));
                if (frame != IntPtr.Zero) break;
                Validate(hwnd, pid);
                if (clock.ElapsedMilliseconds >= timeoutMs) throw new TimeoutException("wgc_frame_timeout");
                Thread.Sleep(10);
            }
            r.Own(frame, true);
            Size actual; Check(Method<GetSize>(frame, 8)(frame, out actual));
            if (actual.Width != size.Width || actual.Height != size.Height) throw new InvalidOperationException("capture_geometry_changed");
            IntPtr surface; Check(Method<GetObject>(frame, 6)(frame, out surface)); r.Own(surface, false);
            IntPtr access = r.Query(surface, "a9b3d012-3df2-4ee3-b8d1-8695f457d3c1");
            Guid textureId = new Guid("6f15aaf2-d208-4e89-9ab4-489535d34f9c"); IntPtr texture;
            Check(Method<GetInterface>(access, 3)(access, ref textureId, out texture)); r.Own(texture, false);
            TextureDesc desc; Method<GetDesc>(texture, 10)(texture, out desc);
            if (desc.Width < size.Width || desc.Height < size.Height || desc.Format != 87)
                throw new InvalidOperationException("unexpected_capture_texture");
            desc.Usage = 3; desc.BindFlags = 0; desc.CpuAccessFlags = 0x20000; desc.MiscFlags = 0;
            IntPtr staging; Check(Method<CreateTexture>(device, 5)(device, ref desc, IntPtr.Zero, out staging)); r.Own(staging, false);
            Method<CopyResource>(context, 47)(context, staging, texture);
            Mapped mapped; Check(Method<Map>(context, 14)(context, staging, 0, 1, 0, out mapped));
            try {
                using (Bitmap source = new Bitmap(size.Width, size.Height, checked((int)mapped.RowPitch), PixelFormat.Format32bppArgb, mapped.Data))
                using (Bitmap full = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format32bppArgb)) {
                    using (Graphics graphics = Graphics.FromImage(full)) {
                        graphics.Clear(Color.Transparent);
                        graphics.DrawImageUnscaled(source, frameBounds.Left - bounds.Left, frameBounds.Top - bounds.Top);
                    }
                    Rect after = Validate(hwnd, pid), visibleAfter;
                    Check(DwmGetWindowAttribute(hwnd, 9, out visibleAfter, Marshal.SizeOf(typeof(Rect))));
                    if (!Same(bounds, after) || !Same(visible, visibleAfter)) throw new InvalidOperationException("capture_geometry_changed");
                    double scale = Math.Min(1.0, (double)maxDimension / Math.Max(bounds.Width, bounds.Height));
                    int width = Math.Max(1, (int)Math.Round(bounds.Width * scale)), height = Math.Max(1, (int)Math.Round(bounds.Height * scale));
                    using (Bitmap output = new Bitmap(width, height))
                    using (Graphics graphics = Graphics.FromImage(output))
                    using (MemoryStream stream = new MemoryStream()) {
                        graphics.DrawImage(full, new Rectangle(0, 0, width, height));
                        output.Save(stream, ImageFormat.Png);
                        return new Result { ok = true, source = "wgc", pid = pid, window_id = hwnd.ToInt64(), bounds = bounds,
                            visible_bounds = visible, width = width, height = height, png = Convert.ToBase64String(stream.ToArray()) };
                    }
                }
            } finally { Method<Unmap>(context, 15)(context, staging, 0); }
        }
    }
}
