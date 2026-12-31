import { test } from "node:test";
import assert from "node:assert/strict";
import { connectPeripherals, lowestPeripheralBattery } from "./model.ts";

test("USB and Bluetooth can share a device id without colliding", () => {
  const mouse = { id: "same", name: "Mouse", connected: true, categories: ["Input.Mouse"], battery: 70 };
  const devices = connectPeripherals([mouse], [
    { ...mouse, transport: "usb", battery: 20 },
    { ...mouse, id: "receiver", transport: "receiver", connected: false, battery: null },
  ]);
  assert.equal(new Set(devices.map((d) => d.id)).size, 3);
  assert.equal(lowestPeripheralBattery(devices)?.battery, 20);
  assert.equal(lowestPeripheralBattery(devices.slice(2)), undefined);
});
