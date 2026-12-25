//! App Cast（官方应用投屏）：锁定助手拥有窗口归并、WGC 采集和帧率；此层只核验、传输像素。
use serde_json::{json,Value};
use sha2::{Digest,Sha256};
use std::{fs::{self,File,OpenOptions},io::{Read,Write},os::windows::{fs::OpenOptionsExt,process::CommandExt},path::Path,
    process::{Child,ChildStdin,Command,Stdio},sync::{Arc,atomic::{AtomicBool,Ordering},mpsc},time::Duration};
const LOCK:&str=include_str!("../../../../config/dsh/app-cast.lock.json");
const LIMIT:usize=8+1080*1080*4;

fn verified(root:&Path)->Result<(std::path::PathBuf,Vec<File>),String>{
    let lock:Value=serde_json::from_str(LOCK).map_err(|_|"投屏来源锁无效")?;
    let mut dir=root.to_owned();
    for part in ["tools","dsh-app-cast","win-x64"] {dir.push(part);let m=fs::symlink_metadata(&dir).map_err(|_|"未安装官方投屏组件")?;
        if crate::workspace::metadata_reparse(&m)||!m.is_dir(){return Err("投屏目录不符合要求".into())}}
    let mut held=Vec::new();
    let mut load=|name:&str,expected:&str|->Result<Vec<u8>,String>{
        let path=dir.join(name);let m=fs::symlink_metadata(&path).map_err(|_|"投屏组件缺件")?;
        if crate::workspace::metadata_reparse(&m)||!m.is_file(){return Err("投屏文件类型无效".into())}
        let mut f=OpenOptions::new().read(true).share_mode(1).open(path).map_err(|_|"投屏文件不能锁定")?;
        let mut data=Vec::new();(&mut f).take(16*1024*1024).read_to_end(&mut data).map_err(|_|"投屏文件不能读取")?;
        if format!("{:x}",Sha256::digest(&data))!=expected{return Err("官方投屏组件摘要不符".into())}held.push(f);Ok(data)
    };
    let bytes=load("app-cast-helper.json",lock["manifest_sha256"].as_str().ok_or("投屏清单未锁定")?)?;
    let manifest:Value=serde_json::from_slice(&bytes).map_err(|_|"投屏清单无效")?;
    for name in ["dsh-app-cast-helper.exe","DeepSeek-MIT.txt"]{load(name,manifest["files"][name].as_str().ok_or("投屏文件表缺项")?)?;}
    if fs::read_dir(&dir).map_err(|_|"投屏目录不可读")?.count()!=3{return Err("投屏目录含未知文件".into())}
    Ok((dir,held))
}
pub fn available(root:&Path)->bool{verified(root).is_ok()}

struct Process{child:Child,input:Option<ChildStdin>,job:crate::windows::Job,reader:Option<std::thread::JoinHandle<()>>,_held:Vec<File>,rx:Option<mpsc::Receiver<Vec<u8>>>}
impl Process{
    fn start(root:&Path)->Result<Self,String>{
        let(dir,held)=verified(root)?;let job=crate::windows::Job::new().map_err(|e|e.to_string())?;
        let mut command=Command::new(dir.join("dsh-app-cast-helper.exe"));
        command.current_dir(dir).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).creation_flags(0x08000000);
        let mut child=job.spawn(&mut command).map_err(|e|e.to_string())?;
        let input=child.stdin.take();let mut stdout=child.stdout.take().ok_or("投屏输出管道缺失")?;
        let(tx,rx)=mpsc::sync_channel(1);
        let reader=std::thread::spawn(move||loop{let mut size=[0;4];if stdout.read_exact(&mut size).is_err(){break}
            let len=u32::from_be_bytes(size) as usize;if len==0||len>LIMIT{break}let mut bytes=vec![0;len];
            if stdout.read_exact(&mut bytes).is_err()||tx.send(bytes).is_err(){break}});
        Ok(Self{child,input,job,reader:Some(reader),_held:held,rx:Some(rx)})
    }
    fn send(&mut self,message:Value)->Result<(),String>{let input=self.input.as_mut().ok_or("投屏输入已关闭")?;
        writeln!(input,"{message}").and_then(|_|input.flush()).map_err(|_|"投屏命令未送达".into())}
    fn receive(&self,wait:Duration)->Result<Option<Vec<u8>>,String>{match self.rx.as_ref().unwrap().recv_timeout(wait){
        Ok(data)=>Ok(Some(data)),Err(mpsc::RecvTimeoutError::Timeout)=>Ok(None),Err(_)=>Err("官方投屏助手已断开".into())}}
    fn reply(&self,id:&str)->Result<Value,String>{let end=std::time::Instant::now()+Duration::from_secs(10);
        while std::time::Instant::now()<end{if let Some(data)=self.receive(Duration::from_millis(100))?{
            let v:Value=serde_json::from_slice(&data).map_err(|_|"投屏控制回执无效")?;
            if v["id"]==id {return if v["ok"]==true{Ok(v["result"].clone())}else{Err(format!("官方投屏拒绝：{}",v["error"]["code"]))}}}}
        Err("官方投屏启动超时".into())}
}
impl Drop for Process{fn drop(&mut self){self.input.take();self.rx.take();self.job.terminate();let _=self.child.kill();let _=self.child.wait();if let Some(reader)=self.reader.take(){let _=reader.join();}}}

