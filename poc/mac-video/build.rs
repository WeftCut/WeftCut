use std::process::Command;
fn main() {
    let out = std::env::var("OUT_DIR").unwrap();
    let base = std::fs::canonicalize("../../apps/desktop/resources/ffmpeg-lgpl/mac").unwrap();
    let obj = format!("{out}/bridge.o");
    assert!(Command::new("xcrun")
        .args(["clang++", "-std=c++20", "-Wall", "-O2", "-fobjc-arc", "-I"])
        .arg(base.join("include"))
        .args(["-c", "bridge.mm", "-o", &obj])
        .status()
        .unwrap()
        .success());
    println!("cargo:rerun-if-changed=bridge.mm");
    println!("cargo:rustc-link-arg={obj}");
    println!(
        "cargo:rustc-link-search=native={}",
        base.join("lib").display()
    );
    for name in ["Foundation", "CoreVideo", "Metal", "IOSurface"] {
        println!("cargo:rustc-link-arg=-Wl,-framework,{name}");
    }
    for name in ["c++", "avformat", "avcodec", "avutil"] {
        println!("cargo:rustc-link-arg=-l{name}");
    }
}
