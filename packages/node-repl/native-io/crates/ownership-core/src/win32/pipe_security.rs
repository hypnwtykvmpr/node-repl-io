//! Private DACLs for named pipes this process serves but did not create
//! natively (Node's `net` servers), which cannot set a descriptor themselves.
//!
//! A pipe's security descriptor belongs to its name, so setting it through any
//! instance covers every current and future instance. The only way to reach it
//! is a client open, so securing costs the server one connection that closes
//! at once.
//!
//! The DACL is the one `PipeSecurity` gives this crate's own pipes. Those also
//! set `PIPE_REJECT_REMOTE_CLIENTS`, which only the creator can. A deny ACE for
//! NETWORK is no substitute: a network logon (SSH, a service) puts NETWORK in
//! the token of every local process of that session, so it would lock the user
//! out of their own pipes.

use std::ffi::c_void;
use std::mem::size_of;
use std::ptr;

use windows_sys::Win32::Foundation::{
    GetLastError, LocalFree, ERROR_PIPE_BUSY, ERROR_SUCCESS, GENERIC_ALL, HANDLE,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertSecurityDescriptorToStringSecurityDescriptorW, GetSecurityInfo, SetSecurityInfo,
    SDDL_REVISION_1, SE_KERNEL_OBJECT,
};
use windows_sys::Win32::Security::{
    AddAccessAllowedAce, CreateWellKnownSid, EqualSid, GetAce, GetLengthSid,
    GetSecurityDescriptorControl, InitializeAcl, WinLocalSystemSid, ACCESS_ALLOWED_ACE, ACE_HEADER,
    ACL, ACL_REVISION, DACL_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION, PSID,
    SECURITY_MAX_SID_SIZE, SE_DACL_PROTECTED, TOKEN_USER,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, OPEN_EXISTING, READ_CONTROL, SECURITY_IDENTIFICATION, SECURITY_SQOS_PRESENT,
    WRITE_DAC,
};
use windows_sys::Win32::System::Pipes::{GetNamedPipeServerProcessId, WaitNamedPipeW};
use windows_sys::Win32::System::Threading::GetCurrentProcessId;

use super::handle::OwnedHandle;
use super::reference_pipes::current_user_sid;
use crate::error::{CoreError, Result, FOREIGN_OWNER, HANDLE_OPERATION_FAILED, INVALID_ARGUMENT};

const PIPE_PREFIX: &str = r"\\.\pipe\";
/// The kernel limit for a pipe name, prefix included.
const MAX_PIPE_NAME_CHARS: usize = 256;
const BUSY_WAIT_MS: u32 = 2_000;
const ACCESS_ALLOWED: u8 = 0;

type SidBuffer = [u32; (SECURITY_MAX_SID_SIZE as usize).div_ceil(size_of::<u32>())];

fn error(operation: &str) -> CoreError {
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

fn well_known_sid(kind: i32, label: &str) -> Result<SidBuffer> {
    let mut sid: SidBuffer = [0; (SECURITY_MAX_SID_SIZE as usize).div_ceil(size_of::<u32>())];
    let mut length = SECURITY_MAX_SID_SIZE;
    if unsafe { CreateWellKnownSid(kind, ptr::null_mut(), sid.as_mut_ptr() as PSID, &mut length) }
        == 0
    {
        return Err(error(&format!("CreateWellKnownSid({label})")));
    }
    Ok(sid)
}

fn validate_name(name: &str) -> Result<Vec<u16>> {
    let rest = name.strip_prefix(PIPE_PREFIX).unwrap_or("");
    if rest.is_empty()
        || name.chars().count() > MAX_PIPE_NAME_CHARS
        || name.contains('\0')
        || rest.contains('/')
    {
        return Err(refuse(format!(
            "securePipe needs a local pipe name starting with {PIPE_PREFIX}"
        )));
    }
    Ok(name.encode_utf16().chain(std::iter::once(0)).collect())
}

fn open_pipe(name: &str, wide: &[u16]) -> Result<OwnedHandle> {
    for attempt in 0..2 {
        let handle = unsafe {
            CreateFileW(
                wide.as_ptr(),
                READ_CONTROL | WRITE_DAC,
                0,
                ptr::null(),
                OPEN_EXISTING,
                // The server is ours; it gets no more than identification.
                SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
                ptr::null_mut(),
            )
        };
        if let Some(owned) = OwnedHandle::from_raw(handle) {
            return Ok(owned);
        }
        let code = unsafe { GetLastError() };
        if code != ERROR_PIPE_BUSY || attempt == 1 {
            return Err(CoreError::win32(
                HANDLE_OPERATION_FAILED,
                format!("opening {name} failed with Windows error {code}"),
                code,
            ));
        }
        unsafe { WaitNamedPipeW(wide.as_ptr(), BUSY_WAIT_MS) };
    }
    unreachable!("the loop returns on its second attempt")
}

fn private_pipe_acl(user: PSID, system: PSID) -> Result<Vec<u32>> {
    let ace_len = |sid: PSID| {
        size_of::<ACCESS_ALLOWED_ACE>() - size_of::<u32>() + unsafe { GetLengthSid(sid) } as usize
    };
    let length = size_of::<ACL>() + ace_len(user) + ace_len(system);
    let mut storage = vec![0u32; length.div_ceil(size_of::<u32>())];
    let acl = storage.as_mut_ptr() as *mut ACL;
    if unsafe { InitializeAcl(acl, length as u32, ACL_REVISION) } == 0 {
        return Err(error("InitializeAcl"));
    }
    for sid in [user, system] {
        if unsafe { AddAccessAllowedAce(acl, ACL_REVISION, GENERIC_ALL, sid) } == 0 {
            return Err(error("AddAccessAllowedAce"));
        }
    }
    Ok(storage)
}

struct LocalMemory(*mut c_void);

impl Drop for LocalMemory {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { LocalFree(self.0) };
        }
    }
}

