/**
 * Parsers for tesser's public API answers (docs/openapi.yaml in github.com/tesser-sh/tesser), each
 * checked against live answers on 2026-12-04. Every parser takes parsed JSON and returns only the
 * fields the adapter uses.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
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
  /** The membership that owns the box. A token runs commands only in boxes its membership may use. */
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
  const created = Date.parse(String(field(raw, "createdAt")));
  const owner = field(field(raw, "owner"), "membershipId");

  return {
    id,
    boxClass,
    power,
    createdAt: Number.isFinite(created) ? created : 0,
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

/** `POST /v1/{orgId}/box/{boxId}/exec`: one command's answer, its output already decoded as UTF-8. */
export interface ExecAnswer {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  timedOut: boolean;
}

export function parseExec(raw: JsonValue | undefined): ExecAnswer {
  const exitCode = field(raw, "exitCode");
  const signal = field(raw, "signal");
  const stdout = field(raw, "stdout");
  const stderr = field(raw, "stderr");

  if (
    !(exitCode === null || (isNumber(exitCode) && Number.isInteger(exitCode))) ||
    !(signal === null || isString(signal)) ||
    !isString(stdout) ||
    !isString(stderr)
  )
    throw fail("unexpected exec answer from the API");

  return {
    exitCode,
    signal,
    stdout,
    stderr,
    stdoutTruncated: field(raw, "stdoutTruncated") === true,
    stderrTruncated: field(raw, "stderrTruncated") === true,
    timedOut: field(raw, "timedOut") === true,
  };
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

/**
 * The bytes a marker's MAC covers. Code in a box can rewrite its marker (it runs as `ubuntu` with
 * passwordless sudo), so a marker counts only when its MAC, made with a secret the guest never sees,
 * matches: a guest can't claim another box's id, key or labels, or turn a box into a snapshot.
 */
const signed = (marker: Marker) =>
  JSON.stringify([
    marker.id,
    marker.kind,
    marker.key ?? null,
    Object.entries(marker.labels).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  ]);

/** The marker MAC key for `secret`, bound to the API host and org so a marker can't move between orgs. */
export const markerKeyOf = (secret: string, host: string, org: string): Buffer =>
  createHmac("sha256", secret).update(`sandbox-sdk tesser marker\n${host}\n${org}`).digest();

/** The marker file's text: the marker and its MAC under `secret`. */
export function sealMarker(marker: Marker, secret: Uint8Array): string {
  return JSON.stringify({ ...marker, mac: macOf(marker, secret) });
}

const macOf = (marker: Marker, secret: Uint8Array) =>
  createHmac("sha256", secret).update(signed(marker)).digest("base64url");

/** The marker in a marker file's text, or undefined when it is malformed or its MAC does not match. */
export function parseMarker(text: string, secret: Uint8Array): Marker | undefined {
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
  const mac = field(raw, "mac");

  if (!isString(id) || (kind !== "sandbox" && kind !== "snapshot") || !isString(mac))
    return undefined;
  const labels: Record<string, string> = {};

  if (isJsonObject(rawLabels))
    for (const [k, v] of Object.entries(rawLabels)) {
      if (!isString(v)) return undefined;
      labels[k] = v;
    }
  else if (rawLabels !== undefined) return undefined;
  const marker: Marker = { id, kind, labels };

  if (isString(key)) marker.key = key;
  else if (key !== undefined) return undefined;
  const want = Buffer.from(macOf(marker, secret));
  const got = Buffer.from(mac);

  return got.length === want.length && timingSafeEqual(got, want) ? marker : undefined;
}
