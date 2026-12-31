//! Windows USB battery sources: standard HID feature reports and an allowlisted Logi Bolt adapter.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::time::{Duration, Instant};
use windows::core::{Result as WinResult, HRESULT, PCWSTR};
use windows::Win32::Devices::DeviceAndDriverInstallation::{
    CM_Get_Device_Interface_ListW, CM_Get_Device_Interface_List_SizeW,
    CM_Get_Device_Interface_PropertyW, CM_Get_Parent, CM_Locate_DevNodeW,
    CM_GET_DEVICE_INTERFACE_LIST_PRESENT, CM_LOCATE_DEVNODE_NORMAL, CR_BUFFER_SMALL, CR_SUCCESS,
};
use windows::Win32::Devices::HumanInterfaceDevice::{
    HidD_FreePreparsedData, HidD_GetAttributes, HidD_GetHidGuid, HidD_GetPreparsedData,
    HidP_Feature, HidP_GetCaps, HidP_GetSpecificValueCaps, HidP_GetUsageValue,
    HidP_InitializeReportForID, HidP_Input, HidP_Output, HIDD_ATTRIBUTES, HIDP_CAPS,
    HIDP_STATUS_SUCCESS, HIDP_VALUE_CAPS, HID_USAGE_GENERIC_DEVICE_BATTERY_STRENGTH,
    HID_USAGE_PAGE_GENERIC_DEVICE, PHIDP_PREPARSED_DATA,
};
use windows::Win32::Devices::Properties::{
    DEVPKEY_Device_InstanceId, DEVPROPTYPE, DEVPROP_TYPE_STRING,
};
use windows::Win32::Foundation::{
    CloseHandle, ERROR_IO_PENDING, GENERIC_READ, GENERIC_WRITE, HANDLE, WAIT_OBJECT_0,
};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, ReadFile, WriteFile, FILE_FLAG_OVERLAPPED, FILE_SHARE_READ, FILE_SHARE_WRITE,
    OPEN_EXISTING,
};
use windows::Win32::System::Threading::{CreateEventW, WaitForSingleObject};
use windows::Win32::System::IO::{CancelIoEx, DeviceIoControl, GetOverlappedResultEx, OVERLAPPED};

#[derive(Default, Debug)]
pub(super) struct HidReadings {
    pub batteries: HashMap<u32, HidBattery>,
    pub bolt_devices: Vec<BoltDevice>,
}

#[derive(Debug)]
pub(super) struct HidBattery {
    pub percent: u8,
}

#[derive(Debug)]
pub(super) struct BoltDevice {
    pub devinst: u32,
    pub slot: u8,
    pub name: String,
    pub kind: &'static str,
    pub percent: Option<u8>,
}

#[derive(Default)]
struct BoltChannels {
    long: Option<(u32, Handle)>,
    short: Option<Handle>,
}

/// Only inspect interfaces the caller has already associated with present USB peripherals.
pub(super) fn read_usb(allowed: &HashSet<u32>) -> HidReadings {
    let mut readings = HidReadings::default();
    if allowed.is_empty() || IO_STUCK.load(Ordering::Relaxed) {
        return readings;
    }
    let Some(paths) = hid_paths() else {
        return readings;
    };
    let deadline = Instant::now() + Duration::from_secs(6);
    let mut read = HashSet::new();
    let mut receivers: HashMap<u32, BoltChannels> = HashMap::new();
    for path in paths.split_inclusive(|part| *part == 0) {
        if path.len() <= 1 || path.last() != Some(&0) || Instant::now() >= deadline {
            break;
        }
        let path = PCWSTR(path.as_ptr());
        let Some((devinst, id)) = instance(path) else {
            continue;
        };
        if !allowed.contains(&devinst) || !read.insert(devinst) {
            continue;
        }
        let Some(handle) = open(path, 0) else {
            continue;
        };
        let Some(preparsed) = Preparsed::of(&handle) else {
            continue;
        };
        let mut caps = HIDP_CAPS::default();
        if unsafe { HidP_GetCaps(preparsed.0, &mut caps) } != HIDP_STATUS_SUCCESS {
            continue;
        }
        if let Some(kind) = bolt_collection(&handle, &id, &preparsed, &caps) {
            let mut parent = 0;
            if unsafe { CM_Get_Parent(&mut parent, devinst, 0) } != CR_SUCCESS {
                continue;
            }
            if let Some(channel) = open(path, (GENERIC_READ | GENERIC_WRITE).0) {
                let receiver = receivers.entry(parent).or_default();
                if kind == LONG_ID {
                    receiver.long = Some((devinst, channel));
                } else {
                    receiver.short = Some(channel);
                }
            }
        } else if let Some(percent) = standard_battery(&handle, &preparsed, &caps, deadline) {
            readings.batteries.insert(devinst, HidBattery { percent });
        }
    }
    for receiver in receivers.into_values() {
        let (Some((devinst, long)), Some(short)) = (receiver.long, receiver.short) else {
            continue;
        };
        for slot in 1..=6 {
            if bolt_paired(&long, &short, slot, deadline) {
                if let Some(device) = bolt_slot(&long, devinst, slot, deadline) {
                    readings.bolt_devices.push(device);
                }
            }
        }
    }
    readings
}