/// Reads the DACL back and accepts exactly: protected, allow the current user,
/// allow SYSTEM. Returns its SDDL.
fn verify_private_dacl(handle: HANDLE, name: &str, user: PSID, system: PSID) -> Result<String> {
    let mut dacl: *mut ACL = ptr::null_mut();
    let mut descriptor: *mut c_void = ptr::null_mut();
    let status = unsafe {
        GetSecurityInfo(
            handle,
            SE_KERNEL_OBJECT,
            DACL_SECURITY_INFORMATION,
            ptr::null_mut(),
            ptr::null_mut(),
            &mut dacl,
            ptr::null_mut(),
            &mut descriptor,
        )
    };
    let _descriptor = LocalMemory(descriptor);
    if status != ERROR_SUCCESS {
        return Err(CoreError::win32(
            HANDLE_OPERATION_FAILED,
            format!("reading the DACL of {name} failed with Windows error {status}"),
            status,
        ));
    }
    let mut control = 0u16;
    let mut revision = 0u32;
    if unsafe { GetSecurityDescriptorControl(descriptor, &mut control, &mut revision) } == 0 {
        return Err(error("GetSecurityDescriptorControl"));
    }
    if dacl.is_null() || (control & SE_DACL_PROTECTED) == 0 {
        return Err(refuse(format!("{name} did not keep a protected DACL")));
    }
    let expected = [user, system];
    if u32::from(unsafe { (*dacl).AceCount }) != expected.len() as u32 {
        return Err(refuse(format!("{name} has an unexpected DACL")));
    }
    for (index, sid) in expected.into_iter().enumerate() {
        let mut entry: *mut c_void = ptr::null_mut();
        if unsafe { GetAce(dacl, index as u32, &mut entry) } == 0 || entry.is_null() {
            return Err(error("GetAce"));
        }
        let header = unsafe { &*(entry as *const ACE_HEADER) };
        let ace = unsafe { &*(entry as *const ACCESS_ALLOWED_ACE) };
        let ace_sid = &ace.SidStart as *const u32 as PSID;
        if header.AceType != ACCESS_ALLOWED
            || ace.Mask == 0
            || unsafe { EqualSid(ace_sid, sid) } == 0
        {
            return Err(refuse(format!("{name} has an unexpected DACL")));
        }
    }
    let mut text: *mut u16 = ptr::null_mut();
    if unsafe {
        ConvertSecurityDescriptorToStringSecurityDescriptorW(
            descriptor,
            SDDL_REVISION_1,
            DACL_SECURITY_INFORMATION,
            &mut text,
            ptr::null_mut(),
        )
    } == 0
    {
        return Err(error(
            "ConvertSecurityDescriptorToStringSecurityDescriptorW",
        ));
    }
    let _text = LocalMemory(text as *mut c_void);
    let length = (0..).take_while(|&i| unsafe { *text.add(i) } != 0).count();
    Ok(String::from_utf16_lossy(unsafe {
        std::slice::from_raw_parts(text, length)
    }))
}

/// Replaces the DACL of a pipe this process serves with a protected one for
/// the current user and SYSTEM only, and returns the verified DACL as SDDL. A
/// pipe served by another process is refused.
pub fn secure_pipe_text(name: &str) -> Result<String> {
    let wide = validate_name(name)?;
    let pipe = open_pipe(name, &wide)?;
    let mut server = 0u32;
    if unsafe { GetNamedPipeServerProcessId(pipe.as_raw(), &mut server) } == 0 {
        return Err(error("GetNamedPipeServerProcessId"));
    }
    if server != unsafe { GetCurrentProcessId() } {
        return Err(CoreError::new(
            FOREIGN_OWNER,
            format!("{name} is served by another process ({server})"),
        ));
    }
    let user_buffer = current_user_sid()?;
    let user = unsafe { (*(user_buffer.as_ptr() as *const TOKEN_USER)).User.Sid };
    let mut system = well_known_sid(WinLocalSystemSid, "LocalSystem")?;
    let system = system.as_mut_ptr() as PSID;
    let acl = private_pipe_acl(user, system)?;
    let status = unsafe {
        SetSecurityInfo(
            pipe.as_raw(),
            SE_KERNEL_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            ptr::null_mut(),
            ptr::null_mut(),
            acl.as_ptr() as *const ACL,
            ptr::null(),
        )
    };
    if status != ERROR_SUCCESS {
        return Err(CoreError::win32(
            HANDLE_OPERATION_FAILED,
            format!("setting the DACL of {name} failed with Windows error {status}"),
            status,
        ));
    }
    verify_private_dacl(pipe.as_raw(), name, user, system)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_names_outside_the_local_pipe_namespace() {
        for name in [
            "",
            r"\\.\pipe\",
            r"C:\temp\file",
            r"\\server\pipe\name",
            "\\\\.\\pipe\\a\0b",
            r"\\.\pipe\a/b",
        ] {
            let failure = secure_pipe_text(name).expect_err(name);
            assert_eq!(failure.code(), INVALID_ARGUMENT, "{name}");
        }
        let long = format!(r"\\.\pipe\{}", "a".repeat(MAX_PIPE_NAME_CHARS));
        assert_eq!(
            secure_pipe_text(&long).expect_err("long").code(),
            INVALID_ARGUMENT
        );
    }

    #[test]
    fn reports_a_missing_pipe_without_creating_it() {
        let name = format!(r"\\.\pipe\nrio-missing-{}", std::process::id());
        let failure = secure_pipe_text(&name).expect_err("missing pipe");
        assert_eq!(failure.code(), HANDLE_OPERATION_FAILED);
    }
}
