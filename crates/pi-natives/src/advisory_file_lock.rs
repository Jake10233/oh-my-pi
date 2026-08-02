use std::{
	fs::File,
	io::{self, Read, Seek, SeekFrom, Write},
	path::{Component, Path, PathBuf},
};

use fs2::FileExt;
use napi::bindgen_prelude::Either;
use napi_derive::napi;

const MAX_OWNER_METADATA_BYTES: usize = 4 * 1024;

fn napi_io(context: &str, error: io::Error) -> napi::Error {
	napi::Error::from_reason(format!("{context}: {error}"))
}

fn validate_relative_anchor(relative_anchor_path: &Path) -> io::Result<Vec<&std::ffi::OsStr>> {
	if relative_anchor_path.is_absolute() {
		return Err(io::Error::new(
			io::ErrorKind::InvalidInput,
			"advisory lock anchor must be relative",
		));
	}
	let components = relative_anchor_path
		.components()
		.map(|component| match component {
			Component::Normal(value) => Ok(value),
			_ => Err(io::Error::new(
				io::ErrorKind::InvalidInput,
				"advisory lock anchor contains a non-normal path component",
			)),
		})
		.collect::<io::Result<Vec<_>>>()?;
	if components.len() < 2 {
		return Err(io::Error::new(
			io::ErrorKind::InvalidInput,
			"advisory lock anchor must include a directory and filename",
		));
	}
	Ok(components)
}

fn validate_owner_metadata(owner_metadata: &str) -> io::Result<()> {
	if owner_metadata.len() > MAX_OWNER_METADATA_BYTES {
		return Err(io::Error::new(
			io::ErrorKind::InvalidInput,
			format!("advisory lock owner metadata exceeds {MAX_OWNER_METADATA_BYTES} bytes"),
		));
	}
	let value: serde_json::Value = serde_json::from_str(owner_metadata).map_err(|error| {
		io::Error::new(
			io::ErrorKind::InvalidInput,
			format!("advisory lock owner metadata must be valid JSON: {error}"),
		)
	})?;
	if !value.is_object() {
		return Err(io::Error::new(
			io::ErrorKind::InvalidInput,
			"advisory lock owner metadata must be a JSON object",
		));
	}
	Ok(())
}

fn read_contention_metadata(file: &mut File) -> io::Result<Option<String>> {
	file.seek(SeekFrom::Start(0))?;
	let mut bytes = Vec::with_capacity(MAX_OWNER_METADATA_BYTES);
	let mut chunk = [0_u8; 512];
	while bytes.len() < MAX_OWNER_METADATA_BYTES {
		let remaining = MAX_OWNER_METADATA_BYTES - bytes.len();
		let chunk_len = remaining.min(chunk.len());
		let read = file.read(&mut chunk[..chunk_len])?;
		if read == 0 {
			break;
		}
		bytes.extend_from_slice(&chunk[..read]);
	}
	if bytes.is_empty() {
		return Ok(None);
	}
	Ok(String::from_utf8(bytes).ok())
}

fn write_owner_metadata(file: &mut File, owner_metadata: Option<&str>) -> io::Result<()> {
	if let Some(metadata) = owner_metadata {
		validate_owner_metadata(metadata)?;
	}
	file.set_len(0)?;
	file.seek(SeekFrom::Start(0))?;
	if let Some(metadata) = owner_metadata {
		file.write_all(metadata.as_bytes())?;
	}
	file.flush()
}

#[cfg(unix)]
mod platform {
	use std::{
		ffi::{CStr, CString, OsStr, OsString},
		fs::{self, File},
		io,
		mem::MaybeUninit,
		os::{
			fd::{AsRawFd, FromRawFd, RawFd},
			unix::ffi::{OsStrExt, OsStringExt},
		},
		path::{Path, PathBuf},
	};

	const DIRECTORY_MODE: libc::mode_t = 0o700;
	const ANCHOR_MODE: libc::mode_t = 0o600;

