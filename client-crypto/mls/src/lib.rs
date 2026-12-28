//! Encrypted conversations. This part decides who belongs to one: signed lists of devices, and the
//! check of every change of a group. MLS leaves both to the app.

pub mod judge;
pub mod lists;
pub mod roster;
pub mod safety;

#[cfg(test)]
#[path = "../tests/attacks.rs"]
mod attacks;
