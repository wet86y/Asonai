//! 临时窗口辅助。独立消息类型只允许查询存活或请求本机确认窗口前置。
use super::*;
use std::sync::mpsc::{sync_channel, SyncSender};
use tokio::net::windows::named_pipe::NamedPipeClient;

#[derive(Serialize, Deserialize)]
#[serde(tag = "operation", deny_unknown_fields)]
enum WindowRequest {
    Ping {}, // Ping（核对提权进程）
    Focus {
        window_id: usize, // window_id（窗口编号）
        process_id: u32,  // process_id（进程编号）
        deadline: u64,    // deadline（系统启动以来的截止毫秒数）
    },
}

pub(super) async fn serve_windows(pipe: &mut NamedPipeClient) -> Result<(), String> {
    // 进入此处前已校验父进程、管道对端及管理员身份。绝不进入系统维护分支。
    write_frame(pipe, &true).await?;
    // 仅等候一次本机确认的窗口操作。查询不续期，父进程退出后读到断开即退出。
    let expires = tokio::time::Instant::now() + Duration::from_secs(90);
    while let Ok(Ok(request)) = tokio::time::timeout_at(expires, read_frame::<_, WindowRequest>(pipe)).await {
        let once = matches!(&request, WindowRequest::Focus { .. });
        let code: u32 = match request {
            WindowRequest::Ping {} => 1,
            WindowRequest::Focus {
                window_id,
                process_id,
                deadline,
            } => crate::focus_once::confirm(window_id, process_id, deadline).unwrap_or(44) as u32,
        };
        write_frame(pipe, &code).await?;
        if once { break; }
    }
    Ok(())
}

pub(crate) struct WindowSession(SyncSender<(WindowRequest, SyncSender<u32>)>);
impl WindowSession {
    pub(crate) fn start() -> Result<Self, &'static str> {
        let (tx, rx) = sync_channel::<(WindowRequest, SyncSender<u32>)>(1);
        let (ready, wait) = sync_channel(0);
        // 管道和运行时由同一线程独占。执行器销毁后发送端随之关闭。
        std::thread::Builder::new()
            .name("window-confirmation".into())
            .spawn(move || {
                let mut host = match Session::start(WINDOW_ARGUMENT) {
                    Ok(host) => host,
                    Err(error) => {
                        let _ = ready.send(Err(if error.starts_with("已取消") {
                            "系统授权已取消"
                        } else {
                            "授权失败"
                        }));
                        return;
                    }
                };
                let connected = host.runtime.block_on(async {
                    tokio::time::timeout(
                        Duration::from_secs(5),
                        read_frame::<_, bool>(&mut host.pipe),
                    )
                    .await
                });
                if !matches!(connected, Ok(Ok(true))) || ready.send(Ok(())).is_err() {
                    return;
                }
                let expires = Instant::now() + Duration::from_secs(90);
                while let Ok((request, reply)) = rx.recv_timeout(expires.saturating_duration_since(Instant::now())) {
                    let once = matches!(&request, WindowRequest::Focus { .. });
                    let result = host.runtime.block_on(async {
                        write_frame(&mut host.pipe, &request).await?;
                        read_frame::<_, u32>(&mut host.pipe).await
                    });
                    let Ok(code) = result else { break };
                    if reply.send(code).is_err() || once {
                        break;
                    }
                }
            })
            .map_err(|_| "授权失败")?;
        wait.recv_timeout(Duration::from_secs(90))
            .map_err(|err| match err {
                std::sync::mpsc::RecvTimeoutError::Timeout => "授权超时",
                _ => "授权失败",
            })??;
        Ok(Self(tx))
    }

    fn call(&self, request: WindowRequest, timeout: Duration) -> Option<u32> {
        let (tx, rx) = sync_channel(1);
        // 不让无响应的辅助进程无限期占用设备队列。
        self.0.try_send((request, tx)).ok()?;
        rx.recv_timeout(timeout).ok()
    }
    pub(crate) fn active(&self) -> bool {
        self.call(WindowRequest::Ping {}, Duration::from_secs(2)) == Some(1)
    }
    pub(crate) fn focus(
        &self,
        window_id: usize,
        process_id: u32,
        deadline: u64,
        timeout: Duration,
    ) -> Option<u32> {
        self.call(
            WindowRequest::Focus {
                window_id,
                process_id,
                deadline,
            },
            timeout,
        )
    }
}

#[test]
fn window_protocol_rejects_commands_and_maintenance() {
    for request in [
        serde_json::json!({"operation":"PrepareOpenSsh"}),
        serde_json::json!({"operation":"Ping","command":"bad"}),
        serde_json::json!({"operation":"Focus","window_id":1,"process_id":2,"deadline":3,"input":"bad"}),
    ] {
        assert!(serde_json::from_value::<WindowRequest>(request).is_err());
    }
}
