//! Argon2id for the browser and for Android, which have none of their own. The page makes a new instance
//! for every hash, so the memory that held the password goes with it and nothing here needs to be freed.
//! Android's way in is in `jni.rs`.

use argon2::{Algorithm, Argon2, Params, Version};

#[cfg(not(target_arch = "wasm32"))]
mod jni;

/// Writes the 32-byte hash to `out`. Answers false when the settings aren't allowed.
#[inline(always)]
fn hash(password: &[u8], salt: &[u8], memory_kib: u32, passes: u32, out: &mut [u8]) -> bool {
    let Ok(params) = Params::new(memory_kib, passes, 1, Some(32)) else { return false };
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params).hash_password_into(password, salt, out).is_ok()
}

/// Room for `len` bytes, for the page to write into or read from.
#[no_mangle]
pub extern "C" fn room(len: usize) -> *mut u8 {
    Box::leak(vec![0; len].into_boxed_slice()).as_mut_ptr()
}

/// Writes the 32-byte hash of `password` to `out`. Answers 0, or 1 when the settings aren't allowed.
///
/// # Safety
/// The pointers must come from `room`, with at least the lengths given here.
#[no_mangle]
pub unsafe extern "C" fn argon2id(password: *const u8, password_len: usize, salt: *const u8, salt_len: usize, memory_kib: u32, passes: u32, out: *mut u8) -> u32 {
    let password = std::slice::from_raw_parts(password, password_len);
    let salt = std::slice::from_raw_parts(salt, salt_len);
    let out = std::slice::from_raw_parts_mut(out, 32);
    (!hash(password, salt, memory_kib, passes, out)).into()
}
