//! Mac をスリープさせない（常駐している間。画面は消えてよい）。
//!
//! IOKit の電源の約束（IOPMAssertion）の PreventUserIdleSystemSleep を使う（`caffeinate -i` と同じ）。
//! 人がメニューの「スリープ」を選んだ・ふたを閉じたときはスリープする（macOS の仕組み上、止められない）。
//! Mac 以外では何もしない。

use std::sync::Mutex;

#[cfg(target_os = "macos")]
mod mac {
    use std::ffi::{c_char, c_void, CString};

    type CFStringRef = *const c_void;
    const UTF8: u32 = 0x0800_0100; // kCFStringEncodingUTF8
    const ON: u32 = 255; // kIOPMAssertionLevelOn

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFStringCreateWithCString(alloc: *const c_void, s: *const c_char, encoding: u32) -> CFStringRef;
        fn CFRelease(cf: *const c_void);
    }

    #[link(name = "IOKit", kind = "framework")]
    extern "C" {
        fn IOPMAssertionCreateWithName(kind: CFStringRef, level: u32, name: CFStringRef, id: *mut u32) -> i32;
        fn IOPMAssertionRelease(id: u32) -> i32;
    }

    fn cfstr(s: &str) -> CFStringRef {
        let c = CString::new(s).unwrap_or_default();
        // SAFETY: c は NUL 終わりの UTF-8。作った CFString は呼び出し側が CFRelease する
        unsafe { CFStringCreateWithCString(std::ptr::null(), c.as_ptr(), UTF8) }
    }

    pub fn create(reason: &str) -> Option<u32> {
        let kind = cfstr("PreventUserIdleSystemSleep");
        let name = cfstr(reason);
        if kind.is_null() || name.is_null() {
            return None;
        }
        let mut id = 0u32;
        // SAFETY: kind・name は有効な CFString、id は書ける場所
        let r = unsafe { IOPMAssertionCreateWithName(kind, ON, name, &mut id) };
        // SAFETY: 上で作ったもの
        unsafe {
            CFRelease(kind);
            CFRelease(name);
        }
        (r == 0).then_some(id)
    }

    pub fn release(id: u32) {
        // SAFETY: create が返した ID
        unsafe {
            IOPMAssertionRelease(id);
        }
    }
}

#[derive(Default)]
pub struct KeepAwake {
    id: Mutex<Option<u32>>,
}

impl KeepAwake {
    /// on ならスリープさせない（もうそうなっていれば何もしない）。off なら元に戻す
    pub fn set(&self, on: bool) {
        let mut id = self.id.lock().unwrap();
        #[cfg(target_os = "macos")]
        {
            if on && id.is_none() {
                *id = mac::create("movie-editer studio：ビューアの依頼を受け取れるようにする");
            } else if !on {
                if let Some(x) = id.take() {
                    mac::release(x);
                }
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = on;
            *id = None;
        }
    }
}

impl Drop for KeepAwake {
    fn drop(&mut self) {
        self.set(false);
    }
}
