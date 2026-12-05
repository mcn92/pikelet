// Embeddings saved as they finish, so a compile that fails after embedding,
// or is stopped part way, resumes without embedding again: at ~8 chunks a
// second on 8 cores, a large corpus is hours of work. Entries are keyed by
// the SHA-256 of the text embedded, so a rerun reuses every chunk whose
// text is unchanged and embeds only the rest; the kernel is deterministic,
// so a reused vector is the one a fresh run would compute and the pack's
// bytes do not depend on whether it resumed.
//
// Layout: one JSON header line ({format, key, dim}), then fixed-size
// records of a 32-byte text digest and dim little-endian float32s. A
// record cut short by a crash is ignored. The key names the encoder
// (declaration, weights and vocabulary digests); a file written under any
// other key is ignored and replaced.

import crypto from 'node:crypto';
import fs from 'node:fs';

const FORMAT = 'pikelet-embedding-checkpoint-v1';

const digest = (text) => crypto.createHash('sha256').update(text, 'utf8').digest();

export function checkpointPathFor(outPath) {
  return `${outPath}.embeddings-checkpoint`;
}

export function openEmbeddingCheckpoint(file, { key, dim, log = () => {} }) {
  const recordBytes = 32 + dim * 4;
  const saved = new Map();
  let fresh = true;
  if (fs.existsSync(file)) {
    const bytes = fs.readFileSync(file);
    const newline = bytes.indexOf(0x0a);
    let header = null;
    try { header = newline > 0 ? JSON.parse(bytes.subarray(0, newline).toString('utf8')) : null; } catch { header = null; }
    if (header?.format === FORMAT && header.key === key && header.dim === dim) {
      fresh = false;
      const body = bytes.subarray(newline + 1);
      const whole = Math.floor(body.length / recordBytes);
      for (let r = 0; r < whole; r++) {
        const at = r * recordBytes;
        const vector = new Float32Array(dim);
        Buffer.from(vector.buffer).set(body.subarray(at + 32, at + recordBytes));
        saved.set(body.subarray(at, at + 32).toString('hex'), vector);
      }
      // Drop a torn last record so appends stay aligned.
      if (body.length !== whole * recordBytes) fs.truncateSync(file, newline + 1 + whole * recordBytes);
    } else {
      log(`Ignoring ${file}: it was written by a different encoder or build`);
    }
  }
  let fd;
  if (fresh) {
    fd = fs.openSync(file, 'w', 0o600);
    fs.writeSync(fd, `${JSON.stringify({ format: FORMAT, key, dim })}\n`);
  } else {
    fd = fs.openSync(file, 'a', 0o600);
  }
  return {
    file,
    resumed: saved.size,
    get(text) {
      return saved.get(digest(text).toString('hex'));
    },
    put(text, vector) {
      const record = Buffer.allocUnsafe(recordBytes);
      digest(text).copy(record, 0);
      const floats = vector instanceof Float32Array ? vector : Float32Array.from(vector);
      Buffer.from(floats.buffer, floats.byteOffset, dim * 4).copy(record, 32);
      fs.writeSync(fd, record);
    },
    close() {
      if (fd !== undefined) fs.closeSync(fd);
      fd = undefined;
    },
  };
}
