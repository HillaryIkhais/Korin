import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const ed = require('@noble/ed25519');
const { computeRegistrationChallengeHash } = require('@selfxyz/agent-sdk');

function hexToBytes(hex) {
  return new Uint8Array(hex.match(/.{1,2}/g).map(byte => parseInt(byte, 16)));
}
function bytesToHex(bytes) {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

const privateKeyHex = Buffer.from('korin-agent-key-32-bytes!!').toString('hex').padStart(64, '0');
const privateKeyBytes = hexToBytes(privateKeyHex);
const publicKeyBytes = await ed.getPublicKeyAsync(privateKeyBytes);
const ed25519PubkeyHex = bytesToHex(publicKeyBytes);

const humanAddress = '0xe4fa08B1b66Cc56e216A512522297DA3467F903c';
const registryAddress = '0xaC3DF9ABf80d0F5c020C06B04Cced27763355944';

const input = {
  humanIdentifier: humanAddress,
  registryAddress: registryAddress,
  chainId: 42220,
  nonce: Date.now(),
};

const challengeHash = computeRegistrationChallengeHash(input);
console.log('Challenge hash:', challengeHash);

const hashBytes = hexToBytes(challengeHash.replace(/^0x/, ''));
const sigBytes = await ed.signAsync(hashBytes, privateKeyBytes);
const sigHex = bytesToHex(sigBytes);
console.log('Ed25519 signature length:', sigHex.length, '(expect 128)');

const response = await fetch('https://agent-api.self.xyz/api/agent/register', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    mode: 'ed25519',
    network: 'mainnet',
    humanAddress: humanAddress,
    ed25519Pubkey: ed25519PubkeyHex,
    ed25519Signature: sigHex,
  }),
});

console.log('Response status:', response.status);
const body = await response.text();
console.log('Response body:', body);

if (response.ok) {
  const data = JSON.parse(body);
  console.log('Scan URL:', data.scanUrl);
  console.log('Deep link:', data.deepLink);
  console.log('Session token:', data.token);
}