fn resolve_target(process:&mut Process,target:&Value)->Result<Option<(usize,Value)>,String>{
    let window=target["window_id"].as_u64().ok_or("投屏窗口编号缺失")?;
    let original=crate::native_screen::window_identity(window as usize as _)?;
    if original["processId"]!=target["process_id"]||original["className"]!=target["class_name"]{return Err("投屏目标身份变化".into())}
    process.send(json!({"id":"resolve","op":"resolveWindow","windowId":window.to_string(),"minWindowSize":80}))?;
    let resolved=process.reply("resolve")?;
    let Some(id)=resolved["windowId"].as_str() else{return Ok(None)};
    let native=id.parse::<usize>().map_err(|_|"官方投屏窗口编号无效")?;
    let identity=crate::native_screen::window_identity(native as _)?;
    if identity["processId"]!=target["process_id"]{return Err("归并投屏窗口不属于原操作进程".into())}
    Ok(Some((native,identity)))
}
fn document_key(native:usize,identity:&Value)->String{format!("{:x}",Sha256::digest(format!("{native}:{}:{}",identity["processId"],identity["className"]).as_bytes()))}
pub fn failure_code(error:&str)->&'static str{if error.contains("未安装")||error.contains("缺件"){"component_missing"}else if error.contains("摘要")||error.contains("来源锁"){"component_mismatch"}else if error.contains("身份")||error.contains("目标"){"target_changed"}else if error.contains("permission")||error.contains("交互式")||error.contains("权限"){"permission_denied"}else{"capture_failed"}}
/// resolve（解析）：只返回不透明文档编号，窗口句柄始终留在执行设备。
pub fn resolve(root:&Path,target:&Value)->Result<Option<String>,String>{
    let mut process=Process::start(root)?;
    let Some((native,identity))=resolve_target(&mut process,target)? else{return Ok(None)};
    Ok(Some(document_key(native,&identity)))
}

pub fn preview(root:&Path,target:Value,expected:&str,frames:tokio::sync::watch::Sender<Option<(Vec<u8>,u32,u32)>>,local:bool,paused:Arc<AtomicBool>)->Result<(),String>{
    let mut process=Process::start(root)?;
    let(native,identity)=resolve_target(&mut process,&target)?.ok_or("投屏文档身份已变化")?;
    if document_key(native,&identity)!=expected{return Err("投屏文档身份已变化".into())}
    let id=native.to_string();
    process.send(json!({"id":"start","op":"start","cast":"preview","tx":"preview","windowId":id,"frameRate":15,
        "resizeSettleMs":120,"connectTimeoutMs":10000}))?;
    process.reply("start")?;
    let runtime=crate::native_screen::ScreenCaptureRuntime::default();let mut previous=false;
    while !frames.is_closed(){
        crate::native_screen::require_interactive_desktop()?;
        let now=crate::native_screen::window_identity(native as _)?;
        if now["processId"]!=identity["processId"]||now["className"]!=identity["className"]{return Err("投屏窗口身份失效".into())}
        let hidden=paused.load(Ordering::Acquire);
        if hidden!=previous{process.send(json!({"id":"viewport","op":"viewport","cast":"preview","value":{"type":"viewport","requestId":"view","viewport":{"version":1,"width":1080,"height":1080,"visible":!hidden}}}))?;previous=hidden;}
        let Some(data)=process.receive(Duration::from_millis(100))? else{continue};
        if data.first()==Some(&b'{'){let v:Value=serde_json::from_slice(&data).map_err(|_|"投屏事件无效")?;
            if v["event"]=="ended"{return Err(format!("官方投屏结束：{}",v["reason"]))}continue}
        if hidden{continue}
        let(width,height,pixels)=decode(&data)?;
        let output=if local{rgba(data)}
            else{crate::native_screen::preview_jpeg(&runtime,pixels,width as i32,height as i32)?};
        if frames.send(Some((output,width,height))).is_err(){break}
    }Ok(())
}
fn decode(data:&[u8])->Result<(u32,u32,&[u8]),String>{
    if data.len()<8{return Err("投屏像素头不完整".into())}let w=u32::from_be_bytes(data[..4].try_into().unwrap());let h=u32::from_be_bytes(data[4..8].try_into().unwrap());
    if !(1..=1080).contains(&w)||!(1..=1080).contains(&h)||data.len()!=8+w as usize*h as usize*4{return Err("投屏像素尺寸无效".into())}Ok((w,h,&data[8..]))
}
#[cfg(test)]mod tests{#[test]fn pixel_packet_is_bounded(){assert!(super::decode(&[0;8]).is_err());assert!(super::decode(&[0,0,0,1,0,0,0,1,1,2,3,4]).is_ok());assert!(super::decode(&[0,0,0,1,0,0,0,1]).is_err());}}

