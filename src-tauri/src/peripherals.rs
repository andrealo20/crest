//! Read present USB peripherals from the Windows PnP tree. A receiver's keyboard and mouse collections can
//! stay present with all its paired devices off; only a real battery reading or a verified receiver link
//! can establish the wireless device's presence.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::mem::size_of;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;
use windows::core::{GUID, HSTRING, PCWSTR};
use windows::Devices::Enumeration::{DeviceInformation, DeviceInformationKind};
use windows::Foundation::IPropertyValue;
use windows::Win32::Devices::DeviceAndDriverInstallation::{
    CM_Get_DevNode_PropertyW, CM_Get_Device_IDW, CM_Get_Parent, SetupDiDestroyDeviceInfoList,
    SetupDiEnumDeviceInfo, SetupDiGetClassDevsW, CR_BUFFER_SMALL, CR_SUCCESS, DIGCF_ALLCLASSES,
    DIGCF_PRESENT, GUID_DEVCLASS_BLUETOOTH, GUID_DEVCLASS_HIDCLASS, GUID_DEVCLASS_KEYBOARD,
    GUID_DEVCLASS_MEDIA, GUID_DEVCLASS_MOUSE, HDEVINFO, MAX_DEVICE_ID_LEN, SP_DEVINFO_DATA,
};
use windows::Win32::Devices::Properties::{
    DEVPKEY_Device_BusReportedDeviceDesc, DEVPKEY_Device_Class, DEVPKEY_Device_CompatibleIds,
    DEVPKEY_Device_ContainerId, DEVPKEY_Device_HardwareIds, DEVPKEY_Device_InLocalMachineContainer,
    DEVPKEY_Device_Service, DEVPKEY_NAME, DEVPROPTYPE, DEVPROP_TYPE_BOOLEAN, DEVPROP_TYPE_BYTE,
    DEVPROP_TYPE_GUID, DEVPROP_TYPE_STRING, DEVPROP_TYPE_STRING_LIST,
};
use windows::Win32::Foundation::{DEVPROPKEY, ERROR_NO_MORE_ITEMS};
use windows_collections::IIterable;
use windows_core::Interface;

mod hid;

const COMPUTER: GUID = GUID::from_u128(0x00000000_0000_0000_ffff_ffffffffffff);
const AUDIO_ENDPOINT: GUID = GUID::from_u128(0xc166523c_fe0c_4a94_a586_f1a80cfbbf3e);
// System.Devices.BatteryLife, the byte percentage reported by Windows' property system.
const BATTERY_KEY: DEVPROPKEY = DEVPROPKEY {
    fmtid: GUID::from_u128(0x49cd1f76_5626_4b17_a4e8_18b4aa1a2213),
    pid: 10,
};
const BATTERY_PROPERTY: &str = "System.Devices.BatteryLife";
const REFRESH: Duration = Duration::from_secs(120);
const EXPIRE: Duration = Duration::from_secs(150);
const KEYBOARD: &str = "Input.Keyboard";
const MOUSE: &str = "Input.Mouse";
const GAMEPAD: &str = "Input.Gaming";
const HEADPHONES: &str = "Audio.Headphone";

#[derive(Debug, Serialize)]
pub(crate) struct UsbDevice {
    id: String,
    name: String,
    categories: Vec<&'static str>,
    connected: bool,
    battery: Option<u8>,
    transport: &'static str,
}

struct DeviceSet(HDEVINFO);

impl Drop for DeviceSet {
    fn drop(&mut self) {
        let _ = unsafe { SetupDiDestroyDeviceInfoList(self.0) };
    }
}

struct Node {
    id: String,
    class: GUID,
    devinst: u32,
    parent: Option<u32>,
}

