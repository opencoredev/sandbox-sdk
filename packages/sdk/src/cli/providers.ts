import { createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Provider } from "../provider.js";
import { isString } from "../shared/narrow.js";

interface ModalProfileEntry {
  active?: boolean;
  token_id?: string;
  token_secret?: string;
  oauth_refresh_token?: string;
  oauth_client_id?: string;
  oauth_client_secret?: string;
  oauth_jwt_key?: string;
}

type TomlTable = Map<string, TomlValue>;

type TomlValue = string | boolean | number | TomlValue[] | TomlTable;

const TOML_BARE_CHAR = /[A-Za-z0-9_-]/;

const TOML_INT_RE =
  /^(?:[+-]?(?:0|[1-9](?:_?\d)*)|0x[0-9a-fA-F](?:_?[0-9a-fA-F])*|0o[0-7](?:_?[0-7])*|0b[01](?:_?[01])*)$/;

const TOML_FLOAT_RE =
  /^[+-]?(?:inf|nan|(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*(?:[eE][+-]?\d(?:_?\d)*)?|[eE][+-]?\d(?:_?\d)*))$/;

const TOML_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const TOML_TIME_RE = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/;

const TOML_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:[Zz]|([+-])(\d{2}):(\d{2}))?$/;

function isValidTomlDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDays = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;

  return day <= maxDays;
}

function isValidTomlTime(hour: number, minute: number, second: number): boolean {
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && second >= 0 && second <= 59;
}

function isValidTomlDateTime(raw: string): boolean {
  const dateMatch = TOML_DATE_RE.exec(raw);

  if (dateMatch) {
    return isValidTomlDate(Number(dateMatch[1]), Number(dateMatch[2]), Number(dateMatch[3]));
  }

  const timeMatch = TOML_TIME_RE.exec(raw);

  if (timeMatch) {
    return isValidTomlTime(
      Number(timeMatch[1]),
      Number(timeMatch[2]),
      timeMatch[3] === undefined ? 0 : Number(timeMatch[3]),
    );
  }

  const dtMatch = TOML_DATETIME_RE.exec(raw);

  if (!dtMatch) return false;

  if (!isValidTomlDate(Number(dtMatch[1]), Number(dtMatch[2]), Number(dtMatch[3]))) return false;

  if (
    !isValidTomlTime(
      Number(dtMatch[4]),
      Number(dtMatch[5]),
      dtMatch[6] === undefined ? 0 : Number(dtMatch[6]),
    )
  )
    return false;

  if (dtMatch[7]) {
    const offH = Number(dtMatch[8]);
    const offM = Number(dtMatch[9]);

    if (offH > 23 || offM > 59) return false;
  }

  return true;
}

function isForbiddenControlChar(ch: string): boolean {
  const code = ch.charCodeAt(0);

  return code <= 0x08 || (code >= 0x0a && code <= 0x1f) || code === 0x7f;
}

class TomlParseError extends Error {}

class MinimalTomlParser {
  private pos = 0;
  private readonly explicitTables = new Set<TomlTable>();
  private readonly headerTables = new Set<TomlTable>();
  private readonly sealedTables = new Set<TomlTable>();
  private readonly dottedTables = new Set<TomlTable>();
  private readonly staticArrays = new Set<TomlValue[]>();

  constructor(private readonly input: string) {
    if (this.input.charCodeAt(0) === 0xfeff) this.pos = 1;
  }

  private eof(): boolean {
    return this.pos >= this.input.length;
  }

  private peek(): string {
    return this.input[this.pos] ?? "";
  }

  private skipInlineWs(): void {
    while (!this.eof() && (this.peek() === " " || this.peek() === "\t")) this.pos++;
  }

  private skipComment(): void {
    // Advance past '#' and validate all comment characters per TOML 1.1:
    // tab (0x09) and non-control chars (>= 0x20, != 0x7f) are allowed; bare '\r' and other
    // control characters are rejected. Stops before '\n' or '\r\n'.
    this.pos++;

    while (!this.eof()) {
      const ch = this.peek();

      if (ch === "\n") return;

      if (ch === "\r") {
        if (this.input[this.pos + 1] === "\n") return;
        throw new TomlParseError("Bare carriage return in comment");
      }

      const code = ch.charCodeAt(0);

      if ((code < 0x20 && code !== 0x09) || code === 0x7f)
        throw new TomlParseError("Invalid control character in comment");

      this.pos++;
    }
  }

