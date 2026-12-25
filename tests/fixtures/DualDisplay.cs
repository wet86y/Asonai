// 仅在隔离轻客户端目录运行。使用自己的窗体，按屏移动，核对后台写入和局部图像。
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Row = System.Collections.Generic.Dictionary<string, object>;

class DualDisplay {
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point p);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
    static readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 8388608 };
    static readonly string root = AppDomain.CurrentDomain.BaseDirectory;
    static void Log(object o) { File.AppendAllText(Path.Combine(root,"dual.jsonl"),json.Serialize(o)+"\n"); }
    static void Check(bool ok, string reason) { if (!ok) throw new Exception(reason); }
    static int Num(object value) { return Convert.ToInt32(value); }

    sealed class Worker : IDisposable {
        Process p;
        BinaryReader input;
        BinaryWriter output;
        bool observation;
        string token = Guid.NewGuid().ToString("N")+Guid.NewGuid().ToString("N");
        int serial;
        string programOwner="dual-"+Guid.NewGuid().ToString("N"), programGeneration;
        public Worker(bool images) {
            observation = images;
            string app = Path.Combine(root,"client","app");
            var info = new ProcessStartInfo(Path.Combine(app,"VoiceTerminalDesktop.exe"),
                images ? "--screen-observation-worker" : "--device-worker") {
                UseShellExecute=false, RedirectStandardInput=true, RedirectStandardOutput=true,
                WorkingDirectory=root, CreateNoWindow=true };
            info.EnvironmentVariables[images ? "VOICE_OBSERVATION_TOKEN" : "VOICE_DEVICE_WORKER_TOKEN"] = token;
            info.EnvironmentVariables["VOICE_DEVICE_HELPER_PATH"] = Path.Combine(app,@"tools\dsh-cua\win-x64\dsh-cua-windows.exe");
            p = Process.Start(info);
            input = new BinaryReader(p.StandardOutput.BaseStream);
            output = new BinaryWriter(p.StandardInput.BaseStream);
        }
        void Send(object request) {
            var data = Encoding.UTF8.GetBytes(json.Serialize(request));
            output.Write(observation ? data.Length : System.Net.IPAddress.HostToNetworkOrder(data.Length));
            output.Write(data);
            output.Flush();
        }
        Row Next() {
            var size = input.ReadInt32();
            if (!observation) size = System.Net.IPAddress.NetworkToHostOrder(size);
            Check(size>0 && size<=8388608,"帧长度异常");
            var reply = (Row)json.DeserializeObject(Encoding.UTF8.GetString(input.ReadBytes(size)));
            if (reply.ContainsKey("ok") && !Equals(reply["ok"],true)) throw new Exception(json.Serialize(reply));
            return reply;
        }
        public void Open() {
            Send(new { protocol_version=2,request_id="start",operation="authenticate",token });
            Next();
        }
        public object Call(string op, object args) {
            var id = "dual-"+(++serial);
            Send(new {protocol_version=2,request_id=id,operation="desktop_helper_call",helper_request_id=id,
                helper_operation=op,helper_arguments=args,helper_timeout_ms=20000});
            var reply = (Row)((Row)Next()["data"])["helper_response"];
            Check(Equals(reply["ok"],true),op+" "+json.Serialize(reply));
            return reply["result"];
        }
        public object Program(string method, object fields) {
            var result=(Row)Call("desktop.execute",new {owner=programOwner,generation=programGeneration,method,@params=fields});
            programGeneration=(string)result["generation"];
            return result["value"];
        }
        public void Capture(Row display, Rectangle area, Color marker) {
            var rect = (Row)display["rect"];
            var region = new { x=area.Left-Num(rect["x"]),y=area.Top-Num(rect["y"]),width=area.Width,height=area.Height,
                reference_width=rect["width"],reference_height=rect["height"] };
            string cycle = Guid.NewGuid().ToString("N");
            Send(new {operation="open_region",request_id="open",cycle_id=cycle,token,monitor_id=display["monitor_id"],
                region,capture_audio=false,capture_images=true});
            var data = new MemoryStream();
            while (true) {
                var packet = Next();
                var bytes = input.ReadBytes(Num(packet["payload_bytes"]));
                if (!Equals(packet["kind"],"image")) continue;
                Check(Num(packet["offset"])==data.Length,"图片分块错序");
                data.Write(bytes,0,bytes.Length);
                if (data.Length==Num(packet["total"])) break;
            }
            Send(new {operation="stop",request_id="stop",cycle_id=cycle});
            data.Position=0;
            using (var bitmap = new Bitmap(data)) {
                int matches=0;
                for (int x=0;x<bitmap.Width;x+=12)
                    for(int y=0;y<bitmap.Height;y+=12) {
                        Color pixel=bitmap.GetPixel(x,y);
                        if (Math.Abs(pixel.R-marker.R)+Math.Abs(pixel.G-marker.G)+Math.Abs(pixel.B-marker.B)<42) matches++;
                    }
                Log(new {屏幕=display["monitor_id"],选区=region,图片字节=data.Length,标记命中=matches});
                Check(matches>20,"未命中自有窗体颜色");
            }
        }
        public void Dispose() {
            output.Close();
            if (!p.WaitForExit(5000)) { p.Kill(); p.WaitForExit(); throw new Exception("工作进程未按时退出"); }
            Check(p.ExitCode==0,"工作进程异常退出 "+p.ExitCode);
            p.Dispose();
        }
    }
    static int exitCode=1;
    [STAThread] static int Main() {
        SetProcessDpiAwarenessContext(new IntPtr(-4));
        using (var form = new Form { Text="VoxLock dual monitor test", Size=new Size(620,360), TopMost=true,
                StartPosition=FormStartPosition.CenterScreen, AutoScaleMode=AutoScaleMode.None }) {
            var edit = new TextBox { AccessibleName="VoxLock note",Location=new Point(20,30),Width=400 };
            form.Controls.Add(edit);
            form.Shown += delegate {
                var hwnd = form.Handle;
                var thread = new Thread(delegate() {
                    try {
                        using(var worker=new Worker(false)) {
                            worker.Open();
                            var app=(Row)worker.Program("getApp",new {selector=Process.GetCurrentProcess().MainModule.FileName});
                            string appHandle=(string)app["appHandle"],windowId=hwnd.ToInt64().ToString();
                            var displays=(object[])worker.Call("displays",new {});
                            Log(new {显示器=displays});
                            Check(displays.Length>=2,"未识别双屏");
                            Func<Row> observe=delegate {
                                var view=(Row)worker.Call("tree",new {target=new {windowId=hwnd.ToInt64()},includePixels=false});
                                var win=(Row)view["snapshot"];
                                Check(Num(win["processId"])==Process.GetCurrentProcess().Id && Convert.ToInt64(win["windowId"])==hwnd.ToInt64(),"窗口身份改变");
                                win["origin"]=((Row)view["cua"])["origin"];
                                return view;
                            };
                            foreach(Row display in displays.Cast<Row>().OrderByDescending(d=> (bool)d["primary"])) {
                                var rect=(Row)display["rect"];
                                int x=Num(rect["x"])+120,y=Num(rect["y"])+120;
                                var before=observe();
                                var state=(Row)worker.Program("getState",new {appHandle,windowId,maxElements=2000,maxDepth=25});
                                Check(state.ContainsKey("tree")&&!state.ContainsKey("projectNodes"),"程序观察重复返回结构化控件树");
                                var batch=(Row)worker.Program("batch",new {steps=new[]{new {method="getState",@params=new {appHandle,windowId,maxElements=2000,maxDepth=25}}},feedback=true});
                                var step=(Row)((object[])batch["completed_steps"])[0];
                                Check(Equals(((Row)step["result"])["snapshotId"],((Row)batch["observation"])["snapshotId"]),"末步骤观察快照未被批次反馈复用");
                                worker.Program("manageWindow",new {appHandle,windowId,operation="move",x,y});
                                Thread.Sleep(450);
                                var after=observe();
                                var win=(Row)after["snapshot"];
                                var bounds=(Row)win["rect"];
                                Log(new {屏幕=display["monitor_id"],请求点=new {x,y},实际位置=bounds,每英寸点数=GetDpiForWindow(hwnd)});
                                Check(Math.Abs(Num(bounds["x"])-x)<=16 && Math.Abs(Num(bounds["y"])-y)<=16,"窗口落点异常");
                                var note=(Row)worker.Program("findControl",new {appHandle,windowId,role="Edit",name="VoxLock note",timeoutMs=3000});
                                string text="屏幕测试 "+display["index"];
                                worker.Program("replaceTextVerified",new {appHandle,windowId,snapshotId=note["snapshotId"],elementId=note["elementId"],text,rollback=false});
                                Check((string)form.Invoke(new Func<string>(()=>edit.Text))==text,"后台写入读回失败");
                                var marker=(bool)display["primary"] ? Color.MediumSeaGreen : Color.RoyalBlue;
                                var area=(Rectangle)form.Invoke(new Func<Rectangle>(delegate {
                                    form.BackColor=marker; form.Refresh();
                                    return form.RectangleToScreen(new Rectangle(40,90,360,150));
                                }));
                                Thread.Sleep(300);
                                foreach(var point in new[]{area.Location,new Point(area.Right-1,area.Bottom-1)})
                                    Check(GetAncestor(WindowFromPoint(point),2)==hwnd,"选区被遮挡");
                                using(var capture=new Worker(true)) capture.Capture(display,area,marker);
                            }
                            worker.Program("releaseProgram",new {});
                        }
                        Log(new {通过=true}); exitCode=0;
                    } catch(Exception e) { Log(new {错误=e.ToString()}); }
                    finally { form.BeginInvoke(new Action(form.Close)); }
                });
                thread.IsBackground=true;thread.Start();
            };
            Application.Run(form);
        }
        return exitCode;
    }
}
