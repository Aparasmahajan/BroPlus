# Bro sync

Keeps Bro on a computer and Bro on Android the same: bookmarks, history, saved sessions,
profiles, search engines, sidebar panels, open tabs, and pages sent from one to the other.

Never synced: cookies and sign-ins, anything from private tabs, downloads and saved videos,
settings that only make sense on one device. Removing a **profile** also stays on the device
where you did it (deleting everything in it everywhere would be too easy to do by accident).

## Using it

1. Computer: **Settings → Sync with phone**, turn it on, **Show code**.
2. Phone: **Settings → Sync with computer → Scan code** (or paste the link).

Both must be able to reach each other: the same Wi-Fi, or a VPN such as Tailscale. The phone
syncs when you open it, shortly after something changes, and every 20 seconds while it is open.
If a firewall is on, allow **TCP and UDP 47800** on the computer (`sudo ufw allow 47800`).

## How it works

The computer runs a small HTTP server (off until you turn sync on); phones call it. There is no
account and nothing in between.

- **Pairing**: the code is `bro://pair?v=1&h=<addresses>&p=<port>&k=<key>&i=<id>&n=<name>`. The key
  is 32 random bytes made for that phone. A code is good for 5 minutes and one phone. Anyone who
  photographs it in that time could pair, so treat it like a password.
- **Every message** is `POST /v1/sync` with `X-Bro-Key: <key id>` and the body
  `iv(12) · ciphertext · tag(16)`: AES-256-GCM over gzipped JSON. A response is bound to the request
  it answers (the request's iv is part of its authenticated data), so it can't be swapped or replayed.
  A message made with an unknown or removed key gets 401 and changes nothing.
- **Finding the computer again** when its address changed: the phone broadcasts
  `BRO?<key id><nonce>` on UDP 47800; only a computer holding that key can answer correctly.

### Records

Everything is a record `{k, m, v}` or, when deleted, `{k, m, d: true}` (`src/shared/sync.ts`).
`m` is when it last changed, on the computer's clock (phones correct for theirs).

| Key | What |
|---|---|
| `pf/<profile>` | a profile's name and colour |
| `bm/<profile>/<hash of url>` | a bookmark |
| `hi/<profile>/<hash of url, time>` | a visit |
| `se/<id>` | a saved session |
| `sr/search`, `pn/panels` | search engines, sidebar panels |
| `tb/<device>` | the tabs open on a device |
| `sd/<id>` | a page sent to a device |

Ids are hashes so that a deletion record doesn't keep the address you deleted.

Each side keeps a **journal** (`sync.json` / `sync-journal.json`): the hash and change time of every
record. Before a sync the app's data is compared with it, which finds edits and deletions without the
rest of the app having to report them. The newest change wins; the computer wins a tie.

Safeguards, all tested:

- A data file that is missing or unreadable is never read as "the user deleted everything"; it is
  filled again from the other side.
- Defaults on a new device never replace what you set up on the other one.
- If the computer's journal is lost it starts a new *epoch*, and phones send everything once more.
- Records that don't have the expected shape are dropped; times in the future are capped.

## Code and tests

Computer: `src/main/sync/` (`engine`, `crypto`, `server`, `manager`). Phone:
`android/app/src/main/java/app/bro/browser/sync/`. The formats must match, so
`SyncInteropTest` (Android unit tests) runs the phone's real client against the computer's real
engine and server through `android/tools/sync-server.ts`.