fn hid_paths() -> Option<Vec<u16>> {
    let guid = unsafe { HidD_GetHidGuid() };
    let flags = CM_GET_DEVICE_INTERFACE_LIST_PRESENT;
    // The list can change between the size query and the read.
    for _ in 0..3 {
        let mut size = 0;
        if unsafe { CM_Get_Device_Interface_List_SizeW(&mut size, &guid, PCWSTR::null(), flags) }
            != CR_SUCCESS
            || !(2..=65_536).contains(&size)
        {
            return None;
        }
        let mut paths = vec![0; size as usize];
        match unsafe { CM_Get_Device_Interface_ListW(&guid, PCWSTR::null(), &mut paths, flags) } {
            CR_SUCCESS => return Some(paths),
            CR_BUFFER_SMALL => continue,
            _ => break,
        }
    }
    None
}

fn instance(path: PCWSTR) -> Option<(u32, String)> {
    let mut kind = DEVPROPTYPE::default();
    let mut id = [0u16; 256]; // Windows MAX_DEVICE_ID_LEN is 200 including the terminator.
    let mut bytes = size_of_val(&id) as u32;
    if unsafe {
        CM_Get_Device_Interface_PropertyW(
            path,
            &DEVPKEY_Device_InstanceId,
            &mut kind,
            Some(id.as_mut_ptr().cast()),
            &mut bytes,
            0,
        )
    } != CR_SUCCESS
        || kind != DEVPROP_TYPE_STRING
    {
        return None;
    }
    let mut devinst = 0;
    if unsafe { CM_Locate_DevNodeW(&mut devinst, PCWSTR(id.as_ptr()), CM_LOCATE_DEVNODE_NORMAL) }
        != CR_SUCCESS
    {
        return None;
    }
    let len = id.iter().position(|unit| *unit == 0)?;
    Some((devinst, String::from_utf16_lossy(&id[..len])))
}

struct Handle(HANDLE);
impl Drop for Handle {
    fn drop(&mut self) {
        let _ = unsafe { CloseHandle(self.0) };
    }
}

fn open(path: PCWSTR, access: u32) -> Option<Handle> {
    // All handles are shared; inspect the descriptor with neither read nor write access.
    unsafe {
        CreateFileW(
            path,
            access,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            None,
            OPEN_EXISTING,
            FILE_FLAG_OVERLAPPED,
            None,
        )
    }
    .ok()
    .map(Handle)
}

struct Preparsed(PHIDP_PREPARSED_DATA);
impl Preparsed {
    fn of(handle: &Handle) -> Option<Self> {
        let mut data = PHIDP_PREPARSED_DATA::default();
        unsafe { HidD_GetPreparsedData(handle.0, &mut data) }.then(|| Self(data))
    }
}
impl Drop for Preparsed {
    fn drop(&mut self) {
        unsafe { HidD_FreePreparsedData(self.0) };
    }
}

