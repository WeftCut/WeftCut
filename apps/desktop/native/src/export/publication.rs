//! Only completed files cross the publication boundary. Both paths stay on one
//! filesystem; unsupported no-replace operations fail without a copy fallback.
use anyhow::{Context, Result};
use std::{
    io,
    path::{Path, PathBuf},
};

#[cfg(windows)]
fn rename_noreplace(source: &Path, target: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows::{
        core::PCWSTR,
        Win32::Storage::FileSystem::{MoveFileExW, MOVE_FILE_FLAGS},
    };
    let s: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
    let t: Vec<u16> = target.as_os_str().encode_wide().chain(Some(0)).collect();
    unsafe { MoveFileExW(PCWSTR(s.as_ptr()), PCWSTR(t.as_ptr()), MOVE_FILE_FLAGS(0)) }
        .map_err(|_| io::Error::last_os_error())
}

#[cfg(unix)]
fn rename_noreplace(source: &Path, target: &Path) -> io::Result<()> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    let s = CString::new(source.as_os_str().as_bytes())?;
    let t = CString::new(target.as_os_str().as_bytes())?;
    // The raw syscall, not glibc's renameat2 wrapper: that wrapper only exists
    // from glibc 2.28, and the Linux addon is linked against an older sysroot
    // so it loads on older distros.
    #[cfg(target_os = "linux")]
    let result = unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            libc::AT_FDCWD,
            s.as_ptr(),
            libc::AT_FDCWD,
            t.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    };
    #[cfg(target_os = "macos")]
    let result = unsafe { libc::renamex_np(s.as_ptr(), t.as_ptr(), libc::RENAME_EXCL) };
    if result == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

fn publish_noreplace(source: &Path, target: &Path) -> io::Result<()> {
    match std::fs::hard_link(source, target) {
        Ok(()) => Ok(()), // staging cleanup is separate from the commit point
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Err(e),
        Err(_) => rename_noreplace(source, target),
    }
}

/// The OS's reason for a file operation's failure, without the path tempfile
/// appends to it: that path is an internal probe or staging name, never the
/// one the user chose.
fn reason(error: &io::Error) -> String {
    match error.raw_os_error() {
        Some(_) => error.to_string(),
        None => error.kind().to_string(),
    }
}

/// Why `folder` cannot take an export, as said to the user.
enum Refusal {
    Unwritable(io::Error),
    Overwrites,
    NotAtomic(io::Error),
    Mismatch,
}

/// Publication's own operation, run on two probe files in `folder`: it must
/// refuse to replace an existing file and then move a finished one in.
fn probe_publication(folder: &Path) -> Result<(), Refusal> {
    let file = || {
        tempfile::Builder::new()
            .prefix(".weftcut-probe-")
            .tempfile_in(folder)
            .map(|file| file.into_temp_path())
    };
    let source = file().map_err(Refusal::Unwritable)?;
    std::fs::write(&source, b"completed").map_err(Refusal::Unwritable)?;
    let target = file().map_err(Refusal::Unwritable)?;
    std::fs::write(&target, b"existing").map_err(Refusal::Unwritable)?;
    let operation = publish_noreplace;
    if operation(&source, &target).is_ok()
        || std::fs::read(&target).map_err(Refusal::Unwritable)? != b"existing"
    {
        return Err(Refusal::Overwrites);
    }
    std::fs::remove_file(&target).map_err(Refusal::Unwritable)?;
    operation(&source, &target).map_err(Refusal::NotAtomic)?;
    if std::fs::read(&target).map_err(Refusal::Unwritable)? != b"completed" {
        return Err(Refusal::Mismatch);
    }
    Ok(())
}

