import { readFileSync } from 'node:fs';
import { ApiError } from './errors.js';

const CONTRACT_ID = /^C[A-Z2-7]{55}$/;

/**
 * Load `LENS_CONTRACT_LABELS`: a JSON object mapping contract id to a label.
 *
 * No path, or a path that does not exist, means no labels. A file that exists
 * but is malformed, or names an invalid contract id, throws so a typo fails at
 * startup rather than silently dropping a label.
 */
export function loadContractLabels(path: string | undefined): Record<string, string> {
  if (!path) return {};
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Contract labels file ${path} is not valid JSON: ${(err as Error).message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Contract labels file ${path} must be a JSON object of contract id to label.`);
  }
  const labels: Record<string, string> = {};
  for (const [id, label] of Object.entries(parsed)) {
    if (!CONTRACT_ID.test(id)) throw new Error(`Contract labels file ${path}: "${id}" is not a contract id.`);
    if (typeof label !== 'string' || label.trim() === '') {
      throw new Error(`Contract labels file ${path}: the label for ${id} must be a non-empty string.`);
    }
    labels[id] = label;
  }
  return labels;
}

/** Turns what a client wrote in place of a contract id into a contract id. */
export type ContractResolver = (ref: string, parameter?: string) => string;

/**
 * Build the resolver behind "a label is accepted wherever a contract id is" (#461).
 *
 * A well-formed contract id is returned as it is, so an id always wins over a
 * label that happens to look like one. Anything else is looked up among
 * `LENS_CONTRACT_LABELS`: an exact match first, then a case-insensitive one.
 * Two contracts sharing a label is `409 ambiguous_label`, listing the ids so the
 * client can pick. A reference that matches nothing is returned unchanged for the
 * caller's usual "not a contract id" error.
 */
export function createContractResolver(labels: Record<string, string> | undefined): ContractResolver {
  const entries = labels ? Object.entries(labels) : [];
  return (ref, parameter = 'contractId') => {
    if (CONTRACT_ID.test(ref) || entries.length === 0) return ref;
    let matches = entries.filter(([, label]) => label === ref);
    if (matches.length === 0) {
      const lower = ref.toLowerCase();
      matches = entries.filter(([, label]) => label.toLowerCase() === lower);
    }
    if (matches.length > 1) {
      throw ApiError.conflict(
        'ambiguous_label',
        `The label "${ref}" matches ${matches.length} contracts (${matches.map(([id]) => id).join(', ')}). Use a contract id instead.`,
        parameter,
      );
    }
    return matches[0] ? matches[0][0] : ref;
  };
}
