//! 全局快捷键和按键序列。普通组合键由系统仲裁；序列只在框选启用期间匹配物理按压。
use super::win;
#[cfg(test)]
use super::HOTKEY_ID;
use std::ptr::null_mut;
use windows_sys::Win32::{
    Foundation::HWND,
    UI::Input::{self, KeyboardAndMouse::*},
};

const INTERVAL_MS: u32 = 350; // 相邻两步从释放到下次按下的最长间隔。
#[cfg(test)]
const MAX_STEPS: usize = 4;
const MODIFIERS: [(u16, u32); 3] = [
    (VK_CONTROL, MOD_CONTROL),
    (VK_SHIFT, MOD_SHIFT),
    (VK_MENU, MOD_ALT),
];
const PHYSICAL_MODIFIERS: [u16; 8] = [
    VK_LCONTROL,
    VK_RCONTROL,
    VK_LSHIFT,
    VK_RSHIFT,
    VK_LMENU,
    VK_RMENU,
    VK_LWIN,
    VK_RWIN,
];

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
struct Stroke {
    modifiers: u32,
    key: u16,
}

fn modifier(key: u16) -> u32 {
    match key {
        VK_CONTROL | VK_LCONTROL | VK_RCONTROL => MOD_CONTROL,
        VK_SHIFT | VK_LSHIFT | VK_RSHIFT => MOD_SHIFT,
        VK_MENU | VK_LMENU | VK_RMENU => MOD_ALT,
        VK_LWIN | VK_RWIN => MOD_WIN,
        _ => 0,
    }
}

fn key_code(name: &str) -> Option<u16> {
    let bytes = name.as_bytes();
    if bytes.len() == 1 && bytes[0].is_ascii_alphanumeric() {
        return Some(bytes[0].into());
    }
    if let Some([digit]) = bytes.strip_prefix(b"NUMPAD") {
        if digit.is_ascii_digit() {
            return Some(VK_NUMPAD0 + u16::from(digit - b'0'));
        }
    }
    if let Some(n) = name
        .strip_prefix('F')
        .and_then(|s| s.parse::<u16>().ok())
        .filter(|n| (1..=11).contains(n))
    {
        return Some(VK_F1 + n - 1);
    }
    Some(match name {
        "CTRL" => VK_CONTROL,
        "SHIFT" => VK_SHIFT,
        "ALT" => VK_MENU,
        "SPACE" => VK_SPACE,
        "ENTER" => VK_RETURN,
        "TAB" => VK_TAB,
        "BACKSPACE" => VK_BACK,
        "HOME" => VK_HOME,
        "END" => VK_END,
        "PAGEUP" => VK_PRIOR,
        "PAGEDOWN" => VK_NEXT,
        "LEFT" => VK_LEFT,
        "RIGHT" => VK_RIGHT,
        "UP" => VK_UP,
        "DOWN" => VK_DOWN,
        "INSERT" => VK_INSERT,
        "DELETE" => VK_DELETE,
        _ => return None,
    })
}

impl Stroke {
    fn parse(text: &str) -> Result<Self, String> {
        let mut parts = text.split('+').map(|s| s.trim().to_ascii_uppercase());
        let key = key_code(&parts.next_back().unwrap_or_default()).ok_or("不支持这个按键。")?;
        let mut modifiers = 0;
        for part in parts {
            let bit = key_code(&part).map(modifier).unwrap_or(0);
            if bit == 0 || modifiers & bit != 0 || modifier(key) == bit {
                return Err("组合键应由修饰键和一个主键组成。".into());
            }
            modifiers |= bit;
        }
        if modifiers == MOD_ALT && matches!(key, VK_TAB | VK_F4)
            || modifiers == (MOD_ALT | MOD_CONTROL) && key == VK_DELETE
        {
            return Err("该组合由系统处理，请录制其他按键。".into());
        }
        Ok(Self { modifiers, key })
    }
    fn held(self) -> bool {
        let down = |k: u16| unsafe { GetAsyncKeyState(k.into()) < 0 };
        down(self.key)
            && MODIFIERS
                .iter()
                .all(|&(k, bit)| self.modifiers & bit == 0 || down(k))
    }
}

