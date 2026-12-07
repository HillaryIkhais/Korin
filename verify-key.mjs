import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const ed = require('@noble/ed25519');

function hexToBytes(hex) {
  return new Uint8Array(hex.match(/.{1,2}/g).map(byte => parseInt(byte, 16)));
}
function bytesToHex(bytes) {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

const privateKeyHex = Buffer.from('korin-agent-key-32-bytes!!').toString('hex').padStart(64, '0');
console.log('Private key hex length:', privateKeyHex.length);
const privateKeyBytes = hexToBytes(privateKeyHex);
console.log('Private key bytes length:', privateKeyBytes.length);

const publicKeyBytes = await ed.getPublicKeyAsync(privateKeyBytes);
const ed25519PubkeyHex = bytesToHex(publicKeyBytes);
console.log('Public key hex:', ed25519PubkeyHex);
console.log('Public key length:', ed25519PubkeyHex.length);

// Verify locally: sign and verify
const message = new TextEncoder().encode('test message');
const sig = await ed.signAsync(message, privateKeyBytes);
const valid = await ed.verifyAsync(sig, message, publicKeyBytes);
console.log('Local verify:', valid);

// Try with the actual challenge hash
const { computeRegistrationChallengeHash } = require('@selfxyz/agent-sdk');
const input = {
  humanIdentifier: '0xe4fa08B1b66Cc56e216A512522297DA3467F903c',
  registryAddress: '0xaC3DF9ABf80d0F5c020C06B04Cced27763355944',
  chainId: 42220,
  nonce: 0,
};
const challengeHash = computeRegistrationChallengeHash(input);
console.log('Challenge hash:', challengeHash);

const hashBytes = hexToBytes(challengeHash.replace(/^0x/, ''));
const sig2 = await ed.signAsync(hashBytes, privateKeyBytes);
const valid2 = await ed.verifyAsync(sig2, hashBytes, publicKeyBytes);
console.log('Local verify challenge hash:', valid2);