	fn c_name(value: &OsStr) -> io::Result<CString> {
		CString::new(value.as_bytes()).map_err(|_| {
			io::Error::new(
				io::ErrorKind::InvalidInput,
				"advisory lock path component contains a NUL byte",
			)
		})
	}

	fn fstat(fd: RawFd) -> io::Result<libc::stat> {
		let mut stat = MaybeUninit::<libc::stat>::uninit();
		// SAFETY: `stat` points to writable storage and `fd` is an open descriptor.
		if unsafe { libc::fstat(fd, stat.as_mut_ptr()) } != 0 {
			return Err(io::Error::last_os_error());
		}
		// SAFETY: successful `fstat` initialized the structure.
		Ok(unsafe { stat.assume_init() })
	}

	fn require_effective_owner(stat: &libc::stat, kind: &str) -> io::Result<()> {
		// SAFETY: `geteuid` has no preconditions.
		let effective_uid = unsafe { libc::geteuid() };
		if stat.st_uid != effective_uid {
			return Err(io::Error::new(
				io::ErrorKind::PermissionDenied,
				format!("advisory lock {kind} is not owned by the effective user"),
			));
		}
		Ok(())
	}

	fn require_directory(fd: RawFd, kind: &str) -> io::Result<()> {
		let stat = fstat(fd)?;
		require_effective_owner(&stat, kind)?;
		if stat.st_mode & libc::S_IFMT != libc::S_IFDIR {
			return Err(io::Error::new(
				io::ErrorKind::InvalidData,
				format!("advisory lock {kind} is not a directory"),
			));
		}
		Ok(())
	}

	fn require_regular_single_link(fd: RawFd) -> io::Result<()> {
		let stat = fstat(fd)?;
		require_effective_owner(&stat, "anchor")?;
		if stat.st_mode & libc::S_IFMT != libc::S_IFREG {
			return Err(io::Error::new(
				io::ErrorKind::InvalidData,
				"advisory lock anchor is not a regular file",
			));
		}
		if stat.st_nlink != 1 {
			return Err(io::Error::new(
				io::ErrorKind::InvalidData,
				"advisory lock anchor must have exactly one hard link",
			));
		}
		Ok(())
	}

	fn open_root(root_directory: &Path) -> io::Result<File> {
		let root = CString::new(root_directory.as_os_str().as_bytes()).map_err(|_| {
			io::Error::new(io::ErrorKind::InvalidInput, "advisory lock root contains a NUL byte")
		})?;
		// SAFETY: `root` is NUL-terminated and flags request an ordinary directory
		// descriptor.
		let fd = unsafe {
			libc::open(
				root.as_ptr(),
				libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
			)
		};
		if fd < 0 {
			return Err(io::Error::last_os_error());
		}
		// SAFETY: `fd` is newly owned after successful `open`.
		let file = unsafe { File::from_raw_fd(fd) };
		require_directory(file.as_raw_fd(), "root")?;
		Ok(file)
	}

	fn open_directory_at(parent: RawFd, name: &OsStr) -> io::Result<File> {
		let name = c_name(name)?;
		let open = || {
			// SAFETY: `name` is NUL-terminated and `parent` remains open for the call.
			unsafe {
				libc::openat(
					parent,
					name.as_ptr(),
					libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
				)
			}
		};
		let mut fd = open();
		if fd < 0 {
			let error = io::Error::last_os_error();
			if error.kind() != io::ErrorKind::NotFound {
				return Err(error);
			}
			// SAFETY: `name` and `parent` are valid for this call.
			if unsafe { libc::mkdirat(parent, name.as_ptr(), DIRECTORY_MODE) } != 0 {
				let mkdir_error = io::Error::last_os_error();
				if mkdir_error.kind() != io::ErrorKind::AlreadyExists {
					return Err(mkdir_error);
				}
			}
			fd = open();
			if fd < 0 {
				return Err(io::Error::last_os_error());
			}
		}
		// SAFETY: `fd` is newly owned after successful `openat`.
		let file = unsafe { File::from_raw_fd(fd) };
		require_directory(file.as_raw_fd(), "directory component")?;
		// SAFETY: the validated descriptor is owned by the effective user.
		if unsafe { libc::fchmod(file.as_raw_fd(), DIRECTORY_MODE) } != 0 {
			return Err(io::Error::last_os_error());
		}
		Ok(file)
	}

