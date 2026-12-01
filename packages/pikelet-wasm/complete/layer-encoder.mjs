// Query-interpretation kind 4, `inherited-v1` — LAYERED_PROFILE.md 4.5.
//
// A layer never carries encoder bytes. It carries a commitment to the base's
// encoder instead, and the reader resolves the real encoder from the base it
// actually opened. Decision 5's invariant:
//
//   inheritFrom        MUST equal manifest layer.baseIdentity
//   queryInterpSha256  MUST equal the base manifest's segments[kind=query-interp].sha256
//
// Those two together bind the base's whole query-interp segment under the
// base's identity, which the layer's baseIdentity in turn commits to. So a
// layer cannot substitute an encoder, and cannot point at a different base's
// encoder, without breaking a digest the head's identity covers.
//
// The segment reuses the complete profile's query-interp header (version,
// kind, encoderLen, calibrationLen, then two regions that tile exactly):
//
//   [0,4)   u32 version = 1
//   [4,8)   u32 kind = 4
//   [8,12)  u32 encoderLen        the inherited-v1 JSON below
//   [12,16) u32 calibrationLen    {"kind":"none"}
//
// The calibration region is reserved. Producers before 0.17 could put a
// layer-vocab-v1 vocabulary bloom there for the base's fitted matchQuality
// model; that model is gone, so this producer writes {"kind":"none"} and the
// reader ignores the region's contents (the layout check still covers it).

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const QI_HEADER_BYTES = 16;
export const QI_KIND_INHERITED = 4;
export const INHERITED_VERSION = 1;

const isHex64 = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);

/**
 * Build a kind-4 query-interp segment.
 *
 * @param {{baseIdentity: string, queryInterpSha256: string}} spec
 */
export function buildInheritedQuerySegment({ baseIdentity, queryInterpSha256 }) {
    if (!isHex64(baseIdentity)) throw new Error('inherited-v1: baseIdentity must be 64 lowercase hex characters');
    if (!isHex64(queryInterpSha256)) throw new Error('inherited-v1: queryInterpSha256 must be 64 lowercase hex characters');
    const encoderJson = encoder.encode(JSON.stringify({ inheritFrom: baseIdentity, queryInterpSha256 }));
    const calibrationJson = encoder.encode(JSON.stringify({ kind: 'none' }));

    const out = new Uint8Array(QI_HEADER_BYTES + encoderJson.length + calibrationJson.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, INHERITED_VERSION, true);
    view.setUint32(4, QI_KIND_INHERITED, true);
    view.setUint32(8, encoderJson.length, true);
    view.setUint32(12, calibrationJson.length, true);
    out.set(encoderJson, QI_HEADER_BYTES);
    out.set(calibrationJson, QI_HEADER_BYTES + encoderJson.length);
    return out;
}

/**
 * Parse and validate a kind-4 segment against the layer's manifest and the
 * base a reader actually opened.
 *
 * @param {Uint8Array} bytes
 * @param {{layerBaseIdentity: string, baseQueryInterpSha256: string}} expect
 *   `layerBaseIdentity` comes from the layer's own manifest;
 *   `baseQueryInterpSha256` from the BASE's manifest. Passing them separately is the point: the check
 *   is that the layer's claim matches the base actually resolved, so neither
 *   side can be supplied by the other.
 */
export function parseInheritedQuerySegment(bytes, expect) {
    if (!(bytes instanceof Uint8Array)) throw new Error('inherited-v1: segment must be a Uint8Array');
    if (bytes.length < QI_HEADER_BYTES) throw new Error('inherited-v1: segment is shorter than its 16-byte header');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const version = view.getUint32(0, true);
    if (version !== INHERITED_VERSION) throw new Error(`inherited-v1: unsupported version ${version}`);
    const kind = view.getUint32(4, true);
    if (kind !== QI_KIND_INHERITED) throw new Error(`inherited-v1: segment kind is ${kind}, expected ${QI_KIND_INHERITED}`);
    const encoderLen = view.getUint32(8, true);
    const calibrationLen = view.getUint32(12, true);
    // Regions must tile the segment exactly, computed without overflow.
    if (bytes.length - QI_HEADER_BYTES !== encoderLen + calibrationLen
        || encoderLen > bytes.length || calibrationLen > bytes.length) {
        throw new Error('inherited-v1: segment layout is inconsistent');
    }

    let decl;
    try {
        decl = JSON.parse(decoder.decode(bytes.subarray(QI_HEADER_BYTES, QI_HEADER_BYTES + encoderLen)));
    } catch (err) {
        throw new Error('inherited-v1: encoder region is not valid JSON', { cause: err });
    }
    if (!decl || typeof decl !== 'object' || Array.isArray(decl)) {
        throw new Error('inherited-v1: encoder region must be a JSON object');
    }
    if (!isHex64(decl.inheritFrom)) throw new Error('inherited-v1: inheritFrom must be 64 lowercase hex characters');
    if (!isHex64(decl.queryInterpSha256)) throw new Error('inherited-v1: queryInterpSha256 must be 64 lowercase hex characters');

    if (!expect || typeof expect !== 'object') throw new Error('inherited-v1: no expectation supplied');
    // MUST equal manifest layer.baseIdentity (4.5).
    if (decl.inheritFrom !== expect.layerBaseIdentity) {
        throw new Error(`inherited-v1: inheritFrom ${decl.inheritFrom.slice(0, 12)}… does not equal the manifest's layer.baseIdentity ${String(expect.layerBaseIdentity).slice(0, 12)}…`);
    }
    // MUST equal the base manifest's query-interp segment digest (4.5). This is
    // the encoder invariant: it binds the base's encoder bytes, so a layer
    // cannot load a different encoder.
    if (decl.queryInterpSha256 !== expect.baseQueryInterpSha256) {
        throw new Error(`inherited-v1: queryInterpSha256 ${decl.queryInterpSha256.slice(0, 12)}… does not match the base's query-interp digest ${String(expect.baseQueryInterpSha256).slice(0, 12)}…`);
    }

    // The calibration region is reserved (see the header comment): its
    // contents are not read.
    return {
        version, kind,
        inheritFrom: decl.inheritFrom,
        queryInterpSha256: decl.queryInterpSha256,
    };
}
