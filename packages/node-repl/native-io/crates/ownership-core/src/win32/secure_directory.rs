//! Verified private directory and file protection for state, lock and install roots.

use std::ffi::c_void;
use std::fs;
use std::mem::size_of;
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::ptr;

use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, LocalFree, ERROR_ALREADY_EXISTS, ERROR_FILE_EXISTS, ERROR_SUCCESS,
    GENERIC_ALL, GENERIC_WRITE, HANDLE, INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::Security::Authorization::{
    GetSecurityInfo, TreeResetNamedSecurityInfoW, SE_FILE_OBJECT,
};
use windows_sys::Win32::Security::{
    AddAccessAllowedAceEx, CreateWellKnownSid, EqualSid, GetAce, GetLengthSid, GetTokenInformation,
    InitializeAcl, InitializeSecurityDescriptor, SetSecurityDescriptorControl,
    SetSecurityDescriptorDacl, SetSecurityDescriptorOwner, SetTokenInformation, TokenOwner,
    TokenUser, WinLocalSystemSid, ACCESS_ALLOWED_ACE, ACL, ACL_REVISION, CONTAINER_INHERIT_ACE,
    DACL_SECURITY_INFORMATION, OBJECT_INHERIT_ACE, OWNER_SECURITY_INFORMATION,
    PROTECTED_DACL_SECURITY_INFORMATION, PSID, SECURITY_ATTRIBUTES, SECURITY_DESCRIPTOR,
    SECURITY_MAX_SID_SIZE, SE_DACL_PROTECTED, TOKEN_ADJUST_DEFAULT, TOKEN_OWNER, TOKEN_QUERY,
    TOKEN_USER,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateDirectoryW, CreateFileW, FlushFileBuffers, GetFileInformationByHandle, WriteFile,
    CREATE_ALWAYS, CREATE_NEW, DELETE, FILE_APPEND_DATA, FILE_ATTRIBUTE_NORMAL,
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_DELETE_CHILD, FILE_FLAG_BACKUP_SEMANTICS,
    FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_WRITE, FILE_SHARE_DELETE, FILE_SHARE_READ,
    FILE_SHARE_WRITE, FILE_WRITE_ATTRIBUTES, FILE_WRITE_DATA, FILE_WRITE_EA, OPEN_EXISTING,
    READ_CONTROL, WRITE_DAC, WRITE_OWNER,
};
use windows_sys::Win32::System::SystemServices::SECURITY_DESCRIPTOR_REVISION;
use windows_sys::Win32::System::Threading::{
    GetCurrentProcess, GetCurrentThread, OpenProcessToken, OpenThreadToken,
};

use super::reference_pipes::current_user_sid;
use crate::error::{
    CoreError, Result, ALREADY_EXISTS, FOREIGN_OWNER, HANDLE_OPERATION_FAILED, INVALID_ARGUMENT,
};

const ACCESS_ALLOWED: u8 = 0;
const ACCESS_DENIED: u8 = 1;
const WRITE_LIKE: u32 = FILE_GENERIC_WRITE
    | FILE_WRITE_DATA
    | FILE_APPEND_DATA
    | FILE_WRITE_EA
    | FILE_WRITE_ATTRIBUTES
    | FILE_DELETE_CHILD
    | DELETE
    | WRITE_DAC
    | WRITE_OWNER;

fn error(operation: &'static str) -> CoreError {
    let code = unsafe { GetLastError() };
    CoreError::win32(
        HANDLE_OPERATION_FAILED,
        format!("{operation} failed with Windows error {code}"),
        code,
    )
}

fn refuse(message: impl Into<String>) -> CoreError {
    CoreError::new(INVALID_ARGUMENT, message.into())
}

fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

struct OwnedHandle(HANDLE);

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}

fn ensure_not_reparse(handle: HANDLE, path: &Path) -> Result<()> {
    let mut information = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(handle, &mut information) } == 0 {
        return Err(error("GetFileInformationByHandle"));
    }
    if (information.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
        return Err(refuse(format!(
            "{} is a link or reparse point",
            path.display()
        )));
    }
    Ok(())
}

