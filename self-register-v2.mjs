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

// Try nonce = 0 first
for (const nonce of [0, 1, Date.now()]) {
  const input = {
    humanIdentifier: humanAddress,
    registryAddress: registryAddress,
    chainId: 42220,
    nonce: nonce,
  };

  const challengeHash = computeRegistrationChallengeHash(input);
  console.log('\n--- Nonce:', nonce, '---');
  console.log('Challenge hash:', challengeHash);

  // Try signing the raw hash bytes (decoded from hex)
  const hashBytes = hexToBytes(challengeHash.replace(/^0x/, ''));
  const sigBytes1 = await ed.signAsync(hashBytes, privateKeyBytes);
  const sigHex1 = bytesToHex(sigBytes1);

  // Try signing the UTF-8 bytes of the challenge hash string
  const hashStrBytes = new TextEncoder().encode(challengeHash);
  const sigBytes2 = await ed.signAsync(hashStrBytes, privateKeyBytes);
  const sigHex2 = bytesToHex(sigBytes2);

  // Try approach 1
  try {
    const response = await fetch('https://agent-api.self.xyz/api/agent/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'ed25519',
        network: 'mainnet',
        humanAddress: humanAddress,
        ed25519Pubkey: ed25519PubkeyHex,
        ed25519Signature: sigHex1,
      }),
    });
    console.log('Approach 1 (raw hash bytes) status:', response.status);
    const body = await response.text();
    console.log('Approach 1 body:', body);
    if (response.ok) {
      const data = JSON.parse(body);
      console.log('SUCCESS! Scan URL:', data.scanUrl);
      console.log('Session token:', data.token);
      process.exit(0);
    }
  } catch (err) {
    console.log('Approach 1 error:', err.message);
  }

  // Try approach 2
  try {
    const response = await fetch('https://agent-api.self.xyz/api/agent/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'ed25519',
        network: 'mainnet',
        humanAddress: humanAddress,
        ed25519Pubkey: ed25519PubkeyHex,
        ed25519Signature: sigHex2,
      }),
    });
    console.log('Approach 2 (UTF-8 hash string) status:', response.status);
    const body = await response.text();
    console.log('Approach 2 body:', body);
    if (response.ok) {
      const data = JSON.parse(body);
      console.log('SUCCESS! Scan URL:', data.scanUrl);
      console.log('Session token:', data.token);
      process.exit(0);
    }
  } catch (err) {
    console.log('Approach 2 error:', err.message);
  }
}

console.log('\nAll approaches failed');