fn present_nodes() -> Result<Vec<Node>, String> {
    let device_set = unsafe {
        SetupDiGetClassDevsW(None, PCWSTR::null(), None, DIGCF_ALLCLASSES | DIGCF_PRESENT)
    }
    .map(DeviceSet)
    .map_err(|e| e.to_string())?;
    let mut nodes = Vec::new();
    for index in 0.. {
        let mut info = SP_DEVINFO_DATA {
            cbSize: size_of::<SP_DEVINFO_DATA>() as u32,
            ..Default::default()
        };
        if let Err(e) = unsafe { SetupDiEnumDeviceInfo(device_set.0, index, &mut info) } {
            if e.code() == ERROR_NO_MORE_ITEMS.to_hresult() {
                break;
            }
            return Err(e.to_string());
        }
        let mut id = [0u16; MAX_DEVICE_ID_LEN as usize];
        if unsafe { CM_Get_Device_IDW(info.DevInst, &mut id, 0) } == CR_SUCCESS {
            let mut parent = 0;
            let parent = (unsafe { CM_Get_Parent(&mut parent, info.DevInst, 0) } == CR_SUCCESS)
                .then_some(parent);
            let id = String::from_utf16_lossy(id.split(|&c| c == 0).next().unwrap_or_default())
                .to_ascii_uppercase();
            nodes.push(Node {
                id,
                class: info.ClassGuid,
                devinst: info.DevInst,
                parent,
            });
        }
    }
    Ok(nodes)
}

/// Only used for integer and GUID storage, whose full bit ranges are valid.
fn value<T: Default>(node: u32, key: &DEVPROPKEY, expected: DEVPROPTYPE) -> Option<T> {
    let mut kind = DEVPROPTYPE(0);
    let mut size = size_of::<T>() as u32;
    let mut out = T::default();
    let result = unsafe {
        CM_Get_DevNode_PropertyW(
            node,
            key,
            &mut kind,
            Some((&mut out as *mut T).cast()),
            &mut size,
            0,
        )
    };
    (result == CR_SUCCESS && kind == expected && size as usize == size_of::<T>()).then_some(out)
}

fn strings(node: u32, key: &DEVPROPKEY, expected: DEVPROPTYPE) -> Vec<String> {
    let mut kind = DEVPROPTYPE(0);
    let mut buffer = vec![0u16; 256];
    let mut size = (buffer.len() * 2) as u32;
    let mut result = unsafe {
        CM_Get_DevNode_PropertyW(
            node,
            key,
            &mut kind,
            Some(buffer.as_mut_ptr().cast()),
            &mut size,
            0,
        )
    };
    if result == CR_BUFFER_SMALL && size <= 16_384 {
        buffer.resize((size as usize).div_ceil(2), 0);
        size = (buffer.len() * 2) as u32;
        result = unsafe {
            CM_Get_DevNode_PropertyW(
                node,
                key,
                &mut kind,
                Some(buffer.as_mut_ptr().cast()),
                &mut size,
                0,
            )
        };
    }
    if result != CR_SUCCESS || kind != expected || size % 2 != 0 || size as usize / 2 > buffer.len()
    {
        return Vec::new();
    }
    buffer[..size as usize / 2]
        .split(|&c| c == 0)
        .take_while(|s| !s.is_empty())
        .map(|s| String::from_utf16_lossy(s).trim().to_owned())
        .filter(|s| !s.is_empty())
        .collect()
}

fn name(node: u32, key: &DEVPROPKEY) -> Option<String> {
    strings(node, key, DEVPROP_TYPE_STRING).into_iter().next()
}

fn container(node: u32) -> Option<GUID> {
    value(node, &DEVPKEY_Device_ContainerId, DEVPROP_TYPE_GUID)
        .filter(|g| *g != GUID::zeroed() && *g != COMPUTER)
}

fn usb_product(id: &str) -> Option<&str> {
    let product = id.strip_prefix("USB\\")?.split_once('\\')?.0;
    (product.starts_with("VID_") && product.contains("&PID_") && !product.contains("&MI_"))
        .then_some(product)
}

