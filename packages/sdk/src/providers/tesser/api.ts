/**
 * Parsers for tesser's public API answers (docs/openapi.yaml in github.com/tesser-sh/tesser), each
 * checked against live answers on 2026-12-04. Every parser takes parsed JSON and returns only the
 * fields the adapter uses.
 */
import type { SandboxInfo } from "../../provider.js";
import { isJsonObject, type JsonValue } from "../../shared/json.js";
import { isNumber, isString } from "../../shared/narrow.js";
import { fail } from "./errors.js";

/** A box's power state. `awake` boxes bill by the second; `asleep` ones keep memory and disk for free. */
export type Power = "launching" | "awake" | "asleep" | "removing" | "gone";

const powers: ReadonlySet<string> = new Set<Power>([
  "launching",
  "awake",
  "asleep",
  "removing",
  "gone",
]);

const isPower = (value: JsonValue | undefined): value is Power =>
  isString(value) && powers.has(value);

/** The fields of `BoxSummary` the adapter reads. */
export interface Box {
  id: string;
  boxClass: string;
  power: Power;
  createdAt: number;
  /** Where to SSH as `ubuntu`. Null until the box is placed. */
  ip: string | null;
  sshPort: number;
  /** `type base64` lines, to pin. Empty until the box has booted once. */
  hostKeys: string[];
  /** The membership that owns the box. Only its owner's SSH keys are installed in it. */
  owner: string | null;
}

const field = (raw: JsonValue | undefined, key: string): JsonValue | undefined =>
  isJsonObject(raw) ? raw[key] : undefined;

export function parseBox(raw: JsonValue | undefined): Box {
  const id = field(raw, "boxId");
  const power = field(raw, "power");
  const boxClass = field(raw, "class");

  if (!isString(id) || !id || !isPower(power) || !isString(boxClass))
    throw fail("unexpected box object from the API");
  const ip = field(raw, "ip");
  const sshPort = field(raw, "sshPort");
  const hostKeys = field(raw, "hostKeys");
  const created = Date.parse(String(field(raw, "createdAt")));
  const owner = field(field(raw, "owner"), "membershipId");

  return {
    id,
    boxClass,
    power,
    createdAt: Number.isFinite(created) ? created : 0,
    ip: isString(ip) && ip ? ip : null,
    sshPort: isNumber(sshPort) && Number.isInteger(sshPort) && sshPort > 0 ? sshPort : 22,
    hostKeys: Array.isArray(hostKeys) ? hostKeys.filter(isString) : [],
    owner: isString(owner) && owner ? owner : null,
  };
}

/** `{ box }`: create, get, sleep, rm and touch answers. */
export const parseBoxAnswer = (raw: JsonValue | undefined) => parseBox(field(raw, "box"));

/** `GET /v1/{orgId}/boxes`. */
export function parseBoxList(raw: JsonValue | undefined): Box[] {
  const boxes = field(raw, "boxes");

  if (!Array.isArray(boxes)) throw fail("unexpected box list from the API");

  return boxes.map(parseBox);
}

/** `GET /v1/{orgId}/account`: the token's membership in the org. */
export function parseMembership(raw: JsonValue | undefined): string {
  const id = field(field(raw, "membership"), "id");

  if (!isString(id) || !id) throw fail("unexpected account answer from the API");

  return id;
}

/** `POST /v1/{orgId}/boxes/{boxId}/fork`: the copies made. */
export function parseFork(raw: JsonValue | undefined): Box[] {
  const boxes = field(raw, "boxes");

  if (!Array.isArray(boxes)) throw fail("unexpected fork answer from the API");

  return boxes.map(parseBox);
}

/** `POST /v1/{orgId}/boxes/{boxId}/share/public`. */
export function parsePublicLink(raw: JsonValue | undefined): { url: string; expiresAt?: number } {
  const url = field(raw, "url");

  if (!isString(url) || !url.startsWith("https://"))
    throw fail("unexpected public link from the API");
  const expiresAt = Date.parse(String(field(raw, "expiresAt")));

  return Number.isFinite(expiresAt) ? { url, expiresAt } : { url };
}

/** The SDK's state for a power state that is not removing or gone. */
export function stateOf(power: Power): SandboxInfo["state"] {
  return power === "asleep" ? "paused" : "running";
}

/** What the adapter keeps in each box it makes, at {@link markerPath}. */
export interface Marker {
  /** The box this marker was written in. A fork copies the disk, so a copy's marker names another box. */
  id: string;
  kind: "sandbox" | "snapshot";
  key?: string;
  labels: Record<string, string>;
}

export const markerPath = "/var/lib/sandbox-sdk/tesser.json";

export function parseMarker(text: string): Marker | undefined {
  let raw: JsonValue;

  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }

  const id = field(raw, "id");
  const kind = field(raw, "kind");
  const key = field(raw, "key");
  const rawLabels = field(raw, "labels");

  if (!isString(id) || (kind !== "sandbox" && kind !== "snapshot")) return undefined;
  const labels: Record<string, string> = {};

  if (isJsonObject(rawLabels))
    for (const [k, v] of Object.entries(rawLabels)) if (isString(v)) labels[k] = v;
  const marker: Marker = { id, kind, labels };

  if (isString(key)) marker.key = key;

  return marker;
}
