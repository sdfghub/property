// Bluetooth Low Energy link to the thermal receipt printer.
// Needs a native build (development build or TestFlight): the Bluetooth module is not in Expo Go.
import { PermissionsAndroid, Platform } from 'react-native'
import { encode as btoa } from 'base-64'
import { BleManager, State } from 'react-native-ble-plx'
import type { Device } from 'react-native-ble-plx'

// The two writable channels this class of printer exposes. Both were verified to print.
export const PRINTER_CHANNELS = [
  { service: 'e7810a71-73ae-499d-8c15-faa9aef0c3f2', characteristic: 'bef8d6c9-9c21-4c9e-b632-bd58c1009f9f' },
  { service: '0000ffe0-0000-1000-8000-00805f9b34fb', characteristic: '0000ffe1-0000-1000-8000-00805f9b34fb' },
]

const NAME_HINT = /^(RPP|MTP|PT-?2|Printer|BlueTooth Printer)/i
const WRITE_PAUSE_MS = 25 // the printer has a small buffer; unpaced writes drop data

export type FoundPrinter = { id: string; name: string; rssi: number | null; likely: boolean }
export type PrinterLink = { device: Device; service: string; characteristic: string; chunk: number; withResponse: boolean }

let manager: BleManager | null = null

/** Created on first use, so the app still starts where the native module is missing (Expo Go). */
export function getManager(): BleManager {
  if (!manager) manager = new BleManager()
  return manager
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export async function ensurePermissions(): Promise<boolean> {
  if (Platform.OS !== 'android') return true // iOS asks by itself on first use
  const wanted =
    Number(Platform.Version) >= 31
      ? [
          PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN,
          PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
          PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION,
        ]
      : [PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION]
  const result = await PermissionsAndroid.requestMultiple(wanted)
  return wanted.every((p) => result[p] === PermissionsAndroid.RESULTS.GRANTED)
}

/** Resolves once Bluetooth is on; rejects with a readable reason otherwise. */
export function waitUntilPoweredOn(timeoutMs = 8000): Promise<void> {
  const ble = getManager()
  return new Promise((resolve, reject) => {
    let done = false
    let sub: { remove: () => void } | null = null
    const finish = (err?: Error) => {
      if (done) return
      done = true
      clearTimeout(timer)
      sub?.remove()
      if (err) reject(err)
      else resolve()
    }
    const timer = setTimeout(() => finish(new Error('Bluetooth nu a pornit la timp.')), timeoutMs)
    sub = ble.onStateChange((state) => {
      if (state === State.PoweredOn) finish()
      else if (state === State.Unauthorized) finish(new Error('Aplicatia nu are permisiunea Bluetooth.'))
      else if (state === State.Unsupported) finish(new Error('Acest dispozitiv nu are Bluetooth Low Energy.'))
      else if (state === State.PoweredOff) finish(new Error('Bluetooth este oprit.'))
    }, true)
    if (done) sub.remove()
  })
}

/** Scans for a few seconds and reports every named device; likely printers are flagged. */
export function scanForPrinters(onFound: (printer: FoundPrinter) => void, onError: (err: Error) => void, durationMs = 8000): () => void {
  const ble = getManager()
  const seen = new Set<string>()
  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    clearTimeout(timer)
    ble.stopDeviceScan()
  }
  const timer = setTimeout(stop, durationMs)
  ble.startDeviceScan(null, { allowDuplicates: false }, (error, device) => {
    if (error) {
      stop()
      onError(new Error(error.message))
      return
    }
    if (!device || seen.has(device.id)) return
    const name = device.name || device.localName
    if (!name) return
    seen.add(device.id)
    const advertised = (device.serviceUUIDs || []).map((u) => u.toLowerCase())
    const likely = NAME_HINT.test(name) || PRINTER_CHANNELS.some((c) => advertised.includes(c.service))
    onFound({ id: device.id, name, rssi: device.rssi ?? null, likely })
  })
  return stop
}

export async function connectPrinter(id: string): Promise<PrinterLink> {
  const ble = getManager()
  ble.stopDeviceScan()
  let device = await ble.connectToDevice(id, { timeout: 15000 })
  device = await device.discoverAllServicesAndCharacteristics()
  for (const channel of PRINTER_CHANNELS) {
    let characteristics
    try {
      characteristics = await device.characteristicsForService(channel.service)
    } catch {
      continue // this printer does not have that service
    }
    const ch = characteristics.find((c) => c.uuid.toLowerCase() === channel.characteristic)
    if (!ch) continue
    if (!ch.isWritableWithoutResponse && !ch.isWritableWithResponse) continue
    // 3 bytes of every packet are protocol overhead; the printer reported the minimum (23).
    const chunk = Math.max(20, Math.min((device.mtu || 23) - 3, 180))
    return { device, service: channel.service, characteristic: channel.characteristic, chunk, withResponse: !ch.isWritableWithoutResponse }
  }
  await ble.cancelDeviceConnection(id).catch(() => undefined)
  throw new Error('Dispozitivul nu are un canal de tiparire cunoscut.')
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary)
}

export async function sendBytes(link: PrinterLink, data: Uint8Array, onProgress?: (sent: number, total: number) => void): Promise<void> {
  for (let offset = 0; offset < data.length; offset += link.chunk) {
    const part = toBase64(data.subarray(offset, offset + link.chunk))
    if (link.withResponse) {
      await link.device.writeCharacteristicWithResponseForService(link.service, link.characteristic, part)
    } else {
      await link.device.writeCharacteristicWithoutResponseForService(link.service, link.characteristic, part)
      await sleep(WRITE_PAUSE_MS)
    }
    onProgress?.(Math.min(offset + link.chunk, data.length), data.length)
  }
}

export async function disconnectPrinter(link: PrinterLink | null): Promise<void> {
  if (!link) return
  await getManager().cancelDeviceConnection(link.device.id).catch(() => undefined)
}
