using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;

public class Launcher
{
    public static void Main(string[] args)
    {
        string root = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
        string node = Path.Combine(root, "runtime", "node.exe");
        string entry = Path.Combine(root, "src", "console", "main.js");

        if (!File.Exists(node))
        {
            MessageBox.Show("缺少 runtime\\node.exe，这个包不完整。", "QQ-Lite",
                MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }
        if (!File.Exists(entry))
        {
            MessageBox.Show("缺少 src\\console\\main.js，这个包不完整。", "QQ-Lite",
                MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }

        // 这里只管把控制台拉起来就走人。单实例、拉桥、开浏览器都在 console/main.js 里，
        // 所以重复双击是安全的：第二个进程探到 4102 已经在跑就只开页面然后退出。
        try
        {
            // 参数原样透传，方便 qq-lite.exe --no-open 这种调试用法。
            string extra = "";
            if (args != null && args.Length > 0)
            {
                extra = " " + string.Join(" ", args);
            }
            var psi = new ProcessStartInfo(node, "\"" + entry + "\"" + extra);
            psi.WorkingDirectory = root;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            Process.Start(psi);
        }
        catch (Exception ex)
        {
            MessageBox.Show("启动失败：" + ex.Message, "QQ-Lite",
                MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }
}
