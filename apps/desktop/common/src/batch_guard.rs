//! BatchSession（批次中止登记表）只属于一个受管进程或已认证连接，不跨代继承。
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Weak,
    },
    time::{Duration, Instant},
};

#[derive(Clone, Debug)]
pub struct BatchGuard {
    cancelled: Arc<AtomicBool>, // 原批次中止标记
    shutdown: Arc<AtomicBool>,  // 整个连接的退出标记
}

impl PartialEq for BatchGuard {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.cancelled, &other.cancelled)
    }
}

impl BatchGuard {
    pub(crate) fn stopped(&self) -> bool {
        self.cancelled.load(Ordering::Acquire) || self.shutdown.load(Ordering::Acquire)
    }
}

#[derive(Default)]
pub(crate) struct BatchSession {
    shutdown: Arc<AtomicBool>,
    active: HashMap<(String, u64), Weak<AtomicBool>>, // 任务编号和原连接内序号
    early: HashMap<String, Instant>,                  // 本机不同请求线程可能先提交中止
}

impl BatchSession {
    pub(crate) fn new(shutdown: Arc<AtomicBool>) -> Self {
        Self {
            shutdown,
            active: HashMap::new(),
            early: HashMap::new(),
        }
    }

    fn prune(&mut self) {
        self.active.retain(|_, entry| entry.strong_count() > 0);
        self.early
            .retain(|_, at| at.elapsed() < Duration::from_secs(120));
    }

    pub(crate) fn register(&mut self, id: &str, sequence: u64) -> BatchGuard {
        self.prune();
        let key = (id.to_owned(), sequence);
        let duplicate = self.active.contains_key(&key);
        let cancelled = Arc::new(AtomicBool::new(
            duplicate || self.early.remove(id).is_some(),
        ));
        if !duplicate {
            self.active.insert(key, Arc::downgrade(&cancelled));
        }
        BatchGuard {
            cancelled,
            shutdown: self.shutdown.clone(),
        }
    }

    pub(crate) fn cancel(&mut self, id: &str, sequence: u64) {
        self.prune();
        if let Some(flag) = self
            .active
            .get(&(id.to_owned(), sequence))
            .and_then(Weak::upgrade)
        {
            flag.store(true, Ordering::Release);
        } else if sequence == 0 {
            self.early.insert(id.to_owned(), Instant::now());
        }
    }
}

impl Drop for BatchSession {
    fn drop(&mut self) {
        for flag in self.active.values().filter_map(Weak::upgrade) {
            flag.store(true, Ordering::Release);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancellation_scope_and_queue_order() {
        let mut session = BatchSession::default();
        session.cancel("early", 0);
        assert!(session.register("early", 0).stopped());
        let original = session.register("a", 5);
        let other = session.register("b", 6);
        session.cancel("a", 4);
        assert!(!original.stopped());
        session.cancel("a", 5);
        session.cancel("a", 5);
        assert!(original.stopped() && !other.stopped());
        drop(session);
        assert!(other.stopped());
        let stop = Arc::new(AtomicBool::new(false));
        let mut next = BatchSession::new(stop.clone());
        let current = next.register("a", 5);
        assert!(!current.stopped());
        stop.store(true, Ordering::Release);
        assert!(current.stopped());
    }
}
