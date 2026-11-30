import crypto from 'node:crypto';

export const OTS_HEADER_MAGIC = Buffer.from([
  0x00, 0x4f, 0x70, 0x65, 0x6e, 0x54, 0x69, 0x6d, 0x65, 0x73, 0x74, 0x61, 0x6d, 0x70, 0x73, 0x00,
  0x00, 0x50, 0x72, 0x6f, 0x6f, 0x66, 0x00, 0xbf, 0x89, 0xe2, 0xe8, 0x84, 0xe8, 0x92, 0x94,
]);

const BITCOIN_ATTESTATION_TAG = '0588960d73d71901';
const PENDING_ATTESTATION_TAG = '83dfe30d2ef90c8e';

const FILE_HASH_OPS = {
  2: { name: 'sha1', length: 20 },
  3: { name: 'ripemd160', length: 20 },
  8: { name: 'sha256', length: 32 },
  103: { name: 'keccak256', length: 32 },
};

const BINARY_OPS = new Set([0xf0, 0xf1]);
const UNARY_OPS = new Set([0x02, 0x03, 0x08, 0x67, 0xf2, 0xf3]);

export function sha256Hex(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

class ByteReader {
  constructor(buffer) {
    this.buf = buffer;
    this.offset = 0;
  }

  readByte() {
    if (this.offset >= this.buf.length) {
      throw new Error('Unexpected end of OpenTimestamps proof');
    }
    const value = this.buf[this.offset];
    this.offset += 1;
    return value;
  }

  readBytes(length) {
    if (length < 0 || this.offset + length > this.buf.length) {
      throw new Error('Unexpected end of OpenTimestamps proof');
    }
    const slice = this.buf.subarray(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  readVarUint() {
    let value = 0;
    let shift = 0;
    for (let i = 0; i < 10; i += 1) {
      const byte = this.readByte();
      value += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) {
        return value;
      }
      shift += 7;
    }
    throw new Error('Varuint overflow in OpenTimestamps proof');
  }

  readVarBytes() {
    const length = this.readVarUint();
    return this.readBytes(length);
  }
}

function parseTimestampTree(reader, attestations, depth = 0) {
  if (depth > 256) {
    throw new Error('Maximum timestamp recursion depth exceeded');
  }

  const handleTag = (tag) => {
    if (tag === 0x00) {
      const notaryTag = reader.readBytes(8).toString('hex');
      const payload = reader.readVarBytes();
      if (notaryTag === BITCOIN_ATTESTATION_TAG) {
        const height = new ByteReader(payload).readVarUint();
        attestations.bitcoinBlocks.add(height);
      } else if (notaryTag === PENDING_ATTESTATION_TAG) {
        const uri = new ByteReader(payload).readVarBytes().toString('utf8');
        if (uri) attestations.pendingCalendars.add(uri);
      } else {
        attestations.unknownTags.add(notaryTag);
      }
      return;
    }

    if (BINARY_OPS.has(tag)) {
      reader.readVarBytes();
      parseTimestampTree(reader, attestations, depth + 1);
      return;
    }

    if (UNARY_OPS.has(tag)) {
      parseTimestampTree(reader, attestations, depth + 1);
      return;
    }

    throw new Error(`Unsupported OpenTimestamps opcode 0x${tag.toString(16)}`);
  };

  let tag = reader.readByte();
  while (tag === 0xff) {
    handleTag(reader.readByte());
    tag = reader.readByte();
  }
  handleTag(tag);
}

export function parseOtsProof(input) {
  if (!Buffer.isBuffer(input) || input.length < OTS_HEADER_MAGIC.length + 3) {
    return { valid: false, reason: 'Buffer too short for OpenTimestamps header' };
  }
  if (!input.subarray(0, OTS_HEADER_MAGIC.length).equals(OTS_HEADER_MAGIC)) {
    return { valid: false, reason: 'Invalid OpenTimestamps magic header' };
  }

  const reader = new ByteReader(input.subarray(OTS_HEADER_MAGIC.length));
  try {
    const version = reader.readVarUint();
    if (version !== 1) {
      return { valid: false, reason: `Unsupported OpenTimestamps version ${version}` };
    }

    const hashOpTag = reader.readByte();
    const hashSpec = FILE_HASH_OPS[hashOpTag];
    if (!hashSpec) {
      return {
        valid: false,
        reason: `Unsupported file hash opcode 0x${hashOpTag.toString(16)}`,
      };
    }

    const digestHex = reader.readBytes(hashSpec.length).toString('hex');
    const attestations = {
      bitcoinBlocks: new Set(),
      pendingCalendars: new Set(),
      unknownTags: new Set(),
    };
    parseTimestampTree(reader, attestations);

    const bitcoinBlocks = [...attestations.bitcoinBlocks].sort((a, b) => a - b);
    const pendingCalendars = [...attestations.pendingCalendars].sort();
    const status =
      bitcoinBlocks.length > 0 ? 'confirmed' : pendingCalendars.length > 0 ? 'pending' : 'unknown';

    return {
      valid: true,
      version,
      hashAlgorithm: hashSpec.name,
      digestHex,
      bitcoinBlocks,
      pendingCalendars,
      status,
    };
  } catch (err) {
    return { valid: false, reason: err.message };
  }
}

export function inspectPostTimestamp(markdownBuffer, otsBuffer = null) {
  const sha256 = sha256Hex(markdownBuffer);
  if (!otsBuffer) {
    return {
      sha256,
      hasProof: false,
      status: 'unverified',
      bitcoinBlock: null,
      pendingCalendars: [],
    };
  }

  const parsed = parseOtsProof(otsBuffer);
  if (!parsed.valid || parsed.hashAlgorithm !== 'sha256' || parsed.digestHex !== sha256) {
    return {
      sha256,
      hasProof: false,
      status: 'mismatch',
      bitcoinBlock: null,
      pendingCalendars: [],
      reason: !parsed.valid
        ? parsed.reason
        : parsed.hashAlgorithm !== 'sha256'
          ? `Expected sha256 proof, got ${parsed.hashAlgorithm}`
          : 'OpenTimestamps digest does not match Markdown source',
    };
  }

  return {
    sha256,
    hasProof: true,
    status: parsed.status,
    bitcoinBlock: parsed.bitcoinBlocks.length > 0 ? parsed.bitcoinBlocks[0] : null,
    pendingCalendars: parsed.pendingCalendars,
  };
}
