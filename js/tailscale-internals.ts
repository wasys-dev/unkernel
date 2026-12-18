// SPDX-License-Identifier: MIT
// Additive pure-MIT Tailscale internal barrel for downstream SDKs (`wasys`).
// Kept separate from core-internals.ts so main entries do not statically pull Tailscale.

export * from "./core/tailscale/bytes.ts";
export * from "./core/tailscale/control-types.ts";
export * from "./core/tailscale/control-hpack.ts";
export * from "./core/tailscale/control-netmap.ts";
export * from "./core/tailscale/control-noise.ts";
export * from "./core/tailscale/control.ts";
export * from "./core/tailscale/crypto.ts";
export * from "./core/tailscale/derp.ts";
export * from "./core/tailscale/disco.ts";
export * from "./core/tailscale/filter.ts";
export * from "./core/tailscale/guest.ts";
export * from "./core/tailscale/h2.ts";
export * from "./core/tailscale/peers.ts";
export * from "./core/tailscale/wireguard.ts";
export * from "./core/tailscale/client.ts";
export type { TailscaleSpec } from "./core/devices.ts";
