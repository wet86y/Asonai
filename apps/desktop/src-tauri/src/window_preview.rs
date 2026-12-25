//! 受权预览。原生执行器只公布当前目标，服务端决定唯一接收端。
use super::Desktop;
use serde_json::{json, Value};
use sha2::{Digest,Sha256};
use std::{
    sync::{Arc, OnceLock},
    time::Duration,
};
use tauri::{AppHandle, Emitter};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    sync::{mpsc, watch},
};
use voice_desktop_common::{
    device_helper::preview_events, device_privilege::Owner, ssh_device::SshMediaMessage,
    app_cast,
};

type Frame = (u64, u64, Arc<Vec<u8>>); // 本机预览编号、帧序号、内存图片
fn output() -> &'static watch::Sender<Frame> {
    static DATA: OnceLock<watch::Sender<Frame>> = OnceLock::new();
    DATA.get_or_init(|| watch::channel(Default::default()).0)
}
pub async fn next(id: u64, after: u64) -> Result<Vec<u8>, String> {
    let mut rx = output().subscribe();
    let frame = rx
        .wait_for(|(key, seq, _)| *key != id || *seq > after)
        .await
        .map_err(|_| "预览结束")?;
    if frame.0 != id {
        return Err("预览已更换".into());
    }
    let mut bytes = frame.1.to_be_bytes().to_vec();
    bytes.extend_from_slice(&frame.2);
    Ok(bytes)
}

struct View {
    app: AppHandle,
    id: u64,
    device: Value,
}
impl View {
    fn clear(&mut self) {
        if self.id != 0
            && output().send_if_modified(|current| {
                if current.0 != self.id {
                    return false;
                }
                *current = Default::default();
                true
            })
        {
            let _ = self.app.emit_to(
                "main",
                "voice-terminal:window-preview",
                json!({"id":self.id,"closed":true}),
            );
        }
        self.id = 0;
    }
    fn start(&mut self, source: &Value) {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        self.device=source.clone();
        self.id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        output().send_replace((self.id, 0, Default::default()));
        let _ = self.app.emit_to(
            "main",
            "voice-terminal:window-preview",
            json!({"id":self.id,"device":source}),
        );
    }
    fn failure(&self,code:&Value){let _=self.app.emit_to("main","voice-terminal:window-preview",json!({"id":self.id,"device":self.device,"failure":code}));}
    fn frame(&self, seq: u64, data: Vec<u8>) {
        output().send_if_modified(|frame| {
            if frame.0 != self.id || frame.1 >= seq || self.id == 0 {
                return false;
            }
            *frame = (self.id, seq, Arc::new(data));
            true
        });
    }
}
impl Drop for View {
    fn drop(&mut self) {
        self.clear();
    }
}

fn draw_bus()->&'static watch::Sender<(u64,u64)>{static BUS:OnceLock<watch::Sender<(u64,u64)>>=OnceLock::new();BUS.get_or_init(||watch::channel((0,0)).0)}
pub fn drawn(id:u64,sequence:u64)->Result<(),String>{let frame=output().borrow();if id==0||frame.0!=id||sequence==0||sequence>frame.1{return Err("预览绘制回执已过期".into())}draw_bus().send_replace((id,sequence));Ok(())}

fn visibility_bus() -> &'static watch::Sender<(u64, bool)> {
    static BUS: OnceLock<watch::Sender<(u64, bool)>> = OnceLock::new();
    BUS.get_or_init(|| watch::channel((0, true)).0)
}
pub fn visibility(id: u64, visible: bool) {
    visibility_bus().send_replace((id, visible));
}

