// SPDX-License-Identifier: MIT
// Additive pure-MIT internal barrel for downstream SDKs (`wasys`) to reuse Unkernel's
// peripheral modules directly without duplicating source files.
// Tailscale internals stay in ./tailscale-internals.ts to preserve dynamic chunking.

export * from "./core/index.ts";
export * from "./core/9p.ts";
export * from "./core/bluetooth.ts";
export * from "./core/camera.ts";
export * from "./core/camera-chunks.ts";
export * from "./core/commands.ts";
export * from "./core/console-ring.ts";
export { ERRNO } from "./core/fs.ts";
export * from "./core/gl.ts";
export * from "./core/gl-gpu.ts";
export * from "./core/kpatch.ts";
export * from "./core/kremap.ts";
export * from "./core/memfs.ts";
export * from "./core/mounts.ts";
export * from "./core/net-checksum.ts";
export * from "./core/net-policy.ts";
export * from "./core/net-tunnel.ts";
export * from "./core/opfs-disk.ts";
export * from "./core/output.ts";
export * from "./core/profile.ts";
export * from "./core/serial.ts";
export * from "./core/shm.ts";
export * from "./core/simd.ts";
export * from "./core/sound.ts";
export * from "./core/sound-ring.ts";
export * from "./core/tty.ts";
export * from "./core/usb.ts";
export * from "./core/va.ts";
export * from "./core/vk.ts";
export * from "./core/va-av1.ts";
export * from "./core/va-codec.ts";
export * from "./core/va-enc.ts";
export * from "./core/va-h264.ts";
export * from "./core/va-hevc.ts";
export * from "./core/va-vp9.ts";
export * from "./core/virtio.ts";
export * from "./core/virtio-gpu.ts";
export * from "./core/vk-exec.ts";
export * from "./core/vk-formats.ts";
export {
	alignDown,
	alignUp,
	BU,
	computeVariant,
	Conn,
	dkey,
	DRM_FORMATS,
	DT,
	effectiveExt,
	firstLine,
	fragmentInputs,
	isWhole,
	newStats,
	noGpu,
	pipelineVariant,
	pruneDeadBindings,
	readTexture,
	relinkVertexOutputs,
	SS,
	TU,
	UNUSED,
	VK_ERROR_FEATURE_NOT_PRESENT,
	VK_FEATURES,
	VK_MAX_FRAME,
	VK_MAX_OBJECTS,
	VK_SUBGROUP_SIZE,
	vkDeviceDescriptor,
	VkDeviceLost,
	VkRenderer,
	VkResultError,
	frame as vkFrame,
} from "./core/vk-host.ts";
export type {
	VariantDyn,
	VkConnection,
	VkPresentInfo,
	VkRendererOptions,
	VkShaderBinding,
	VkShaderOpts,
	VkShaderResult,
	VkShaderTranslator,
} from "./core/vk-host.ts";
export { loadVkShader, type VkShaderVarying } from "./core/vk-shader.ts";
export * from "./core/wasi-exec.ts";
export * from "./core/wasi-program.ts";
export * from "./core/ws.ts";
export * from "./core/zero-scan.ts";
export {
	BlockHost,
	DIRECT_COUNTER_WORDS,
	DirectBlocks,
	F_ANY_CPU,
	IRQ_BLOCK,
	MAX_DEVS,
	SUBMIT_DEFER,
	decodeOverlay,
	encodeOverlay,
	gather,
	isReadOnlyDisk,
	scatter,
	type DirectDisk,
	type DirectReadSpec,
	type DirectReader,
} from "./core/block.ts";
export {
	DNS_FORWARD_MS,
	UDP_IDLE_MS,
	UDP_QUEUE,
	type NetDatagramEvents,
	type NetDatagramSocket,
} from "./core/net.ts";
export {
	distroSpecOf,
	openDisks,
	openDistro,
	readOnlySpec,
} from "./core/distro.ts";
export {
	ConsoleOrder,
	runCpu,
	type CpuBlocker,
	type CpuEndpoint,
	type CpuHooks,
	type CpuInit,
	type CpuMessage,
	type CpuPort,
} from "./core/cpu.ts";
export {
	buildDisks,
	buildNet,
	closeDisk,
	coreDevices,
	diskState,
	extendDevices,
	startTailscale,
	type DeviceContext,
	type DeviceRegistry,
} from "./core/devices.ts";
export {
	newSharedControl,
	SharedFrames,
	SharedOwner,
	SharedServer,
	applyEvdev,
	type SharedServerTarget,
} from "./core/worker-shared.ts";
export {
	SYN_REPORT,
	type InputSnapshot,
} from "./core/input.ts";
export {
	VSOCK_OP_CREDIT_REQUEST,
	VSOCK_OP_CREDIT_UPDATE,
	VSOCK_OP_REQUEST,
	VSOCK_OP_RESPONSE,
	VSOCK_OP_RST,
	VSOCK_OP_RW,
	VSOCK_OP_SHUTDOWN,
	VSOCK_SHUTDOWN_RCV,
	VSOCK_SHUTDOWN_SEND,
	VSOCK_TYPE_STREAM,
	saveVsockConnection,
	type VsockConnSnapshot,
	type VsockSnapshot,
} from "./core/vsock.ts";
export {
	SHARED_SNAPSHOT_BYTES,
	awakeTimeout,
	copySnapshotMemory,
	newSnapshotMemory,
	receivedSnapshot,
	restoreSnapshotMemory,
	sentSnapshot,
	snapshotTransfer,
} from "./core/snapshot.ts";
export * from "./core/worker-devices.ts";
export {
	EXIT_PANIC,
	STACK_DROPPED,
	WasiHost,
	dropStack,
	never,
	nowNs,
	stackDropped,
	yieldToEventLoop,
	type WasiHostOptions,
} from "./core/wasi.ts";
