// byte conversion helpers for KorinEscrow bytes32 fields

export function toBytes32Hex(value, label = 'value') {
  const s = String(value ?? '').trim();
  if (!s) throw new Error(`${label} is required`);
  if (s.startsWith('0x')) {
    if (s.length === 66 && /^[0-9a-fA-F]{64}$/.test(s.slice(2))) return s;
    throw new Error(`${label}: expected 32-byte hex`);
  }
  if (/^[0-9a-fA-F]{64}$/.test(s)) return '0x' + s;
  // Git commits are SHA-1 (20 bytes); right-pad to bytes32 for the
  // on-chain evidence field without pretending it is a SHA-256 digest.
  if (/^[0-9a-fA-F]{40}$/.test(s)) return '0x' + s + '0'.repeat(24);
  throw new Error(`${label}: unsupported format (need a git SHA-1 or 32-byte hex)`);
}
