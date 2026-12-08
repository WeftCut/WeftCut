//! Test-only helpers for the tests, here and in the decode addon, that need a
//! real D3D11 device. Built for this crate's own tests and, through the
//! `test-support` feature, for the decode crate's; never in an addon.

/// Set to `1` and a hardware test that finds no hardware fails instead of
/// skipping. For the pre-release run on a GPU machine (docs/agents/testing.md
/// § Hardware run before a release); CI never sets it, its Windows runner has
/// no GPU.
pub const REQUIRE_HW_ENV: &str = "WEFTCUT_REQUIRE_HW";

/// A hardware test found no `missing` on this host: says so and lets the test
/// return, or panics naming it when `WEFTCUT_REQUIRE_HW=1`.
pub fn skip_without_hardware(missing: &str) {
    if std::env::var(REQUIRE_HW_ENV).is_ok_and(|v| v == "1") {
        panic!("{REQUIRE_HW_ENV}=1, but this host has no {missing}");
    }
    eprintln!("skipping: no {missing} on this host");
}