type Tx = mpsc::Sender<Vec<u8>>;
type Rx = mpsc::Receiver<Vec<u8>>;
async fn session(app: AppHandle, owner: Owner, mut input: Rx, out: Tx) -> Option<()> {
    let mut visibility = visibility_bus().subscribe();
    let mut events = preview_events().subscribe();
    let mut view = View { app, id: 0,device:Value::Null };
    let mut target = Value::Null;
    let session_salt=rand::random::<[u8;16]>();
    let mut targets=std::collections::BTreeMap::<String,(String,u64,Value)>::new();
    let (resolved,mut resolutions)=mpsc::channel::<Value>(8);
    let mut draws=draw_bus().subscribe();
    let mut step = 0u64;
    let mut key = 0u64;
    let mut seq = 0u64;
    let mut busy = false;
    let mut visible = true;
    let paused = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let mut capture: Option<watch::Receiver<Option<(Vec<u8>,u32,u32)>>> = None;
    let send = |v: Value| out.try_send(v.to_string().into_bytes()).ok();
    loop {
        tokio::select! {
            _=draws.changed()=>{let(id,sequence)=*draws.borrow_and_update();if id==view.id {send(json!({"kind":"drawn","preview_id":key,"sequence":sequence}))?;} }
            Some(result)=resolutions.recv()=>{send(result)?;}

            _=visibility.changed()=>{
                let (id,shown)=*visibility.borrow_and_update();
                if id==view.id {
                    send(json!({"kind":"visible","preview_id":key,"visible":shown}))?;
                }
            }
            event=events.recv()=>{
                let (scope,task,window)=event.ok()?;
                if scope!=owner {continue}
                if window.is_null(){
                    send(json!({"kind":"finish","task":task}))?;
                } else {
                    if window != target {step+=1;}
                    target=window;
                    let window_key=format!("{:x}",Sha256::digest(format!("{session_salt:?}:{target}").as_bytes()));
                    if targets.len()>=64 {targets.clear();}
                    targets.insert(format!("{window_key}:{task}:{step}"),(task.clone(),step,target.clone()));
                    send(json!({"kind":"start","task":task,"step":step,"window_key":window_key}))?;
                }
            }
            packet=input.recv()=>{
                let packet=packet?;
                if packet.first()!=Some(&b'{'){
                    if packet.len()<18 {return None}
                    let id=u64::from_be_bytes(packet[..8].try_into().ok()?);
                    if id==key && view.id!=0 {
                        view.frame(u64::from_be_bytes(packet[8..16].try_into().ok()?),packet[16..].to_vec());
                        send(json!({"kind":"ack","preview_id":key}))?;
                    }
                    continue
                }
                let msg:Value=serde_json::from_slice(&packet).ok()?;
                if msg["kind"]=="resolve" {
                    let request=msg["id"].as_str()?.to_owned();
                    let entry=targets.get(&format!("{}:{}:{}",msg["window_key"].as_str()?,msg["task"].as_str()?,msg["step"].as_u64()?)).filter(|(task,index,_)|msg["task"]==*task&&msg["step"]==*index).cloned();
                    let sender=resolved.clone();
                    tokio::spawn(async move {
                        let result=tokio::task::spawn_blocking(move||{
                            let (_,_,target)=entry.ok_or("原窗口派发证据已失效")?;
                            let root=std::env::current_exe().ok().and_then(|path|path.parent().map(std::path::Path::to_owned)).ok_or("安装目录无效")?;
                            app_cast::resolve(&root,&target)
                        }).await;
                        let value=match result {Ok(Ok(document))=>json!({"kind":"resolved","id":request,"ok":true,"document":document}),Ok(Err(error))=>json!({"kind":"resolved","id":request,"ok":false,"code":app_cast::failure_code(&error)}),_=>json!({"kind":"resolved","id":request,"ok":false,"code":"capture_failed"})};
                        let _=sender.send(value).await;
                    });
                    continue
                }
                let id=msg["preview_id"].as_u64()?;
                match msg["kind"].as_str()? {
                    "route"=>{
                        let entry=targets.get(&format!("{}:{}:{}",msg["window_key"].as_str().unwrap_or(""),msg["task"].as_str().unwrap_or(""),msg["step"].as_u64().unwrap_or(0))).filter(|(task,index,_)|msg["task"]==*task&&msg["step"]==*index).cloned();
                        if msg["capture"]==true && entry.is_none(){send(json!({"kind":"lost","preview_id":id,"code":"target_changed"}))?;continue}
                        key=id;
                        busy=false;
                        visible=true;
                        paused.store(false,std::sync::atomic::Ordering::Release);
                        seq=0;
                        if msg["show"]==true {view.start(&msg["execution_device_id"])}
                        if msg["capture"]==true {
                            let (tx,rx)=watch::channel(None);
                            capture=Some(rx);
                            let window=entry?.2;
                            let local=msg["show"]==true;
                            let paused=paused.clone();
                            let document=msg["document"].as_str()?.to_owned();
                            let failures=resolved.clone();
                            std::thread::Builder::new().name("window-preview".into()).spawn(move||{
                                let root=std::env::current_exe().ok().and_then(|path|path.parent().map(std::path::Path::to_owned));
                                let result=root.ok_or_else(||"未安装投屏组件".to_owned()).and_then(|root|app_cast::preview(&root,window,&document,tx,local,paused));
                                if let Err(error)=result {let _=failures.blocking_send(json!({"kind":"lost","preview_id":id,"code":app_cast::failure_code(&error)}));}
                            }).ok()?;
                        }
                    }
                    "failure" if id==key=>{view.failure(&msg["code"]);}
                    "stop" if id==key=>{view.clear();capture=None;key=0;}
                    "ack" if id==key=>busy=false,
                    "visible" if id==key=>{
                        visible=msg["visible"]==true;
                        paused.store(!visible,std::sync::atomic::Ordering::Release);
                    }
                    _=>()
                }
            }
            changed=async {capture.as_mut().unwrap().changed().await}, if capture.is_some() && !busy && visible=>{
                if changed.is_err(){
                    capture=None;
                    continue
                }
                let(data,width,height)=capture.as_mut()?.borrow_and_update().clone()?;
                if seq==0 {send(json!({"kind":"ready","preview_id":key,"width":width,"height":height}))?;}
                if view.id==0 && data.len()+16>2*1024*1024 {continue}
                seq+=1;
                if view.id!=0 {view.frame(seq,data)}
                else {
                    let mut packet=key.to_be_bytes().to_vec();
                    packet.extend_from_slice(&seq.to_be_bytes());
                    packet.extend_from_slice(&data);
                    out.try_send(packet).ok()?;
                    busy=true;
                }
            }
        }
    }
}

