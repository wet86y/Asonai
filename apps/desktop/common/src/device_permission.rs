//! 设备权限管理器的纯状态部分。系统认证、执行器启停和连接归属由调用方完成；
//! 这里只保证一次申请合并、旧连接不能结算新请求，以及管理员启动不能被原地降权。

/// 按操作严格校验权限消息。connection（连接代次）必须与外层受管任务一致。
pub(crate) fn valid_arguments(args: &serde_json::Value, expected: Option<u64>) -> bool {
    let Some(fields) = args.as_object() else {
        return false;
    };
    let connection = args["connection"]
        .as_u64()
        .is_some_and(|v| v > 0 && expected.is_none_or(|n| n == v));
    match args["action"].as_str() {
        Some("status" | "release") => fields.len() == 1,
        Some("request") => fields.len() == 2 && connection,
        Some("accept" | "cancel") => {
            fields.len() == 3 && connection && args["ticket"].as_u64().is_some_and(|v| v > 0)
        }
        _ => false,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    Standard,
    Requesting,
    Elevated,
    Releasing,
    Unavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    OnDemand,
    AdminStartup,
}

impl State {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Standard => "standard",
            Self::Requesting => "requesting",
            Self::Elevated => "elevated",
            Self::Releasing => "releasing",
            Self::Unavailable => "unavailable",
        }
    }
}
impl Source {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::OnDemand => "on_demand",
            Self::AdminStartup => "admin_startup",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Snapshot {
    pub state: State,
    pub source: Option<Source>,
    pub detail: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Begin {
    Start { ticket: u64 },
    Joined { ticket: u64 },
    AlreadyElevated,
    Unavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Answer {
    StartSystemCheck,
    Rejected,
    Stale,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Release {
    Releasing,
    RestartAsStandard,
    NotElevated,
    Busy,
}

#[derive(Debug)]
struct Pending {
    registered: std::time::Instant, // registered（登记时间），只限制登记到确认之间的等待。
    ticket: u64,
    connection: u64,
    system_check: bool,
}

#[derive(Debug)]
pub struct DevicePermission {
    state: State,
    source: Option<Source>,
    detail: String,
    ticket: u64,
    pending: Option<Pending>,
}

impl DevicePermission {
    pub fn expire_registration(&mut self) {
        if let Some(p) = &self.pending {
            if !p.system_check && p.registered.elapsed() >= std::time::Duration::from_secs(15) {
                self.disconnected(p.connection);
                self.detail = "设备权限登记已超时，未发起系统确认".into();
            }
        }
    }

    pub fn new() -> Self {
        Self {
            state: State::Standard,
            source: None,
            detail: String::new(),
            ticket: 0,
            pending: None,
        }
    }

    pub fn admin_startup(actual_elevated: bool) -> Self {
        Self {
            state: if actual_elevated {
                State::Elevated
            } else {
                State::Unavailable
            },
            source: actual_elevated.then_some(Source::AdminStartup),
            detail: if actual_elevated {
                String::new()
            } else {
                "管理员启动未取得已核验的管理员令牌".into()
            },
            ticket: 0,
            pending: None,
        }
    }

    pub fn snapshot(&self) -> Snapshot {
        Snapshot {
            state: self.state,
            source: self.source,
            detail: self.detail.clone(),
        }
    }

    pub(crate) fn pending_ticket(&self) -> Option<u64> {
        self.pending.as_ref().map(|p| p.ticket)
    }

    pub(crate) fn restored(&mut self, detail: String, healthy: bool, retained: bool) {
        self.pending = None;
        self.source = retained.then_some(Source::OnDemand);
        self.state = if healthy {
            State::Standard
        } else {
            State::Unavailable
        };
        self.detail = detail;
    }

    /// 同一实例的申请共用一个票号。连接代次只用于判断同一次申请的答复是否仍然有效。
    pub fn begin_request(&mut self, connection: u64) -> Begin {
        self.expire_registration();
        if self.release_unconfirmed() {
            return Begin::Unavailable;
        }
        if let Some(pending) = &self.pending {
            return Begin::Joined {
                ticket: pending.ticket,
            };
        }
        if self.state == State::Elevated {
            return Begin::AlreadyElevated;
        }
        // 上一次启动或系统确认失败保留 unavailable 供查询；用户再次明确申请时才重新尝试，不自动弹窗。
        if !matches!(self.state, State::Standard | State::Unavailable) {
            return Begin::Unavailable;
        }
        self.ticket = self.ticket.wrapping_add(1).max(1);
        self.pending = Some(Pending {
            ticket: self.ticket,
            connection,
            system_check: false,
            registered: std::time::Instant::now(),
        });
        self.state = State::Requesting;
        self.detail.clear();
        Begin::Start {
            ticket: self.ticket,
        }
    }

    /// 只有明确同意才进入 Windows UAC。同一票号不会再次启动系统确认。
    pub fn accept(&mut self, ticket: u64, connection: u64) -> Answer {
        self.expire_registration();
        let Some(pending) = self.pending.as_mut() else {
            return Answer::Stale;
        };
        if pending.ticket != ticket || pending.connection != connection {
            return Answer::Stale;
        }
        if pending.system_check {
            return Answer::Stale;
        }
        pending.system_check = true;
        Answer::StartSystemCheck
    }

    pub fn reject(&mut self, ticket: u64, connection: u64) -> Answer {
        let Some(pending) = &self.pending else {
            return Answer::Stale;
        };
        if pending.ticket != ticket || pending.connection != connection || pending.system_check {
            return Answer::Stale;
        }
        self.pending = None;
        self.state = State::Standard;
        self.detail = "用户拒绝设备管理员权限申请".into();
        Answer::Rejected
    }

    /// 系统确认成功后仍须由执行器报告健康，才进入 elevated。
    pub fn system_result(&mut self, ticket: u64, healthy: bool, detail: &str) {
        if self
            .pending
            .as_ref()
            .is_none_or(|p| p.ticket != ticket || !p.system_check)
        {
            return;
        }
        self.pending = None;
        if healthy {
            self.state = State::Elevated;
            self.source = Some(Source::OnDemand);
            self.detail.clear();
        } else {
            self.state = State::Unavailable;
            self.source = None;
            self.detail = detail.into();
        }
    }

    /// 此处取消未结算的旧申请。已提升宿主由设备权限服务在原连接退役时回收。
    pub fn disconnected(&mut self, connection: u64) {
        if self
            .pending
            .as_ref()
            .is_some_and(|p| p.connection == connection)
        {
            self.pending = None;
            self.state = State::Standard;
            self.detail = "原设备连接已失效，申请终止".into();
        }
    }

    pub fn release_unconfirmed(&self) -> bool {
        self.state == State::Unavailable && self.source == Some(Source::OnDemand)
    }

    pub fn begin_release(&mut self, busy: bool) -> Release {
        if self.state != State::Elevated && !self.release_unconfirmed() {
            return Release::NotElevated;
        }
        if self.source == Some(Source::AdminStartup) {
            return Release::RestartAsStandard;
        }
        if busy {
            return Release::Busy;
        }
        self.state = State::Releasing;
        Release::Releasing
    }

    pub fn release_finished(&mut self) {
        if self.state != State::Releasing {
            return;
        }
        self.state = State::Standard;
        self.source = None;
        self.detail.clear();
    }

    pub fn release_failed(&mut self, detail: &str) {
        if self.state != State::Releasing {
            return;
        }
        self.state = State::Unavailable;
        self.detail = detail.into();
    }
}

impl Default for DevicePermission {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn registration_expires_before_confirmation_only() {
        let mut p = DevicePermission::new();
        p.begin_request(1);
        p.pending.as_mut().unwrap().registered -= std::time::Duration::from_secs(16);
        assert_eq!(p.accept(1, 1), Answer::Stale);
        assert_eq!(p.begin_request(2), Begin::Start { ticket: 2 });
        assert_eq!(p.accept(2, 2), Answer::StartSystemCheck);
        p.pending.as_mut().unwrap().registered -= std::time::Duration::from_secs(16);
        p.expire_registration();
        p.system_result(2, true, "");
        assert_eq!(p.snapshot().state, State::Elevated);
    }

    #[test]
    fn permission_messages_bind_ticket_and_connection() {
        use serde_json::json;
        let accept = json!({"action":"accept","connection":3,"ticket":7});
        assert!(valid_arguments(&accept, Some(3)));
        assert!(!valid_arguments(&accept, Some(4)));
        assert!(!valid_arguments(
            &json!({"action":"accept","ticket":7}),
            None
        ));
        assert!(!valid_arguments(
            &json!({"action":"cancel","connection":3,"ticket":0}),
            None
        ));
        assert!(!valid_arguments(
            &json!({"action":"release","connection":3}),
            None
        ));
    }
    #[test]
    fn duplicate_request_merges_and_old_connection_cannot_settle_it() {
        let mut p = DevicePermission::new();
        assert_eq!(p.begin_request(1), Begin::Start { ticket: 1 });
        assert_eq!(p.begin_request(2), Begin::Joined { ticket: 1 });
        assert_eq!(p.accept(1, 2), Answer::Stale);
        assert_eq!(p.accept(1, 1), Answer::StartSystemCheck);
        p.disconnected(1);
        p.system_result(1, true, "");
        assert_eq!(p.snapshot().state, State::Standard);
    }

    #[test]
    fn rejection_never_starts_system_check_and_late_success_is_ignored() {
        let mut p = DevicePermission::new();
        p.begin_request(1);
        assert_eq!(p.reject(1, 1), Answer::Rejected);
        p.system_result(1, true, "");
        assert_eq!(p.snapshot().state, State::Standard);
        assert_eq!(p.accept(1, 1), Answer::Stale);
    }

    #[test]
    fn pending_cancellation_is_distinct_from_host_release() {
        let mut p = DevicePermission::new();
        p.begin_request(1);
        p.accept(1, 1);
        p.system_result(1, true, "");
        p.disconnected(1);
        assert_eq!(p.snapshot().state, State::Elevated);
        assert_eq!(p.begin_release(true), Release::Busy);
        assert_eq!(p.begin_release(false), Release::Releasing);
        p.release_finished();
        assert_eq!(p.snapshot().state, State::Standard);
    }

    #[test]
    fn unconfirmed_release_blocks_replacement_until_exit_is_confirmed() {
        let mut p = DevicePermission::new();
        p.begin_request(1);
        p.accept(1, 1);
        p.system_result(1, true, "");
        assert_eq!(p.begin_release(false), Release::Releasing);
        p.release_failed("未确认退出");
        assert!(p.release_unconfirmed());
        assert_eq!(p.begin_request(2), Begin::Unavailable);
        assert_eq!(p.begin_release(false), Release::Releasing);
        p.release_finished();
        assert_eq!(p.snapshot().source, None);
    }

    #[test]
    fn administrator_startup_is_not_released_in_place() {
        let mut p = DevicePermission::admin_startup(true);
        assert_eq!(p.begin_release(false), Release::RestartAsStandard);
        assert_eq!(p.snapshot().state, State::Elevated);
        assert_eq!(p.snapshot().source, Some(Source::AdminStartup));
    }

    #[test]
    fn explicit_retry_after_failure_is_allowed_but_never_automatic() {
        let mut p = DevicePermission::new();
        p.begin_request(1);
        p.accept(1, 1);
        p.system_result(1, false, "UAC 已取消");
        assert_eq!(p.snapshot().state, State::Unavailable);
        assert_eq!(p.begin_request(1), Begin::Start { ticket: 2 });
        assert_eq!(p.snapshot().state, State::Requesting);
    }
}