fn open_no_reparse(path: &Path, write_dac: bool) -> Result<OwnedHandle> {
    let name = wide(path);
    let access = READ_CONTROL | if write_dac { WRITE_DAC } else { 0 };
    let handle = unsafe {
        CreateFileW(
            name.as_ptr(),
            access,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(error("CreateFileW"));
    }
    let owned = OwnedHandle(handle);
    ensure_not_reparse(handle, path)?;
    Ok(owned)
}

/// The token-information copy is self-referential: `TOKEN_USER.Sid` points
/// into the same buffer, exactly as the reference-pipe ACL builder relies on.
fn token_user_sid(user: &[usize]) -> PSID {
    unsafe { (*(user.as_ptr() as *const TOKEN_USER)).User.Sid }
}

fn query_token_sid_buffer(token: HANDLE, class: i32, label: &'static str) -> Result<Vec<usize>> {
    let mut size: u32 = 0;
    unsafe { GetTokenInformation(token, class, ptr::null_mut(), 0, &mut size) };
    if size == 0 {
        return Err(CoreError::new(
            HANDLE_OPERATION_FAILED,
            format!("GetTokenInformation({label}) returned no size"),
        ));
    }
    let mut buffer = vec![0usize; (size as usize).div_ceil(size_of::<usize>())];
    if unsafe {
        GetTokenInformation(
            token,
            class,
            buffer.as_mut_ptr() as *mut c_void,
            size,
            &mut size,
        )
    } == 0
    {
        return Err(error("GetTokenInformation"));
    }
    Ok(buffer)
}

fn normalize_single_token_owner(token: HANDLE) -> Result<()> {
    let user_buf = query_token_sid_buffer(token, TokenUser, "TokenUser")?;
    let user_sid = token_user_sid(&user_buf);
    let owner_buf = query_token_sid_buffer(token, TokenOwner, "TokenOwner")?;
    let owner_sid = unsafe { (*(owner_buf.as_ptr() as *const TOKEN_OWNER)).Owner };
    if !owner_sid.is_null() && unsafe { EqualSid(owner_sid, user_sid) } != 0 {
        return Ok(());
    }
    let desired = TOKEN_OWNER { Owner: user_sid };
    if unsafe {
        SetTokenInformation(
            token,
            TokenOwner,
            &desired as *const TOKEN_OWNER as *const c_void,
            size_of::<TOKEN_OWNER>() as u32,
        )
    } == 0
    {
        return Err(error("SetTokenInformation(TokenOwner)"));
    }
    Ok(())
}

/// Ensures the current process token (and any active thread impersonation
/// token) assigns `TokenUser` as the default owner on newly created objects,
/// instead of `BUILTIN\Administrators` under UAC split-token elevation.
///
/// This mutates the process token, so it is process-wide: every later object
/// the process creates, and every child process that inherits the token (the
/// kernel child included), also defaults to `TokenUser` as owner. That is the
/// intended policy for this addon's processes; it is not scoped to one call.
pub fn ensure_token_owner_is_current_user() -> Result<()> {
    let mut process_token: HANDLE = ptr::null_mut();
    if unsafe {
        OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_QUERY | TOKEN_ADJUST_DEFAULT,
            &mut process_token,
        )
    } == 0
    {
        return Err(error("OpenProcessToken(TOKEN_QUERY|TOKEN_ADJUST_DEFAULT)"));
    }
    let _process_guard = OwnedHandle(process_token);
    normalize_single_token_owner(process_token)?;

    let mut thread_token: HANDLE = ptr::null_mut();
    if unsafe {
        OpenThreadToken(
            GetCurrentThread(),
            TOKEN_QUERY | TOKEN_ADJUST_DEFAULT,
            1,
            &mut thread_token,
        )
    } != 0
    {
        let _thread_guard = OwnedHandle(thread_token);
        normalize_single_token_owner(thread_token)?;
    }
    Ok(())
}

