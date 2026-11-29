import type { Labels } from "../provider.js";
import { isObject, isString } from "./narrow.js";

/** A value JSON can carry: the raw tool arguments an AI framework passes on from the model,
 * before the tool's schema parses them, or the output of `JSON.parse`. An `undefined` member
 * is an absent key.
 */
export type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;

/** A JSON object. Read a member, then check its type. */
export type JsonObject = { [key: string]: JsonValue | undefined };

/** Whether a JSON value is an object rather than an array or a primitive. */
export function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return isObject(value) && !Array.isArray(value);
}

/** A member of a JSON object, or undefined. */
export const field = (raw: JsonValue | undefined, key: string): JsonValue | undefined =>
  isJsonObject(raw) ? raw[key] : undefined;

/** The string members of a JSON object, such as stored labels. Other members are skipped. */
export function labelsOf(raw: JsonValue | undefined): Labels {
  const labels: Labels = {};

  if (isJsonObject(raw))
    for (const [key, value] of Object.entries(raw)) if (isString(value)) labels[key] = value;

  return labels;
}