fn standard_battery(
    handle: &Handle,
    data: &Preparsed,
    caps: &HIDP_CAPS,
    deadline: Instant,
) -> Option<u8> {
    let size = usize::from(caps.FeatureReportByteLength);
    let capacity_count = usize::from(caps.NumberFeatureValueCaps);
    if !(2..=4096).contains(&size) || !(1..=256).contains(&capacity_count) {
        return None;
    }
    // USB-IF: Battery Strength is a fraction of the declared logical range, while Relative
    // State of Charge (Battery System page 0x85) is already a percentage. Ignore UPS/power
    // devices and capacities/degrees that are not directly a percentage of usable charge.
    if matches!(caps.UsagePage, 0x84 | 0x85) {
        return None;
    }
    for (page, usage) in [
        (
            HID_USAGE_PAGE_GENERIC_DEVICE,
            HID_USAGE_GENERIC_DEVICE_BATTERY_STRENGTH,
        ),
        (0x85, 0x64),
    ] {
        let mut found = vec![HIDP_VALUE_CAPS::default(); capacity_count];
        let mut found_len = caps.NumberFeatureValueCaps;
        if unsafe {
            HidP_GetSpecificValueCaps(
                HidP_Feature,
                Some(page),
                None,
                Some(usage),
                found.as_mut_ptr(),
                &mut found_len,
                data.0,
            )
        } != HIDP_STATUS_SUCCESS
        {
            continue;
        }
        for field in found.iter().take(usize::from(found_len)) {
            if field.IsAlias
                || !field.IsAbsolute
                || field.ReportCount != 1
                || !(1..=32).contains(&field.BitSize)
                || field.LogicalMin >= field.LogicalMax
            {
                continue;
            }
            let mut report = vec![0; size];
            report[0] = field.ReportID;
            // hidclass.h IOCTL_HID_GET_FEATURE (METHOD_OUT_DIRECT), deliberately no SetFeature.
            const GET_FEATURE: u32 = 0x000B_0192;
            let until = deadline.min(Instant::now() + Duration::from_millis(300));
            let report = with_io(handle, report, until, |buf, ol| {
                let ptr = buf.as_mut_ptr().cast();
                unsafe {
                    DeviceIoControl(
                        handle.0,
                        GET_FEATURE,
                        Some(ptr),
                        size as u32,
                        Some(ptr),
                        size as u32,
                        None,
                        Some(ol),
                    )
                }
            });
            let Some((report, count)) = report else {
                continue;
            };
            if count < size.saturating_sub(1) || report[0] != field.ReportID {
                continue;
            }
            let mut raw = 0;
            if unsafe {
                HidP_GetUsageValue(
                    HidP_Feature,
                    page,
                    Some(field.LinkCollection),
                    usage,
                    &mut raw,
                    data.0,
                    &report,
                )
            } != HIDP_STATUS_SUCCESS
            {
                continue;
            }
            let percent = if page == 0x85 {
                (field.LogicalMin == 0
                    && field.LogicalMax == 100
                    && field.UnitsExp == 0
                    && raw <= 100)
                    .then_some(raw as u8)
            } else {
                battery_percent(raw, field.BitSize, field.LogicalMin, field.LogicalMax)
            };
            if percent.is_some() {
                return percent;
            }
        }
    }
    None
}

fn battery_percent(raw: u32, bits: u16, min: i32, max: i32) -> Option<u8> {
    if !(1..=32).contains(&bits) || min >= max {
        return None;
    }
    let (min, max) = (i64::from(min), i64::from(max));
    let mut value = i64::from(raw);
    let limit = 1i64 << bits;
    if value >= limit {
        return None;
    }
    // HidP_GetUsageValue returns an unsigned value even when the descriptor declares it signed.
    if min < 0 && value >= limit / 2 {
        value -= limit;
    }
    if !(min..=max).contains(&value) {
        return None;
    }
    let range = max - min;
    Some((((value - min) * 100 + range / 2) / range) as u8)
}

const LONG_ID: u8 = 0x11;
const LONG_LEN: usize = 20;
const SHORT_ID: u8 = 0x10;
const SHORT_LEN: usize = 7;

fn bolt_collection(handle: &Handle, id: &str, data: &Preparsed, caps: &HIDP_CAPS) -> Option<u8> {
    let (report_id, len) = match caps.Usage {
        1 => (SHORT_ID, SHORT_LEN),
        2 => (LONG_ID, LONG_LEN),
        _ => return None,
    };
    if caps.UsagePage != 0xff00
        || caps.InputReportByteLength as usize != len
        || caps.OutputReportByteLength as usize != len
        || !id
            .to_ascii_uppercase()
            .starts_with("HID\\VID_046D&PID_C548&MI_02&")
    {
        return None;
    }
    let mut attrs = HIDD_ATTRIBUTES {
        Size: size_of::<HIDD_ATTRIBUTES>() as u32,
        ..Default::default()
    };
    let mut report = [0; LONG_LEN];
    ((unsafe { HidD_GetAttributes(handle.0, &mut attrs) })
        && attrs.VendorID == 0x046d && attrs.ProductID == 0xc548
        && [HidP_Input, HidP_Output].into_iter().all(|kind|
            unsafe { HidP_InitializeReportForID(kind, report_id, data.0, &mut report[..len]) } == HIDP_STATUS_SUCCESS))
        .then_some(report_id)
}