#[derive(Clone, Debug)]
pub struct Hotkey(Vec<Stroke>);

impl Hotkey {
    // 用户将复制组合键设为全局快捷键时，不能由兼容复制递归触发自身。
    pub(super) fn copy_key(&self) -> u16 {
        if self.0.iter().any(|stroke| stroke.key == 0x43 && stroke.modifiers == MOD_CONTROL) {
            VK_INSERT
        } else {
            0x43
        }
    }
    pub(super) fn is_sequence(&self) -> bool {
        self.0.len() > 1
    }
    pub fn double(text: &str) -> Result<Self, String> {
        let (first, second) = text.split_once(',').ok_or("请双击触发键")?;
        let stroke = Stroke::parse(first)?;
        if stroke != Stroke::parse(second)? {
            return Err("请连续按两次相同的快捷键。".into());
        }
        let binding = Self(vec![stroke, stroke]);
        Ok(binding)
    }
    #[cfg(test)]
    pub fn parse(text: &str) -> Result<Self, String> {
        if text.len() > 128 {
            return Err("快捷键过长。".into());
        }
        let strokes = text
            .split(',')
            .map(Stroke::parse)
            .collect::<Result<Vec<_>, _>>()?;
        if strokes.len() > MAX_STEPS {
            return Err("快捷键最多包含四步。".into());
        }
        if strokes.len() == 1 && modifier(strokes[0].key) != 0 { return Err("请双击触发键".into()); }
        if strokes.len() == 1
            && strokes[0].modifiers == 0
            && !(VK_F1..=VK_F11).contains(&strokes[0].key)
        {
            return Err("单步请使用组合键或 F1 至 F11；普通键和单独的修饰键可以连按。".into());
        }
        Ok(Self(strokes))
    }
    pub(super) fn held(&self) -> bool {
        self.0.last().unwrap().held()
    }
    #[cfg(test)]
    fn register_single(&self, hwnd: HWND) -> Result<(), String> {
        let stroke = self.0[0];
        win(
            unsafe {
                RegisterHotKey(
                    hwnd,
                    HOTKEY_ID,
                    stroke.modifiers | MOD_NOREPEAT,
                    stroke.key.into(),
                )
            },
            "无法注册框选快捷键，请检查是否被其他程序占用",
        )
    }
    pub fn probe(&self) -> Result<(), String> {
        #[cfg(test)]
        if !self.is_sequence() {
            self.register_single(null_mut())?;
            unsafe { UnregisterHotKey(null_mut(), HOTKEY_ID); }
            return Ok(());
        }
        if self.is_sequence() {
            // 使用短线程，探测不改变桌面主线程的缩放感知上下文。
            let key = self.clone();
            std::thread::Builder::new().name("selection-hotkey-probe".into()).spawn(move || -> Result<(), String> {
                let identity = |device: Input::RAWINPUTDEVICE| (device.dwFlags, device.hwndTarget as usize);
                let previous = keyboard_target()?.map(identity);
                drop(super::InputWindow::new(&key)?);
                if keyboard_target()?.map(identity) != previous {
                    return Err("探测后原始键盘注册未能恢复，请重新启用框选。".into());
                }
                Ok(())
            }).map_err(|error| error.to_string())?.join()
                .map_err(|_| "框选快捷键探测线程已中断。".to_string())??;
        }
        Ok(())
    }
}

// Windows 每个进程、每种原始输入设备只有一个接收窗口。保存原键盘目标，退出时恢复。
pub(super) fn keyboard_target() -> Result<Option<Input::RAWINPUTDEVICE>, String> {
    let mut count = 0;
    let size = size_of::<Input::RAWINPUTDEVICE>() as u32;
    if unsafe { Input::GetRegisteredRawInputDevices(null_mut(), &mut count, size) } == u32::MAX {
        return Err("无法读取原始键盘注册状态。".into());
    }
    if count == 0 {
        return Ok(None);
    }
    let mut devices = vec![Input::RAWINPUTDEVICE::default(); count as usize];
    let n = unsafe { Input::GetRegisteredRawInputDevices(devices.as_mut_ptr(), &mut count, size) };
    if n == u32::MAX {
        return Err("读取原始键盘注册时设备状态发生变化。".into());
    }
    Ok(devices
        .into_iter()
        .take(n as usize)
        .find(|d| d.usUsagePage == 1 && d.usUsage == 6))
}

