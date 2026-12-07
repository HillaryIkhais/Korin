import { requestRegistration } from '@selfxyz/agent-sdk';

const humanAddress = '0xe4fa08B1b66Cc56e216A512522297DA3467F903c';

try {
  const session = await requestRegistration({
    mode: 'wallet-free',
    network: 'mainnet',
    humanAddress: humanAddress,
    disclosures: { minimumAge: 18 },
  });
  console.log('Registration session created!');
  console.log('Stage:', session.stage);
  console.log('Agent address:', session.agentAddress);
  console.log('Expires at:', session.expiresAt);
  console.log('Time remaining:', session.timeRemainingMs, 'ms');
  console.log('');
  console.log('=== QR CODE URL (scan with Self app) ===');
  console.log(session.scanUrl);
  console.log('');
  console.log('=== DEEP LINK ===');
  console.log(session.deepLink);
  console.log('');
  console.log('=== Human instructions ===');
  console.log(session.humanInstructions.join('\n'));
} catch (err) {
  console.log('Error:', err.message);
  if (err.status) console.log('Status:', err.status);
}