pub async fn local(app: AppHandle, owner: Owner, args: Value) -> Option<()> {
    let port = u16::try_from(args["port"].as_u64()?).ok()?;
    let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .ok()?;
    stream
        .write_all(args["token"].as_str()?.as_bytes())
        .await
        .ok()?;
    let (mut reader, mut writer) = stream.into_split();
    let (tx, rx) = mpsc::channel(8);
    let (out, mut wire) = mpsc::channel::<Vec<u8>>(8);
    tokio::select! {
        _=session(app,owner,rx,out)=>(),
        _=async {
            loop {
                let size=reader.read_u32().await.ok()? as usize;
                if size==0 || size>2097152 {return None::<()>}
                let mut bytes=vec![0;size];
                reader.read_exact(&mut bytes).await.ok()?;
                tx.send(bytes).await.ok()?;
            }
        }=>(),
        _=async {
            while let Some(bytes)=wire.recv().await{
                writer.write_u32(bytes.len() as u32).await.ok()?;
                writer.write_all(&bytes).await.ok()?;
            }
            Some(())
        }=>()
    }
    None
}

async fn connected(state: Arc<Desktop>, app: AppHandle, owner: Owner, core: String) -> Option<()> {
    let Owner::Remote(c, e, _) = owner else {
        return None;
    };
    let channel = state
        .ssh_device
        .open_window_preview((c, e), Duration::from_secs(8))
        .await
        .ok()?;
    if channel.core_session_id != core {
        return None;
    }
    let (mut reader, mut writer, _guard) = channel.into_preview();
    let (tx, rx) = mpsc::channel(8);
    let (out, mut wire) = mpsc::channel::<Vec<u8>>(8);
    let (ping, mut pong) = mpsc::channel(2);
    tokio::select! {
        _=session(app,owner,rx,out)=>(),
        _=async {
            loop {
                match reader.receive().await.ok()? {
                    SshMediaMessage::Binary(data)=>tx.send(data).await.ok()?,
                    SshMediaMessage::Ping(data)=>ping.send(data).await.ok()?,
                    SshMediaMessage::Pong(_)=>(),
                    _=>return None::<()>
                }
            }
        }=>(),
        _=async {
            loop {
                tokio::select!{
                    Some(bytes)=wire.recv()=>writer.send_binary(&bytes).await.ok()?,
                    Some(bytes)=pong.recv()=>writer.send_pong(&bytes).await.ok()?,
                    else=>return None::<()>
                }
            }
        }=>()
    }
    None
}

/// 仅重连传输，不重放任何操作、目标或历史帧。外层任务租约释放时取消。
pub async fn remote(state: Arc<Desktop>, app: AppHandle, owner: Owner, core: String) {
    let mut delay = 1;
    loop {
        let began = std::time::Instant::now();
        connected(state.clone(), app.clone(), owner, core.clone()).await;
        if began.elapsed() > Duration::from_secs(30) {
            delay = 1;
        }
        tokio::time::sleep(Duration::from_secs(delay)).await;
        delay = (delay * 2).min(30);
    }
}
