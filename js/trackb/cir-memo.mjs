// SPDX-License-Identifier: MIT
import {sameBytes} from './same-bytes.mjs';

const SLOT_COUNT = 4096;
const MAX_STORAGE_BYTES = 8 * 1024 * 1024;
const EXPANDED_SLOT_COUNT = 32 * 1024;
const EXPANDED_MAX_STORAGE_BYTES = 16 * 1024 * 1024;
const MAX_INPUT_BYTES = 4096;
const MAX_CIR_BYTES = 16 * 1024;
const MIN_CIR3_BYTES = 40;
const MAX_U64 = (1n << 64n) - 1n;
const CIR3_MAGIC = [0x43, 0x49, 0x52, 0x33];

function isSharedBuffer(buffer) {
  if (typeof SharedArrayBuffer !== 'undefined' && buffer instanceof SharedArrayBuffer)
    return true;
  try {
    return Object.prototype.toString.call(buffer) === '[object SharedArrayBuffer]';
  } catch {
    return false;
  }
}

function isSharedView(view) {
  return isSharedBuffer(view.buffer);
}

function hasValidViewBounds(view) {
  const offset = view.byteOffset;
  const length = view.byteLength;
  const backingLength = view.buffer?.byteLength;
  return Number.isSafeInteger(offset) && offset >= 0 &&
    Number.isSafeInteger(length) && length >= 0 &&
    Number.isSafeInteger(backingLength) && backingLength >= 0 &&
    offset <= backingLength && length <= backingLength - offset;
}

function copyBytes(view) {
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy;
}

function copyInput(view) {
  return copyBytes(view);
}

function normalizeKey(pc, bytes, limit, pages) {
  if (typeof pc !== 'bigint' || pc < 0n || pc > MAX_U64) return {error:'pc'};
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 ||
      bytes.byteLength > MAX_INPUT_BYTES) return {error:'input_size'};
  if (!hasValidViewBounds(bytes)) return {error:'input_bounds'};
  if (isSharedView(bytes)) return {error:'shared_input'};
  if (!Number.isSafeInteger(limit) || limit <= 0) return {error:'limit'};
  if (!Number.isSafeInteger(pages) || pages <= 0) return {error:'pages'};
  return {pc, bytes, limit, pages};
}

function validateCir3(cir, pc, inputLength, limit, consumedBytes, decoded) {
  if (!(cir instanceof Uint8Array) || cir.byteLength < MIN_CIR3_BYTES ||
      cir.byteLength > MAX_CIR_BYTES) return 'cir_size';
  if (!hasValidViewBounds(cir)) return 'cir_bounds';
  if (isSharedView(cir)) return 'shared_cir';
  if (!Number.isSafeInteger(consumedBytes) || consumedBytes <= 0 ||
      consumedBytes > inputLength) return 'consumed_bytes';
  if (!Number.isSafeInteger(decoded) || decoded <= 0 || decoded > limit) return 'decoded';
  for (let i = 0; i < CIR3_MAGIC.length; ++i) {
    if (cir[i] !== CIR3_MAGIC[i]) return 'cir_magic';
  }
  const view = new DataView(cir.buffer, cir.byteOffset, cir.byteLength);
  if (view.getUint32(4, true) !== cir.byteLength || view.getBigUint64(8, true) !== pc)
    return 'cir_header';
  return null;
}

function samePending(pending, pc, bytes, limit, pages) {
  return pending && pending.pc === pc && pending.limit === limit && pending.pages === pages &&
    pending.input.byteLength === bytes.byteLength && sameBytes(pending.input, bytes);
}

function copyResult(entry) {
  try {
    return {
      cir: copyBytes(entry.cir),
      consumedBytes: entry.consumedBytes,
      decoded: entry.decoded,
    };
  } catch {
    return null;
  }
}

