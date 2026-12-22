use std::{fs, io::Write, path::PathBuf};

pub(super) struct Fixture(pub PathBuf);

impl Fixture {
    pub fn reordered(second: u32, third: u32) -> Self {
        let mut bytes = include_bytes!("../../../../fixtures/media/tiny.mp4").to_vec();
        let first = bytes.windows(4).position(|b| b == b"ctts").unwrap() + 16;
        for (j, offset) in [(2, second), (3, third)] {
            let start = first + 8 * j;
            bytes[start..start + 4].copy_from_slice(&offset.to_be_bytes());
        }
        Self::new(&bytes)
    }

    pub fn new(bytes: &[u8]) -> Self {
        for n in 0.. {
            let path = std::env::temp_dir().join(format!("media-{}-{n}.mp4", std::process::id()));
            match fs::File::create_new(&path) {
                Ok(mut file) => {
                    let fixture = Self(path);
                    file.write_all(bytes).unwrap();
                    return fixture;
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => panic!("{e}"),
            }
        }
        unreachable!()
    }

    pub fn path(&self) -> &str {
        self.0.to_str().unwrap()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}