fn physical_ancestor<'a>(node: &'a Node, nodes: &HashMap<u32, &'a Node>) -> Option<u32> {
    let mut current = node;
    // Bluetooth devices are not USB peripherals even if the radio is on the USB bus.
    for _ in 0..32 {
        if current.id.starts_with("BTH") || current.class == GUID_DEVCLASS_BLUETOOTH {
            return None;
        }
        if usb_product(&current.id).is_some() {
            return Some(current.devinst);
        }
        current = nodes.get(&current.parent?)?;
    }
    None
}

fn receiver_label(name: &str, has_input: bool) -> bool {
    let label = name.to_lowercase();
    let mentions_radio = [
        "wireless",
        "2.4g",
        "2.4 g",
        "funk",
        "sans fil",
        "inalámbr",
        "无线",
        "ワイヤレス",
    ]
    .iter()
    .any(|s| label.contains(s));
    let receiver = [
        "receiver",
        "empfänger",
        "récepteur",
        "receptor",
        "接收器",
        "レシーバ",
    ]
    .iter()
    .any(|s| label.contains(s));
    label == "usb receiver"
        || (receiver && (has_input || mentions_radio))
        || ((label.contains("dongle") || label.contains(" adapter")) && mentions_radio)
}

#[derive(Default)]
struct Group {
    id: String,
    container: Option<GUID>,
    product_name: String,
    display_name: String,
    known_receiver: bool,
    nodes: Vec<u32>,
    categories: BTreeSet<&'static str>,
}

impl Group {
    fn is_receiver(&self) -> bool {
        let has_input = [KEYBOARD, MOUSE, GAMEPAD]
            .iter()
            .any(|category| self.categories.contains(category));
        self.known_receiver
            || receiver_label(&self.product_name, has_input)
            || receiver_label(&self.display_name, has_input)
    }

    fn is_peripheral(&self) -> bool {
        !self.categories.is_empty() || self.is_receiver()
    }

    fn device(&self, battery: Option<u8>) -> UsbDevice {
        let receiver = self.is_receiver();
        let name = if !self.product_name.is_empty() {
            &self.product_name
        } else {
            &self.display_name
        };
        UsbDevice {
            id: self.id.clone(),
            name: if name.is_empty() {
                self.id.clone()
            } else {
                name.clone()
            },
            categories: if self.categories.is_empty() {
                vec!["Receiver"]
            } else {
                self.categories.iter().copied().collect()
            },
            connected: !receiver || battery.is_some(),
            battery,
            transport: if receiver { "receiver" } else { "usb" },
        }
    }
}

fn classify(node: &Node, group: &mut Group) {
    if node.class == GUID_DEVCLASS_MOUSE {
        group.categories.insert(MOUSE);
    }
    if node.class == GUID_DEVCLASS_KEYBOARD {
        group.categories.insert(KEYBOARD);
    }
    if node.class == GUID_DEVCLASS_HIDCLASS {
        let ids = strings(
            node.devinst,
            &DEVPKEY_Device_HardwareIds,
            DEVPROP_TYPE_STRING_LIST,
        );
        if ids.iter().any(|id| {
            [
                "HID_DEVICE_SYSTEM_GAME",
                "HID_DEVICE_UP:0001_U:0004",
                "HID_DEVICE_UP:0001_U:0005",
                "HID_DEVICE_UP:0001_U:0008",
            ]
            .iter()
            .any(|key| id.eq_ignore_ascii_case(key))
        }) {
            group.categories.insert(GAMEPAD);
        }
    }
    if node.class == GUID_DEVCLASS_MEDIA
        && strings(
            node.devinst,
            &DEVPKEY_Device_CompatibleIds,
            DEVPROP_TYPE_STRING_LIST,
        )
        .iter()
        .any(|id| id.to_ascii_uppercase().starts_with("USB\\CLASS_01"))
    {
        group.categories.insert("Audio");
    }
    if node.class == AUDIO_ENDPOINT {
        // The endpoint label is localized. Use the hardware's own product description for headsets;
        // generic USB audio devices still get an audio category.
        let label = group.product_name.to_lowercase();
        if ["headset", "headphone", "耳机", "ヘッドセット"]
            .iter()
            .any(|s| label.contains(s))
        {
            group.categories.insert(HEADPHONES);
        } else if ["microphone", "mikrofon", "麦克风", "マイク"]
            .iter()
            .any(|s| label.contains(s))
        {
            group.categories.insert("Audio.Microphone");
        } else if ["speaker", "lautsprecher", "扬声器", "スピーカー"]
            .iter()
            .any(|s| label.contains(s))
        {
            group.categories.insert("Audio.Speaker");
        } else {
            group.categories.insert("Audio");
        }
    }
    if usb_product(&node.id).is_some() || node.id.starts_with("USB\\") {
        if matches!(
            name(node.devinst, &DEVPKEY_Device_Class).as_deref(),
            Some("XboxComposite" | "XnaComposite")
        ) {
            group.categories.insert(GAMEPAD);
        }
    }
}