/// Probe success AND collision behavior in the actual destination directory.
/// The same operation is used at publication, including its rename fallback.
/// A refusal names the destination folder, never a probe file.
pub fn prepare(output: &Path) -> Result<String> {
    let parent = output.parent().context("output has no directory")?;
    let folder = parent.display();
    let extension = output
        .extension()
        .and_then(|v| v.to_str())
        .context("output needs an extension")?;
    probe_publication(parent).map_err(|refusal| match refusal {
        Refusal::Unwritable(error) => anyhow::anyhow!(
            "cannot write an export into {folder}: {}; choose another folder",
            reason(&error)
        ),
        Refusal::Overwrites | Refusal::Mismatch => anyhow::anyhow!(
            "cannot export into {folder}: its file system cannot add a finished file without \
             risking overwriting another; choose another folder"
        ),
        Refusal::NotAtomic(error) => anyhow::anyhow!(
            "cannot export into {folder}: its file system cannot add a finished file without \
             risking overwriting another ({}); choose another folder",
            reason(&error)
        ),
    })?;
    let staged = tempfile::Builder::new()
        .prefix(".weftcut-export-")
        .suffix(&format!(".{extension}"))
        .tempfile_in(parent)
        .map_err(|error| {
            anyhow::anyhow!(
                "cannot write an export into {folder}: {}; choose another folder",
                reason(&error)
            )
        })?
        .into_temp_path();
    let path = staged.keep().context("retain export staging")?;
    Ok(path.to_string_lossy().into_owned())
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PublishArgs {
    pub staging: PathBuf,
    pub output: PathBuf,
    pub policy: String,
}

/// Clears UF_HIDDEN on a published export and keeps every other flag. Hard link
/// and rename keep the inode's flags, so a hidden staging file would publish as
/// a hidden export. Hidden staging files have been seen on APFS, which never
/// hides dot-files itself; what sets the flag is unknown. Publication is the
/// commit point, so a failure here only warns.
#[cfg(target_os = "macos")]
fn clear_published_hidden_flag(path: &Path) {
    use std::os::{fd::AsRawFd, macos::fs::MetadataExt};

    let result = (|| -> io::Result<()> {
        let file = std::fs::File::open(path)?;
        let flags = file.metadata()?.st_flags();
        if flags & libc::UF_HIDDEN != 0
            && unsafe { libc::fchflags(file.as_raw_fd(), flags & !libc::UF_HIDDEN) } != 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    })();
    if let Err(error) = result {
        tracing::warn!(path = %path.display(), %error, "could not clear UF_HIDDEN on published export");
    }
}

pub fn publish(args: PublishArgs) -> Result<String> {
    if args.staging.parent() != args.output.parent() {
        anyhow::bail!("publication must stay in the destination directory");
    }
    if !std::fs::metadata(&args.staging)?.is_file() || std::fs::metadata(&args.staging)?.len() == 0
    {
        anyhow::bail!("export produced no output");
    }
    if args.policy == "overwrite" {
        #[cfg(unix)]
        std::fs::rename(&args.staging, &args.output)?;
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStrExt;
            use windows::{
                core::PCWSTR,
                Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_REPLACE_EXISTING},
            };
            let s: Vec<u16> = args
                .staging
                .as_os_str()
                .encode_wide()
                .chain(Some(0))
                .collect();
            let t: Vec<u16> = args
                .output
                .as_os_str()
                .encode_wide()
                .chain(Some(0))
                .collect();
            unsafe {
                MoveFileExW(
                    PCWSTR(s.as_ptr()),
                    PCWSTR(t.as_ptr()),
                    MOVEFILE_REPLACE_EXISTING,
                )
            }
            .map_err(|_| io::Error::last_os_error())?;
        }
        #[cfg(target_os = "macos")]
        clear_published_hidden_flag(&args.output);
        return Ok(args.output.to_string_lossy().into_owned());
    }
    if args.policy != "rename" && args.policy != "fail" {
        anyhow::bail!("invalid publication policy");
    }
    for number in 0..10_000 {
        let target = if number == 0 {
            args.output.clone()
        } else {
            let stem = args
                .output
                .file_stem()
                .context("output name")?
                .to_string_lossy();
            let ext = args
                .output
                .extension()
                .context("output extension")?
                .to_string_lossy();
            args.output
                .with_file_name(format!("{stem} ({number}).{ext}"))
        };
        match publish_noreplace(&args.staging, &target) {
            Ok(()) => {
                #[cfg(target_os = "macos")]
                clear_published_hidden_flag(&target);
                return Ok(target.to_string_lossy().into_owned());
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists && args.policy == "rename" => {
                continue
            }
            Err(e) => return Err(e).context("publish completed export"),
        }
    }
    anyhow::bail!("too many output name conflicts")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn publishing_clears_only_hidden_flag_and_preserves_existing_files() {
        use std::os::{fd::AsRawFd, macos::fs::MetadataExt};

        let dir = tempfile::tempdir().unwrap();
        // Test both hidden and visible staging files through every publishing
        // policy. UF_NODUMP is an unrelated user flag that must survive.
        for (index, (policy, hidden, collision)) in [
            ("fail", true, false),
            ("overwrite", true, true),
            ("rename", true, true),
            ("fail", false, false),
            ("overwrite", false, true),
            ("rename", false, true),
        ]
        .into_iter()
        .enumerate()
        {
            let output = dir.path().join(format!("clip-{index}.mp4"));
            if collision {
                std::fs::write(&output, b"previous output").unwrap();
            }
            let staging = PathBuf::from(prepare(&output).unwrap());
            std::fs::write(&staging, b"completed video").unwrap();
            let file = std::fs::File::open(&staging).unwrap();
            let initial_flags = file.metadata().unwrap().st_flags();
            let staged_flags = (initial_flags | libc::UF_NODUMP) & !libc::UF_HIDDEN
                | if hidden { libc::UF_HIDDEN } else { 0 };
            assert_eq!(unsafe { libc::fchflags(file.as_raw_fd(), staged_flags) }, 0);
            assert_eq!(file.metadata().unwrap().st_flags(), staged_flags);
            drop(file);

            let published = PathBuf::from(
                publish(PublishArgs {
                    staging,
                    output: output.clone(),
                    policy: policy.into(),
                })
                .unwrap(),
            );
            let expected = if policy == "rename" {
                dir.path().join(format!("clip-{index} (1).mp4"))
            } else {
                output.clone()
            };
            assert_eq!(published, expected);
            assert_eq!(std::fs::read(&published).unwrap(), b"completed video");
            assert_eq!(
                std::fs::metadata(&published).unwrap().st_flags(),
                staged_flags & !libc::UF_HIDDEN
            );
            if policy == "rename" {
                assert_eq!(std::fs::read(&output).unwrap(), b"previous output");
            }
        }
    }

    #[test]
    fn native_rename_fallback_refuses_collisions_and_moves_complete_files() {
        let d = tempfile::tempdir().unwrap();
        let source = d.path().join("stage");
        let target = d.path().join("complete");
        std::fs::write(&source, b"new").unwrap();
        std::fs::write(&target, b"old").unwrap();
        assert!(rename_noreplace(&source, &target).is_err());
        assert_eq!(std::fs::read(&source).unwrap(), b"new");
        assert_eq!(std::fs::read(&target).unwrap(), b"old");
        std::fs::remove_file(&target).unwrap();
        rename_noreplace(&source, &target).unwrap();
        assert!(!source.exists());
        assert_eq!(std::fs::read(&target).unwrap(), b"new");
    }
    // The refusal names the folder the user chose, never the probe file the
    // check happened to create in it.
    #[cfg(unix)]
    #[test]
    fn an_unwritable_folder_is_refused_by_its_own_name() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let folder = d.path().join("read-only");
        std::fs::create_dir(&folder).unwrap();
        std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o555)).unwrap();
        // A user who may write anywhere (root) has no unwritable folder.
        if std::fs::write(folder.join("x"), b"").is_ok() {
            return;
        }
        let error = format!("{:#}", prepare(&folder.join("clip.mp4")).unwrap_err());
        std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(
            error.contains(&folder.display().to_string()),
            "names the folder: {error}"
        );
        assert!(!error.contains(".weftcut-probe-"), "{error}");
        assert!(!error.contains(".weftcut-export-"), "{error}");
    }

    #[test]
    fn probe_and_publish_preserve_existing_files() {
        let d = tempfile::tempdir().unwrap();
        let output = d.path().join("clip.mp4");
        std::fs::write(&output, b"original").unwrap();
        let staging = PathBuf::from(prepare(&output).unwrap());
        std::fs::write(&staging, b"complete").unwrap();
        assert!(publish(PublishArgs {
            staging: staging.clone(),
            output: output.clone(),
            policy: "fail".into()
        })
        .is_err());
        assert_eq!(std::fs::read(&output).unwrap(), b"original");
        let actual = publish(PublishArgs {
            staging: staging.clone(),
            output: output.clone(),
            policy: "rename".into(),
        })
        .unwrap();
        assert_eq!(PathBuf::from(actual), d.path().join("clip (1).mp4"));
        assert_eq!(std::fs::read(&output).unwrap(), b"original");
        assert!(std::fs::read_dir(d.path()).unwrap().all(|e| !e
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".weftcut-probe-")));
    }
}