fn system_sid() -> Result<[u32; (SECURITY_MAX_SID_SIZE as usize).div_ceil(4)]> {
    let mut sid = [0u32; (SECURITY_MAX_SID_SIZE as usize).div_ceil(4)];
    let mut length = SECURITY_MAX_SID_SIZE;
    if unsafe {
        CreateWellKnownSid(
            WinLocalSystemSid,
            ptr::null_mut(),
            sid.as_mut_ptr() as PSID,
            &mut length,
        )
    } == 0
    {
        return Err(error("CreateWellKnownSid(LocalSystem)"));
    }
    Ok(sid)
}

fn private_acl(user: &[usize], system: &mut [u32]) -> Result<Vec<u32>> {
    let user_sid = token_user_sid(user);
    let system_sid = system.as_mut_ptr() as PSID;
    let ace_len = |sid: PSID| {
        size_of::<ACCESS_ALLOWED_ACE>() - size_of::<u32>() + unsafe { GetLengthSid(sid) } as usize
    };
    let length = size_of::<ACL>() + ace_len(user_sid) + ace_len(system_sid);
    let mut storage = vec![0u32; length.div_ceil(size_of::<u32>())];
    let acl = storage.as_mut_ptr() as *mut ACL;
    if unsafe { InitializeAcl(acl, length as u32, ACL_REVISION) } == 0 {
        return Err(error("InitializeAcl"));
    }
    for sid in [user_sid, system_sid] {
        if unsafe {
            AddAccessAllowedAceEx(
                acl,
                ACL_REVISION,
                OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE,
                GENERIC_ALL,
                sid,
            )
        } == 0
        {
            return Err(error("AddAccessAllowedAceEx"));
        }
    }
    Ok(storage)
}

/// Explicit security descriptor whose owner is `TokenUser` and whose DACL is
/// protected (`SE_DACL_PROTECTED`) and limited to `TokenUser` + `LocalSystem`.
struct PrivateObjectSecurity {
    descriptor: SECURITY_DESCRIPTOR,
    user: Vec<usize>,
    _acl: Vec<u32>,
}

impl PrivateObjectSecurity {
    fn create() -> Result<Self> {
        let user = current_user_sid()?;
        let user_sid = token_user_sid(&user);
        let mut system = system_sid()?;
        let acl = private_acl(&user, &mut system)?;
        let mut descriptor: SECURITY_DESCRIPTOR = unsafe { std::mem::zeroed() };
        let descriptor_ptr = &mut descriptor as *mut SECURITY_DESCRIPTOR as *mut c_void;
        if unsafe { InitializeSecurityDescriptor(descriptor_ptr, SECURITY_DESCRIPTOR_REVISION) }
            == 0
        {
            return Err(error("InitializeSecurityDescriptor"));
        }
        if unsafe { SetSecurityDescriptorOwner(descriptor_ptr, user_sid, 0) } == 0 {
            return Err(error("SetSecurityDescriptorOwner"));
        }
        if unsafe { SetSecurityDescriptorDacl(descriptor_ptr, 1, acl.as_ptr() as *const ACL, 0) }
            == 0
        {
            return Err(error("SetSecurityDescriptorDacl"));
        }
        if unsafe {
            SetSecurityDescriptorControl(descriptor_ptr, SE_DACL_PROTECTED, SE_DACL_PROTECTED)
        } == 0
        {
            return Err(error("SetSecurityDescriptorControl(SE_DACL_PROTECTED)"));
        }
        Ok(Self {
            descriptor,
            user,
            _acl: acl,
        })
    }

    fn attributes(&mut self) -> SECURITY_ATTRIBUTES {
        SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: &mut self.descriptor as *mut SECURITY_DESCRIPTOR as *mut c_void,
            bInheritHandle: 0,
        }
    }
}

struct SecurityDescriptorGuard(*mut c_void);

impl Drop for SecurityDescriptorGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                LocalFree(self.0);
            }
        }
    }
}

