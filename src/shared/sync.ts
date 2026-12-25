// Bro sync: what the desktop and the Android app exchange. The Android side mirrors this in
// android/app/src/main/java/app/bro/browser/sync/. See docs/SYNC.md for the protocol.

/** One synced thing. `k` is "<kind>/<id…>", `m` when it last changed (ms, desktop clock). */
export interface SyncRecord {
  k: string;
  m: number;
  /** Deleted. Tombstones never carry a value (or a readable URL: ids are hashes). */
  d?: boolean;
  v?: unknown;
}

export interface SyncDeviceInfo {
  id: string;
  name: string;
  platform: string;
}

export interface SyncRequest {
  v: 1;
  dev: SyncDeviceInfo;
  /** Journal the client last synced with; a different one means "send me everything again". */
  epoch: string;
  since: number;
  recs: SyncRecord[];
  /** The phone is unpairing. */
  bye?: boolean;
}

export interface SyncResponse {
  v: 1;
  srv: SyncDeviceInfo;
  epoch: string;
  seq: number;
  now: number;
  /** The client's epoch was unknown: nothing was merged, it must start over from 0. */
  reset?: boolean;
  recs: SyncRecord[];
}

export interface DeviceTab {
  url: string;
  title: string;
}

/** Tabs open on another device ("tb/<deviceId>"). */
export interface DeviceTabs extends SyncDeviceInfo {
  ts: number;
  tabs: DeviceTab[];
}

/** A page sent from one device to another ("sd/<uuid>"). */
export interface SentTab extends DeviceTab {
  to: string;
  from: string;
  ts: number;
}

/** What Settings → Sync shows. */
export interface SyncState {
  enabled: boolean;
  running: boolean;
  error?: string;
  name: string;
  addresses: string[];
  port: number;
  devices: (SyncDeviceInfo & { lastSync: number })[];
  /** Set while a pairing code is on screen. */
  pairing: { link: string; expires: number } | null;
}

export const SYNC_PORT = 47800;
export const PAIRING_MS = 5 * 60_000;