export function createCirMemo({expanded = false} = {}) {
  const useExpandedLimits = expanded === true;
  const slotCount = useExpandedLimits ? EXPANDED_SLOT_COUNT : SLOT_COUNT;
  const maxStorageBytes = useExpandedLimits ? EXPANDED_MAX_STORAGE_BYTES : MAX_STORAGE_BYTES;
  // One recent compile snapshot per PC. A PC with a different input or budget
  // replaces its prior entry; exact requests are compared by content.
  const entries = new Map();
  // Cached input views may share one owned ArrayBuffer when a later PC's
  // complete snapshot is an exact suffix of an earlier same-page snapshot.
  // Count backing allocations, not view lengths, so eviction remains honest.
  let backingCount = 0;
  // At most one active candidate per guest end address keeps lookup bounded.
  // It is the widest active input view ending there; losing it on eviction is
  // conservative and only forfeits a possible reuse.
  const suffixByEnd = new Map();
  const metrics = {
    lookups:0,
    hits:0,
    misses:0,
    remembers:0,
    stored:0,
    rejected:0,
    collisions:0,
    replacements:0,
    evictions:0,
    capacityEvictions:0,
    samePcByteChanges:0,
    parameterMismatches:0,
    entries:0,
    storageBytes:0,
    inputBackingBytes:0,
    cirBytes:0,
    suffixReuses:0,
    rejectionReasons:Object.create(null),
  };
  // A lookup miss captures source bytes before the original compiler call.
  // The capture is consumed by the following remember() or discarded by the
  // next lookup(), preventing compiler-side writes from changing the key.
  let pending = null;

  function reject(reason) {
    metrics.rejected++;
    metrics.rejectionReasons[reason] = (metrics.rejectionReasons[reason] ?? 0) + 1;
    return null;
  }

  function clearEntry(pc, eviction = false) {
    const entry = entries.get(pc);
    if (!entry) return false;
    entries.delete(pc);
    if (suffixByEnd.get(entry.end) === entry) suffixByEnd.delete(entry.end);
    metrics.entries--;
    metrics.storageBytes -= entry.cir.byteLength;
    metrics.cirBytes -= entry.cir.byteLength;
    releaseBackingPin(entry.inputBacking);
    if (eviction) {
      metrics.evictions++;
      metrics.capacityEvictions++;
    }
    return true;
  }

  function evictOldest() {
    const first = entries.keys().next();
    if (first.done) return false;
    clearEntry(first.value, true);
    return true;
  }

  function makeRoom(requiredBytes) {
    while (metrics.entries >= slotCount ||
           metrics.storageBytes + requiredBytes > maxStorageBytes) {
      if (!evictOldest()) return false;
    }
    return true;
  }

  // A suffix can share storage only when both snapshots end at the same
  // guest address and lie in the same 4 KiB guest page. The complete suffix
  // is still compared byte-for-byte before it is reused.
  function findSuffixInput(pc, bytes) {
    const page = pc >> 12n;
    const end = pc + BigInt(bytes.byteLength);
    if (end > ((page + 1n) << 12n)) return null;
    const entry = suffixByEnd.get(end);
    if (!entry || entry.page !== page || entry.pc >= pc ||
        entry.input.byteLength <= bytes.byteLength) return null;
    const offset = Number(pc - entry.pc);
    if (offset <= 0 || offset + bytes.byteLength !== entry.input.byteLength) return null;
    const suffix = entry.input.subarray(offset);
    return sameBytes(suffix, bytes) ? {input:suffix, backing:entry.inputBacking} : null;
  }

  function releaseBackingPin(backing) {
    if (--backing.refs !== 0) return;
    --backingCount;
    metrics.storageBytes -= backing.byteLength;
    metrics.inputBackingBytes -= backing.byteLength;
  }

  // Both lookup APIs use the same exact key check and miss capture. A miss
  // snapshots bytes before compilation; a hit leaves the caller's buffers alone.
  function findLookupEntry(pc, bytes, limit, pages) {
    metrics.lookups++;
    pending = null;
    const key = normalizeKey(pc, bytes, limit, pages);
    if (key.error) {
      metrics.misses++;
      reject('lookup_' + key.error);
      return null;
    }

    const entry = entries.get(key.pc);
    if (entry) {
      const inputMatches = entry.input.byteLength === key.bytes.byteLength &&
        sameBytes(entry.input, key.bytes);
      if (!inputMatches) {
        metrics.samePcByteChanges++;
      } else if (entry.limit !== key.limit || entry.pages !== key.pages) {
        metrics.parameterMismatches++;
      }
      if (inputMatches && entry.limit === key.limit && entry.pages === key.pages)
        return {entry, key};
    }

    metrics.misses++;
    try {
      pending = {
        pc:key.pc,
        input:copyInput(key.bytes),
        limit:key.limit,
        pages:key.pages,
      };
    } catch {
      reject('lookup_copy_failed');
    }
    return {entry:null, key};
  }

  function lookup(pc, bytes, limit, pages) {
    const found = findLookupEntry(pc, bytes, limit, pages);
    if (!found?.entry) return null;
    const result = copyResult(found.entry);
    if (!result) {
      metrics.misses++;
      return reject('lookup_copy_failed');
    }
    metrics.hits++;
    return result;
  }

  // Trusted synchronous consumers can return their final staging view. The
  // callback sees metadata only; cached CIR bytes are never exposed as a view.
  function lookupCopyInto(pc, bytes, limit, pages, prepareDestination) {
    if (typeof prepareDestination !== 'function') throw new TypeError('prepare callback is required');
    const found = findLookupEntry(pc, bytes, limit, pages);
    if (!found?.entry) return null;
    metrics.hits++;
    const {entry, key} = found;
    const invalidReason = validateCir3(entry.cir, entry.pc, entry.input.byteLength,
      entry.limit, entry.consumedBytes, entry.decoded);
    const metadata = {
      byteLength:entry.cir.byteLength,
      consumedBytes:entry.consumedBytes,
      decoded:entry.decoded,
      valid:invalidReason === null,
      invalidReason,
      directCopied:false,
    };
    const destination = prepareDestination(metadata);
    if (destination && typeof destination.then === 'function')
      throw new TypeError('prepare callback must be synchronous');
    if (invalidReason === null && destination instanceof Uint8Array &&
        hasValidViewBounds(destination) && destination.byteLength >= entry.cir.byteLength &&
        destination.buffer !== key.bytes.buffer && destination.buffer !== entry.cir.buffer) {
      try {
        Uint8Array.prototype.set.call(destination, entry.cir);
        metadata.directCopied = true;
      } catch {}
    }
    return metadata;
  }

  function remember(pc, bytes, limit, pages, artifact) {
    metrics.remembers++;
    const captured = pending;
    pending = null;
    const key = normalizeKey(pc, bytes, limit, pages);
    if (key.error) return reject(key.error);
    if (!artifact || typeof artifact !== 'object') return reject('artifact');
    const cir = artifact.cir;
    const consumedBytes = artifact.consumedBytes;
    const decoded = artifact.decoded;
    const invalidCir = validateCir3(cir, key.pc, key.bytes.byteLength,
      key.limit, consumedBytes, decoded);
    if (invalidCir) return reject(invalidCir);

    let inputCopy;
    let inputBacking = null;
    let reusedSuffix = false;
    if (captured && !samePending(captured, key.pc, key.bytes, key.limit, key.pages))
      return reject('remember_key_changed');
    const suffix = findSuffixInput(key.pc, key.bytes);
    if (suffix) {
      inputCopy = suffix.input;
      inputBacking = suffix.backing;
      reusedSuffix = true;
    } else if (captured) {
      inputCopy = captured.input;
    } else {
      try {
        inputCopy = copyInput(key.bytes);
      } catch {
        return reject('copy_failed');
      }
    }
    let cirCopy;
    try {
      cirCopy = copyBytes(cir);
    } catch {
      return reject('copy_failed');
    }

    const newBackingBytes = reusedSuffix ? 0 : inputCopy.buffer.byteLength;
    const requiredBytes = newBackingBytes + cirCopy.byteLength;
    if (requiredBytes > maxStorageBytes) return reject('storage_entry_too_large');
    // Pin shared backing across makeRoom(): eviction may remove its original
    // owner before the new suffix entry is inserted.
    if (reusedSuffix) inputBacking.refs++;
    const prior = entries.get(key.pc);
    if (prior) {
      metrics.replacements++;
      clearEntry(key.pc);
    }
    if (!makeRoom(requiredBytes)) {
      if (reusedSuffix) releaseBackingPin(inputBacking);
      return reject('storage_full');
    }

    if (!reusedSuffix) {
      inputBacking = {
        byteLength:inputCopy.buffer.byteLength,
        refs:1,
      };
      ++backingCount;
      metrics.storageBytes += inputBacking.byteLength;
      metrics.inputBackingBytes += inputBacking.byteLength;
    }

    const entry = {
      pc:key.pc,
      input:inputCopy,
      inputBacking,
      page:key.pc >> 12n,
      end:key.pc + BigInt(inputCopy.byteLength),
      limit:key.limit,
      pages:key.pages,
      cir:cirCopy,
      consumedBytes,
      decoded,
    };
    entries.set(key.pc, entry);
    const suffixCandidate = suffixByEnd.get(entry.end);
    if (!suffixCandidate || entry.input.byteLength > suffixCandidate.input.byteLength)
      suffixByEnd.set(entry.end, entry);
    metrics.entries++;
    metrics.storageBytes += cirCopy.byteLength;
    metrics.cirBytes += cirCopy.byteLength;
    if (reusedSuffix) metrics.suffixReuses++;
    metrics.stored++;
    return copyResult(entry);
  }

  function snapshot() {
    return {
      slotCount,
      storageLimitBytes:maxStorageBytes,
      storageBytes:metrics.storageBytes,
      maxInputBytes:MAX_INPUT_BYTES,
      maxCirBytes:MAX_CIR_BYTES,
      entries:metrics.entries,
      inputBackingCount:backingCount,
      inputBackingBytes:metrics.inputBackingBytes,
      cirBytes:metrics.cirBytes,
      suffixReuses:metrics.suffixReuses,
      lookups:metrics.lookups,
      hits:metrics.hits,
      misses:metrics.misses,
      remembers:metrics.remembers,
      stored:metrics.stored,
      rejected:metrics.rejected,
      collisions:metrics.collisions,
      replacements:metrics.replacements,
      evictions:metrics.evictions,
      capacityEvictions:metrics.capacityEvictions,
      samePcByteChanges:metrics.samePcByteChanges,
      parameterMismatches:metrics.parameterMismatches,
      rejectionReasons:Object.fromEntries(Object.entries(metrics.rejectionReasons).sort()),
    };
  }

  function clear() {
    pending = null;
    entries.clear();
    backingCount = 0;
    suffixByEnd.clear();
    metrics.storageBytes = 0;
    metrics.inputBackingBytes = 0;
    metrics.cirBytes = 0;
    metrics.entries = 0;
  }
  return {lookup, lookupCopyInto, remember, snapshot, clear};
}