fn bolt_paired(long: &Handle, short: &Handle, slot: u8, deadline: Instant) -> bool {
    // Read receiver pairing info (HID++ 1.0 get-long-register 0xB5, Bolt subregister
    // 0x50 + slot). Windows sends the 7-byte request on the short collection, but the
    // register data returns on the long collection. No pairing or notification changes.
    let sub_register = 0x50 | slot;
    let query = vec![SHORT_ID, 0xff, 0x83, 0xb5, sub_register, 0, 0];
    let deadline = deadline.min(Instant::now() + Duration::from_millis(120));
    if !write_report(short, query, deadline) {
        return false;
    }
    while Instant::now() < deadline {
        let Some(reply) = read_report(long, deadline) else {
            return false;
        };
        if reply.len() == LONG_LEN && reply[..5] == [LONG_ID, 0xff, 0x83, 0xb5, sub_register] {
            return true;
        }
    }
    false
}

// Logitech's HID++ 2.0 specification: 0x0000 root, 0x0005 name/type, 0x1004 & 0x1000 battery.
// BrimDeck likewise addresses receiver slots individually over the FF00:0002 long collection.
fn bolt_slot(channel: &Handle, devinst: u32, slot: u8, deadline: Instant) -> Option<BoltDevice> {
    let ping = 0xa0 | slot;
    let version = bolt_request(channel, slot, 0, 1, &[0, 0, ping], deadline)?;
    if version[0] < 2 || version[2] != ping {
        return None;
    }
    let request = |feature, function, parameters: &[u8]| {
        bolt_request(channel, slot, feature, function, parameters, deadline)
    };
    let feature = |id: u16| {
        request(0, 0, &id.to_be_bytes())
            .map(|reply| reply[0])
            .filter(|index| (1..0xff).contains(index))
    };

    let name_index = feature(0x0005)?;
    let name_len = request(name_index, 0, &[])?[0];
    if !(1..=64).contains(&name_len) {
        return None;
    }
    let mut name = Vec::with_capacity(name_len.into());
    while name.len() < usize::from(name_len) {
        let chunk = request(name_index, 1, &[name.len() as u8])?;
        name.extend(chunk.iter().take(usize::from(name_len) - name.len()));
    }
    let name = String::from_utf8(name).ok()?.trim().to_owned();
    if name.is_empty() || name.chars().any(char::is_control) {
        return None;
    }
    let kind = match request(name_index, 2, &[]).map(|r| r[0]) {
        Some(0 | 2) => "keyboard",
        Some(3..=5) => "mouse",
        _ => "other",
    };
    let (percent, _) = if let Some(index) = feature(0x1004) {
        let flags = request(index, 0, &[]);
        let status = request(index, 1, &[]);
        match (flags, status) {
            (Some(flags), Some(status)) => unified_battery(&flags, &status),
            _ => (None, None),
        }
    } else {
        feature(0x1000)
            .and_then(|index| request(index, 0, &[]))
            .map(|status| legacy_battery(&status))
            .unwrap_or_default()
    };
    Some(BoltDevice {
        devinst,
        slot,
        name,
        kind,
        percent,
    })
}

fn bolt_request(
    channel: &Handle,
    slot: u8,
    feature: u8,
    function: u8,
    params: &[u8],
    deadline: Instant,
) -> Option<[u8; 16]> {
    // A nonzero software ID distinguishes our replies from unsolicited events. Rotate it between
    // requests so a late reply for an earlier feature lookup doesn't match the next lookup.
    static TAG: AtomicU8 = AtomicU8::new(9);
    let address = (function << 4) | (1 + TAG.fetch_add(1, Ordering::Relaxed) % 15);
    let mut report = vec![0; LONG_LEN];
    report[..4].copy_from_slice(&[LONG_ID, slot, feature, address]);
    report.get_mut(4..4 + params.len())?.copy_from_slice(params);
    let timeout = if feature == 0 && function == 1 {
        1500
    } else {
        420
    };
    let until = deadline.min(Instant::now() + Duration::from_millis(timeout));
    // An output report is the transport of a documented GET request, not a SetFeature or setting write.
    if !write_report(channel, report, until) {
        return None;
    }
    while Instant::now() < until {
        let reply = read_report(channel, until)?;
        if let Some(bytes) = bolt_reply(&reply, slot, feature, address) {
            return Some(bytes);
        }
        if reply.len() >= 6 && reply[..5] == [LONG_ID, slot, 0xff, feature, address] {
            return None;
        }
    }
    None
}

