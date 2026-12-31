import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo } from "react";
import { createStore } from "../../lib/store";
import { isNotchWindow } from "../../lib/windowKind";
import { isMac, isNative, noWinApis } from "../../platform/native";
import { taskbar } from "../../platform/services";
import type { BtDevice } from "../taskbar/quickPages";
import { connectPeripherals, type PeripheralDevice, type UsbPeripheral } from "./model";

export type { PeripheralDevice } from "./model";

/** Share one reader between the notices, overview and battery indicator rather than query per device tile. */
function source<T>(read: () => Promise<T[]>, every: number, onChange?: (refresh: () => void) => () => void) {
  const store = createStore<T[] | null>(null);
  let users = 0;
  let stop: (() => void) | undefined;
  let refresh: (() => void) | undefined;

  return (on: boolean, keepCurrent = false): T[] | null => {
    useEffect(() => {
      if (!on) return;
      if (users++ === 0) {
        let active = true;
        let reading = false;
        refresh = () => {
          if (!active || reading) return;
          reading = true;
          void read().then(
            (list) => { if (active) store.set(list); },
            () => { if (active && store.get() === null) store.set([]); },
          ).finally(() => { reading = false; });
        };
        refresh();
        const timer = window.setInterval(refresh, every);
        const off = onChange?.(refresh);
        stop = () => {
          active = false;
          window.clearInterval(timer);
          off?.();
          store.set(null);
        };
      }
      return () => {
        if (--users !== 0) return;
        stop?.();
        stop = refresh = undefined;
      };
    }, [on]);
    useEffect(() => {
      if (!on || !keepCurrent) return;
      refresh?.();
      const timer = window.setInterval(() => refresh?.(), 12_000);
      return () => window.clearInterval(timer);
    }, [on, keepCurrent]);
    const current = store.use();
    return on ? current : null;
  };
}

/** Cached Windows Bluetooth data, shared with the optional taskbar widget. No radio search. */
export const useBtBatteries = source<BtDevice>(taskbar.btDevices, 120_000, taskbar.onBluetooth);

/** USB connection states refresh quickly; Rust limits real battery requests per device. */
const useUsbPeripherals = source<UsbPeripheral>(
  () => isNative ? invoke<UsbPeripheral[]>("peripheral_usb_devices", { readBattery: true }) : Promise.resolve([]),
  12_000,
);

export function usePeripherals(on: boolean, keepCurrent = true): PeripheralDevice[] | null {
  const enabled = on && !isMac;
  const bluetooth = useBtBatteries(enabled, keepCurrent);
  const usb = useUsbPeripherals(enabled && isNotchWindow && !noWinApis);
  return useMemo(() => {
    if (!enabled) return null;
    if (noWinApis || !isNotchWindow) return bluetooth && connectPeripherals(bluetooth, []);
    const devices = connectPeripherals(bluetooth, usb);
    // Show a device immediately; show the empty state only after both readers have answered.
    return (bluetooth !== null && usb !== null) || devices.some((d) => d.connected || d.transport === "receiver") ? devices : null;
  }, [enabled, bluetooth, usb]);
}