fn groups(nodes: &[Node]) -> HashMap<String, Group> {
    let by_node = nodes.iter().map(|node| (node.devinst, node)).collect();
    let mut groups = HashMap::new();
    let mut root_to_key = HashMap::new();
    let mut containers = HashMap::new();
    for node in nodes {
        let Some(product) = usb_product(&node.id) else {
            continue;
        };
        if node.class == GUID_DEVCLASS_BLUETOOTH
            || value::<u8>(
                node.devinst,
                &DEVPKEY_Device_InLocalMachineContainer,
                DEVPROP_TYPE_BOOLEAN,
            )
            .is_some_and(|v| v != 0)
            || value::<GUID>(node.devinst, &DEVPKEY_Device_ContainerId, DEVPROP_TYPE_GUID)
                == Some(COMPUTER)
            || name(node.devinst, &DEVPKEY_Device_Service)
                .is_some_and(|s| matches!(s.to_ascii_lowercase().as_str(), "usbhub" | "usbhub3"))
        {
            continue;
        }
        let container = container(node.devinst);
        let id = container.map_or_else(|| format!("usb:{}", node.id), |g| format!("usb:{g:?}"));
        root_to_key.insert(node.devinst, id.clone());
        if let Some(guid) = container {
            containers.insert(guid, id.clone());
        }
        groups.entry(id.clone()).or_insert_with(|| {
            let known_receiver = product == "VID_046D&PID_C548"; // Logi Bolt's USB receiver interface.
            let product_name = if known_receiver {
                "Logi Bolt Receiver".to_owned()
            } else {
                name(node.devinst, &DEVPKEY_Device_BusReportedDeviceDesc).unwrap_or_default()
            };
            Group {
                id,
                container,
                product_name,
                display_name: name(node.devinst, &DEVPKEY_NAME).unwrap_or_default(),
                known_receiver,
                ..Group::default()
            }
        });
    }
    for node in nodes {
        let root = physical_ancestor(node, &by_node);
        let key = match root {
            Some(root) => root_to_key.get(&root),
            // The Windows audio endpoint can be outside its driver's PnP branch.
            None if node.class == AUDIO_ENDPOINT => {
                container(node.devinst).and_then(|id| containers.get(&id))
            }
            None => None,
        };
        if let Some(group) = key.and_then(|key| groups.get_mut(key)) {
            group.nodes.push(node.devinst);
            classify(node, group);
        }
    }
    groups.retain(|_, group| group.is_peripheral());
    for group in groups.values_mut() {
        group.nodes.sort_unstable();
    }
    groups
}

fn percentage(value: u8) -> Option<u8> {
    (value <= 100).then_some(value)
}

/// Several interfaces can report the same reading, but conflicting readings do not describe one battery.
fn unambiguous(levels: impl Iterator<Item = u8>) -> Option<u8> {
    let mut levels = levels.filter_map(percentage);
    let first = levels.next()?;
    levels.all(|level| level == first).then_some(first)
}