fn rgba(mut data:Vec<u8>)->Vec<u8>{for pixel in data[8..].chunks_exact_mut(4){pixel.swap(0,2);pixel[3]=255;}data}
#[test]fn pixels_use_rgba_for_the_existing_canvas(){assert_eq!(rgba(vec![0,0,0,1,0,0,0,1,3,2,1,77]),vec![0,0,0,1,0,0,0,1,1,2,3,255]);}

/// 仅在交互桌面显式运行。只捕获本进程创建的临时空白窗口。
#[test]
#[ignore = "需要可交互的微软桌面"]
fn official_preview_synthetic_window() {
    use windows_sys::Win32::UI::WindowsAndMessaging::*;
    use std::time::{Instant,Duration};
    use std::ptr::null_mut;
    // SAFETY: 测试窗口仅在所属线程创建、泵送消息和销毁。
    unsafe {
        let class="STATIC\0".encode_utf16().collect::<Vec<_>>();
        let text="VoxLock 窗口预览自检\0".encode_utf16().collect::<Vec<_>>();
        let window=CreateWindowExW(WS_EX_NOACTIVATE,class.as_ptr(),text.as_ptr(),
            WS_OVERLAPPEDWINDOW,80,80,480,300,null_mut(),null_mut(),null_mut(),null_mut());
        assert!(!window.is_null());
        ShowWindow(window,SW_SHOWNOACTIVATE);
        let info=crate::native_screen::window_identity(window).unwrap();
        for local in [true,false] {
            let target=serde_json::json!({"window_id":window as usize,"process_id":info["processId"],"class_name":info["className"]});
            let (tx,rx)=tokio::sync::watch::channel(None);
            let start=Instant::now();
            let root=std::path::Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(3).unwrap().join(".local/build");
            let thread=std::thread::spawn(move||{let document=resolve(&root,&target)?.ok_or("未解析出夹具文档窗口")?;preview(&root,target,&document,tx,local,Default::default())});
            let mut msg=MSG::default();
            while !thread.is_finished() && start.elapsed()<Duration::from_secs(5) && rx.borrow().is_none() {
                while PeekMessageW(&mut msg,null_mut(),0,0,PM_REMOVE)!=0 {
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            let frame=rx.borrow().clone();
            drop(rx);
            // 同进程窗口查询会同步发送消息，等待捕获线程退出时仍需泵送。
            while !thread.is_finished() && start.elapsed()<Duration::from_secs(10) {
                while PeekMessageW(&mut msg,null_mut(),0,0,PM_REMOVE)!=0 {
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            assert!(thread.is_finished(),"预览会话未释放");
            thread.join().unwrap().unwrap();
            let(frame,width,height)=frame.expect("未收到预览帧");
            assert!(width<=1080&&height<=1080);
            if local {
                let w=u32::from_be_bytes(frame[..4].try_into().unwrap());
                let h=u32::from_be_bytes(frame[4..8].try_into().unwrap());
                assert_eq!(frame.len(),8+4*(w*h) as usize);
            } else {assert!(frame.starts_with(&[255,216]))}
        }
        DestroyWindow(window);
    }
}
