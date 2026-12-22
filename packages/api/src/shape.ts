import { decodeScValTyped } from '@soroban-lens/store';
import type { LensEvent, SpecCache, TypedScVal } from '@soroban-lens/store';
import { ApiError } from './errors.js';
import { boolParam, selectFields } from './params.js';

/** How much of an event to return: the decoded fields (#462) and the typed ScVal trees (#463). */
export interface EventShape {
  /** `?decode=false` leaves out everything decoded, keeping only the raw XDR. Default true. */
  decode: boolean;
  /** `?types=1` adds `topicsScVal` and `valueScVal`: every value with its ScVal type. Default false. */
  types: boolean;
}

export const DEFAULT_EVENT_SHAPE: EventShape = { decode: true, types: false };

/** Properties that are derived from decoding the XDR, and so are left out by `decode=false`. */
const DECODED_FIELDS = ['topics', 'value', 'typed', 'decodeError'] as const;

export function parseEventShape(query: URLSearchParams): EventShape {
  const decode = boolParam(query, 'decode') ?? true;
  const types = boolParam(query, 'types') ?? false;
  if (!decode && types) {
    throw ApiError.badRequest('"types" needs decoded values; it cannot be combined with decode=false.', 'types');
  }
  return { decode, types };
}

function typedOrUndecodable(base64: string): TypedScVal {
  try {
    return decodeScValTyped(base64);
  } catch {
    return { type: 'undecodable', value: base64 };
  }
}

/**
 * Apply `?decode=` and `?types=`, then `?fields=`, to events.
 *
 * With `decode=false` the spec annotation is skipped altogether, so a client that
 * decodes the XDR itself does not pay for it. The typed trees are built from the
 * stored XDR, not from the already-flattened JSON, which is where the types were lost.
 */
export async function shapeEvents(
  events: LensEvent[],
  specs: SpecCache,
  shape: EventShape,
  fields: Set<string> | undefined,
): Promise<object[]> {
  if (!shape.decode) {
    const raw = events.map((event) => {
      const copy: Record<string, unknown> = { ...event };
      for (const key of DECODED_FIELDS) delete copy[key];
      return copy;
    });
    return selectFields(raw, fields);
  }
  const annotated = await specs.annotate(events);
  const shaped = shape.types
    ? annotated.map((event) => ({
        ...event,
        topicsScVal: event.topicsXdr.map(typedOrUndecodable),
        valueScVal: typedOrUndecodable(event.valueXdr),
      }))
    : annotated;
  return selectFields(shaped, fields);
}
