param([Parameter(Mandatory=$true)][string]$Helper)
# 仅供父夹具已核验的非交互窗口站使用。直接调用生产辅助业务，生产桌面准入保持原样。
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using System.Collections.Generic;
using System.Diagnostics;
public static class NativeClipboardBridge {
  const BindingFlags All=BindingFlags.Public|BindingFlags.NonPublic|BindingFlags.Instance|BindingFlags.Static;
  static Assembly assembly;
  static Type T(string name){return assembly.GetType("DeepSeek.Cua.Windows."+name,true);}
  static object Make(string name,params object[] arguments){return Activator.CreateInstance(T(name),All,null,arguments,null);}
  static object Property(object value,string name){return value.GetType().GetMethod("GetProperty",new[]{typeof(string)}).Invoke(value,new object[]{name});}
  static string Text(object value){return (string)value.GetType().GetMethod("GetString").Invoke(value,null);}
  static int Number(object value){return (int)value.GetType().GetMethod("GetInt32").Invoke(value,null);}
  static object Wait(object task){var pending=(Task)task;pending.GetAwaiter().GetResult();return pending.GetType().GetProperty("Result").GetValue(pending,null);}
  static void Dispose(object value){if(value==null)return;var method=value.GetType().GetMethod("DisposeAsync",All);if(method==null)return;
    var completion=method.Invoke(value,null);var task=(Task)completion.GetType().GetMethod("AsTask").Invoke(completion,null);task.GetAwaiter().GetResult();}
  public static void Run(string helper){
    assembly=Assembly.LoadFrom(helper);
    var config=T("PrivateEntry").GetField("Config",All).GetValue(null);
    var mta=Make("MtaDispatcher");var sta=Make("StaDispatcher",new object[]{"voxlock-clipboard-fixture"});
    var executor=Make("DesktopExecutor",mta,sta,null,sta,null);
    var state=Make("ClientState");var bridge=Make("DeviceBridge",executor,state,config,"clipboard-fixture");
    var read=T("PrivateEntry").GetMethod("Read",All);var write=T("PrivateEntry").GetMethod("Write",All);
    var operation=T("DeviceBridge").GetMethod("Auxiliary",All);var scopes=new HashSet<string>();
    using(var input=Console.OpenStandardInput())using(var output=Console.OpenStandardOutput()){
      try{for(;;){
        var message=read.Invoke(null,new object[]{input});if(message==null)break;
        var id=Text(Property(message,"request_id"));var op=Text(Property(message,"op"));
        var response=new Dictionary<string,object>{{"protocol_version",1},{"request_id",id}};
        try{
          if(Number(Property(message,"protocol_version"))!=1||id.Length<1||id.Length>128)throw new Exception("夹具协议无效");
          object result;
          if(op=="health")result=new Dictionary<string,object>{{"session_id",Process.GetCurrentProcess().SessionId}};
          else{
            var arguments=Property(message,"args");
            if(op!="clipboard"&&op!="material.metadata")throw new Exception("夹具拒绝其他操作");
            if(op=="material.metadata"){
              var section=Text(Property(arguments,"section"));if(section!="clipboard"&&section!="stop")throw new Exception("夹具拒绝其他资料");
              scopes.Add(Text(Property(arguments,"scope")));
            }
            result=Wait(operation.Invoke(bridge,new object[]{op,arguments,CancellationToken.None}));
          }
          response.Add("ok",true);response.Add("result",result);
        }catch(Exception error){response.Add("ok",false);response.Add("error",new Dictionary<string,object>{{"code","HELPER_ERROR"},{"message",error.GetBaseException().Message}});}
        write.Invoke(null,new object[]{output,response});
      }}finally{
        var clipboard=assembly.GetType("VoiceMaterialClipboard",true);
        foreach(var scope in scopes)clipboard.GetMethod("Stop").Invoke(null,new object[]{scope});
        // 此夹具仅借执行器创建线程上下文，没有创建输入监视器；真实线程在此回收。
        Dispose(mta);Dispose(sta);
      }
    }
  }
}
'@
[NativeClipboardBridge]::Run((Resolve-Path -LiteralPath $Helper).Path)
