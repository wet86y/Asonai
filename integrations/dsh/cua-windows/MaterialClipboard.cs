// 从原设备辅助脚本迁入的原生剪贴板订阅；保留原来源 MIT（宽松开源许可）。
using System;
using System.Collections.Generic;
using System.Threading;
using System.Runtime.InteropServices;
using System.Windows.Forms;
public sealed class VoiceMaterialClipboard : NativeWindow {
  [DllImport("user32.dll")] static extern bool AddClipboardFormatListener(IntPtr h);
  [DllImport("user32.dll")] static extern bool RemoveClipboardFormatListener(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetClipboardSequenceNumber();
  [DllImport("user32.dll")] static extern bool OpenClipboard(IntPtr h);
  [DllImport("user32.dll")] static extern bool CloseClipboard();
  [DllImport("user32.dll")] static extern bool IsClipboardFormatAvailable(uint format);
  [DllImport("user32.dll")] static extern IntPtr GetClipboardData(uint format);
  [DllImport("kernel32.dll")] static extern IntPtr GlobalLock(IntPtr h);
  [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr h);
  [DllImport("kernel32.dll")] static extern UIntPtr GlobalSize(IntPtr h);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  public sealed class Entry {
    public string text {get;set;} = ""; public double captured_at {get;set;}
    public uint sequence {get;set;} public bool truncated {get;set;}
  }
  delegate void WinEvent(IntPtr hook, uint kind, IntPtr hwnd, int obj, int child, uint thread, uint time);
  [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint first, uint last, IntPtr module, WinEvent cb, uint process, uint thread, uint flags);
  [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hook);
  static int desktopRevision;
  static readonly WinEvent changed = delegate(IntPtr hook,uint kind,IntPtr hwnd,int obj,int child,uint thread,uint time) {
    if (hwnd!=IntPtr.Zero && obj==0 && child==0) System.Threading.Interlocked.Increment(ref desktopRevision);
  };
  public static int DesktopRevision { get { return System.Threading.Volatile.Read(ref desktopRevision); } }
  static readonly object gate = new object();
  // A Set-Clipboard call can open and flush the clipboard more than once.
  // Serialize our own listener with that write so it cannot take the handle during the flush.
  public static void Write(Action replace) { lock(gate) replace(); }
  static readonly List<Entry> entries = new List<Entry>(20);
  static string? owner;
  static long expires;
  static VoiceMaterialClipboard? window;
  readonly string scope;
  VoiceMaterialClipboard(string value) { scope = value; }
  static long Now { get { return System.Diagnostics.Stopwatch.GetTimestamp(); } }
  public static Entry? ReadCurrent() { lock(gate) return Current(); }
  static Entry? Current() {
    uint revision = GetClipboardSequenceNumber();
    if (!OpenClipboard(IntPtr.Zero)) throw new ExternalException("剪贴板正在使用，无法读取。");
    string value;
    try {
      if (!IsClipboardFormatAvailable(13)) return null;
      IntPtr handle=GetClipboardData(13), address=GlobalLock(handle);
      if (address==IntPtr.Zero) throw new ExternalException("无法读取剪贴板文本。");
      try {
        int count=(int)Math.Min(20001UL,GlobalSize(handle).ToUInt64()/2);
        value=Marshal.PtrToStringUni(address,count);
        int end=value.IndexOf((char)0);
        if(end>=0) value=value.Substring(0,end);
      } finally { GlobalUnlock(handle); }
    } finally { CloseClipboard(); }
    if (revision != GetClipboardSequenceNumber() || value.Length == 0) return null;
    int limit=value.Length>20000&&char.IsHighSurrogate(value[19999])?19999:20000;
    return new Entry { text = value.Length > 20000 ? value.Substring(0,limit) : value,
      truncated = value.Length > 20000, sequence = revision,
      captured_at = (DateTime.UtcNow-new DateTime(1970,1,1,0,0,0,DateTimeKind.Utc)).TotalSeconds };
  }
  void Collect() {
    lock(gate) {
      if (owner != scope || Now >= expires) return;
      try {
        Entry? e = Current();
        if (e == null || (entries.Count > 0 && entries[entries.Count - 1].text == e.text)) return;
        if (entries.Count == 20) entries.RemoveAt(0);
        entries.Add(e);
      } catch (ExternalException) { /* Clipboard busy; the next notification or read retries. */ }
    }
  }
  protected override void WndProc(ref Message m) {
    if (m.Msg == 0x007E) System.Threading.Interlocked.Increment(ref desktopRevision);
    if (m.Msg == 0x031D) Collect();
    else if (m.Msg == 0x8001) Application.ExitThread();
    base.WndProc(ref m);
  }
  public static void Stop(string scope) {
    lock(gate) {
      if (owner != scope) return;
      owner = null; entries.Clear();
      if (window != null) PostMessage(window.Handle,0x8001,IntPtr.Zero,IntPtr.Zero);
      window = null;
    }
  }
  static void Run(string scope) {
    var w = new VoiceMaterialClipboard(scope);
    using(var timer = new System.Windows.Forms.Timer()) {
      w.CreateHandle(new CreateParams());
      IntPtr foreground=SetWinEventHook(3,3,IntPtr.Zero,changed,0,0,0);
      IntPtr structure=SetWinEventHook(0x8000,0x800C,IntPtr.Zero,changed,0,0,0);
      try {
        lock(gate) {
          if (owner != scope || !AddClipboardFormatListener(w.Handle)) return;
          window = w;
        }
        w.Collect();
        timer.Interval = 5000;
        timer.Tick += delegate { lock(gate) { if (owner != scope || Now >= expires) Application.ExitThread(); } };
        timer.Start();
        Application.Run();
      } finally {
        if(foreground!=IntPtr.Zero) UnhookWinEvent(foreground);
        if(structure!=IntPtr.Zero) UnhookWinEvent(structure);
        RemoveClipboardFormatListener(w.Handle);
        lock(gate) { if (window == w || (owner == scope && window == null)) { window=null; owner=null; entries.Clear(); } }
        w.DestroyHandle();
      }
    }
  }
  public static Entry[] Read(string scope, bool watch) {
    lock(gate) {
      if (!watch) {
        Stop(scope);
        Entry? current=Current();
        return current==null ? new Entry[0] : new Entry[]{current};
      }
      expires = Now + 12 * System.Diagnostics.Stopwatch.Frequency;
      if (owner != scope) {
        if (owner != null) Stop(owner);
        owner=scope;
        var thread = new Thread(delegate() { Run(scope); });
        thread.IsBackground=true; thread.SetApartmentState(ApartmentState.STA); thread.Start();
      }
      var data=new List<Entry>(entries);
      Entry? last=Current();
      if(last!=null && (data.Count==0 || data[data.Count-1].text!=last.text)) data.Add(last);
      entries.Clear();
      return data.ToArray();
    }
  }
}