fn windows_container_battery(container: GUID) -> Option<u8> {
    let property = HSTRING::from(BATTERY_PROPERTY);
    let properties = IIterable::from(vec![property.clone()]);
    let id = HSTRING::from(format!("{{{container:?}}}"));
    let device = DeviceInformation::CreateFromIdAsyncWithKindAndAdditionalProperties(
        &id,
        &properties,
        DeviceInformationKind::DeviceContainer,
    )
    .and_then(|op| op.join())
    .ok()?;
    percentage(
        device
            .Properties()
            .ok()?
            .Lookup(&property)
            .ok()?
            .cast::<IPropertyValue>()
            .ok()?
            .GetUInt8()
            .ok()?,
    )
}

struct Sample {
    at: Instant,
    nodes: Vec<u32>,
    battery: Option<u8>,
    bolt: Vec<hid::BoltDevice>,
}

static SAMPLES: OnceLock<Mutex<HashMap<String, Sample>>> = OnceLock::new();

pub(crate) fn usb_devices(read_battery: bool) -> Result<Vec<UsbDevice>, String> {
    let groups = groups(&present_nodes()?);
    let mut samples = SAMPLES
        .get_or_init(Mutex::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    samples.retain(|id, sample| {
        groups
            .get(id)
            .is_some_and(|group| group.nodes == sample.nodes)
    });
    if read_battery {
        let due = groups
            .values()
            .filter(|group| {
                samples
                    .get(&group.id)
                    .is_none_or(|s| s.at.elapsed() >= REFRESH)
            })
            .collect::<Vec<_>>();
        let allowed = due
            .iter()
            .flat_map(|g| g.nodes.iter().copied())
            .collect::<HashSet<_>>();
        if !allowed.is_empty() {
            let mut readings = hid::read_usb(&allowed);
            for group in due {
                let (bolt, other): (Vec<_>, Vec<_>) = readings
                    .bolt_devices
                    .into_iter()
                    .partition(|b| group.nodes.binary_search(&b.devinst).is_ok());
                readings.bolt_devices = other;
                let hid_battery = || {
                    unambiguous(
                        group
                            .nodes
                            .iter()
                            .filter_map(|n| readings.batteries.get(n))
                            .map(|b| b.percent),
                    )
                };
                let battery = if group.known_receiver {
                    // The Bolt result belongs to an individually verified slot, never to the receiver itself.
                    None
                } else if group.is_receiver() {
                    // Container metadata can outlive a wireless link. Require a direct device reading.
                    hid_battery()
                } else {
                    group
                        .container
                        .and_then(windows_container_battery)
                        .or_else(hid_battery)
                };
                samples.insert(
                    group.id.clone(),
                    Sample {
                        at: Instant::now(),
                        nodes: group.nodes.clone(),
                        battery,
                        bolt,
                    },
                );
            }
        }
    }
    let mut devices = Vec::new();
    for group in groups.into_values() {
        let sample = samples.get(&group.id).filter(|s| s.at.elapsed() < EXPIRE);
        if let Some(sample) = sample.filter(|s| !s.bolt.is_empty()) {
            for bolt in &sample.bolt {
                devices.push(UsbDevice {
                    id: format!("{}:slot:{}", group.id, bolt.slot),
                    name: bolt.name.clone(),
                    categories: vec![match bolt.kind {
                        "keyboard" => KEYBOARD,
                        "mouse" => MOUSE,
                        _ => "Receiver",
                    }],
                    connected: true,
                    battery: bolt.percent.and_then(percentage),
                    transport: "receiver",
                });
            }
        } else {
            let battery = if group.is_receiver() {
                sample.and_then(|s| s.battery)
            } else {
                unambiguous(
                    group
                        .nodes
                        .iter()
                        .filter_map(|n| value(*n, &BATTERY_KEY, DEVPROP_TYPE_BYTE)),
                )
                .or_else(|| sample.and_then(|s| s.battery))
            };
            devices.push(group.device(battery));
        }
    }
    devices.sort_by_cached_key(|d| (!d.connected, d.name.to_lowercase(), d.id.clone()));
    Ok(devices)
}
