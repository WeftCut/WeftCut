pub mod video;

#[cfg(test)]
#[allow(clippy::disallowed_methods)]
pub(crate) fn test_require_hw() -> bool {
    std::env::var("WEFTCUT_REQUIRE_HW").is_ok_and(|value| value == "1")
}

#[cfg(test)]
mod colour_chain_test;
#[cfg(test)]
mod frame_source_test;
