// The Windows side of screen control: screenshots, mouse and keyboard input, the glow ring, and noticing that the
// person at the computer wants control back. Compiled by Windows PowerShell's Add-Type, so this is C# 5: no string
// interpolation, no `?.`, no expression-bodied members, no `out var`.
//
// One request per line on stdin, fields separated by tabs; one "ok\t…" or "err\t…" line back. Coordinates are in
// screenshot pixels. "event\ttaken_back" is written by itself when Esc is pressed or the mouse is pushed into the
// top-left corner while the ring is shown.
using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

public static class ScreenHelper
{
    [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; public POINT(int x, int y) { X = x; Y = y; } }
    [StructLayout(LayoutKind.Sequential)] struct SIZE { public int W, H; public SIZE(int w, int h) { W = w; H = h; } }
    [StructLayout(LayoutKind.Sequential, Pack = 1)] struct BLENDFUNCTION { public byte BlendOp, BlendFlags, SourceConstantAlpha, AlphaFormat; }
    [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Explicit)] struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public INPUTUNION u; }

    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
    [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint count, INPUT[] inputs, int size);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] static extern bool SetWindowDisplayAffinity(IntPtr hwnd, uint affinity);
    [DllImport("user32.dll", SetLastError = true)] static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr dst, ref POINT at, ref SIZE size, IntPtr src, ref POINT from, int key, ref BLENDFUNCTION blend, int flags);
    [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr hwnd);
    [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
    [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc, IntPtr obj);

    const uint KEYUP = 0x2, UNICODE = 0x4, EXTENDED = 0x1;
    const int VK_ESCAPE = 0x1B;

    static readonly object Out = new object();
    static StreamWriter writer;
    /** real pixels per screenshot pixel, set by the last screenshot */
    static double scale = 1;
    static volatile bool held;
    /** Esc presses before this moment are the agent's own */
    static long quietUntil;
    /** where the helper itself last put the mouse, in real pixels */
    static int putX = -1, putY = -1;
    static Ring ring;

    public static void Run()
    {
        SetProcessDPIAware();
        if (Marshal.SizeOf(typeof(INPUT)) != (IntPtr.Size == 8 ? 40 : 28)) throw new Exception("INPUT has the wrong size");
        StreamReader reader = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
        writer = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
        writer.AutoFlush = true;

        Thread ui = new Thread(delegate() { ring = new Ring(); IntPtr handle = ring.Handle; Application.Run(); });
        ui.SetApartmentState(ApartmentState.STA);
        ui.IsBackground = true;
        ui.Start();
        Thread watch = new Thread(Watch);
        watch.IsBackground = true;
        watch.Start();
        while (ring == null || !ring.IsHandleCreated) Thread.Sleep(10);

        Say("ok\tready");
        string line;
        while ((line = reader.ReadLine()) != null)
        {
            if (line.Length == 0) continue;
            string reply;
            try { reply = "ok\t" + Handle(line.Split('\t')); }
            catch (Exception e) { reply = "err\t" + e.Message.Replace('\t', ' ').Replace('\r', ' ').Replace('\n', ' '); }
            Say(reply);
        }
    }

    static void Say(string line) { lock (Out) { writer.WriteLine(line); } }
    static string Text(string base64) { return Encoding.UTF8.GetString(Convert.FromBase64String(base64)); }
    static int Real(string shotPixels) { return (int)Math.Round(int.Parse(shotPixels) * scale); }

    static string Handle(string[] f)
    {
        switch (f[0])
        {
            case "shot": return Shot(int.Parse(f[1]));
            case "fg": return ProcessOf(GetForegroundWindow());
            case "at": return ProcessOf(WindowFromPoint(new POINT(Real(f[1]), Real(f[2]))));
            case "move": Put(Real(f[1]), Real(f[2])); return "";
            case "click": Click(Real(f[1]), Real(f[2]), f[3], int.Parse(f[4])); return "";
            case "drag": Drag(Real(f[1]), Real(f[2]), Real(f[3]), Real(f[4])); return "";
            case "scroll": Put(Real(f[1]), Real(f[2])); Mouse(0x800, unchecked((uint)(-int.Parse(f[3]) * 120))); return "";
            case "type": Type(Text(f[1])); return "";
            case "key": Key(f[1]); return "";
            case "open": return Open(Text(f[1]), f.Length > 2 ? Text(f[2]) : "", f.Length > 3 ? Text(f[3]) : "");
            case "hold": Hold(f[1] == "1"); return "";
            default: throw new Exception("Unknown request: " + f[0]);
        }
    }

    /* ───── seeing ───── */

    static string Shot(int maxWidth)
    {
        Rectangle screen = Screen.PrimaryScreen.Bounds;
        int w = Math.Min(maxWidth, screen.Width);
        int h = (int)Math.Round(screen.Height * (double)w / screen.Width);
        scale = (double)screen.Width / w;
        using (Bitmap full = new Bitmap(screen.Width, screen.Height, PixelFormat.Format32bppArgb))
        using (Bitmap small = new Bitmap(w, h, PixelFormat.Format24bppRgb))
        {
            using (Graphics g = Graphics.FromImage(full)) g.CopyFromScreen(screen.Left, screen.Top, 0, 0, screen.Size);
            using (Graphics g = Graphics.FromImage(small))
            {
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.DrawImage(full, 0, 0, w, h);
            }
            using (MemoryStream png = new MemoryStream())
            {
                small.Save(png, ImageFormat.Png);
                return w + "\t" + h + "\t" + Convert.ToBase64String(png.ToArray());
            }
        }
    }

    static string ProcessOf(IntPtr window)
    {
        if (window == IntPtr.Zero) return "";
        uint pid;
        GetWindowThreadProcessId(window, out pid);
        try { return Process.GetProcessById((int)pid).ProcessName.ToLowerInvariant(); }
        catch { return ""; }
    }

    /* ───── mouse ───── */

    static void Put(int x, int y)
    {
        Rectangle screen = Screen.PrimaryScreen.Bounds;
        putX = screen.Left + x;
        putY = screen.Top + y;
        SetCursorPos(putX, putY);
    }

    static void Send(INPUT[] inputs)
    {
        if (SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT))) != inputs.Length) throw new Exception("Windows refused the input (a window that runs as administrator takes none)");
    }

    static void Mouse(uint flags, uint data)
    {
        INPUT input = new INPUT();
        input.type = 0;
        input.u.mi.dwFlags = flags;
        input.u.mi.mouseData = data;
        Send(new INPUT[] { input });
    }

    static void Click(int x, int y, string button, int count)
    {
        uint down = button == "right" ? 0x8u : button == "middle" ? 0x20u : 0x2u;
        Put(x, y);
        Thread.Sleep(40);
        for (int i = 0; i < count; i++)
        {
            Mouse(down, 0);
            Thread.Sleep(30);
            Mouse(down << 1, 0);
            Thread.Sleep(60);
        }
    }

    static void Drag(int x1, int y1, int x2, int y2)
    {
        Put(x1, y1);
        Thread.Sleep(60);
        Mouse(0x2, 0);
        // in steps: an application that draws or moves things follows the path, not a jump
        for (int i = 1; i <= 20; i++)
        {
            Thread.Sleep(15);
            Put(x1 + (x2 - x1) * i / 20, y1 + (y2 - y1) * i / 20);
            Mouse(0x1, 0);
        }
        Thread.Sleep(60);
        Mouse(0x4, 0);
    }

    /* ───── keyboard ───── */

    static INPUT KeyInput(ushort vk, ushort scan, uint flags)
    {
        INPUT input = new INPUT();
        input.type = 1;
        input.u.ki.wVk = vk;
        input.u.ki.wScan = scan;
        input.u.ki.dwFlags = flags;
        return input;
    }

    static void Press(ushort vk)
    {
        uint ext = IsExtended(vk) ? EXTENDED : 0;
        Send(new INPUT[] { KeyInput(vk, 0, ext), KeyInput(vk, 0, ext | KEYUP) });
    }

    static void Type(string text)
    {
        foreach (char c in text.Replace("\r\n", "\n"))
        {
            if (c == '\n') Press(0x0D);
            else if (c == '\t') Press(0x09);
            else Send(new INPUT[] { KeyInput(0, c, UNICODE), KeyInput(0, c, UNICODE | KEYUP) });
            Thread.Sleep(4);
        }
    }

    static bool IsExtended(ushort vk) { return (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E || vk == 0x5B || vk == 0x5C; }

    static ushort Vk(string name)
    {
        switch (name)
        {
            case "ctrl": case "control": return 0x11;
            case "shift": return 0x10;
            case "alt": return 0x12;
            case "win": case "cmd": case "meta": return 0x5B;
            case "enter": case "return": return 0x0D;
            case "tab": return 0x09;
            case "esc": case "escape": return VK_ESCAPE;
            case "space": return 0x20;
            case "backspace": return 0x08;
            case "delete": case "del": return 0x2E;
            case "insert": return 0x2D;
            case "home": return 0x24;
            case "end": return 0x23;
            case "pageup": return 0x21;
            case "pagedown": return 0x22;
            case "left": return 0x25;
            case "up": return 0x26;
            case "right": return 0x27;
            case "down": return 0x28;
            case "plus": return 0xBB;
            case "minus": return 0xBD;
        }
        if (name.Length == 1 && ((name[0] >= 'a' && name[0] <= 'z') || (name[0] >= '0' && name[0] <= '9'))) return (ushort)char.ToUpperInvariant(name[0]);
        int f;
        if (name.Length >= 2 && name[0] == 'f' && int.TryParse(name.Substring(1), out f) && f >= 1 && f <= 12) return (ushort)(0x70 + f - 1);
        throw new Exception("Unknown key: " + name);
    }

    /** "ctrl+shift+s": every key goes down in order and comes up in reverse. */
    static void Key(string combo)
    {
        string[] names = combo.ToLowerInvariant().Split('+');
        ushort[] keys = new ushort[names.Length];
        for (int i = 0; i < names.Length; i++) keys[i] = Vk(names[i].Trim());
        if (Array.IndexOf(keys, (ushort)VK_ESCAPE) >= 0) Interlocked.Exchange(ref quietUntil, DateTime.UtcNow.Ticks + TimeSpan.TicksPerSecond);
        INPUT[] inputs = new INPUT[keys.Length * 2];
        for (int i = 0; i < keys.Length; i++)
        {
            uint ext = IsExtended(keys[i]) ? EXTENDED : 0;
            inputs[i] = KeyInput(keys[i], 0, ext);
            inputs[inputs.Length - 1 - i] = KeyInput(keys[i], 0, ext | KEYUP);
        }
        Send(inputs);
    }

    /* ───── programs ───── */

    static string Open(string target, string arguments, string folder)
    {
        ProcessStartInfo info = new ProcessStartInfo(target, arguments);
        info.UseShellExecute = true;
        if (folder.Length > 0) info.WorkingDirectory = folder;
        using (Process started = Process.Start(info)) { return started == null ? "" : started.Id.ToString(); }
    }

    /* ───── the ring, and taking control back ───── */

    static void Hold(bool on)
    {
        if (on)
        {
            POINT p;
            GetCursorPos(out p);
            // wherever the mouse is now is not the person pushing it into the corner
            putX = p.X;
            putY = p.Y;
            // an Esc from before the ring went on is not about this
            GetAsyncKeyState(VK_ESCAPE);
            Interlocked.Exchange(ref quietUntil, DateTime.UtcNow.Ticks + TimeSpan.TicksPerSecond / 2);
        }
        held = on;
        ring.BeginInvoke(new MethodInvoker(delegate() { ring.Glow(on); }));
    }

    static void Watch()
    {
        while (true)
        {
            Thread.Sleep(30);
            if (!held) continue;
            // the low bit is "pressed since the last look": a tap shorter than one poll still counts
            bool esc = (GetAsyncKeyState(VK_ESCAPE) & 0x8001) != 0 && DateTime.UtcNow.Ticks > Interlocked.Read(ref quietUntil);
            POINT p;
            GetCursorPos(out p);
            Rectangle screen = Screen.PrimaryScreen.Bounds;
            bool corner = p.X <= screen.Left + 1 && p.Y <= screen.Top + 1 && !(putX <= screen.Left + 1 && putY <= screen.Top + 1);
            if (!esc && !corner) continue;
            Hold(false);
            Say("event\ttaken_back");
        }
    }

    /** A border of light around the whole screen. Clicks go through it and screenshots do not show it. */
    class Ring : Form
    {
        IntPtr screenDc, memoryDc;
        Rectangle bounds;
        double phase;
        readonly System.Windows.Forms.Timer pulse = new System.Windows.Forms.Timer();

        public Ring()
        {
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.Manual;
            bounds = Screen.PrimaryScreen.Bounds;
            Bounds = bounds;
            pulse.Interval = 40;
            pulse.Tick += delegate { phase += 0.12; Blend((byte)(205 + 50 * Math.Sin(phase))); };
        }

        protected override bool ShowWithoutActivation { get { return true; } }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                // layered, click-through, no taskbar button, topmost, never activated
                cp.ExStyle |= 0x80000 | 0x20 | 0x80 | 0x8 | 0x08000000;
                return cp;
            }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            // WDA_EXCLUDEFROMCAPTURE: the agent's own screenshots, and screen recordings, do not show the ring
            SetWindowDisplayAffinity(Handle, 0x11);
            Paint();
        }

        new void Paint()
        {
            int w = bounds.Width, h = bounds.Height;
            int thick = Math.Max(18, w / 55);
            using (Bitmap bitmap = new Bitmap(w, h, PixelFormat.Format32bppPArgb))
            {
                using (Graphics g = Graphics.FromImage(bitmap))
                {
                    g.Clear(Color.Transparent);
                    for (int i = 0; i < thick; i++)
                    {
                        double fade = 1.0 - (double)i / thick;
                        int alpha = (int)(240 * fade * fade);
                        using (LinearGradientBrush brush = new LinearGradientBrush(new Rectangle(0, 0, w, h), Color.Black, Color.Black, 35f))
                        {
                            ColorBlend colors = new ColorBlend();
                            colors.Positions = new float[] { 0f, 0.33f, 0.66f, 1f };
                            colors.Colors = new Color[] { Color.FromArgb(alpha, 124, 92, 255), Color.FromArgb(alpha, 56, 189, 248), Color.FromArgb(alpha, 236, 72, 153), Color.FromArgb(alpha, 124, 92, 255) };
                            brush.InterpolationColors = colors;
                            using (Pen pen = new Pen(brush, 1f)) g.DrawRectangle(pen, i, i, w - 1 - 2 * i, h - 1 - 2 * i);
                        }
                    }
                }
                screenDc = GetDC(IntPtr.Zero);
                memoryDc = CreateCompatibleDC(screenDc);
                // kept selected for as long as the helper lives: the pulse blends the same picture again
                SelectObject(memoryDc, bitmap.GetHbitmap(Color.FromArgb(0)));
            }
            Blend(255);
        }

        void Blend(byte alpha)
        {
            POINT at = new POINT(bounds.Left, bounds.Top), from = new POINT(0, 0);
            SIZE size = new SIZE(bounds.Width, bounds.Height);
            BLENDFUNCTION blend = new BLENDFUNCTION();
            blend.SourceConstantAlpha = alpha;
            blend.AlphaFormat = 1;
            UpdateLayeredWindow(Handle, screenDc, ref at, ref size, memoryDc, ref from, 0, ref blend, 2);
        }

        public void Glow(bool on)
        {
            if (on)
            {
                Visible = true;
                TopMost = true;
                pulse.Start();
            }
            else
            {
                pulse.Stop();
                Visible = false;
            }
        }
    }
}