  private skipWsAndComments(): void {
    while (!this.eof()) {
      const ch = this.peek();

      if (ch === " " || ch === "\t" || ch === "\n") {
        this.pos++;
      } else if (ch === "\r") {
        if (this.input[this.pos + 1] !== "\n") throw new TomlParseError("Bare carriage return");
        this.pos += 2;
      } else if (ch === "#") {
        this.skipComment();
      } else {
        break;
      }
    }
  }

  private expectLineEnd(): void {
    this.skipInlineWs();

    if (this.eof()) return;

    if (this.peek() === "#") this.skipComment();

    if (this.eof()) return;

    if (this.peek() === "\r") this.pos++;

    if (this.peek() !== "\n") throw new TomlParseError("Expected end of line");
    this.pos++;
  }

  private parseEscape(): string {
    if (this.eof()) throw new TomlParseError("Unterminated escape");
    const ch = this.input[this.pos++];

    if (ch === "b") return "\b";

    if (ch === "t") return "\t";

    if (ch === "n") return "\n";

    if (ch === "f") return "\f";

    if (ch === "r") return "\r";

    if (ch === "e") return "\x1b";

    if (ch === '"' || ch === "\\") return ch;

    if (ch === "x" || ch === "u" || ch === "U") {
      const len = ch === "x" ? 2 : ch === "u" ? 4 : 8;
      const hex = this.input.slice(this.pos, this.pos + len);

      if (hex.length !== len || !/^[0-9a-fA-F]+$/.test(hex))
        throw new TomlParseError("Invalid unicode escape");
      this.pos += len;
      const code = Number.parseInt(hex, 16);

      if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff))
        throw new TomlParseError("Invalid unicode scalar");