fn validate_security(handle: HANDLE, user: &[usize], path: &Path, check_acl: bool) -> Result<()> {
    let user_sid = token_user_sid(user);
    let mut system = system_sid()?;
    let system_sid = system.as_mut_ptr() as PSID;
    let mut owner: PSID = ptr::null_mut();
    let mut dacl: *mut ACL = ptr::null_mut();
    let mut descriptor: *mut c_void = ptr::null_mut();
    let status = unsafe {
        GetSecurityInfo(
            handle,
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner,
            ptr::null_mut(),
            &mut dacl,
            ptr::null_mut(),
            &mut descriptor,
        )
    };
    let _guard = SecurityDescriptorGuard(descriptor);
    if status != ERROR_SUCCESS {
        return Err(CoreError::new(
            HANDLE_OPERATION_FAILED,
            format!(
                "GetSecurityInfo failed for {} with Windows error {status}",
                path.display()
            ),
        ));
    }
    if owner.is_null() || unsafe { EqualSid(owner, user_sid) } == 0 {
        return Err(CoreError::new(
            FOREIGN_OWNER,
            format!("{} is not owned by the current user", path.display()),
        ));
    }
    if !check_acl {
        return Ok(());
    }
    if dacl.is_null() {
        return Err(refuse(format!("{} has a null DACL", path.display())));
    }
    let count = unsafe { (*dacl).AceCount } as u32;
    for index in 0..count {
        let mut entry: *mut c_void = ptr::null_mut();
        if unsafe { GetAce(dacl, index, &mut entry) } == 0 || entry.is_null() {
            return Err(error("GetAce"));
        }
        let header = unsafe { &*(entry as *const windows_sys::Win32::Security::ACE_HEADER) };
        if header.AceType != ACCESS_ALLOWED && header.AceType != ACCESS_DENIED {
            continue;
        }
        let ace = unsafe { &*(entry as *const ACCESS_ALLOWED_ACE) };
        let sid = &ace.SidStart as *const u32 as PSID;
        if (ace.Mask & WRITE_LIKE) == 0 {
            continue;
        }
        let allowed =
            unsafe { EqualSid(sid, user_sid) } != 0 || unsafe { EqualSid(sid, system_sid) } != 0;
        if !allowed {
            return Err(refuse(format!(
                "{} grants write access outside the current user and SYSTEM",
                path.display()
            )));
        }
    }
    Ok(())
}

fn scan(path: &Path, user: &[usize], count: &mut u32, check_acl: bool) -> Result<()> {
    let metadata = fs::symlink_metadata(path).map_err(|_| error("read child metadata"))?;
    if metadata.file_type().is_symlink() {
        return Err(refuse(format!(
            "{} is a link or reparse point",
            path.display()
        )));
    }
    let opened = open_no_reparse(path, false)?;
    validate_security(opened.0, user, path, check_acl)?;
    *count = count.saturating_add(1);
    if metadata.is_dir() {
        for child in fs::read_dir(path).map_err(|_| error("read directory"))? {
            let child = child.map_err(|_| error("read directory entry"))?;
            scan(&child.path(), user, count, check_acl)?;
        }
    }
    Ok(())
}

/// Creates any missing directory segments with an explicit `TokenUser` owner
/// and protected private DACL. Existing directories are left untouched for the
/// subsequent ownership check.
pub(crate) fn create_private_dir_all(path: &Path) -> Result<()> {
    if path.as_os_str().is_empty() {
        return Err(refuse("secureDirectory requires a nonempty path"));
    }
    ensure_token_owner_is_current_user()?;
    let mut missing: Vec<PathBuf> = Vec::new();
    let mut cursor: &Path = path;
    while !cursor.as_os_str().is_empty() {
        match fs::symlink_metadata(cursor) {
            Ok(_) => break,
            Err(io_err) if io_err.kind() == std::io::ErrorKind::NotFound => {
                missing.push(cursor.to_path_buf());
                match cursor.parent() {
                    Some(parent) if parent != cursor && !parent.as_os_str().is_empty() => {
                        cursor = parent;
                    }
                    _ => break,
                }
            }
            Err(io_err) => {
                return Err(CoreError::new(
                    HANDLE_OPERATION_FAILED,
                    format!("stat directory {} failed: {io_err}", cursor.display()),
                ));
            }
        }
    }
    if missing.is_empty() {
        return Ok(());
    }
    let mut security = PrivateObjectSecurity::create()?;
    let sa = security.attributes();
    for segment in missing.into_iter().rev() {
        let wide_segment = wide(&segment);
        if unsafe { CreateDirectoryW(wide_segment.as_ptr(), &sa) } == 0 {
            let code = unsafe { GetLastError() };
            if code != ERROR_ALREADY_EXISTS {
                return Err(CoreError::win32(
                    HANDLE_OPERATION_FAILED,
                    format!(
                        "CreateDirectoryW failed for {} with Windows error {code}",
                        segment.display()
                    ),
                    code,
                ));
            }
        }
    }
    Ok(())
}

