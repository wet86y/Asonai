// 可选实机夹具。只在自己的测试窗口接收刷新键和文本，不注册系统热键。
using System;
using System.Drawing;
using System.IO;
using System.Windows.Forms;
using System.Runtime.InteropServices;
using System.Text;

sealed class ProgramInputForm : Form
{
    // WS_EX_NOACTIVATE（不激活窗口）防止自动化测试取走用户前台。
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams {
        get { var value=base.CreateParams; value.ExStyle|=0x08000000; return value; }
    }
    readonly Button start = new Button { Text="刷新", Location=new Point(12,12) };
    readonly Timer create = new Timer { Interval=150 };
    readonly Timer enable = new Timer { Interval=130 };
    readonly Timer exit = new Timer { Interval=45000 };
    TextBox editor;
    int round;

    ProgramInputForm()
    {
        Text="VoxLock 输入就绪测试";
        ClientSize=new Size(320,96);
        StartPosition=FormStartPosition.Manual;
        var area=Screen.PrimaryScreen.WorkingArea;
        Location=new Point(area.Right-Width,area.Bottom-Height);
        ShowInTaskbar=false;
        KeyPreview=true;
        Controls.Add(start);
        Shown+=delegate {
            start.Focus();
            File.WriteAllText("window.txt",Handle.ToInt64().ToString());
            System.Threading.ThreadPool.QueueUserWorkItem(delegate {
                Console.OpenStandardInput().ReadByte();
                if(!IsDisposed)BeginInvoke(new Action(Close));
            });
            exit.Start();
        };
        exit.Tick+=delegate { Close(); };
        KeyDown+=delegate(object sender,KeyEventArgs e) {
            if(e.KeyCode!=Keys.F5)return;
            e.SuppressKeyPress=true;
            File.AppendAllText("steps.txt","refresh\n");
            start.Focus();
            if(editor!=null)editor.Dispose();
            round++;
            create.Start();
        };
        create.Tick+=delegate {
            create.Stop();
            editor=new TextBox {AccessibleName="Fixture search",ReadOnly=true,ImeMode=ImeMode.Disable,Width=280,Location=new Point(12,52)};
            editor.TextChanged+=delegate {
                File.AppendAllText("input.txt",round+" "+(editor.Text=="7"?"ok":"unexpected "+editor.TextLength)+Environment.NewLine);
            };
            Controls.Add(editor);
            editor.Focus();
            File.AppendAllText("steps.txt","added\n");
            enable.Start();
        };
        enable.Tick+=delegate {
            enable.Stop();
            editor.ReadOnly=false;
            editor.Focus();
            File.AppendAllText("steps.txt","writable\n");
        };
    }

    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern IntPtr GetThreadDesktop(uint thread);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern bool GetUserObjectInformation(
        IntPtr handle,int index,StringBuilder value,int bytes,out int required);

    [STAThread] static void Main(string[] args)
    {
        var name=new StringBuilder(128);
        int needed;
        if(args.Length!=1||!args[0].StartsWith("VoxLockWait",StringComparison.Ordinal)||
           !GetUserObjectInformation(GetThreadDesktop(GetCurrentThreadId()),2,name,name.Capacity*2,out needed)||
           name.ToString()!=args[0])return;
        Application.ThreadException+=delegate(object sender,System.Threading.ThreadExceptionEventArgs error){
            File.AppendAllText("steps.txt",error.Exception.GetType().Name+"\n");
            Application.Exit();
        };
        Application.EnableVisualStyles();
        Application.Run(new ProgramInputForm());
    }
}
