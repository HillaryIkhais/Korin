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
const publicKeyBytes = ed.getPublicKey(privateKeyBytes); // sync version like SDK
const ed25519PubkeyHex = bytesToHex(publicKeyBytes);

const humanAddress = '0xe4fa08B1b66Cc56e216A512522297DA3467F903c';
const registryAddress = '0xaC3DF9ABf80d0F5c020C06B04Cced27763355944';

const input = {
  humanIdentifier: humanAddress,
  registryAddress: registryAddress,
  chainId: 42220,
  nonce: 0,
};

const challengeHash = computeRegistrationChallengeHash(input);
console.log('Challenge hash:', challengeHash);

// Approach 3: Sign the challenge hash WITHOUT 0x prefix as UTF-8 string
const hashStrNoPrefix = challengeHash.replace(/^0x/, '');
console.log('Hash string (no prefix):', hashStrNoPrefix);
const hashStrBytes = new TextEncoder().encode(hashStrNoPrefix);
const sigBytes3 = await ed.signAsync(hashStrBytes, privateKeyBytes);
const sigHex3 = bytesToHex(sigBytes3);
console.log('Signature (hash string UTF-8):', sigHex3);

try {
  const response = await fetch('https://agent-api.self.xyz/api/agent/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'ed25519',
      network: 'mainnet',
      humanAddress: humanAddress,
      ed25519Pubkey: ed25519PubkeyHex,
      ed25519Signature: sigHex3,
    }),
  });
  console.log('Status:', response.status);
  const body = await response.text();
  console.log('Body:', body);
  if (response.ok) {
    const data = JSON.parse(body);
    console.log('SUCCESS! Scan URL:', data.scanUrl);
    console.log('Session token:', data.token);
  }
} catch (err) {
  console.log('Error:', err.message);
}
