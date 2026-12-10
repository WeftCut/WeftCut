//! Whether a top-level window keeps its content out of screen captures.
#![cfg_attr(test, allow(dead_code))] // Only called through NAPI in production.
use napi_derive::napi;
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::WindowsAndMessaging::{GetWindowDisplayAffinity, WDA_NONE};

/// For each window handle, whether the window set a display affinity that
/// blanks it in captures or removes it from them (`SetWindowDisplayAffinity`).
/// A handle that cannot be read counts as capturable.
#[napi]
pub fn windows_excluded_from_capture(handles: Vec<i64>) -> Vec<bool> {
    handles
        .into_iter()
        .map(|handle| {
            let mut affinity = 0u32;
            let read =
                unsafe { GetWindowDisplayAffinity(HWND(handle as isize as *mut _), &mut affinity) };
            read.is_ok() && affinity != WDA_NONE.0
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_handle_that_names_no_window_counts_as_capturable() {
        assert_eq!(windows_excluded_from_capture(vec![0]), vec![false]);
    }
}
