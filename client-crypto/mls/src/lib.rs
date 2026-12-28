//! Encrypted conversations. OpenMLS does the encryption. What is ours is who belongs to a conversation:
//! signed lists of devices, and the check of every change of a group. MLS leaves both to the app.

pub mod device;
#[cfg(target_arch = "wasm32")]
pub mod js;
pub mod judge;
pub mod lists;
pub mod roster;
pub mod safety;
pub mod state;
#[cfg(all(feature = "vectors", target_arch = "wasm32"))]
pub mod vectors;

#[cfg(test)]
#[path = "../tests/attacks.rs"]
mod attacks;
#[cfg(test)]
#[path = "../tests/groups.rs"]
mod groups;
#[cfg(test)]
#[path = "../tests/random.rs"]
mod random;