      return String.fromCodePoint(code);
    }

    throw new TomlParseError("Invalid escape");
  }

  private parseBasicString(multiline: boolean): string {
    if (multiline) {
      this.pos += 3;

      if (this.peek() === "\r" && this.input[this.pos + 1] === "\n") this.pos += 2;
      else if (this.peek() === "\n") this.pos += 1;

      let out = "";

      while (!this.eof()) {
        if (this.input.startsWith('"""', this.pos)) {
          this.pos += 3;

          // Up to two extra quotes immediately before the closing triple-quote are part of the string.
          while (this.peek() === '"' && out.length >= 0) {
            if (this.input.startsWith('"""', this.pos)) throw new TomlParseError("Too many quotes");
            out += '"';
            this.pos++;
          }

          return out;
        }

        const ch = this.input[this.pos++] ?? "";

        if (ch === "\\") {
          const saved = this.pos;

          while (this.peek() === " " || this.peek() === "\t") this.pos++;

          if (this.peek() === "\r" || this.peek() === "\n") {
            while (!this.eof()) {
              const ws = this.peek();

              if (ws === " " || ws === "\t" || ws === "\n") {
                this.pos++;
              } else if (ws === "\r") {
                if (this.input[this.pos + 1] !== "\n")
                  throw new TomlParseError("Bare carriage return in multiline basic string");
                this.pos += 2;
              } else {
                break;
              }
            }

            continue;
          }

          this.pos = saved;
          out += this.parseEscape();
        } else if (ch === "\r") {
          if (this.peek() !== "\n")
            throw new TomlParseError("Bare carriage return in multiline basic string");
          this.pos++;
          out += "\r\n";
        } else {
          if (ch !== "\n" && isForbiddenControlChar(ch))
            throw new TomlParseError("Control char in string");
          out += ch;
        }
      }

      throw new TomlParseError("Unterminated multiline basic string");
    }

    this.pos++;
    let out = "";

    while (!this.eof()) {
      const ch = this.input[this.pos++] ?? "";

      if (ch === '"') return out;

      if (ch === "\n" || ch === "\r" || isForbiddenControlChar(ch))
        throw new TomlParseError("Invalid char in basic string");

      if (ch === "\\") out += this.parseEscape();
      else out += ch;
    }

    throw new TomlParseError("Unterminated basic string");
  }

  private parseLiteralString(multiline: boolean): string {
    if (multiline) {
      this.pos += 3;

      if (this.peek() === "\r" && this.input[this.pos + 1] === "\n") this.pos += 2;
      else if (this.peek() === "\n") this.pos += 1;

      let out = "";

      while (!this.eof()) {
        if (this.input.startsWith("'''", this.pos)) {
          this.pos += 3;

          while (this.peek() === "'") {
            if (this.input.startsWith("'''", this.pos)) throw new TomlParseError("Too many quotes");
            out += "'";
            this.pos++;
          }

          return out;
        }

        const ch = this.input[this.pos++] ?? "";

        if (ch === "\r") {
          if (this.peek() !== "\n")
            throw new TomlParseError("Bare carriage return in multiline literal string");
          this.pos++;
          out += "\r\n";
          continue;
        }

        if (ch !== "\n" && isForbiddenControlChar(ch))
          throw new TomlParseError("Control char in literal string");
        out += ch;
      }

      throw new TomlParseError("Unterminated multiline literal string");
    }

    this.pos++;
    let out = "";

    while (!this.eof()) {
      const ch = this.input[this.pos++] ?? "";

      if (ch === "'") return out;

      if (ch === "\n" || ch === "\r" || isForbiddenControlChar(ch))
        throw new TomlParseError("Invalid char in literal string");
      out += ch;
    }

    throw new TomlParseError("Unterminated literal string");
  }

  private parseSingleKey(): string {
    this.skipInlineWs();
    const ch = this.peek();

    if (ch === '"') return this.parseBasicString(false);

    if (ch === "'") return this.parseLiteralString(false);

    const start = this.pos;

    while (!this.eof() && TOML_BARE_CHAR.test(this.peek())) this.pos++;

    if (this.pos === start) throw new TomlParseError("Expected key");

    return this.input.slice(start, this.pos);
  }

  private parseKeyPath(): string[] {
    const parts = [this.parseSingleKey()];

    while (true) {
      this.skipInlineWs();

      if (this.peek() !== ".") break;
      this.pos++;
      parts.push(this.parseSingleKey());
    }

    return parts;
  }

  private parseValue(): TomlValue {
    this.skipInlineWs();

    if (this.input.startsWith('"""', this.pos)) return this.parseBasicString(true);

    if (this.input.startsWith("'''", this.pos)) return this.parseLiteralString(true);

    const ch = this.peek();

    if (ch === '"') return this.parseBasicString(false);

    if (ch === "'") return this.parseLiteralString(false);

    if (ch === "[") return this.parseArray();

    if (ch === "{") return this.parseInlineTable();

    const start = this.pos;

    while (!this.eof()) {
      const c = this.peek();

      if (c === "\n" || c === "\r" || c === "#" || c === "," || c === "]" || c === "}") break;
      this.pos++;
    }

    const raw = this.input.slice(start, this.pos).replace(/^[ \t]+|[ \t]+$/g, "");

    if (raw === "true") return true;

    if (raw === "false") return false;

    if (TOML_INT_RE.test(raw)) {
      const parsed = Number(raw.replaceAll("_", ""));

      if (!Number.isSafeInteger(parsed))
        throw new TomlParseError(`TOML integer out of safe range: ${raw}`);

      return parsed;
    }

    if (TOML_FLOAT_RE.test(raw)) {
      if (raw === "inf" || raw === "+inf") return Infinity;

      if (raw === "-inf") return -Infinity;

      if (raw === "nan" || raw === "+nan" || raw === "-nan") return Number.NaN;

      return Number(raw.replaceAll("_", ""));
    }

    if (isValidTomlDateTime(raw)) return raw;

    throw new TomlParseError(`Invalid TOML value: ${raw}`);
  }

  private parseArray(): TomlValue[] {
    this.pos++;
    const items: TomlValue[] = [];
    this.staticArrays.add(items);

    while (true) {
      this.skipWsAndComments();

      if (this.peek() === "]") {
        this.pos++;

        return items;
      }

      items.push(this.parseValue());
      this.skipWsAndComments();

      if (this.peek() === ",") {
        this.pos++;
        continue;
      }

      if (this.peek() === "]") {
        this.pos++;

        return items;
      }

      throw new TomlParseError("Expected ',' or ']' in array");
    }
  }

  private parseInlineTable(): TomlTable {
    this.pos++;
    const table: TomlTable = new Map();
    this.skipWsAndComments();

    if (this.peek() === "}") {
      this.pos++;
      this.sealedTables.add(table);

      return table;
    }

    while (true) {
      const keyPath = this.parseKeyPath();
      this.skipInlineWs();

      if (this.peek() !== "=") throw new TomlParseError("Expected '=' in inline table");
      this.pos++;
      const value = this.parseValue();
      this.assignKey(table, keyPath, value);
      this.skipWsAndComments();

      if (this.peek() === ",") {
        this.pos++;
        this.skipWsAndComments();

        if (this.peek() === "}") {
          this.pos++;
          this.sealedTables.add(table);

          return table;
        }

        continue;
      }

      if (this.peek() === "}") {
        this.pos++;
        this.sealedTables.add(table);

        return table;
      }

      throw new TomlParseError("Expected ',' or '}' in inline table");
    }
  }

  private assignKey(target: TomlTable, path: readonly string[], value: TomlValue): void {
    let node = target;

    for (let i = 0; i < path.length - 1; i++) {
      if (this.sealedTables.has(node)) throw new TomlParseError("Cannot modify inline table");
      const segment = path[i] ?? "";
      const existing = node.get(segment);

      if (existing === undefined) {
        const next: TomlTable = new Map();
        this.dottedTables.add(next);
        node.set(segment, next);
        node = next;
      } else if (existing instanceof Map) {
        if (
          this.sealedTables.has(existing) ||
          this.explicitTables.has(existing) ||
          this.headerTables.has(existing)
        )
          throw new TomlParseError("Cannot modify sealed or header-defined table via dotted key");
        node = existing;
      } else {
        throw new TomlParseError("Key collision with scalar");
      }
    }

    if (this.sealedTables.has(node)) throw new TomlParseError("Cannot modify inline table");
    const leaf = path[path.length - 1] ?? "";

    if (node.has(leaf)) throw new TomlParseError(`Duplicate key: ${leaf}`);
    node.set(leaf, value);
  }

  parse(): TomlTable {
    const root: TomlTable = new Map();
    let current = root;

    while (true) {
      this.skipWsAndComments();

      if (this.eof()) return root;

      if (this.peek() === "[") {
        const isArrayTable = this.input.startsWith("[[", this.pos);
        this.pos += isArrayTable ? 2 : 1;
        const path = this.parseKeyPath();
        this.skipInlineWs();

        if (isArrayTable) {
          if (!this.input.startsWith("]]", this.pos))
            throw new TomlParseError("Expected ']]' to close array table");
          this.pos += 2;
        } else {
          if (this.peek() !== "]") throw new TomlParseError("Expected ']' to close table");
          this.pos++;
        }

        this.expectLineEnd();

        let node = root;

        for (let i = 0; i < path.length - 1; i++) {
          if (this.sealedTables.has(node)) throw new TomlParseError("Cannot extend inline table");
          const segment = path[i] ?? "";
          let existing = node.get(segment);

          if (existing === undefined) {
            const next: TomlTable = new Map();
            this.headerTables.add(next);
            node.set(segment, next);
            existing = next;
          } else if (Array.isArray(existing)) {
            const last = existing[existing.length - 1];

            if (!(last instanceof Map)) throw new TomlParseError("Invalid array table path");
            existing = last;
          }

          if (!(existing instanceof Map) || this.sealedTables.has(existing))
            throw new TomlParseError("Table path collides with value");
          node = existing;
        }

        if (this.sealedTables.has(node)) throw new TomlParseError("Cannot extend inline table");
        const leaf = path[path.length - 1] ?? "";

        if (isArrayTable) {
          let list = node.get(leaf);

          if (list === undefined) {
            list = [];
            node.set(leaf, list);
          }

          if (!Array.isArray(list) || this.staticArrays.has(list))
            throw new TomlParseError("Array table collides with non-array");
          const next: TomlTable = new Map();
          list.push(next);
          current = next;
        } else {
          const existing = node.get(leaf);

          if (existing === undefined) {
            const next: TomlTable = new Map();
            node.set(leaf, next);
            this.explicitTables.add(next);
            this.headerTables.add(next);
            current = next;
          } else if (
            existing instanceof Map &&
            !this.explicitTables.has(existing) &&
            !this.sealedTables.has(existing) &&
            !this.dottedTables.has(existing)
          ) {
            this.explicitTables.add(existing);
            this.headerTables.add(existing);
            current = existing;
          } else {
            throw new TomlParseError(`Duplicate table: ${leaf}`);
          }
        }

        continue;
      }

      const keyPath = this.parseKeyPath();
      this.skipInlineWs();

      if (this.peek() !== "=") throw new TomlParseError("Expected '='");
      this.pos++;
      const value = this.parseValue();
      this.expectLineEnd();
      this.assignKey(current, keyPath, value);
    }
  }
}