fn write_report(channel: &Handle, report: Vec<u8>, deadline: Instant) -> bool {
    let len = report.len();
    with_io(channel, report, deadline, |buf, ol| unsafe {
        WriteFile(channel.0, Some(buf), None, Some(ol))
    })
    .is_some_and(|(_, written)| written == len)
}

fn read_report(channel: &Handle, deadline: Instant) -> Option<Vec<u8>> {
    let (mut report, count) = with_io(channel, vec![0; LONG_LEN], deadline, |buf, ol| unsafe {
        ReadFile(channel.0, Some(buf), None, Some(ol))
    })?;
    report.truncate(count);
    Some(report)
}

fn bolt_reply(report: &[u8], slot: u8, feature: u8, address: u8) -> Option<[u8; 16]> {
    if report.len() == LONG_LEN
        && report[..4] == [LONG_ID, slot, feature, address]
        && feature != 0xff
    {
        report[4..].try_into().ok()
    } else {
        None
    }
}

fn charging(status: u8) -> Option<bool> {
    match status {
        0 | 3 => Some(false),
        1 | 2 | 4 => Some(true),
        _ => None,
    }
}

fn unified_battery(caps: &[u8], status: &[u8]) -> (Option<u8>, Option<bool>) {
    let Some(&flags) = caps.get(1) else {
        return (None, None);
    };
    let [level, _, state, ..] = status else {
        return (None, None);
    };
    let charging = charging(*state);
    let percent = (flags & 0x02 != 0 && *level <= 100 && charging.is_some()).then_some(*level);
    (percent, charging)
}

fn legacy_battery(status: &[u8]) -> (Option<u8>, Option<bool>) {
    let [level, _, state, ..] = status else {
        return (None, None);
    };
    let charging = charging(*state);
    let percent = match (level, state) {
        (0, 3) => Some(100),
        (1..=100, _) if charging.is_some() => Some(*level),
        _ => None,
    };
    (percent, charging)
}

static IO_STUCK: AtomicBool = AtomicBool::new(false);

fn with_io(
    handle: &Handle,
    mut buffer: Vec<u8>,
    deadline: Instant,
    start: impl FnOnce(&mut [u8], *mut OVERLAPPED) -> WinResult<()>,
) -> Option<(Vec<u8>, usize)> {
    let remaining = deadline.checked_duration_since(Instant::now())?;
    if IO_STUCK.load(Ordering::Relaxed) || remaining.is_zero() {
        return None;
    }
    let event = Handle(unsafe { CreateEventW(None, true, false, PCWSTR::null()) }.ok()?);
    let mut overlapped = Box::new(OVERLAPPED {
        hEvent: event.0,
        ..Default::default()
    });
    let pending = match start(&mut buffer, overlapped.as_mut()) {
        Ok(()) => false,
        Err(error) if error.code() == HRESULT::from_win32(ERROR_IO_PENDING.0) => true,
        Err(_) => return None,
    };
    let wait = remaining.as_millis().clamp(1, 1500) as u32;
    let mut count = 0;
    if unsafe { GetOverlappedResultEx(handle.0, overlapped.as_ref(), &mut count, wait, false) }
        .is_ok()
    {
        return Some((buffer, count as usize));
    }
    if pending {
        let _ = unsafe { CancelIoEx(handle.0, Some(overlapped.as_ref())) };
        // Wait for completion before freeing memory the kernel can still write to. If a broken
        // driver refuses cancellation, keep that allocation alive and stop all further probes.
        if unsafe { WaitForSingleObject(event.0, 300) } != WAIT_OBJECT_0 {
            IO_STUCK.store(true, Ordering::Relaxed);
            std::mem::forget((buffer, overlapped, event));
        }
    }
    None
}
