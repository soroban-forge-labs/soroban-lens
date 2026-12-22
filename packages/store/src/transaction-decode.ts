/**
 * Decode a Soroban transaction's fee and resource usage from the XDR the RPC
 * returns (#359).
 *
 * Note on the SDK: `@stellar/stellar-sdk`'s `xdr` namespace uses struct fields
 * as **properties** (e.g. `tx.fee`, `meta.sorobanMeta`, `ext.instructions`),
 * not getter methods. Unions are narrowed with `instanceof` against the
 * concrete arm class (`xdr.TransactionEnvelopeTx`, `xdr.TransactionMetaV3`).
 * This file follows that convention throughout.
 *
 * The pieces live in different places in the response:
 *
 *  - The fee is on the transaction (`tx.fee`, a `u32` stroops value); a
 *    fee-bump envelope carries the fee the account was charged on the outer
 *    `FeeBumpTransaction.fee`.
 *  - The resource fee split is in `resultMetaXdr`:
 *    `TransactionMetaV3.sorobanMeta.ext` (v1) carries non-refundable,
 *    refundable and rent fees.
 *  - The resource usage (instructions, disk read / write bytes) is in the
 *    transaction's `TransactionExt` → `SorobanTransactionData.resources`
 *    — on the envelope, not the meta.
 *
 * `feeCharged` is envelope fee + the resource fee the meta reports;
 * `resourceFee` is the meta's sum on its own. Both as decimal strings.
 *
 * Never throws. A malformed blob yields a `TransactionUsage` whose fields are
 * `null` rather than an exception, matching `decodeEvent`'s "record, never
 * throw" contract, so a single bad transaction cannot stop the indexer.
 */
import { xdr } from '@stellar/stellar-sdk';

/** One transaction's fee and resource usage, all fields nullable for a partial decode. */
export interface TransactionUsage {
  /** Envelope fee plus the resource fee, decimal stroops string. */
  feeCharged: string | null;
  /** The resource fee the meta reports, decimal stroops string. */
  resourceFee: string | null;
  /** Soroban instruction count. */
  instructions: number | null;
  /** Disk read bytes. */
  diskReadBytes: number | null;
  /** Write bytes. */
  writeBytes: number | null;
  /** Non-fatal decode issue; the successful fields are still populated. */
  decodeError?: string | undefined;
}

/** All fields null — used as the initial shape and by tests. */
export const EMPTY_TRANSACTION_USAGE: Readonly<TransactionUsage> = {
  feeCharged: null,
  resourceFee: null,
  instructions: null,
  diskReadBytes: null,
  writeBytes: null,
};

/** Loosely-typed view of the few fields we read from a `Transaction` / `FeeBumpTransaction`. */
interface TxLike {
  fee: number | bigint;
  ext: unknown;
}

/**
 * Decode a transaction's usage from the RPC's two XDR blobs.
 *
 * @param envelopeXdr Base64 `TransactionEnvelope`. May be a fee-bump envelope,
 *   in which case the outer fee is what the account was charged.
 * @param resultMetaXdr Base64 `TransactionMeta`. Absent for a transaction that
 *   never made it into a ledger — the fee is still decodable from the envelope,
 *   so the result is not `EMPTY` in that case.
 */
export function decodeTransactionUsage(
  envelopeXdr: string | undefined,
  resultMetaXdr: string | undefined,
): TransactionUsage {
  let envelopeFee: bigint | null = null;
  let instructions: number | null = null;
  let diskReadBytes: number | null = null;
  let writeBytes: number | null = null;
  let resourceFee: bigint | null = null;
  let decodeError: string | undefined;

  try {
    if (envelopeXdr) {
      const envelope = xdr.TransactionEnvelope.fromXDR(envelopeXdr, 'base64');
      const tx = extractTransaction(envelope);
      if (tx !== null) {
        envelopeFee = toBigInt(tx.fee);
        const resources = extractResources(tx.ext);
        if (resources !== null) {
          instructions = toNumber(resources.instructions);
          diskReadBytes = toNumber(resources.diskReadBytes);
          writeBytes = toNumber(resources.writeBytes);
        }
      }
    }
  } catch (error) {
    decodeError = error instanceof Error ? error.message : String(error);
  }

  try {
    if (resultMetaXdr) {
      const meta = xdr.TransactionMeta.fromXDR(resultMetaXdr, 'base64');
      if (meta instanceof xdr.TransactionMetaV3) {
        const sorobanMeta = meta.sorobanMeta;
        if (sorobanMeta !== null) {
          const ext = sorobanMeta.ext;
          if (ext instanceof xdr.SorobanTransactionMetaExtV1) {
            resourceFee =
              toBigInt(ext.totalNonRefundableResourceFeeCharged) +
              toBigInt(ext.totalRefundableResourceFeeCharged) +
              toBigInt(ext.rentFeeCharged);
          }
        }
      }
    }
  } catch (error) {
    decodeError ??= error instanceof Error ? error.message : String(error);
  }

  const feeCharged =
    envelopeFee === null && resourceFee === null
      ? null
      : ((envelopeFee ?? 0n) + (resourceFee ?? 0n)).toString();

  return {
    feeCharged,
    resourceFee: resourceFee === null ? null : resourceFee.toString(),
    instructions,
    diskReadBytes,
    writeBytes,
    ...(decodeError !== undefined ? { decodeError } : {}),
  };
}

/**
 * Pull the inner transaction's `{ fee, ext }` out of whichever envelope arm
 * this is. Fee-bump envelopes expose the outer fee-bump transaction directly;
 * v0 and v1 expose their `tx` struct.
 *
 * `null` for an arm this version does not recognise, so the caller keeps
 * whatever it could decode rather than failing the transaction.
 */
function extractTransaction(envelope: xdr.TransactionEnvelope): TxLike | null {
  if (envelope instanceof xdr.TransactionEnvelopeTxFeeBump) {
    return envelope.feeBump as unknown as TxLike;
  }
  if (envelope instanceof xdr.TransactionEnvelopeTx) {
    return envelope.v1.tx as unknown as TxLike;
  }
  if (envelope instanceof xdr.TransactionEnvelopeTxV0) {
    return envelope.v0.tx as unknown as TxLike;
  }
  return null;
}

interface ResourcesLike {
  instructions: number | bigint;
  diskReadBytes: number | bigint;
  writeBytes: number | bigint;
}

/**
 * The `SorobanResources` from a transaction's `TransactionExt`, or `null` when
 * the transaction is not a Soroban call (a classic payment has no Soroban
 * ext at all — its `ext` is the v0/void arm with no `sorobanData` field).
 */
function extractResources(ext: unknown): ResourcesLike | null {
  if (ext === null || ext === undefined) return null;
  const candidate = ext as { sorobanData?: unknown };
  const data = candidate.sorobanData;
  if (data === null || data === undefined) return null;
  const dataLike = data as { resources?: unknown };
  const resources = dataLike.resources;
  if (resources === null || resources === undefined) return null;
  return resources as ResourcesLike;
}

function toBigInt(value: number | bigint): bigint {
  return typeof value === 'bigint' ? value : BigInt(value);
}

function toNumber(value: number | bigint): number {
  return typeof value === 'bigint' ? Number(value) : value;
}
