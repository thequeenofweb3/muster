import assert from 'node:assert/strict';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Keypair } from '@stellar/stellar-sdk';
import { assertNoSecrets, relayEnv, writeSecretFile } from '../src/state.ts';

test('deployment.json is refused if a secret key is anywhere in it', () => {
  const kp = Keypair.random();
  assertNoSecrets({ admin: kp.publicKey(), nested: [{ tx: 'ab'.repeat(32) }], n: 5n }, 'x');
  assert.throws(() => assertNoSecrets({ deep: { list: ['a', kp.secret()] } }, 'deployment.json'), /contains a secret key \(S/);
  // The message never repeats the secret.
  try {
    assertNoSecrets({ k: kp.secret() }, 'deployment.json');
  } catch (err) {
    assert.ok(!(err as Error).message.includes(kp.secret()));
  }
});

test('the relay env file holds what the relay needs and is written mode 0600', () => {
  const relay = Keypair.random();
  const pauser = Keypair.random();
  const text = relayEnv({
    rpcUrl: 'https://soroban-testnet.stellar.org',
    verifierId: 'CBXQ6FQXE7O5AUBVX2D2IKPQVN5VSTLEZBWEQX2ASQHQO4G3BAK6ZZOA',
    relaySecret: relay.secret(),
    pauserSignerSecret: pauser.secret(),
    tokens: { api: 'a', admin: 'b', pauser: 'c' },
  });
  for (const line of [
    'UMBRA_VERIFIER_ID=CBXQ6FQXE7O5AUBVX2D2IKPQVN5VSTLEZBWEQX2ASQHQO4G3BAK6ZZOA',
    `UMBRA_RELAY_SECRET=${relay.secret()}`,
    `UMBRA_PAUSER_SECRET=${pauser.secret()}`,
    'UMBRA_API_TOKEN=a',
  ]) {
    assert.ok(text.split('\n').includes(line), line.split('=')[0]);
  }
  assert.ok(!/UMBRA_ADMIN_SECRET/.test(text), 'no admin key: the admin is an m-of-n account');
  const fresh = relayEnv({ rpcUrl: 'r', verifierId: 'v', relaySecret: 's', pauserSignerSecret: 'p' });
  assert.match(fresh, /^UMBRA_API_TOKEN=[0-9a-f]{48}$/m);

  const dir = mkdtempSync(join(tmpdir(), 'muster-state-'));
  const path = writeSecretFile(dir, 'relay.env', text);
  assert.equal(statSync(path).mode & 0o777, 0o600);
});