	fn open_anchor_at(parent: RawFd, name: &OsStr) -> io::Result<File> {
		let name = c_name(name)?;
		// SAFETY: `name` is NUL-terminated and `parent` remains open for the call.
		let fd = unsafe {
			libc::openat(
				parent,
				name.as_ptr(),
				libc::O_RDWR | libc::O_CREAT | libc::O_NOFOLLOW | libc::O_CLOEXEC,
				libc::c_uint::from(ANCHOR_MODE),
			)
		};
		if fd < 0 {
			return Err(io::Error::last_os_error());
		}
		// SAFETY: `fd` is newly owned after successful `openat`.
		let file = unsafe { File::from_raw_fd(fd) };
		require_regular_single_link(file.as_raw_fd())?;
		// SAFETY: the validated descriptor is owned by the effective user.
		if unsafe { libc::fchmod(file.as_raw_fd(), ANCHOR_MODE) } != 0 {
			return Err(io::Error::last_os_error());
		}
		Ok(file)
	}

	pub fn effective_user_home_dir() -> io::Result<PathBuf> {
		// SAFETY: `geteuid` has no preconditions.
		let uid = unsafe { libc::geteuid() };
		// SAFETY: `sysconf` has no pointer arguments for this selector.
		let suggested = unsafe { libc::sysconf(libc::_SC_GETPW_R_SIZE_MAX) };
		let mut buffer_len = if suggested > 0 {
			usize::try_from(suggested).unwrap_or(16 * 1024)
		} else {
			16 * 1024
		}
		.clamp(1024, 1024 * 1024);
		loop {
			let mut record = MaybeUninit::<libc::passwd>::uninit();
			let mut result = std::ptr::null_mut();
			let mut buffer = vec![0_u8; buffer_len];
			// SAFETY: all pointers refer to writable storage for the duration of the call.
			let status = unsafe {
				libc::getpwuid_r(
					uid,
					record.as_mut_ptr(),
					buffer.as_mut_ptr().cast(),
					buffer.len(),
					&mut result,
				)
			};
			if status == libc::ERANGE && buffer_len < 1024 * 1024 {
				buffer_len = (buffer_len * 2).min(1024 * 1024);
				continue;
			}
			if status != 0 {
				return Err(io::Error::from_raw_os_error(status));
			}
			if result.is_null() {
				return Err(io::Error::new(
					io::ErrorKind::NotFound,
					"effective user has no account record",
				));
			}
			// SAFETY: successful `getpwuid_r` initialized the record and its `pw_dir`
			// pointer references the still-live buffer.
			let record = unsafe { record.assume_init() };
			if record.pw_dir.is_null() {
				return Err(io::Error::new(
					io::ErrorKind::NotFound,
					"effective user has no profile directory",
				));
			}
			// SAFETY: `pw_dir` is NUL-terminated by the account database API.
			let bytes = unsafe { CStr::from_ptr(record.pw_dir) }.to_bytes().to_vec();
			let home = PathBuf::from(OsString::from_vec(bytes));
			return fs::canonicalize(home);
		}
	}

	pub fn secure_open_anchor(root_directory: &Path, components: &[&OsStr]) -> io::Result<File> {
		let mut directory = open_root(root_directory)?;
		for component in &components[..components.len() - 1] {
			directory = open_directory_at(directory.as_raw_fd(), component)?;
		}
		open_anchor_at(
			directory.as_raw_fd(),
			components
				.last()
				.expect("relative anchor has at least two components"),
		)
	}
}