pub(super) enum KeyboardRegistration {
    #[cfg(test)]
    Single,
    Sequence(Option<Input::RAWINPUTDEVICE>),
}
impl KeyboardRegistration {
    pub(super) fn bind(_key: &Hotkey, hwnd: HWND) -> Result<Self, String> {
        #[cfg(test)]
        if _key.0.len() == 1 {
            _key.register_single(hwnd)?;
            return Ok(Self::Single);
        }
        let previous = keyboard_target()?;
        let device = Input::RAWINPUTDEVICE {
            usUsagePage: 1,
            usUsage: 6,
            dwFlags: Input::RIDEV_INPUTSINK,
            hwndTarget: hwnd,
        };
        win(
            unsafe { Input::RegisterRawInputDevices(&device, 1, size_of_val(&device) as u32) },
            "注册框选连按输入",
        )?;
        Ok(Self::Sequence(previous))
    }
    pub(super) fn remove(&self, hwnd: HWND) {
        match self {
            #[cfg(test)]
            Self::Single => unsafe {
                UnregisterHotKey(hwnd, HOTKEY_ID);
            },
            Self::Sequence(previous)
                if keyboard_target()
                    .ok()
                    .flatten()
                    .is_some_and(|d| d.hwndTarget == hwnd) =>
            {
                let device = previous.unwrap_or(Input::RAWINPUTDEVICE {
                    usUsagePage: 1,
                    usUsage: 6,
                    dwFlags: Input::RIDEV_REMOVE,
                    hwndTarget: null_mut(),
                });
                unsafe {
                    Input::RegisterRawInputDevices(&device, 1, size_of_val(&device) as u32);
                }
            }
            _ => (),
        }
    }
}

#[derive(PartialEq, Eq, Debug)]
pub(super) enum KeyEdge {
    None,
    Cancel,
    Escape,
    Activate,
    Release,
}

