//! Argon2id for the Android app, and for its tests on a computer. Kotlin calls it as
//! `bloodchat.NativeArgon2id.argon2id`.

use jni::errors::{Error, ThrowRuntimeExAndDefault};
use jni::objects::{JByteArray, JObject};
use jni::sys::jint;
use jni::EnvUnowned;
use zeroize::Zeroizing;

/// The 32-byte hash, or null when the settings aren't allowed.
#[no_mangle]
pub extern "system" fn Java_bloodchat_NativeArgon2id_argon2id<'a>(
    mut env: EnvUnowned<'a>,
    _this: JObject<'a>,
    password: JByteArray<'a>,
    salt: JByteArray<'a>,
    memory_kib: jint,
    passes: jint,
) -> JByteArray<'a> {
    env.with_env(|env| -> Result<_, Error> {
        // Our copies of the password and the hash are overwritten when they go.
        let password = Zeroizing::new(env.convert_byte_array(&password)?);
        let salt = env.convert_byte_array(&salt)?;
        let mut out = Zeroizing::new([0; 32]);
        let (Ok(memory_kib), Ok(passes)) = (memory_kib.try_into(), passes.try_into()) else { return Ok(JByteArray::default()) };
        if !crate::hash(&password, &salt, memory_kib, passes, out.as_mut()) { return Ok(JByteArray::default()) }
        env.byte_array_from_slice(out.as_ref())
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}