#[cfg(target_os = "windows")]
mod platform {
	use std::{
		ffi::{OsStr, OsString, c_void},
		fs::File,
		io,
		os::windows::ffi::{OsStrExt, OsStringExt},
		path::{Path, PathBuf},
		ptr,
	};

	type Handle = *mut c_void;
	const TOKEN_QUERY: u32 = 0x0008;
	const ERROR_NO_TOKEN: u32 = 1008;

	#[link(name = "kernel32")]
	unsafe extern "system" {
		fn GetCurrentProcess() -> Handle;
		fn GetCurrentThread() -> Handle;
		fn CloseHandle(handle: Handle) -> i32;
		fn GetLastError() -> u32;
	}
	#[link(name = "advapi32")]
	unsafe extern "system" {
		fn OpenThreadToken(thread: Handle, access: u32, open_as_self: i32, token: *mut Handle)
		-> i32;
		fn OpenProcessToken(process: Handle, access: u32, token: *mut Handle) -> i32;
	}
	#[link(name = "userenv")]
	unsafe extern "system" {
		fn GetUserProfileDirectoryW(token: Handle, profile_dir: *mut u16, size: *mut u32) -> i32;
	}

	fn win_error() -> io::Error {
		io::Error::from_raw_os_error(unsafe { GetLastError() } as i32)
	}

	fn effective_token() -> io::Result<Handle> {
		let mut token = ptr::null_mut();
		if unsafe { OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, 1, &mut token) } != 0 {
			return Ok(token);
		}
		let error = unsafe { GetLastError() };
		if error != ERROR_NO_TOKEN {
			return Err(io::Error::from_raw_os_error(error as i32));
		}
		if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
			return Err(win_error());
		}
		Ok(token)
	}

	pub fn effective_user_home_dir() -> io::Result<PathBuf> {
		let token = effective_token()?;
		struct Token(Handle);
		impl Drop for Token {
			fn drop(&mut self) {
				unsafe {
					CloseHandle(self.0);
				}
			}
		}
		let token = Token(token);
		let mut size = 0;
		unsafe {
			GetUserProfileDirectoryW(token.0, ptr::null_mut(), &mut size);
		}
		if size == 0 {
			return Err(win_error());
		}
		let mut buffer = vec![0_u16; size as usize];
		if unsafe { GetUserProfileDirectoryW(token.0, buffer.as_mut_ptr(), &mut size) } == 0 {
			return Err(win_error());
		}
		let len = buffer
			.iter()
			.position(|value| *value == 0)
			.unwrap_or(buffer.len());
		let path = PathBuf::from(OsString::from_wide(&buffer[..len]));
		if path.as_os_str().encode_wide().any(|value| value == 0) {
			return Err(io::Error::new(
				io::ErrorKind::InvalidData,
				"effective profile path contains NUL",
			));
		}
		Ok(path)
	}

	pub fn secure_open_anchor(_root_directory: &Path, _components: &[&OsStr]) -> io::Result<File> {
		Err(io::Error::new(
			io::ErrorKind::Unsupported,
			"secure advisory lock anchors are unavailable on Windows",
		))
	}
}

#[cfg(all(test, target_os = "windows"))]
mod windows_tests {
	use std::{ffi::OsStr, io, path::Path};

	use super::platform;

	#[test]
	fn secure_anchor_is_fail_closed_without_mutation() {
		let components = [OsStr::new(".omp"), OsStr::new("locks"), OsStr::new("anchor")];
		let error = platform::secure_open_anchor(Path::new("."), &components).unwrap_err();
		assert_eq!(error.kind(), io::ErrorKind::Unsupported);
	}

	#[test]
	fn public_try_acquire_is_fail_closed_before_validation() {
		let error = match super::AdvisoryFileLock::try_acquire(
			String::from("not-used"),
			String::from("../invalid"),
			None,
		) {
			Ok(_) => panic!("Windows advisory lock acquisition unexpectedly succeeded"),
			Err(error) => error,
		};
		assert_eq!(
			error.reason,
			"failed to open advisory lock anchor: secure advisory lock anchors are unavailable on \
			 Windows"
		);
	}
}

