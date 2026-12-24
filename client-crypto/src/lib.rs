//! Argon2id for the browser, which has none of its own. The page makes a new instance for every hash,
//! so the memory that held the password goes with it and nothing here needs to be freed.

use argon2::{Algorithm, Argon2, Params, Version};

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
    let Ok(params) = Params::new(memory_kib, passes, 1, Some(32)) else { return 1 };
    let hashed = Argon2::new(Algorithm::Argon2id, Version::V0x13, params).hash_password_into(password, salt, out);
    hashed.is_err().into()
}
