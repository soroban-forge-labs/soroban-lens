/**
 * Who sent each indexed transaction (#358). `getEvents` does not carry it, so
 * the indexer looks it up with `getTransaction` when `LENS_TX_SOURCES` is on
 * and keeps it here, one row per transaction hash.
 */
export interface TransactionSource {
  /** Hex transaction hash, as on `LensEvent.txHash`. */
  txHash: string;
  /** The account that submitted the transaction (`G…`); the inner source for a fee bump. */
  sourceAccount: string;
  /** Ledger the transaction was applied in. */
  ledger: number;
}

const TX_HASH = /^[0-9a-f]{64}$/;
const ACCOUNT = /^G[A-Z2-7]{55}$/;

/** Throws on a row that would be stored wrong, before anything is written. */
export function assertTransactionSources(sources: readonly TransactionSource[]): void {
  for (const source of sources) {
    if (!TX_HASH.test(source.txHash)) throw new TypeError(`not a transaction hash: ${JSON.stringify(source.txHash)}`);
    if (!ACCOUNT.test(source.sourceAccount)) {
      throw new TypeError(`not an account address: ${JSON.stringify(source.sourceAccount)}`);
    }
    if (!Number.isSafeInteger(source.ledger) || source.ledger < 0) {
      throw new TypeError(`not a ledger: ${JSON.stringify(source.ledger)}`);
    }
  }
}