/// Exclusively creates an empty regular file with an explicit `TokenUser` owner
/// and protected private DACL (`CREATE_NEW`).
pub fn create_private_file_exclusive(path: &Path) -> Result<()> {
    if path.as_os_str().is_empty() {
        return Err(refuse("createPrivateFile requires a nonempty path"));
    }
    ensure_token_owner_is_current_user()?;
    let mut security = PrivateObjectSecurity::create()?;
    let sa = security.attributes();
    let name = wide(path);
    let handle = unsafe {
        CreateFileW(
            name.as_ptr(),
            GENERIC_WRITE | READ_CONTROL,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            &sa,
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT,
            ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        let code = unsafe { GetLastError() };
        if code == ERROR_FILE_EXISTS || code == ERROR_ALREADY_EXISTS {
            return Err(CoreError::win32(
                ALREADY_EXISTS,
                format!("{} already exists", path.display()),
                code,
            ));
        }
        return Err(CoreError::win32(
            HANDLE_OPERATION_FAILED,
            format!(
                "CreateFileW failed for {} with Windows error {code}",
                path.display()
            ),
            code,
        ));
    }
    let owned = OwnedHandle(handle);
    ensure_not_reparse(owned.0, path)?;
    validate_security(owned.0, &security.user, path, true)
}

pub fn create_private_file_exclusive_text(text: &str) -> Result<()> {
    if text.is_empty() || text.len() > 4096 {
        return Err(refuse("createPrivateFile path must be 1..4096 UTF-8 bytes"));
    }
    create_private_file_exclusive(&PathBuf::from(text))
}

/// Creates or replaces a private regular file with an explicit `TokenUser`
/// owner and protected private DACL (`CREATE_ALWAYS`), writing all `bytes`.
pub(crate) fn write_private_file_replace(path: &Path, bytes: &[u8]) -> Result<()> {
    if path.as_os_str().is_empty() {
        return Err(refuse("writePrivateFile requires a nonempty path"));
    }
    ensure_token_owner_is_current_user()?;
    let mut security = PrivateObjectSecurity::create()?;
    let sa = security.attributes();
    let name = wide(path);
    let handle = unsafe {
        CreateFileW(
            name.as_ptr(),
            GENERIC_WRITE | READ_CONTROL,
            FILE_SHARE_READ,
            &sa,
            CREATE_ALWAYS,
            FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT,
            ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(error("CreateFileW"));
    }
    let owned = OwnedHandle(handle);
    ensure_not_reparse(owned.0, path)?;
    validate_security(owned.0, &security.user, path, true)?;
    let mut offset = 0usize;
    while offset < bytes.len() {
        let chunk = (bytes.len() - offset).min(u32::MAX as usize) as u32;
        let mut written = 0u32;
        if unsafe {
            WriteFile(
                owned.0,
                bytes[offset..].as_ptr(),
                chunk,
                &mut written,
                ptr::null_mut(),
            )
        } == 0
        {
            return Err(error("WriteFile"));
        }
        if written == 0 {
            return Err(CoreError::new(
                HANDLE_OPERATION_FAILED,
                "WriteFile wrote zero bytes",
            ));
        }
        offset += written as usize;
    }
    if unsafe { FlushFileBuffers(owned.0) } == 0 {
        return Err(error("FlushFileBuffers"));
    }
    Ok(())
}

/// Applies and verifies the private root DACL. Existing children are reset to
/// the root's inherited policy; links, reparse points and foreign writers are
/// refused rather than silently trusted.
pub fn secure_directory(path: &Path) -> Result<u32> {
    if path.as_os_str().is_empty() {
        return Err(refuse("secureDirectory requires a nonempty path"));
    }
    create_private_dir_all(path)?;
    let metadata = fs::symlink_metadata(path).map_err(|_| error("read root metadata"))?;
    if !metadata.is_dir() {
        return Err(refuse(format!("{} is not a directory", path.display())));
    }
    let root = open_no_reparse(path, true)?;
    let user = current_user_sid()?;
    validate_security(root.0, &user, path, false)?;
    // Refuse links, reparse points and foreign ownership before any mutation:
    // the reset below must never "repair" a tree we have no right to trust.
    let mut pre_count = 0;
    scan(path, &user, &mut pre_count, false)?;
    let mut system = system_sid()?;
    let acl = private_acl(&user, &mut system)?;
    let wide_root = wide(path);
    let status = unsafe {
        TreeResetNamedSecurityInfoW(
            wide_root.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            ptr::null_mut(),
            ptr::null_mut(),
            acl.as_ptr() as *const ACL,
            ptr::null_mut(),
            0,
            None,
            0,
            ptr::null_mut(),
        )
    };
    if status != ERROR_SUCCESS {
        return Err(CoreError::new(
            HANDLE_OPERATION_FAILED,
            format!(
                "TreeResetNamedSecurityInfoW failed for {} with Windows error {status}",
                path.display()
            ),
        ));
    }
    validate_security(root.0, &user, path, true)?;
    let mut count = 0;
    scan(path, &user, &mut count, true)?;
    Ok(count)
}

pub fn secure_directory_path(text: &str) -> Result<u32> {
    if text.is_empty() || text.len() > 4096 {
        return Err(refuse("secureDirectory path must be 1..4096 UTF-8 bytes"));
    }
    secure_directory(&PathBuf::from(text))
}

/// Read-only owner/DACL writer-policy verification for one existing file or
/// directory. Nothing is created or modified; links and reparse points refuse
/// at the open, exactly as the protecting scan refuses them.
pub fn verify_private_path(path: &Path) -> Result<()> {
    if path.as_os_str().is_empty() {
        return Err(refuse("verifyPrivatePath requires a nonempty path"));
    }
    let opened = open_no_reparse(path, false)?;
    let user = current_user_sid()?;
    validate_security(opened.0, &user, path, true)
}

pub fn verify_private_path_text(text: &str) -> Result<()> {
    if text.is_empty() || text.len() > 4096 {
        return Err(refuse("verifyPrivatePath path must be 1..4096 UTF-8 bytes"));
    }
    verify_private_path(&PathBuf::from(text))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};
    use windows_sys::Win32::Security::{
        TokenElevation, WinBuiltinAdministratorsSid, TOKEN_ELEVATION,
    };

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let stamp = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();
            let dir = std::env::temp_dir().join(format!(
                "nrio-secdir-{tag}-{}-{stamp}",
                std::process::id()
            ));
            fs::create_dir_all(&dir).expect("create temp parent");
            Self(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn process_is_elevated() -> bool {
        let mut token: HANDLE = ptr::null_mut();
        if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
            return false;
        }
        let _guard = OwnedHandle(token);
        let mut elevation: TOKEN_ELEVATION = unsafe { std::mem::zeroed() };
        let mut returned = 0u32;
        let ok = unsafe {
            GetTokenInformation(
                token,
                TokenElevation,
                &mut elevation as *mut _ as *mut c_void,
                size_of::<TOKEN_ELEVATION>() as u32,
                &mut returned,
            )
        };
        ok != 0 && elevation.TokenIsElevated != 0
    }

    fn administrators_sid() -> [u32; (SECURITY_MAX_SID_SIZE as usize).div_ceil(4)] {
        let mut sid = [0u32; (SECURITY_MAX_SID_SIZE as usize).div_ceil(4)];
        let mut length = SECURITY_MAX_SID_SIZE;
        let ok = unsafe {
            CreateWellKnownSid(
                WinBuiltinAdministratorsSid,
                ptr::null_mut(),
                sid.as_mut_ptr() as PSID,
                &mut length,
            )
        };
        assert_ne!(ok, 0, "CreateWellKnownSid(Administrators)");
        sid
    }

    fn force_administrators_token_owner_if_elevated() {
        if !process_is_elevated() {
            return;
        }
        let mut admin_sid = administrators_sid();
        let mut token: HANDLE = ptr::null_mut();
        assert_ne!(
            unsafe {
                OpenProcessToken(
                    GetCurrentProcess(),
                    TOKEN_QUERY | TOKEN_ADJUST_DEFAULT,
                    &mut token,
                )
            },
            0
        );
        let _guard = OwnedHandle(token);
        let owner = TOKEN_OWNER {
            Owner: admin_sid.as_mut_ptr() as PSID,
        };
        assert_ne!(
            unsafe {
                SetTokenInformation(
                    token,
                    TokenOwner,
                    &owner as *const _ as *const c_void,
                    size_of::<TOKEN_OWNER>() as u32,
                )
            },
            0,
            "set TokenOwner to Administrators"
        );
    }

    #[test]
    fn creates_token_user_owned_directories_and_files_even_when_token_owner_is_administrators() {
        force_administrators_token_owner_if_elevated();

        let parent = TempDir::new("created");
        let nested = parent.0.join("nested").join("state");
        let entries = secure_directory(&nested)
            .expect("secure_directory should accept its own created dirs");
        assert!(entries >= 1);
        verify_private_path(&nested).expect("created root must pass verify_private_path");
        verify_private_path(&parent.0.join("nested"))
            .expect("created intermediate segment must pass verify_private_path");

        // Force Administrators TokenOwner again to verify create_private_file_exclusive
        // also stamps TokenUser via its explicit SECURITY_DESCRIPTOR at creation.
        force_administrators_token_owner_if_elevated();
        let exclusive = nested.join("drain-control.v1.tmp");
        create_private_file_exclusive(&exclusive)
            .expect("create_private_file_exclusive must create TokenUser-owned file");
        verify_private_path(&exclusive)
            .expect("exclusive private file must pass verify_private_path");
        let collision = create_private_file_exclusive(&exclusive)
            .expect_err("second exclusive create on same path must fail");
        assert_eq!(collision.code(), ALREADY_EXISTS);

        // Subsequent standard std::fs writes in the same process also carry
        // TokenUser ownership once the process token default owner is normalized.
        let journal = nested.join("journal.log");
        fs::write(&journal, b"ok\n").expect("write child file");
        verify_private_path(&journal)
            .expect("child file written after protection must pass verify_private_path");
        secure_directory(&nested)
            .expect("re-securing populated state root on restart must pass");
    }

    #[test]
    fn refuses_preexisting_foreign_or_administrators_owned_directory() {
        let parent = TempDir::new("foreign");
        let target = parent.0.join("preexisting");
        if process_is_elevated() {
            let mut admin_sid = administrators_sid();
            let mut sd: SECURITY_DESCRIPTOR = unsafe { std::mem::zeroed() };
            let sd_ptr = &mut sd as *mut _ as *mut c_void;
            assert_ne!(
                unsafe { InitializeSecurityDescriptor(sd_ptr, SECURITY_DESCRIPTOR_REVISION) },
                0
            );
            assert_ne!(
                unsafe { SetSecurityDescriptorOwner(sd_ptr, admin_sid.as_mut_ptr() as PSID, 0) },
                0
            );
            let sa = SECURITY_ATTRIBUTES {
                nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: sd_ptr,
                bInheritHandle: 0,
            };
            let wide_target = wide(&target);
            assert_ne!(unsafe { CreateDirectoryW(wide_target.as_ptr(), &sa) }, 0);
            let err = secure_directory(&target)
                .expect_err("preexisting Administrators-owned directory must be refused");
            assert_eq!(err.code(), FOREIGN_OWNER, "unexpected error: {err}");
            assert!(
                err.message().contains("not owned by the current user"),
                "unexpected error: {err}"
            );
        } else {
            fs::create_dir_all(&target).expect("create target");
            let err = verify_private_path(&target)
                .expect_err("unprotected inherited temp directory must fail verify_private_path");
            assert!(
                err.message().contains("grants write access outside")
                    || err.message().contains("not owned by the current user"),
                "unexpected error: {err}"
            );
        }
    }
}
