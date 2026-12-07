import { computeRegistrationChallengeHash, requestRegistration } from '@selfxyz/agent-sdk';
import * as ed from '@noble/ed25519';

const privateKeyHex = Buffer.from('korin-agent-key-32-bytes!!').toString('hex').padStart(64, '0');
const privateKeyBytes = ed.utils.hexToBytes(privateKeyHex);
const publicKeyBytes = await ed.getPublicKeyAsync(privateKeyBytes);
const ed25519PubkeyHex = ed.utils.bytesToHex(publicKeyBytes);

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

const hashBytes = ed.utils.hexToBytes(challengeHash);
const sigBytes = await ed.signAsync(hashBytes, privateKeyBytes);
const sigHex = ed.utils.bytesToHex(sigBytes);
console.log('Ed25519 signature length:', sigHex.length);

try {
  const session = await requestRegistration({
    mode: 'ed25519',
    network: 'mainnet',
    humanAddress: humanAddress,
    ed25519Pubkey: ed25519PubkeyHex,
    ed25519Signature: sigHex,
  });
  console.log('Registration session:', JSON.stringify(session, null, 2));
} catch (err) {
  console.log('Registration error:', err.message);
}
