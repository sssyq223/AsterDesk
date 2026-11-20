param([string]$StateDir, [string]$AssemblyPath)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$source = @'
using System;
using System.IO;
using System.Drawing;
using System.Windows.Forms;
using System.Runtime.InteropServices;
public class CoordinateFixture : Form {
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int L,T,R,B; }
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out Rect r);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);
  [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out Point p);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point p);
  string dir; int count=0; Form cover; Timer timer;
  public CoordinateFixture(string directory) {
    dir=directory; Text="AsterDesk isolated coordinate fixture";
    // Keep synthetic clicks on the owned fixture even when a user app is topmost.
    TopMost=true;
    AutoScaleMode=AutoScaleMode.None; StartPosition=FormStartPosition.Manual;
    Bounds=new Rectangle(100,120,1400,850); BackColor=Color.White;
    timer=new Timer(); timer.Interval=50;
    timer.Tick += delegate {
      Point cursor; GetCursorPos(out cursor);
      File.WriteAllText(Path.Combine(dir,"pointer.json"),String.Format("{{\"x\":{0},\"y\":{1},\"window_id\":{2}}}",cursor.X,cursor.Y,WindowFromPoint(cursor).ToInt64()));
      string p=Path.Combine(dir,"command"); if(!File.Exists(p)) return;
      string command=File.ReadAllText(p); File.Delete(p);
      if(command=="close") { Close(); return; }
      if(command=="move") Location=Location.X==240 ? new Point(160,140) : new Point(240,180);
      if(command=="resize") Size=new Size(900,650);
      if(command=="cover") { cover=new Form(); cover.StartPosition=FormStartPosition.Manual; cover.Bounds=Bounds; cover.BackColor=Color.Magenta; cover.TopMost=true; cover.Show(); }
      if(command=="uncover" && cover!=null) { cover.Dispose(); cover=null; }
      Publish();
    };
    Shown += delegate { Publish(); timer.Start(); };
    FormClosed += delegate { timer.Dispose(); if(cover!=null)cover.Dispose(); };
  }
  void Publish() {
    Rect r; GetWindowRect(Handle,out r);
    File.WriteAllText(Path.Combine(dir,"ready.json"),String.Format("{{\"pid\":{0},\"window_id\":{1},\"x\":{2},\"y\":{3},\"width\":{4},\"height\":{5},\"dpi\":{6}}}",System.Diagnostics.Process.GetCurrentProcess().Id,Handle.ToInt64(),r.L,r.T,r.R-r.L,r.B-r.T,GetDpiForWindow(Handle)));
  }
  protected override void OnPaint(PaintEventArgs e) {
    base.OnPaint(e);
    e.Graphics.FillRectangle(Brushes.SteelBlue,0,0,ClientSize.Width/2,ClientSize.Height);
    Rect r; GetWindowRect(Handle,out r); Point origin=PointToScreen(Point.Empty);
    foreach(double fraction in new[]{0.25,0.75}) {
      Point p=new Point((int)((r.R-r.L)*fraction)+r.L-origin.X,(int)((r.B-r.T)*fraction)+r.T-origin.Y);
      e.Graphics.FillEllipse(Brushes.Lime,p.X-10,p.Y-10,20,20);
      e.Graphics.DrawString("Pixel target",Font,Brushes.Black,p.X+14,p.Y-8);
    }
  }
  protected override void OnMouseDown(MouseEventArgs e) {
    base.OnMouseDown(e); Rect r; GetWindowRect(Handle,out r); Point p=PointToScreen(e.Location);
    File.WriteAllText(Path.Combine(dir,"click.json"),String.Format("{{\"count\":{0},\"x\":{1},\"y\":{2}}}",++count,p.X-r.L,p.Y-r.T));
  }
  protected override void OnMouseUp(MouseEventArgs e) {
    base.OnMouseUp(e); Rect r; GetWindowRect(Handle,out r); Point p=PointToScreen(e.Location);
    File.WriteAllText(Path.Combine(dir,"up.json"),String.Format("{{\"count\":{0},\"x\":{1},\"y\":{2}}}",count,p.X-r.L,p.Y-r.T));
  }
  public static void Run(string dir) { SetThreadDpiAwarenessContext(new IntPtr(-4)); Application.Run(new CoordinateFixture(dir)); }
  [STAThread] public static void Main(string[] args) { Run(args[0]); }
}
'@
if ($AssemblyPath) { Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition $source -OutputAssembly $AssemblyPath -OutputType WindowsApplication }
else { Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition $source; [CoordinateFixture]::Run($StateDir) }