#[cfg(not(any(unix, target_os = "windows")))]
mod platform {
	use std::{
		ffi::OsStr,
		fs::File,
		io,
		path::{Path, PathBuf},
	};

	pub fn effective_user_home_dir() -> io::Result<PathBuf> {
		Err(io::Error::new(
			io::ErrorKind::Unsupported,
			"effective user profile lookup is unavailable on this platform",
		))
	}

	pub fn secure_open_anchor(_root_directory: &Path, _components: &[&OsStr]) -> io::Result<File> {
		Err(io::Error::new(
			io::ErrorKind::Unsupported,
			"secure advisory lock anchors are unavailable on this platform",
		))
	}
}

/// Effective-account home used as the production advisory-lock namespace.
#[napi(js_name = "effectiveUserHomeDir")]
pub fn effective_user_home_dir() -> napi::Result<String> {
	platform::effective_user_home_dir()
		.map_err(|error| napi_io("failed to resolve effective-user home directory", error))?
		.into_os_string()
		.into_string()
		.map_err(|_| napi::Error::from_reason("effective-user home directory is not valid UTF-8"))
}

/// A kernel-backed, whole-file advisory lock retained by this native object.
#[napi]
pub struct AdvisoryFileLock {
	file: Option<File>,
	contention_owner_metadata: Option<String>,
}

#[napi]
impl AdvisoryFileLock {
	/// Attempt one non-blocking exclusive acquisition of a validated lock
	/// anchor.
	#[napi(factory, js_name = "tryAcquire")]
	pub fn try_acquire(
		root_directory: String,
		relative_anchor_path: String,
		owner_metadata: Option<String>,
	) -> napi::Result<Self> {
		#[cfg(target_os = "windows")]
		return Err(napi_io(
			"failed to open advisory lock anchor",
			io::Error::new(
				io::ErrorKind::Unsupported,
				"secure advisory lock anchors are unavailable on Windows",
			),
		));
		let relative_anchor = PathBuf::from(relative_anchor_path);
		let components = validate_relative_anchor(&relative_anchor)
			.map_err(|error| napi_io("invalid advisory lock anchor", error))?;
		let mut file = platform::secure_open_anchor(Path::new(&root_directory), &components)
			.map_err(|error| napi_io("failed to open advisory lock anchor", error))?;
		match FileExt::try_lock_exclusive(&file) {
			Ok(()) => {
				if let Err(error) = write_owner_metadata(&mut file, owner_metadata.as_deref()) {
					let _ = FileExt::unlock(&file);
					return Err(napi_io("failed to write advisory lock owner metadata", error));
				}
				Ok(Self { file: Some(file), contention_owner_metadata: None })
			},
			Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
				let contention_owner_metadata =
					read_contention_metadata(&mut file).map_err(|read_error| {
						napi_io("failed to read advisory lock owner metadata", read_error)
					})?;
				Ok(Self { file: None, contention_owner_metadata })
			},
			Err(error) => Err(napi_io("failed to acquire advisory lock", error)),
		}
	}

	/// Whether this object currently retains the kernel lock descriptor.
	#[napi(getter)]
	pub const fn held(&self) -> bool {
		self.file.is_some()
	}

	/// Bounded diagnostic metadata observed during a contended acquisition.
	#[napi(getter)]
	pub fn contention_owner_metadata(&self) -> Either<String, ()> {
		match self.contention_owner_metadata.clone() {
			Some(metadata) => Either::A(metadata),
			None => Either::B(()),
		}
	}

	/// Explicitly unlock and close the descriptor. Repeated release is safe.
	#[napi]
	pub fn release(&mut self) -> napi::Result<()> {
		let Some(file) = self.file.take() else {
			return Ok(());
		};
		FileExt::unlock(&file).map_err(|error| napi_io("failed to release advisory lock", error))
	}
}