function readModalProfiles(configPath: string): Map<string, ModalProfileEntry> {
  const profiles = new Map<string, ModalProfileEntry>();
  let text: string;

  try {
    text = readFileSync(configPath, "utf8");
  } catch {
    return profiles;
  }

  let parsed: TomlTable;

  try {
    parsed = new MinimalTomlParser(text).parse();
  } catch {
    return profiles;
  }

  for (const [name, section] of parsed) {
    if (!(section instanceof Map)) continue;

    const entry: ModalProfileEntry = {};
    entry.active = Boolean(section.get("active"));

    const credField = (key: string): string | undefined => {
      const value = section.get(key);

      if (!value) return undefined;

      return isString(value) ? value : String(value);
    };

    const rawJwt = section.get("oauth_jwt_key");

    entry.token_id = credField("token_id");
    entry.token_secret = credField("token_secret");
    entry.oauth_refresh_token = credField("oauth_refresh_token");
    entry.oauth_client_id = credField("oauth_client_id");
    entry.oauth_client_secret = credField("oauth_client_secret");
    entry.oauth_jwt_key = isString(rawJwt) ? rawJwt : rawJwt ? "__invalid_non_string__" : undefined;
    profiles.set(name, entry);
  }

  return profiles;
}

/** Match Modal peer's parseOAuthJwtKey(): valid RSA private key >= 2048 bits. */
function isValidModalOAuthJwtKey(privateKeyPem: string): boolean {
  try {
    const key = createPrivateKey(privateKeyPem.replaceAll("\\n", "\n"));

    return (
      key.asymmetricKeyType === "rsa" && (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048
    );
  } catch {
    return false;
  }
}

function isModalConfigured(env: CliEnv): boolean {
  const configPath =
    env.MODAL_CONFIG_PATH && env.MODAL_CONFIG_PATH !== ""
      ? env.MODAL_CONFIG_PATH
      : join(env.HOME && env.HOME !== "" ? env.HOME : homedir(), ".modal.toml");

  const profiles = readModalProfiles(configPath);
  let profileName = env.MODAL_PROFILE;

  if (!profileName) {
    // Match Object.entries(config) in the Modal peer: JS visits canonical array-index keys
    // (0..2^32-2) in ascending numeric order before remaining string keys in insertion order.
    const orderedKeys = Object.keys(Object.fromEntries(profiles));

    for (const name of orderedKeys) {
      if (profiles.get(name)?.active) {
        profileName = name;
        break;
      }
    }
  }

  const profileData = profileName ? (profiles.get(profileName) ?? {}) : {};
  const tokenId = env.MODAL_TOKEN_ID || profileData.token_id;
  const tokenSecret = env.MODAL_TOKEN_SECRET || profileData.token_secret;
  const oauthRefreshToken = env.MODAL_OAUTH_REFRESH_TOKEN || profileData.oauth_refresh_token;
  const oauthClientId = env.MODAL_OAUTH_CLIENT_ID || profileData.oauth_client_id;
  const hasOAuthEnvSecretOrJwt = Boolean(env.MODAL_OAUTH_CLIENT_SECRET || env.MODAL_OAUTH_JWT_KEY);

  const oauthClientSecret = hasOAuthEnvSecretOrJwt
    ? env.MODAL_OAUTH_CLIENT_SECRET
    : profileData.oauth_client_secret;

  const oauthJwtKey = hasOAuthEnvSecretOrJwt ? env.MODAL_OAUTH_JWT_KEY : profileData.oauth_jwt_key;

  const hasToken = Boolean(tokenId || tokenSecret);
  const hasOAuth = Boolean(oauthRefreshToken || oauthClientId || oauthClientSecret || oauthJwtKey);

  // Match ModalClient.validateProfileCredentials(): token and OAuth credentials cannot both be set.
  if (hasToken && hasOAuth) return false;

  if (hasOAuth) {
    if (!oauthRefreshToken || !oauthClientId) return false;

    if (Boolean(oauthClientSecret) === Boolean(oauthJwtKey)) return false;

    if (oauthJwtKey && !isValidModalOAuthJwtKey(oauthJwtKey)) return false;

    return true;
  }

  return Boolean(tokenId && tokenSecret);
}

export type CliEnv = Readonly<Record<string, string | undefined>>;

export interface CliProviderSpec {
  readonly name: string;
  readonly label: string;
  readonly subpath: string;
  /** Optional npm peer dependency required by this adapter, if any. */
  readonly peer?: string;
  /** Alternative credential env var sets (any one satisfied group means configured). Empty = no credentials needed. */
  readonly credentialGroups: readonly (readonly string[])[];
  /** Optional custom readiness check when provider auth has precedence rules across env vars. */
  readonly isConfigured?: (env: CliEnv) => boolean;
  readonly optionalEnv?: readonly string[];
  readonly inProcess?: boolean;
  load(): Promise<Provider>;
}

/** Check whether an optional peer package is resolvable without executing its module code. */
export function isPeerResolvable(packageName: string): boolean {
  try {
    import.meta.resolve(packageName);

    return true;
  } catch {
    try {
      import.meta.resolve(`${packageName}/package.json`);

      return true;
    } catch {
      return false;
    }
  }
}

export function isProviderConfigured(spec: CliProviderSpec, env: CliEnv): boolean {
  if (spec.isConfigured) return spec.isConfigured(env);

  if (spec.credentialGroups.length === 0) return true;

  return spec.credentialGroups.some((group) =>
    group.every((variable) => Boolean(env[variable]?.trim())),
  );
}

export function missingCredentialHint(spec: CliProviderSpec): string {
  if (spec.credentialGroups.length === 0) return "none";

  return spec.credentialGroups.map((group) => group.join(" + ")).join(" or ");
}

export const CLI_PROVIDERS: readonly CliProviderSpec[] = [
  {
    name: "memory",
    label: "Memory (in-process test fake)",
    subpath: "@opencoredev/sandbox-sdk/memory",
    credentialGroups: [],
    inProcess: true,
    load: async () => (await import("../memory.js")).memory(),
  },
  {
    name: "local",
    label: "Local (Docker)",
    subpath: "@opencoredev/sandbox-sdk/local",
    credentialGroups: [],
    optionalEnv: ["DOCKER_HOST"],
    load: async () => (await import("../providers/local/index.js")).local(),
  },
  {
    name: "agentos",
    label: "Local (agentOS)",
    subpath: "@opencoredev/sandbox-sdk/agentos",
    peer: "@rivet-dev/agentos-core",
    credentialGroups: [],
    inProcess: true,
    load: async () => (await import("../providers/agentos/index.js")).agentos(),
  },
  {
    name: "e2b",
    label: "E2B",
    subpath: "@opencoredev/sandbox-sdk/e2b",
    credentialGroups: [["E2B_API_KEY"]],
    optionalEnv: ["E2B_DOMAIN", "E2B_API_URL"],
    load: async () => (await import("../providers/e2b/index.js")).e2b(),
  },
  {
    name: "daytona",
    label: "Daytona",
    subpath: "@opencoredev/sandbox-sdk/daytona",
    credentialGroups: [["DAYTONA_API_KEY"], ["DAYTONA_JWT_TOKEN", "DAYTONA_ORGANIZATION_ID"]],
    optionalEnv: ["DAYTONA_API_URL", "DAYTONA_SERVER_URL", "DAYTONA_TARGET"],
    load: async () => (await import("../providers/daytona/index.js")).daytona(),
  },
  {
    name: "vercel",
    label: "Vercel Sandbox",
    subpath: "@opencoredev/sandbox-sdk/vercel",
    peer: "@vercel/sandbox",
    credentialGroups: [
      ["VERCEL_OIDC_TOKEN"],
      ["VERCEL_TOKEN", "VERCEL_TEAM_ID", "VERCEL_PROJECT_ID"],
    ],
    // Match vercel/provider.ts:resolveConfig() precedence: any non-empty raw VERCEL_TOKEN
    // (even whitespace) selects explicit token mode and requires non-empty VERCEL_TEAM_ID + VERCEL_PROJECT_ID.
    isConfigured: (env) =>
      env.VERCEL_TOKEN
        ? Boolean(env.VERCEL_TEAM_ID && env.VERCEL_PROJECT_ID)
        : Boolean(env.VERCEL_OIDC_TOKEN?.trim()),
    load: async () => (await import("../providers/vercel/index.js")).vercel(),
  },
  {
    name: "modal",
    label: "Modal",
    subpath: "@opencoredev/sandbox-sdk/modal",
    peer: "modal",
    credentialGroups: [
      ["MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET"],
      ["MODAL_OAUTH_REFRESH_TOKEN", "MODAL_OAUTH_CLIENT_ID", "MODAL_OAUTH_CLIENT_SECRET"],
      ["MODAL_OAUTH_REFRESH_TOKEN", "MODAL_OAUTH_CLIENT_ID", "MODAL_OAUTH_JWT_KEY"],
    ],
    // Match modal peer config + validateProfileCredentials(): env vars override the selected or
    // active ~/.modal.toml (or MODAL_CONFIG_PATH) profile, supporting token or OAuth auth.
    isConfigured: isModalConfigured,
    optionalEnv: ["MODAL_SANDBOX_REGION", "MODAL_CONFIG_PATH", "MODAL_PROFILE"],
    load: async () => (await import("../providers/modal/index.js")).modal(),
  },
  {
    name: "baseten",
    label: "Baseten",
    subpath: "@opencoredev/sandbox-sdk/baseten",
    peer: "@basetenlabs/sandbox",
    credentialGroups: [["BASETEN_API_KEY"]],
    load: async () => (await import("../providers/baseten/index.js")).baseten(),
  },
  {
    name: "instabox",
    label: "Instabox",
    subpath: "@opencoredev/sandbox-sdk/instabox",
    credentialGroups: [["INSTABOX_API_KEY"]],
    optionalEnv: ["INSTABOX_API_URL"],
    load: async () => (await import("../providers/instabox/index.js")).instabox(),
  },
  {
    name: "archil",
    label: "Archil",
    subpath: "@opencoredev/sandbox-sdk/archil",
    peer: "disk",
    credentialGroups: [["ARCHIL_API_KEY"]],
    load: async () => (await import("../providers/archil/index.js")).archil(),
  },
  {
    name: "maritime",
    label: "Maritime",
    subpath: "@opencoredev/sandbox-sdk/maritime",
    credentialGroups: [["MARITIME_API_KEY"]],
    optionalEnv: ["MARITIME_API_URL"],
    load: async () => (await import("../providers/maritime/index.js")).maritime(),
  },
  {
    name: "microsandbox",
    label: "Microsandbox",
    subpath: "@opencoredev/sandbox-sdk/microsandbox",
    peer: "microsandbox",
    credentialGroups: [["MSB_API_KEY"]],
    optionalEnv: ["MSB_API_URL"],
    load: async () => (await import("../providers/microsandbox/index.js")).microsandbox(),
  },
  {
    name: "styne",
    label: "Styne",
    subpath: "@opencoredev/sandbox-sdk/styne",
    credentialGroups: [["STYNE_API_KEY"]],
    optionalEnv: ["STYNE_API_URL"],
    load: async () => (await import("../providers/styne/index.js")).styne(),
  },
  {
    name: "buddy",
    label: "Buddy",
    subpath: "@opencoredev/sandbox-sdk/buddy",
    credentialGroups: [["BUDDY_TOKEN", "BUDDY_WORKSPACE"]],
    optionalEnv: ["BUDDY_PROJECT", "BUDDY_REGION"],
    load: async () => (await import("../providers/buddy/index.js")).buddy(),
  },
  {
    name: "agent37",
    label: "Agent 37",
    subpath: "@opencoredev/sandbox-sdk/agent37",
    credentialGroups: [["AGENT37_API_KEY"]],
    optionalEnv: ["AGENT37_API_URL", "AGENT37_EXEC_URL"],
    load: async () => (await import("../providers/agent37/index.js")).agent37(),
  },
  {
    name: "tesser",
    label: "tesser",
    subpath: "@opencoredev/sandbox-sdk/tesser",
    credentialGroups: [["TESSER_TOKEN", "TESSER_ORG"]],
    load: async () => (await import("../providers/tesser/index.js")).tesser(),
  },
  {
    name: "upstash",
    label: "Upstash Box",
    subpath: "@opencoredev/sandbox-sdk/upstash",
    peer: "@upstash/box",
    credentialGroups: [["UPSTASH_BOX_API_KEY"]],
    optionalEnv: ["UPSTASH_BOX_BASE_URL"],
    load: async () => (await import("../providers/upstash/index.js")).upstash(),
  },
  {
    name: "railway",
    label: "Railway",
    subpath: "@opencoredev/sandbox-sdk/railway",
    peer: "railway",
    credentialGroups: [["RAILWAY_API_TOKEN", "RAILWAY_ENVIRONMENT_ID"]],
    load: async () => (await import("../providers/railway/index.js")).railway(),
  },
  {
    name: "boat",
    label: "Boat",
    subpath: "@opencoredev/sandbox-sdk/boat",
    credentialGroups: [["BOAT_API_KEY"]],
    optionalEnv: ["BOAT_API_BASE"],
    load: async () => (await import("../providers/boat/index.js")).boat(),
  },
  {
    name: "sandboxer",
    label: "Sandboxer",
    subpath: "@opencoredev/sandbox-sdk/sandboxer",
    credentialGroups: [["SANDBOXER_API_KEY"]],
    optionalEnv: ["SANDBOXER_REGION"],
    load: async () => (await import("../providers/sandboxer/index.js")).sandboxer(),
  },
  {
    name: "tenki",
    label: "Luxor (Tenki)",
    subpath: "@opencoredev/sandbox-sdk/tenki",
    peer: "@tenkicloud/sandbox",
    credentialGroups: [["TENKI_API_KEY"], ["TENKI_AUTH_TOKEN"]],
    load: async () => (await import("../providers/tenki/index.js")).tenki(),
  },
  {
    name: "superserve",
    label: "Superserve",
    subpath: "@opencoredev/sandbox-sdk/superserve",
    credentialGroups: [["SUPERSERVE_API_KEY"]],
    load: async () => (await import("../providers/superserve/index.js")).superserve(),
  },
  {
    name: "boxd",
    label: "boxd",
    subpath: "@opencoredev/sandbox-sdk/boxd",
    peer: "@boxd-sh/sdk",
    credentialGroups: [["BOXD_API_KEY"]],
    optionalEnv: ["BOXD_BASE_URL"],
    load: async () => (await import("../providers/boxd/index.js")).boxd(),
  },
  {
    name: "freestyle",
    label: "Freestyle",
    subpath: "@opencoredev/sandbox-sdk/freestyle",
    credentialGroups: [["FREESTYLE_API_KEY"]],
    load: async () => (await import("../providers/freestyle/index.js")).freestyle(),
  },
  {
    name: "beam",
    label: "Beam",
    subpath: "@opencoredev/sandbox-sdk/beam",
    peer: "@beamcloud/beam-js",
    credentialGroups: [["BEAM_TOKEN", "BEAM_WORKSPACE_ID"]],
    load: async () => (await import("../providers/beam/index.js")).beam(),
  },
];

export const CLI_PROVIDER_MAP: ReadonlyMap<string, CliProviderSpec> = new Map(
  CLI_PROVIDERS.map((spec) => [spec.name, spec]),
);