pub(super) struct SequenceMatcher {
    down: [bool; 256],
    step: usize,
    prefix_down: Option<u16>,
    last_release: u32,
    active: bool,
    foreground: HWND,
}
impl Default for SequenceMatcher {
    fn default() -> Self {
        Self {
            down: [false; 256],
            step: 0,
            prefix_down: None,
            last_release: 0,
            active: false,
            foreground: null_mut(),
        }
    }
}
impl SequenceMatcher {
    pub(super) fn for_binding(binding: &Hotkey) -> Self {
        let mut state = Self::default();
        if binding.0.len() > 1 {
            for key in 1..255u16 {
                if modifier(key) != 0 || binding.0.iter().any(|s| s.key == key) {
                    state.down[key as usize] = unsafe { GetAsyncKeyState(key.into()) < 0 };
                }
            }
        }
        state
    }
    fn reset_prefix(&mut self) {
        self.step = 0;
        self.prefix_down = None;
    }
    fn feed(&mut self, binding: &Hotkey, physical: u16, pressed: bool, at: u32) -> KeyEdge {
        if pressed && self.active && modifier(physical) == 0 && physical != binding.0.last().unwrap().key {
            self.active = false;
            return if physical == VK_ESCAPE { KeyEdge::Escape } else { KeyEdge::Cancel };
        }
        if modifier(physical) == 0 && !binding.0.iter().any(|s| s.key == physical) {
            if pressed {
                self.reset_prefix();
            }
            return KeyEdge::None;
        }
        if physical >= 255 || self.down[physical as usize] == pressed {
            return KeyEdge::None;
        }
        self.down[physical as usize] = pressed;
        let bit = modifier(physical);
        let mut modifiers = 0;
        for other in PHYSICAL_MODIFIERS {
            if self.down[other as usize] {
                // 同类左右修饰键共用一个逻辑按键，直到最后一侧松开。
                if other != physical && bit != 0 && modifier(other) == bit {
                    return KeyEdge::None;
                }
                modifiers |= modifier(other);
            }
        }
        let key = MODIFIERS
            .iter()
            .find(|(_, flag)| *flag == bit)
            .map(|&(k, _)| k)
            .unwrap_or(physical);
        if !pressed {
            if self.active {
                let last = binding.0.last().unwrap();
                if key == last.key || last.modifiers & bit != 0 {
                    self.active = false;
                    return KeyEdge::Release;
                }
            }
            if self.prefix_down == Some(key) {
                self.step += 1;
                self.prefix_down = None;
                self.last_release = at;
            }
            return KeyEdge::None;
        }
        if self.active {
            return KeyEdge::None;
        }
        if self.prefix_down.is_none()
            && self.step > 0 && at.wrapping_sub(self.last_release) > INTERVAL_MS
        {
            self.reset_prefix();
        }
        // 只允许准备下一步实际需要的修饰键；无关按键仍撤销前缀。
        // 旧主键尚未释放时，下一步修饰键也不能提前丢掉已匹配的首步。
        let next = self.step + usize::from(self.prefix_down.is_some());
        if bit != 0 && binding.0[next].modifiers & bit != 0 {
            return KeyEdge::None;
        }
        if self.prefix_down.is_some() {
            self.reset_prefix();
        }
        let stroke = Stroke {
            key,
            modifiers: modifiers & !bit,
        };
        let expected = binding.0[self.step];
        if stroke != expected {
            // 为下一组合键依次按下修饰键。
            if bit != 0 && modifiers & !expected.modifiers == 0 {
                return KeyEdge::None;
            }
            self.reset_prefix();
            if stroke != binding.0[0] {
                return KeyEdge::None;
            }
        }
        if self.step + 1 == binding.0.len() {
            self.reset_prefix();
            self.active = true;
            return KeyEdge::Activate;
        }
        self.prefix_down = Some(key);
        KeyEdge::None
    }
    pub(super) fn input(
        &mut self,
        binding: &Hotkey,
        handle: isize,
        at: u32,
        foreground: HWND,
    ) -> KeyEdge {
        let mut raw = Input::RAWINPUT::default();
        let mut size = size_of_val(&raw) as u32;
        let n = unsafe {
            Input::GetRawInputData(
                handle as _,
                Input::RID_INPUT,
                (&mut raw as *mut Input::RAWINPUT).cast(),
                &mut size,
                size_of::<Input::RAWINPUTHEADER>() as u32,
            )
        };
        if n == u32::MAX
            || n < (size_of::<Input::RAWINPUTHEADER>() + size_of::<Input::RAWKEYBOARD>()) as u32
            || raw.header.dwType != Input::RIM_TYPEKEYBOARD
        {
            return KeyEdge::None;
        }
        if self.foreground != foreground && !self.active {
            self.reset_prefix();
        }
        self.foreground = foreground;
        let kb = unsafe { raw.data.keyboard };
        let extended = kb.Flags & 2 != 0; // RI_KEY_E0（扩展扫描码），区分左右修饰键。
        let key = match kb.VKey {
            VK_CONTROL => {
                if extended {
                    VK_RCONTROL
                } else {
                    VK_LCONTROL
                }
            }
            VK_MENU => {
                if extended {
                    VK_RMENU
                } else {
                    VK_LMENU
                }
            }
            VK_SHIFT => {
                if kb.MakeCode == 0x36 {
                    VK_RSHIFT
                } else {
                    VK_LSHIFT
                }
            }
            other => other,
        };
        self.feed(binding, key, kb.Flags & 1 == 0, at) // RI_KEY_BREAK（释放标记）。
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn double_control_with_prefix_and_copy_cancel() {
        assert!(Hotkey::double("Ctrl+Alt+Q").is_err());
        assert!(Hotkey::double("Ctrl, Shift").is_err());
        let binding = Hotkey::double("Shift+Ctrl, Shift+Ctrl").unwrap();
        let mut keys = SequenceMatcher::default();
        assert_eq!(keys.feed(&binding, VK_LSHIFT, true, 5), KeyEdge::None);
        assert_eq!(keys.feed(&binding, VK_LCONTROL, true, 10), KeyEdge::None);
        assert_eq!(keys.feed(&binding, VK_LCONTROL, false, 20), KeyEdge::None);
        assert_eq!(keys.feed(&binding, VK_LCONTROL, true, 370), KeyEdge::Activate);
        assert_eq!(keys.feed(&binding, 0x43, true, 380), KeyEdge::Cancel);
        assert_eq!(keys.feed(&binding, VK_LCONTROL, false, 390), KeyEdge::None);
    }

    #[test]
    fn explicit_escape_never_resumes_the_cancelled_speech() {
        let binding = Hotkey::double("Ctrl, Ctrl").unwrap();
        let mut keys = SequenceMatcher::default();
        keys.feed(&binding, VK_LCONTROL, true, 10);
        keys.feed(&binding, VK_LCONTROL, false, 20);
        assert_eq!(keys.feed(&binding, VK_LCONTROL, true, 50), KeyEdge::Activate);
        assert_eq!(keys.feed(&binding, VK_ESCAPE, true, 55), KeyEdge::Escape);
        assert_eq!(keys.feed(&binding, VK_LCONTROL, false, 60), KeyEdge::None);
    }

    #[test]
    fn hotkey_sequence_requires_release_and_holds_final_press() {
        let binding = Hotkey::parse("Ctrl, Ctrl").unwrap();
        let mut s = SequenceMatcher::default();
        for (down, at, expected) in [
            (true, 10, KeyEdge::None),
            (true, 40, KeyEdge::None),
            (false, 70, KeyEdge::None),
            (true, 250, KeyEdge::Activate),
            (true, 300, KeyEdge::None),
            (false, 2300, KeyEdge::Release),
        ] {
            assert_eq!(s.feed(&binding, VK_LCONTROL, down, at), expected);
        }
    }

    #[test]
    fn hotkey_sequence_prefix_expires_and_intervening_keys_cancel_it() {
        let binding = Hotkey::parse("Q, Q").unwrap();
        let q = u16::from(b'Q');
        let mut s = SequenceMatcher::default();
        for (k, down, t) in [
            (q, true, 1),
            (q, false, 2),
            (q, true, 1500),
            (q, false, 1510),
            (u16::from(b'X'), true, 1520),
            (u16::from(b'X'), false, 1521),
            (q, true, 1530),
            (q, false, 1540),
        ] {
            assert_eq!(s.feed(&binding, k, down, t), KeyEdge::None);
        }
        assert_eq!(s.feed(&binding, q, true, 1550), KeyEdge::Activate);
    }

    #[test]
    fn both_sides_of_a_modifier_count_as_one_physical_hold() {
        let binding = Hotkey::parse("Ctrl, Ctrl").unwrap();
        let mut s = SequenceMatcher::default();
        for (key, down) in [
            (VK_LCONTROL, true),
            (VK_RCONTROL, true),
            (VK_LCONTROL, false),
            (VK_RCONTROL, false),
        ] {
            assert_eq!(s.feed(&binding, key, down, 10), KeyEdge::None);
        }
        assert_eq!(s.feed(&binding, VK_RCONTROL, true, 20), KeyEdge::Activate);
        assert_eq!(s.feed(&binding, VK_LCONTROL, true, 25), KeyEdge::None);
        assert_eq!(s.feed(&binding, VK_RCONTROL, false, 30), KeyEdge::None);
        assert_eq!(s.feed(&binding, VK_LCONTROL, false, 45), KeyEdge::Release);
        assert_eq!(Stroke::parse("Alt+Numpad7").unwrap().key, VK_NUMPAD7);
        assert!(Stroke::parse("Numpad10").is_err());
    }

    #[test]
    fn raw_keyboard_registration_returns_to_its_previous_owner() {
        let previous = keyboard_target()
            .unwrap()
            .map(|d| (d.hwndTarget, d.dwFlags));
        let window = super::super::InputWindow::new(&Hotkey::parse("Ctrl, Ctrl").unwrap()).unwrap();
        let registered = keyboard_target().unwrap().unwrap();
        assert_eq!(registered.hwndTarget, window.0);
        assert_eq!(registered.dwFlags, Input::RIDEV_INPUTSINK);
        Hotkey::parse("Shift, Shift, Shift").unwrap().probe().unwrap();
        let restored = keyboard_target().unwrap().unwrap();
        assert_eq!((restored.hwndTarget, restored.dwFlags), (registered.hwndTarget, registered.dwFlags));
        drop(window);
        assert_eq!(
            keyboard_target()
                .unwrap()
                .map(|d| (d.hwndTarget, d.dwFlags)),
            previous
        );
    }

    #[test]
    fn hotkey_sequence_repeated_and_mixed_chords_work_with_held_modifiers() {
        let binding = Hotkey::parse("Ctrl+K, Ctrl+K, Shift+Left").unwrap();
        let k = u16::from(b'K');
        let mut s = SequenceMatcher::default();
        for (key, down) in [
            (VK_LCONTROL, true),
            (k, true),
            (k, false),
            (k, true),
            (k, false),
            (VK_LCONTROL, false),
            (VK_RSHIFT, true),
        ] {
            assert_eq!(s.feed(&binding, key, down, 50), KeyEdge::None);
        }
        assert_eq!(s.feed(&binding, VK_LEFT, true, 60), KeyEdge::Activate);
        assert_eq!(s.feed(&binding, VK_RSHIFT, false, 70), KeyEdge::Release);
        assert_eq!(s.feed(&binding, VK_LEFT, false, 80), KeyEdge::None);
        for invalid in ["Q", "Ctrl", "F8,", "Q,Q,Q,Q,Q", "Alt+Tab", "Win+L"] {
            assert!(Hotkey::parse(invalid).is_err());
        }
    }

    #[test]
    fn region_selection_sequence_allows_preparing_modifiers_before_previous_release() {
        for release_main_first in [false, true] {
            let binding = Hotkey::parse("Ctrl+K, Shift+Q").unwrap();
            let mut state = SequenceMatcher::default();
            let k = u16::from(b'K');
            let q = u16::from(b'Q');
            assert_eq!(state.feed(&binding, VK_LCONTROL, true, 1), KeyEdge::None);
            assert_eq!(state.feed(&binding, k, true, 2), KeyEdge::None);
            if release_main_first {
                assert_eq!(state.feed(&binding, k, false, 3), KeyEdge::None);
            }
            assert_eq!(state.feed(&binding, VK_LSHIFT, true, 4), KeyEdge::None);
            if !release_main_first {
                assert_eq!(state.feed(&binding, k, false, 5), KeyEdge::None);
            }
            assert_eq!(state.feed(&binding, VK_LCONTROL, false, 6), KeyEdge::None);
            assert_eq!(state.feed(&binding, q, true, 7), KeyEdge::Activate);
            assert_eq!(state.feed(&binding, q, false, 8), KeyEdge::Release);
        }
    }

    #[test]
    fn region_selection_unrelated_modifiers_cancel_and_expired_prefix_restarts() {
        let binding = Hotkey::parse("Q, Q").unwrap();
        let q = u16::from(b'Q');
        let mut state = SequenceMatcher::default();
        for (key, pressed, at) in [(q, true, 1), (q, false, 2),
            (VK_LMENU, true, 3), (VK_LMENU, false, 4), (q, true, 5)] {
            assert_eq!(state.feed(&binding, key, pressed, at), KeyEdge::None);
        }
        let binding = Hotkey::parse("Ctrl, Shift").unwrap();
        let mut state = SequenceMatcher::default();
        for (key, pressed, at) in [(VK_LCONTROL, true, 1), (VK_LCONTROL, false, 2),
            (VK_LCONTROL, true, 2000), (VK_LCONTROL, false, 2001)] {
            assert_eq!(state.feed(&binding, key, pressed, at), KeyEdge::None);
        }
        assert_eq!(state.feed(&binding, VK_LSHIFT, true, 2002), KeyEdge::Activate);
    }
}
