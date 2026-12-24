using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

/// <summary>
/// 独立 32 位 ARGB 抗锯齿桌面悬浮圆球（蓝鲸小尾巴浮标）。
/// 用 Win32 UpdateLayeredWindow 绘制，彻底告别 DWM 方形外框与 Region 裁圆锯齿，
/// 圆外区域 100% 透明穿透，自带柔和弥散阴影，不占用 WebView2 渲染资源。
/// </summary>
public class OrbForm : Form
{
    private const int CanvasSize = 76;   // 含柔和投影留白
    private const int OrbDiameter = 54;  // 圆球本体直径
    private const int WS_EX_LAYERED = 0x00080000;
    private const int WS_EX_TOOLWINDOW = 0x00000080;
    private const int WM_NCLBUTTONDOWN = 0x00A1;
    private const int HTCAPTION = 2;
    private const byte AC_SRC_OVER = 0x00;
    private const byte AC_SRC_ALPHA = 0x01;
    private const int ULW_ALPHA = 0x00000002;

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT { public int x, y; public POINT(int x, int y) { this.x = x; this.y = y; } }

    [StructLayout(LayoutKind.Sequential)]
    private struct SIZE { public int cx, cy; public SIZE(int cx, int cy) { this.cx = cx; this.cy = cy; } }

    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    private struct BLENDFUNCTION
    {
        public byte BlendOp;
        public byte BlendFlags;
        public byte SourceConstantAlpha;
        public byte AlphaFormat;
    }

