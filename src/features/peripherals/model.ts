import { btShown, type BtDevice } from "../taskbar/quickPages.ts";

export interface UsbPeripheral extends BtDevice {
  transport: "usb" | "receiver";
}

export type PeripheralDevice = UsbPeripheral | (BtDevice & { transport: "bluetooth" });

/** Keep a stable React identity even if both Windows readers use the same underlying ID. */
export function connectPeripherals(bt: readonly BtDevice[] | null, usb: readonly UsbPeripheral[] | null): PeripheralDevice[] {
  return [
    ...(bt ?? []).map((d) => ({ ...d, id: `bt:${d.id}`, transport: "bluetooth" as const })),
    ...(usb ?? []).map((d) => ({ ...d, id: `usb:${d.id}` })),
  ];
}

export function lowestPeripheralBattery(devices: readonly PeripheralDevice[]): PeripheralDevice | undefined {
  return btShown(devices, "lowest")[0];
}
