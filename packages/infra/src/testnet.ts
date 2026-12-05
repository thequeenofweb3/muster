/** Testnet helpers shared by the Muster and Umbra deploy and end-to-end scripts. */

export const TESTNET_FRIENDBOT_URL = "https://friendbot.stellar.org";

/**
 * Create and fund an account with friendbot. An account that already exists
 * counts as funded. Retries transient failures with a growing pause.
 */
export async function friendbot(account: string, friendbotUrl: string = TESTNET_FRIENDBOT_URL, attempts = 6): Promise<void> {
  let last = "";
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const res = await fetch(`${friendbotUrl.replace(/\/$/, "")}/?addr=${account}`, { signal: AbortSignal.timeout(45_000) });
      if (res.ok) return;
      last = `${res.status} ${await res.text()}`;
      if (res.status === 400 && /exist|already funded|op_already_exists/i.test(last)) return;
    } catch (err) {
      last = String((err as Error).message);
    }
    if (attempt + 1 < attempts) await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
  }
  throw new Error(`friendbot could not fund ${account}: ${last.slice(0, 300)}`);
}

export const explorerTx = (txHash: string, network: "testnet" | "public" = "testnet"): string =>
  `https://stellar.expert/explorer/${network}/tx/${txHash}`;