    [DllImport("user32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern bool UpdateLayeredWindow(
        IntPtr hwnd, IntPtr hdcDst, ref POINT pptDst, ref SIZE psize,
        IntPtr hdcSrc, ref POINT pptSrc, int crKey, ref BLENDFUNCTION pblend, int dwFlags);

    [DllImport("user32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern IntPtr GetDC(IntPtr hWnd);

    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);

    [DllImport("gdi32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern IntPtr CreateCompatibleDC(IntPtr hDC);

    [DllImport("gdi32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern bool DeleteDC(IntPtr hdc);

    [DllImport("gdi32.dll", ExactSpelling = true)]
    private static extern IntPtr SelectObject(IntPtr hDC, IntPtr hObject);

    [DllImport("gdi32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern bool DeleteObject(IntPtr hObject);

    [DllImport("user32.dll")]
    private static extern bool ReleaseCapture();

    [DllImport("user32.dll")]
    private static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);

    public event Action Clicked;

    private bool isNight = false;
    private bool hasUnread = false;
    private bool isHover = false;
    private bool mouseDown = false;
    private bool dragged = false;
    private Point downScreenPt;

    public OrbForm()
    {
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        TopMost = true;
        StartPosition = FormStartPosition.Manual;
        Size = new Size(CanvasSize, CanvasSize);
        Cursor = Cursors.Hand;

        MouseEnter += (s, e) => { isHover = true; Redraw(); };
        MouseLeave += (s, e) => { isHover = false; mouseDown = false; Redraw(); };
        MouseDown += OnOrbMouseDown;
        MouseMove += OnOrbMouseMove;
        MouseUp += OnOrbMouseUp;
    }

    protected override CreateParams CreateParams
    {
        get
        {
            CreateParams cp = base.CreateParams;
            cp.ExStyle |= WS_EX_LAYERED | WS_EX_TOOLWINDOW;
            return cp;
        }
    }

    public void SetNight(bool night)
    {
        if (isNight == night) return;
        isNight = night;
        if (IsHandleCreated && Visible) Redraw();
    }

    public void SetUnread(bool unread)
    {
        if (hasUnread == unread) return;
        hasUnread = unread;
        if (IsHandleCreated && Visible) Redraw();
    }

    protected override void OnShown(EventArgs e)
    {
        base.OnShown(e);
        Redraw();
    }

    private void OnOrbMouseDown(object sender, MouseEventArgs e)
    {
        if (e.Button != MouseButtons.Left) return;
        mouseDown = true;
        dragged = false;
        downScreenPt = Cursor.Position;
    }

    private void OnOrbMouseMove(object sender, MouseEventArgs e)
    {
        if (!mouseDown || dragged) return;
        Point cur = Cursor.Position;
        int dx = cur.X - downScreenPt.X;
        int dy = cur.Y - downScreenPt.Y;
        if (dx * dx + dy * dy >= 25)
        {
            dragged = true;
            mouseDown = false;
            ReleaseCapture();
            SendMessage(Handle, WM_NCLBUTTONDOWN, (IntPtr)HTCAPTION, IntPtr.Zero);
        }
    }

    private void OnOrbMouseUp(object sender, MouseEventArgs e)
    {
        if (e.Button != MouseButtons.Left) return;
        bool fire = mouseDown && !dragged;
        mouseDown = false;
        dragged = false;
        if (fire && Clicked != null) Clicked();
    }

    public void Redraw()
    {
        if (!IsHandleCreated) return;
        using (Bitmap bmp = RenderOrbBitmap())
        {
            ApplyBitmap(bmp);
        }
    }

    private Bitmap RenderOrbBitmap()
    {
        Bitmap bmp = new Bitmap(CanvasSize, CanvasSize, PixelFormat.Format32bppPArgb);
        using (Graphics g = Graphics.FromImage(bmp))
        {
            g.SmoothingMode = SmoothingMode.HighQuality;
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.Clear(Color.Transparent);

            float ox = (CanvasSize - OrbDiameter) / 2f;
            float oy = (CanvasSize - OrbDiameter) / 2f - 1f;

            // 1. 柔和多层弥散阴影（自然浮在桌面之上，无硬方框）
            for (int i = 5; i >= 1; i--)
            {
                float pad = i * 1.85f;
                int alpha = isNight ? (6 + (6 - i) * 3) : (5 + (6 - i) * 2);
                using (SolidBrush sb = new SolidBrush(Color.FromArgb(alpha, 10, 20, 34)))
                {
                    g.FillEllipse(sb, ox - pad * 0.65f, oy + 2.2f - pad * 0.35f,
                        OrbDiameter + pad * 1.3f, OrbDiameter + pad * 1.3f);
                }
            }

            // 2. 圆球主体（深海蓝细腻径向渐变）
            RectangleF orbRect = new RectangleF(ox, oy, OrbDiameter, OrbDiameter);
            using (GraphicsPath orbPath = new GraphicsPath())
            {
                orbPath.AddEllipse(orbRect);
                using (PathGradientBrush pgb = new PathGradientBrush(orbPath))
                {
                    pgb.CenterPoint = new PointF(ox + OrbDiameter * 0.34f, oy + OrbDiameter * 0.28f);
                    if (isNight)
                    {
                        pgb.CenterColor = isHover ? Color.FromArgb(250, 44, 68, 94) : Color.FromArgb(246, 36, 56, 79);
                        pgb.SurroundColors = new Color[] { Color.FromArgb(250, 17, 28, 41) };
                    }
                    else
                    {
                        pgb.CenterColor = isHover ? Color.FromArgb(250, 79, 107, 136) : Color.FromArgb(248, 67, 92, 118);
                        pgb.SurroundColors = new Color[] { Color.FromArgb(250, 38, 56, 75) };
                    }
                    g.FillEllipse(pgb, orbRect);
                }
            }

            // 3. 顶部极轻的温润高光层（增添一点玻璃球质感，克制不花哨）
            RectangleF glossRect = new RectangleF(ox + 6f, oy + 3f, OrbDiameter - 12f, OrbDiameter * 0.44f);
            using (LinearGradientBrush gb = new LinearGradientBrush(
                glossRect,
                Color.FromArgb(isNight ? 26 : 36, 255, 255, 255),
                Color.FromArgb(0, 255, 255, 255),
                LinearGradientMode.Vertical))
            {
                g.FillEllipse(gb, glossRect);
            }

            // 4. 外圈极细微光描边（抗锯齿顺滑收口）
            using (Pen rim = new Pen(Color.FromArgb(isHover ? 145 : 92, 168, 206, 238), 1.25f))
            {
                g.DrawEllipse(rim, ox + 0.6f, oy + 0.6f, OrbDiameter - 1.2f, OrbDiameter - 1.2f);
            }

            // 5. 正中蓝鲸小尾巴 + 水纹（精确映射自顶栏蓝鲸尾矢量路径）
            float tailBox = 28f;
            float scale = tailBox / 24f;
            float tx = ox + (OrbDiameter - tailBox) / 2f;
            float ty = oy + (OrbDiameter - tailBox) / 2f + 0.5f;

            GraphicsState st = g.Save();
            g.TranslateTransform(tx, ty);
            g.ScaleTransform(scale, scale);

            Color tailColor = (isHover || hasUnread)
                ? Color.FromArgb(255, 184, 220, 248)
                : Color.FromArgb(245, 146, 196, 236);

            using (GraphicsPath tail = new GraphicsPath())
            {
                tail.AddBezier(13.3f, 18.6f, 13.0f, 15.6f, 12.6f, 13.4f, 11.9f, 11.7f);
                tail.AddBezier(11.9f, 11.7f, 9.6f, 12.0f, 6.5f, 11.4f, 4.1f, 9.5f);
                tail.AddBezier(4.1f, 9.5f, 3.4f, 8.9f, 3.7f, 7.8f, 4.6f, 7.7f);
                tail.AddBezier(4.6f, 7.7f, 7.2f, 7.5f, 9.6f, 8.1f, 11.4f, 9.5f);
                tail.AddBezier(11.4f, 9.5f, 12.4f, 7.0f, 14.4f, 5.1f, 17.5f, 4.4f);
                tail.AddBezier(17.5f, 4.4f, 18.4f, 4.2f, 19.1f, 5.0f, 18.7f, 5.8f);
                tail.AddBezier(18.7f, 5.8f, 17.5f, 8.1f, 15.8f, 9.8f, 14.0f, 10.7f);
                tail.AddBezier(14.0f, 10.7f, 14.6f, 13.0f, 15.6f, 15.6f, 16.5f, 18.4f);
                tail.AddBezier(16.5f, 18.4f, 15.4f, 18.9f, 14.2f, 18.9f, 13.3f, 18.6f);
                tail.CloseFigure();

                using (SolidBrush tb = new SolidBrush(tailColor))
                {
                    g.FillPath(tb, tail);
                }
            }

            // 底部水纹弧线（二次贝塞尔 Q 12.4 18.4 转三次贝塞尔）
            using (Pen wavePen = new Pen(Color.FromArgb(150, tailColor.R, tailColor.G, tailColor.B), 1.45f))
            {
                wavePen.StartCap = LineCap.Round;
                wavePen.EndCap = LineCap.Round;
                g.DrawBezier(wavePen, 6.8f, 19.8f, 10.53f, 18.87f, 14.33f, 18.87f, 18.2f, 19.8f);
            }
            g.Restore(st);

            // 6. 未读暖橘小圆点（右上圆边内侧，清晰温柔）
            if (hasUnread)
            {
                float dotSize = 11f;
                float dx = ox + OrbDiameter - dotSize - 2f;
                float dy = oy + 2f;
                using (SolidBrush bgDot = new SolidBrush(isNight ? Color.FromArgb(245, 20, 32, 46) : Color.FromArgb(245, 42, 60, 80)))
                {
                    g.FillEllipse(bgDot, dx - 1.8f, dy - 1.8f, dotSize + 3.6f, dotSize + 3.6f);
                }
                using (SolidBrush acc = new SolidBrush(Color.FromArgb(255, 232, 142, 101)))
                {
                    g.FillEllipse(acc, dx, dy, dotSize, dotSize);
                }
            }
        }
        return bmp;
    }

    private void ApplyBitmap(Bitmap bmp)
    {
        IntPtr screenDc = GetDC(IntPtr.Zero);
        IntPtr memDc = CreateCompatibleDC(screenDc);
        IntPtr hBitmap = IntPtr.Zero;
        IntPtr oldBitmap = IntPtr.Zero;
        try
        {
            hBitmap = bmp.GetHbitmap(Color.FromArgb(0));
            oldBitmap = SelectObject(memDc, hBitmap);
            SIZE size = new SIZE(bmp.Width, bmp.Height);
            POINT srcPt = new POINT(0, 0);
            POINT dstPt = new POINT(Left, Top);
            BLENDFUNCTION blend = new BLENDFUNCTION();
            blend.BlendOp = AC_SRC_OVER;
            blend.BlendFlags = 0;
            blend.SourceConstantAlpha = 255;
            blend.AlphaFormat = AC_SRC_ALPHA;
            UpdateLayeredWindow(Handle, screenDc, ref dstPt, ref size, memDc, ref srcPt, 0, ref blend, ULW_ALPHA);
        }
        finally
        {
            ReleaseDC(IntPtr.Zero, screenDc);
            if (hBitmap != IntPtr.Zero)
            {
                SelectObject(memDc, oldBitmap);
                DeleteObject(hBitmap);
            }
            DeleteDC(memDc);
        }
    }
}

/// <summary>
/// 月白chat 的程序窗口。本质是给 4102 那个页面套了一层无边框 WebView2，
/// 顶部窗口按钮由前端自绘并融进顶栏，支持大窗 / 贴边窄窗 / 桌面圆球三态切换。
/// </summary>
public class Shell : Form
{
    private const string PageUrl = "http://127.0.0.1:4102";
    private const int ResizeBorder = 4;

    private const int WM_WINDOWPOSCHANGED = 0x0047;
    private const int WM_NCCALCSIZE = 0x0083;
    private const int WM_NCHITTEST = 0x0084;
    private const int WM_NCLBUTTONDOWN = 0x00A1;
    private const int HTCAPTION = 2;
    private const int HTLEFT = 10;
    private const int HTRIGHT = 11;
    private const int HTTOP = 12;
    private const int HTTOPLEFT = 13;
    private const int HTTOPRIGHT = 14;
    private const int HTBOTTOM = 15;
    private const int HTBOTTOMLEFT = 16;
    private const int HTBOTTOMRIGHT = 17;
    private const int DWMWA_WINDOW_CORNER_PREFERENCE = 33;
    private const int DWMWA_BORDER_COLOR = 34;
    private const int DWMWCP_ROUND = 2;
    private const int DWMWA_COLOR_NONE = unchecked((int)0xFFFFFFFE);
    private const int CS_DROPSHADOW = 0x00020000;
    private const int WS_MAXIMIZEBOX = 0x00010000;
    private const int WS_MINIMIZEBOX = 0x00020000;
    private const int WS_THICKFRAME = 0x00040000;
    private static readonly IntPtr HWND_BROADCAST = (IntPtr)0xFFFF;
    private static readonly int WM_WAKEUP = RegisterWindowMessage("YuebaiChatShellWakeUp_v1");

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT { public int left, top, right, bottom; }

    [StructLayout(LayoutKind.Sequential)]
    private struct NCCALCSIZE_PARAMS
    {
        public RECT rgrc0, rgrc1, rgrc2;
        public IntPtr lppos;
    }

    [DllImport("user32.dll")]
    private static extern bool IsZoomed(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Auto)]
    private static extern int RegisterWindowMessage(string message);

    [DllImport("user32.dll")]
    private static extern bool PostMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool ReleaseCapture();

    [DllImport("user32.dll")]
    private static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

    private readonly string root;
    private readonly WebView2 web;
    private readonly OrbForm orbForm;
    private NotifyIcon trayIcon;
    private ContextMenuStrip trayMenu;
    private Icon normalTrayIcon;
    private Icon unreadTrayIcon;
    private bool trayUnread = false;
    private bool isExiting = false;
    private bool trayHintShown = false;
    private bool closeToTray = true;
    private bool notificationsEnabled = true;
    private bool isCompact = false;
    private Rectangle savedBounds = Rectangle.Empty;
    private bool isOrb = false;
    private Point savedOrbLocation = Point.Empty;
    private int wmWindowPosChangedDepth = 0;

    public Shell()
    {
        root = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');

        Text = "月白chat";
        try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
        normalTrayIcon = Icon ?? SystemIcons.Application;
        try
        {
            string unreadPath = Path.Combine(root, "app-icon-unread.ico");
            if (File.Exists(unreadPath)) unreadTrayIcon = new Icon(unreadPath);
        }
        catch { }
        if (unreadTrayIcon == null) unreadTrayIcon = normalTrayIcon;
        ReloadDesktopSettings();
        SyncAutoStart();
        SetupTray();
        FormBorderStyle = FormBorderStyle.None;
        string startWin = ReadDesktopString("startWindow", "maximized");
        Size = startWin == "compact" ? new Size(1020, 700) : new Size(1240, 840);
        MinimumSize = new Size(900, 640);
        StartPosition = FormStartPosition.CenterScreen;
        // 构造函数里保持 Normal：等 OnShown 拿到 WorkingArea 并设好 MaximizedBounds 再最大化，避免盖住任务栏。
        WindowState = FormWindowState.Normal;
        BackColor = Color.FromArgb(252, 248, 242);
        Padding = Padding.Empty;
        DoubleBuffered = true;

        web = new WebView2();
        web.Dock = DockStyle.Fill;
        web.DefaultBackgroundColor = Color.FromArgb(252, 248, 242);
        Controls.Add(web);

        orbForm = new OrbForm();
        orbForm.Clicked += ExitOrb;

        Load += OnLoad;
        Activated += (s, e) => { if (trayUnread) SetTrayUnread(false); };
        FormClosed += (s, e) =>
        {
            if (orbForm != null && !orbForm.IsDisposed) orbForm.Close();
            if (trayIcon != null)
            {
                try { trayIcon.Visible = false; trayIcon.Dispose(); } catch { }
                trayIcon = null;
            }
            if (trayMenu != null)
            {
                try { trayMenu.Dispose(); } catch { }
                trayMenu = null;
            }
            if (unreadTrayIcon != null && !ReferenceEquals(unreadTrayIcon, normalTrayIcon))
            {
                try { unreadTrayIcon.Dispose(); } catch { }
            }
            unreadTrayIcon = null;
            normalTrayIcon = null;
        };
    }

    // 通用设置住在 config.json 的 desktop 段；每次用到时重读一次，控制台改完不用重启窗口。
    private bool ReadDesktopBool(string key, bool fallback)
    {
        try
        {
            string file = Path.Combine(root, "config.json");
            if (!File.Exists(file)) return fallback;
            string text = File.ReadAllText(file);
            Match m = Regex.Match(text, "\"" + key + "\"\\s*:\\s*(true|false)");
            if (!m.Success) return fallback;
            return m.Groups[1].Value == "true";
        }
        catch
        {
            return fallback;
        }
    }

    private string ReadDesktopString(string key, string fallback)
    {
        try
        {
            string file = Path.Combine(root, "config.json");
            if (!File.Exists(file)) return fallback;
            string text = File.ReadAllText(file);
            Match m = Regex.Match(text, "\"" + key + "\"\\s*:\\s*\"([^\"]*)\"");
            if (!m.Success) return fallback;
            string val = m.Groups[1].Value.Trim();
            return string.IsNullOrEmpty(val) ? fallback : val;
        }
        catch
        {
            return fallback;
        }
    }

    private void ReloadDesktopSettings()
    {
        closeToTray = ReadDesktopBool("closeToTray", true);
        notificationsEnabled = ReadDesktopBool("notifications", true);
    }

    // 开机自启：Windows 当前用户 Run 项，指向本便携版的 yuebai-chat.exe。
    private void SyncAutoStart()
    {
        try
        {
            bool autoStart = ReadDesktopBool("autoStart", false);
            using (RegistryKey key = Registry.CurrentUser.OpenSubKey(
                @"Software\Microsoft\Windows\CurrentVersion\Run", true))
            {
                if (key == null) return;
                if (autoStart)
                {
                    key.SetValue("YuebaiChat", "\"" + Application.ExecutablePath + "\"");
                }
                else if (key.GetValue("YuebaiChat") != null)
                {
                    key.DeleteValue("YuebaiChat", false);
                }
            }
        }
        catch
        {
            // 注册表不可写（极少数权限环境）时静默忽略，不影响主流程。
        }
    }

    private void SetupTray()
    {
        try
        {
            trayMenu = new ContextMenuStrip();
            trayMenu.Items.Add("打开月白chat", null, (s, e) => WakeToFront());
            trayMenu.Items.Add("退出", null, (s, e) => { isExiting = true; Close(); });
            trayIcon = new NotifyIcon();
            trayIcon.Icon = normalTrayIcon ?? Icon ?? SystemIcons.Application;
            trayIcon.Text = "月白chat";
            trayIcon.ContextMenuStrip = trayMenu;
            trayIcon.MouseClick += (s, e) => { if (e.Button == MouseButtons.Left) WakeToFront(); };
            trayIcon.BalloonTipClicked += (s, e) => WakeToFront();
            trayIcon.Visible = true;
        }
        catch
        {
            trayIcon = null;
        }
    }

    private void HideToTray()
    {
        if (isCompact) ToggleCompact();
        Hide();
        if (!trayHintShown && trayIcon != null)
        {
            trayHintShown = true;
            try
            {
                trayIcon.ShowBalloonTip(2500, "月白chat", "已缩到托盘，仍在后台运行；双击图标可以回来。", ToolTipIcon.None);
            }
            catch { }
        }
    }

    private void ShowMessageNotification(string title, string message)
    {
        ReloadDesktopSettings();
        if (!notificationsEnabled || trayIcon == null) return;
        if (Visible && WindowState != FormWindowState.Minimized && ContainsFocus) return;
        title = (title ?? "").Trim();
        if (title.Length == 0) title = "月白chat";
        if (title.Length > 50) title = title.Substring(0, 50);
        message = (message ?? "").Replace("\r", " ").Replace("\n", " ").Trim();
        if (message.Length > 120) message = message.Substring(0, 120) + "…";
        if (message.Length == 0) message = "发来一条新消息";
        try
        {
            trayIcon.ShowBalloonTip(4000, title, message, ToolTipIcon.None);
        }
        catch { }
        SetTrayUnread(true);
    }

    // 未读态：托盘图标右上角亮起暖橘圆点；窗口重新获得焦点或从托盘唤醒时恢复常规态。
    private void SetTrayUnread(bool unread)
    {
        trayUnread = unread;
        if (trayIcon == null) return;
        try
        {
            trayIcon.Icon = unread
                ? (unreadTrayIcon ?? normalTrayIcon ?? SystemIcons.Application)
                : (normalTrayIcon ?? SystemIcons.Application);
        }
        catch { }
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        bool systemClose = e.CloseReason == CloseReason.WindowsShutDown
            || e.CloseReason == CloseReason.TaskManagerClosing;
        if (!isExiting && !systemClose)
        {
            ReloadDesktopSettings();
            if (closeToTray)
            {
                e.Cancel = true;
                HideToTray();
                return;
            }
        }
        base.OnFormClosing(e);
    }

    protected override CreateParams CreateParams
    {
        get
        {
            CreateParams cp = base.CreateParams;
            cp.Style |= WS_MINIMIZEBOX | WS_MAXIMIZEBOX | WS_THICKFRAME;
            cp.ClassStyle |= CS_DROPSHADOW;
            return cp;
        }
    }

    // WM_NCCALCSIZE 已将非客户区边框归零，必须同步覆写 SizeFromClientSize / SetClientSizeCore，
    // 并拦截 WM_WINDOWPOSCHANGED 内 Form.RestoreWindowBoundsIfNecessary 按 WS_THICKFRAME 叠加边框的 SetBoundsCore 调用，
    // 防止每次最大化/最小化还原后窗口滚雪球变大。
    protected override Size SizeFromClientSize(Size clientSize)
    {
        return clientSize;
    }

    protected override void SetClientSizeCore(int x, int y)
    {
        SetBoundsCore(Left, Top, x, y, BoundsSpecified.Size);
    }

    protected override void SetBoundsCore(int x, int y, int width, int height, BoundsSpecified specified)
    {
        if (wmWindowPosChangedDepth > 0 && specified == BoundsSpecified.All)
        {
            return;
        }
        base.SetBoundsCore(x, y, width, height, specified);
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        try
        {
            int pref = DWMWCP_ROUND;
            DwmSetWindowAttribute(Handle, DWMWA_WINDOW_CORNER_PREFERENCE, ref pref, sizeof(int));
            int noBorder = DWMWA_COLOR_NONE;
            DwmSetWindowAttribute(Handle, DWMWA_BORDER_COLOR, ref noBorder, sizeof(int));
        }
        catch
        {
            // Windows 10 等旧版本不支持该属性，安全忽略
        }
    }

    protected override void OnSizeChanged(EventArgs e)
    {
        base.OnSizeChanged(e);
        bool isMax = WindowState == FormWindowState.Maximized;
        NotifyWinState(isMax);
    }

    private void NotifyWinState(bool maximized)
    {
        try
        {
            if (web != null && web.CoreWebView2 != null)
            {
                string json = maximized
                    ? "{\"type\":\"win-state\",\"maximized\":true}"
                    : "{\"type\":\"win-state\",\"maximized\":false}";
                web.CoreWebView2.PostWebMessageAsJson(json);
            }
        }
        catch { }
    }

    private void NotifyCompactState(bool compact)
    {
        try
        {
            if (web != null && web.CoreWebView2 != null)
            {
                string json = compact
                    ? "{\"type\":\"win-compact-state\",\"compact\":true}"
                    : "{\"type\":\"win-compact-state\",\"compact\":false}";
                web.CoreWebView2.PostWebMessageAsJson(json);
            }
        }
        catch { }
    }

    private void NotifyOrbState(bool orb)
    {
        try
        {
            if (web != null && web.CoreWebView2 != null)
            {
                string json = orb
                    ? "{\"type\":\"win-orb-state\",\"orb\":true}"
                    : "{\"type\":\"win-orb-state\",\"orb\":false}";
                web.CoreWebView2.PostWebMessageAsJson(json);
            }
        }
        catch { }
    }

    private bool IsPointVisible(Point pt, Size sz)
    {
        Rectangle r = new Rectangle(pt, sz);
        foreach (Screen scr in Screen.AllScreens)
        {
            if (scr.WorkingArea.IntersectsWith(r)) return true;
        }
        return false;
    }

    private void EnterOrb()
    {
        if (isOrb) return;
        isOrb = true;
        Rectangle wa = Screen.FromControl(this).WorkingArea;
        Point target = (savedOrbLocation != Point.Empty && IsPointVisible(savedOrbLocation, orbForm.Size))
            ? savedOrbLocation
            : new Point(wa.Right - orbForm.Width - 16, wa.Bottom - orbForm.Height - 84);

        orbForm.Location = target;
        orbForm.SetUnread(false);
        Hide();
        orbForm.Show();
        orbForm.Redraw();
        NotifyOrbState(true);
    }

    private void ExitOrb()
    {
        if (!isOrb) return;
        savedOrbLocation = orbForm.Location;
        isOrb = false;
        orbForm.SetUnread(false);
        orbForm.Hide();
        Show();
        Activate();
        BringToFront();
        NotifyOrbState(false);
    }

    private void ToggleCompact()
    {
        if (!isCompact)
        {
            if (WindowState == FormWindowState.Maximized)
            {
                WindowState = FormWindowState.Normal;
            }
            savedBounds = Bounds;
            MinimumSize = new Size(300, 420);
            Rectangle wa = Screen.FromControl(this).WorkingArea;
            int w = 340;
            int h = Math.Max(520, Math.Min(720, (int)(wa.Height * 0.74)));
            int x = wa.Right - w - 12;
            int y = wa.Top + (wa.Height - h) / 2;
            Bounds = new Rectangle(x, y, w, h);
            TopMost = true;
            isCompact = true;
            NotifyCompactState(true);
        }
        else
        {
            TopMost = false;
            MinimumSize = new Size(900, 640);
            if (savedBounds.Width >= 900 && savedBounds.Height >= 640)
            {
                Bounds = savedBounds;
            }
            else
            {
                Rectangle wa = Screen.FromControl(this).WorkingArea;
                int w = Math.Min(1240, wa.Width - 40);
                int h = Math.Min(840, wa.Height - 40);
                Bounds = new Rectangle(wa.Left + (wa.Width - w) / 2, wa.Top + (wa.Height - h) / 2, w, h);
            }
            isCompact = false;
            NotifyCompactState(false);
        }
    }

    private void WakeToFront()
    {
        SetTrayUnread(false);
        if (isOrb)
        {
            ExitOrb();
            SetForegroundWindow(Handle);
            return;
        }
        if (WindowState == FormWindowState.Minimized)
        {
            WindowState = FormWindowState.Normal;
        }
        Show();
        Activate();
        BringToFront();
        SetForegroundWindow(Handle);
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == WM_WAKEUP)
        {
            WakeToFront();
            return;
        }
        if (m.Msg == WM_NCCALCSIZE && m.WParam != IntPtr.Zero)
        {
            if (IsZoomed(Handle))
            {
                NCCALCSIZE_PARAMS ncp = (NCCALCSIZE_PARAMS)Marshal.PtrToStructure(m.LParam, typeof(NCCALCSIZE_PARAMS));
                Rectangle wa = Screen.FromHandle(Handle).WorkingArea;
                ncp.rgrc0.left = wa.Left;
                ncp.rgrc0.top = wa.Top;
                ncp.rgrc0.right = wa.Right;
                ncp.rgrc0.bottom = wa.Bottom;
                Marshal.StructureToPtr(ncp, m.LParam, false);
            }
            m.Result = IntPtr.Zero;
            return;
        }
        if (m.Msg == WM_NCHITTEST && WindowState == FormWindowState.Normal)
        {
            base.WndProc(ref m);
            int x = (short)((int)m.LParam & 0xFFFF);
            int y = (short)(((int)m.LParam >> 16) & 0xFFFF);
            Point pt = PointToClient(new Point(x, y));

            bool left = pt.X <= ResizeBorder;
            bool right = pt.X >= ClientSize.Width - ResizeBorder;
            bool top = pt.Y <= ResizeBorder;
            bool bottom = pt.Y >= ClientSize.Height - ResizeBorder;

            if (top && left) { m.Result = (IntPtr)HTTOPLEFT; return; }
            if (top && right) { m.Result = (IntPtr)HTTOPRIGHT; return; }
            if (bottom && left) { m.Result = (IntPtr)HTBOTTOMLEFT; return; }
            if (bottom && right) { m.Result = (IntPtr)HTBOTTOMRIGHT; return; }
            if (left) { m.Result = (IntPtr)HTLEFT; return; }
            if (right) { m.Result = (IntPtr)HTRIGHT; return; }
            if (top) { m.Result = (IntPtr)HTTOP; return; }
            if (bottom) { m.Result = (IntPtr)HTBOTTOM; return; }
            return;
        }
        if (m.Msg == WM_WINDOWPOSCHANGED)
        {
            wmWindowPosChangedDepth++;
            try { base.WndProc(ref m); }
            finally { wmWindowPosChangedDepth--; }
            return;
        }
        base.WndProc(ref m);
    }

    private void ApplyStartWindowState()
    {
        string startWin = ReadDesktopString("startWindow", "maximized");
        if (startWin == "maximized")
        {
            Rectangle wa = Screen.FromControl(this).WorkingArea;
            MaximizedBounds = new Rectangle(wa.Left, wa.Top, wa.Width, wa.Height);
            if (WindowState == FormWindowState.Maximized) WindowState = FormWindowState.Normal;
            WindowState = FormWindowState.Maximized;
        }
        else
        {
            WindowState = FormWindowState.Normal;
        }
    }

    protected override void OnShown(EventArgs e)
    {
        base.OnShown(e);
        ApplyStartWindowState();
        Activate();
        BringToFront();
    }

    private static bool PortOpen(int port, int timeoutMs)
    {
        try
        {
            using (var c = new TcpClient())
            {
                var t = c.ConnectAsync("127.0.0.1", port);
                if (!t.Wait(timeoutMs)) return false;
                return c.Connected;
            }
        }
        catch
        {
            return false;
        }
    }

    private void OnWebMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        string raw = e.WebMessageAsJson ?? "";
        if (raw.IndexOf("\"win-drag\"", StringComparison.Ordinal) >= 0)
        {
            ReleaseCapture();
            SendMessage(Handle, WM_NCLBUTTONDOWN, (IntPtr)HTCAPTION, IntPtr.Zero);
        }
        else if (raw.IndexOf("\"win-orb-unread\"", StringComparison.Ordinal) >= 0)
        {
            if (isOrb) orbForm.SetUnread(true);
        }
        else if (raw.IndexOf("\"win-orb-theme\"", StringComparison.Ordinal) >= 0)
        {
            orbForm.SetNight(raw.IndexOf("\"night\":true", StringComparison.Ordinal) >= 0);
        }
        else if (raw.IndexOf("\"win-orb\"", StringComparison.Ordinal) >= 0)
        {
            if (isOrb) ExitOrb();
            else EnterOrb();
        }
        else if (raw.IndexOf("\"win-compact\"", StringComparison.Ordinal) >= 0)
        {
            if (isOrb) ExitOrb();
            ToggleCompact();
        }
        else if (raw.IndexOf("\"win-min\"", StringComparison.Ordinal) >= 0)
        {
            WindowState = FormWindowState.Minimized;
        }
        else if (raw.IndexOf("\"win-max\"", StringComparison.Ordinal) >= 0)
        {
            if (isOrb) ExitOrb();
            if (isCompact) ToggleCompact();
            if (WindowState == FormWindowState.Maximized)
            {
                WindowState = FormWindowState.Normal;
            }
            else
            {
                Rectangle wa = Screen.FromControl(this).WorkingArea;
                MaximizedBounds = new Rectangle(0, 0, wa.Width, wa.Height);
                WindowState = FormWindowState.Maximized;
            }
        }
        else if (raw.IndexOf("win-notify|", StringComparison.Ordinal) >= 0)
        {
            try
            {
                string text = e.TryGetWebMessageAsString() ?? "";
                if (text.StartsWith("win-notify|", StringComparison.Ordinal))
                {
                    string[] parts = text.Split(new char[] { '|' }, 3);
                    ShowMessageNotification(parts.Length > 1 ? parts[1] : "月白chat", parts.Length > 2 ? parts[2] : "");
                }
            }
            catch { }
        }
        else if (raw.IndexOf("\"win-close\"", StringComparison.Ordinal) >= 0)
        {
            Close();
        }
    }

    private async void OnLoad(object sender, EventArgs e)
    {
        try
        {
            if (!PortOpen(4102, 400))
            {
                string node = Path.Combine(root, "runtime", "node.exe");
                string entry = Path.Combine(root, "src", "console", "main.js");

                if (!File.Exists(node) || !File.Exists(entry))
                {
                    MessageBox.Show(this,
                        "这个包不完整：缺 runtime\\node.exe 或 src\\console\\main.js。",
                        "月白chat", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return;
                }

                var psi = new ProcessStartInfo(node, "\"" + entry + "\" --no-open");
                psi.WorkingDirectory = root;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                Process.Start(psi);

                int waited = 0;
                while (waited < 20000 && !PortOpen(4102, 400))
                {
                    await Task.Delay(400);
                    waited += 400;
                }
                if (waited >= 20000)
                {
                    MessageBox.Show(this,
                        "控制台服务 20 秒内没起来。\n\n" +
                        "可能原因：端口 4102 被别的程序占了，或者 src\\ 里有语法错误。\n" +
                        "细节看 state\\bridge.log。",
                        "月白chat", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return;
                }
            }

            await web.EnsureCoreWebView2Async(null);
            web.CoreWebView2.WebMessageReceived += OnWebMessage;
            web.CoreWebView2.NavigationCompleted += (s, args) =>
            {
                NotifyWinState(WindowState == FormWindowState.Maximized);
                NotifyCompactState(isCompact);
                NotifyOrbState(isOrb);
            };
            web.CoreWebView2.Navigate(PageUrl);

            Activate();
            BringToFront();
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, "启动失败：\n" + ex, "月白chat",
                MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    [STAThread]
    public static void Main(string[] args)
    {
        bool createdNew;
        using (Mutex mutex = new Mutex(true, "Local\\YuebaiChatShellSingleInstance_v1", out createdNew))
        {
            if (!createdNew)
            {
                PostMessage(HWND_BROADCAST, WM_WAKEUP, IntPtr.Zero, IntPtr.Zero);
                return;
            }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new Shell());
            GC.KeepAlive(mutex);
        }
    }
}
