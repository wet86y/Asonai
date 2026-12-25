//! 就绪探测专用匿名管道。动作线程只复制发送端，不读写旁路，也不等待旁路线程退出。
use serde_json::{json, Value};
use std::{
    fs::File,
    io::{self, Read, Write},
    os::windows::io::{AsRawHandle, FromRawHandle},
    process::Child,
    sync::mpsc::{self, SyncSender},
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{DuplicateHandle, DUPLICATE_SAME_ACCESS},
    System::{Pipes::CreatePipe, Threading::GetCurrentProcess},
};

fn pipe() -> io::Result<(File, File)> {
    let mut read = std::ptr::null_mut();
    let mut write = std::ptr::null_mut();
    // 两端均不可继承，只复制指定的子端，不向其他同时启动的进程泄露句柄。
    if unsafe { CreatePipe(&mut read, &mut write, std::ptr::null(), 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { (File::from_raw_handle(read), File::from_raw_handle(write)) })
}

fn duplicate(child: &Child, file: &File) -> io::Result<usize> {
    let mut handle = std::ptr::null_mut();
    if unsafe {
        DuplicateHandle(
            GetCurrentProcess(),
            file.as_raw_handle(),
            child.as_raw_handle(),
            &mut handle,
            0,
            0,
            DUPLICATE_SAME_ACCESS,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(handle as usize)
}

struct Query {
    bytes: Vec<u8>,
    deadline: Instant,
    caller: std::sync::Weak<()>,
    answer: SyncSender<Value>,
}

#[derive(Clone)]
pub(crate) struct Client(SyncSender<Query>);

impl Client {
    #[cfg(test)]
    pub(crate) fn fixture() -> (Self, File, File) {
        let (input, write) = pipe().unwrap();
        let (read, output) = pipe().unwrap();
        (Self::start(write, read).unwrap(), input, output)
    }

    pub(super) fn connect(child: &Child) -> io::Result<(Self, [usize; 2])> {
        let (input, write) = pipe()?;
        let (read, output) = pipe()?;
        let client = Self::start(write, read)?;
        Ok((
            client,
            [duplicate(child, &input)?, duplicate(child, &output)?],
        ))
    }

    fn start(mut write: File, mut read: File) -> io::Result<Self> {
        let (send, receive) = mpsc::sync_channel::<Query>(1);
        std::thread::Builder::new()
            .name("cua-readiness".into())
            .spawn(move || -> io::Result<()> {
                for query in receive {
                    if Instant::now() >= query.deadline || query.caller.upgrade().is_none() {
                        continue;
                    }
                    write.write_all(&(query.bytes.len() as u32).to_be_bytes())?;
                    write.write_all(&query.bytes)?;
                    let mut size = [0; 4];
                    read.read_exact(&mut size)?;
                    let len = u32::from_be_bytes(size) as usize;
                    // 回执只含请求编号、代次和状态，绝不接收预览或业务数据。
                    if !(1..=4096).contains(&len) {
                        break;
                    }
                    let mut bytes = vec![0; len];
                    read.read_exact(&mut bytes)?;
                    let Ok(reply) = serde_json::from_slice(&bytes) else {
                        break;
                    };
                    // 每次独占一个回传端。即使调用方已经超时，也先消费此帧再读取下一条。
                    let _ = query.answer.try_send(reply);
                }
                Ok(())
            })?;
        Ok(Self(send))
    }

    /// 只有核对成功才返回状态，区分原生明确不可用与传输未完成。
    pub(crate) fn query(
        &self,
        id: &str,
        args: &Value,
        deadline: Instant,
        live: impl Fn() -> bool,
    ) -> Option<&'static str> {
        let request =
            json!({"protocol_version":1,"request_id":id,"op":"desktop.execute","args":args});
        let Ok(bytes) = serde_json::to_vec(&request) else {
            return None;
        };
        if bytes.len() > super::MAX_REQUEST || !live() || Instant::now() >= deadline {
            return None;
        }
        let (answer, reply) = mpsc::sync_channel(1);
        // 调用方提前取消后，尚未写入的排队查询随之失效。
        let caller = std::sync::Arc::new(());
        if self
            .0
            .try_send(Query {
                bytes,
                deadline,
                caller: std::sync::Arc::downgrade(&caller),
                answer,
            })
            .is_err()
        {
            return None;
        }
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() || !live() {
                return None;
            }
            match reply.recv_timeout(remaining.min(Duration::from_millis(25))) {
                Ok(r)
                    if r["protocol_version"] == 1
                        && r["request_id"] == id
                        && r["ok"] == true
                        && r["result"]["generation"] == args["generation"]
                        && live()
                        && Instant::now() < deadline =>
                {
                    return match r["result"]["value"].as_str() {
                        Some("ready") => Some("ready"),
                        Some("listening") => Some("listening"),
                        Some("pending") => Some("pending"),
                        Some("unavailable") => Some("unavailable"),
                        _ => None,
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                _ => return None,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn readiness_late_wrong_and_broken_receipts_are_isolated() {
        let (client, mut input, mut output) = Client::fixture();
        let args = json!({"generation":"current","method":"programReady"});
        let (started, claimed) = mpsc::channel();
        let (release, resume) = mpsc::channel();
        let server = std::thread::spawn(move || {
            for id in ["late", "next", "wrong", "old", "broken"] {
                let mut prefix = [0; 4];
                input.read_exact(&mut prefix).unwrap();
                let mut bytes = vec![0; u32::from_be_bytes(prefix) as usize];
                input.read_exact(&mut bytes).unwrap();
                assert_eq!(
                    serde_json::from_slice::<Value>(&bytes).unwrap()["request_id"],
                    id
                );
                if id == "late" {
                    started.send(()).unwrap();
                    resume.recv_timeout(Duration::from_secs(5)).unwrap();
                }
                if id == "broken" {
                    output.write_all(&5000u32.to_be_bytes()).unwrap();
                    break;
                }
                let response = json!({"protocol_version":1,"ok":true,
                    "request_id":if id=="wrong" {"other"} else {id},
                    "result":{"generation":if id=="old" {"obsolete"} else {"current"},
                    "value":if id=="next" {"pending"} else {"ready"}}});
                let data = serde_json::to_vec(&response).unwrap();
                output
                    .write_all(&(data.len() as u32).to_be_bytes())
                    .unwrap();
                output.write_all(&data).unwrap();
            }
        });
        let query = |id: &str, ms| {
            client.query(
                id,
                &args,
                Instant::now() + Duration::from_millis(ms),
                || true,
            )
        };
        assert_eq!(query("late", 250), None);
        claimed.recv_timeout(Duration::from_secs(1)).unwrap();
        release.send(()).unwrap();
        assert_eq!(query("next", 2000), Some("pending"));
        for id in ["wrong", "old", "broken", "after"] {
            assert_eq!(query(id, 2000), None);
        }
        drop(client);
        server.join().unwrap();
    }

    #[test]
    fn readiness_cancelled_queue_entry_is_not_written() {
        let (client, mut input, mut output) = Client::fixture();
        let args = json!({"generation":"current","method":"programReady"});
        let (started, claimed) = mpsc::channel();
        let (release, resume) = mpsc::channel();
        let server = std::thread::spawn(move || {
            let mut prefix = [0; 4];
            input.read_exact(&mut prefix).unwrap();
            let mut bytes = vec![0; u32::from_be_bytes(prefix) as usize];
            input.read_exact(&mut bytes).unwrap();
            started.send(()).unwrap();
            resume.recv_timeout(Duration::from_secs(5)).unwrap();
            output.write_all(&[0, 0, 0, 2, b'{', b'}']).unwrap();
            assert_eq!(input.read(&mut prefix).unwrap(), 0);
        });
        let deadline = Instant::now() + Duration::from_secs(4);
        std::thread::scope(|scope| {
            let first = scope.spawn(|| client.query("first", &args, deadline, || true));
            claimed.recv_timeout(Duration::from_secs(2)).unwrap();
            // 第一次检查通过并进入队列，随后在第一笔回执到达前取消。
            let live = std::cell::Cell::new(true);
            assert_eq!(
                client.query("cancelled", &args, deadline, || live.replace(false)),
                None
            );
            release.send(()).unwrap();
            assert_eq!(first.join().unwrap(), None);
        });
        drop(client);
        server.join().unwrap();
    }
}
