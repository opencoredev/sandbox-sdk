"use client";

import Link from "next/link";
import { useCallback, useMemo, useState } from "react";

import {
  DEFAULT_SELECTION,
  OPTION_PROVIDERS,
  PACKAGE_MANAGERS,
  buildInstallCommands,
  buildOptionsSnippet,
  evaluateProvider,
  type BuilderSelection,
  type FileMode,
  type NetworkMode,
  type OptionProviderId,
  type PackageManager,
  type SizeMode,
  type SupportLevel,
} from "@/lib/sandbox-options-builder";

import { CopyCommand } from "../../(home)/parts";
import styles from "./options-builder.module.css";

const NETWORK_OPTIONS: readonly { readonly id: NetworkMode; readonly label: string }[] = [
  { id: "none", label: 'No network ("none")' },
  { id: "allow", label: "Allowlist hosts" },
  { id: "all", label: 'Open ("all")' },
];

const SIZE_OPTIONS: readonly { readonly id: SizeMode; readonly label: string }[] = [
  { id: "default", label: "Provider default" },
  { id: "preset", label: 'Preset ("small")' },
  { id: "exact", label: "Exact CPU + RAM" },
  { id: "exact-disk", label: "Exact CPU + RAM + disk" },
];

const FILE_OPTIONS: readonly { readonly id: FileMode; readonly label: string }[] = [
  { id: "workspace", label: "Write example script in /workspace" },
  { id: "workspace-secrets", label: "Add demo secret redaction (secrets)" },
];

function statusBadgeClass(level: SupportLevel): string {
  switch (level) {
    case "yes":
      return `${styles.statusPill} ${styles.statusYes}`;
    case "partial":
      return `${styles.statusPill} ${styles.statusPartial}`;
    case "unsupported":
      return `${styles.statusPill} ${styles.statusUnsupported}`;
    default: {
      const exhaustive: never = level;

      return exhaustive;
    }
  }
}

function statusBadgeText(level: SupportLevel, isolationKind: string, hasChecks: boolean): string {
  if (isolationKind === "in-process") {
    return level === "unsupported" ? "Throws unsupported" : "Test fake only";
  }

  if (!hasChecks) {
    return "Defaults only";
  }

  switch (level) {
    case "yes":
      return "Enforced";
    case "partial":
      return "Partial";
    case "unsupported":
      return "Throws unsupported";
    default: {
      const exhaustive: never = level;

      return exhaustive;
    }
  }
}

export function OptionsBuilder() {
  const [providerId, setProviderId] = useState<OptionProviderId>("e2b");
  const [selection, setSelection] = useState<BuilderSelection>(DEFAULT_SELECTION);
  const [manager, setManager] = useState<PackageManager>("npm");
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");

  const provider = OPTION_PROVIDERS.find((item) => item.id === providerId) ?? OPTION_PROVIDERS[0];

  const evaluations = useMemo(
    () => OPTION_PROVIDERS.map((item) => evaluateProvider(item, selection)),
    [selection],
  );

  const activeEval = evaluations.find((item) => item.provider.id === provider.id) ?? evaluations[0];

  const isCloudIsolation = (kind: string): boolean =>
    kind === "cloud-vm" ||
    kind === "cloud-sandbox" ||
    kind === "cloud-gvisor" ||
    kind === "cloud-container";

  const fullCloudMatches = useMemo(
    () =>
      evaluations.filter(
        (item) => item.overall === "yes" && isCloudIsolation(item.provider.isolationKind),
      ),
    [evaluations],
  );

  const partialCloudMatches = useMemo(
    () =>
      evaluations.filter(
        (item) => item.overall === "partial" && isCloudIsolation(item.provider.isolationKind),
      ),
    [evaluations],
  );

  const installCommand = buildInstallCommands(provider)[manager];
  const code = useMemo(() => buildOptionsSnippet(provider, selection), [provider, selection]);

  const copyCode = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }

    window.setTimeout(() => setCopyState("idle"), 2000);
  }, [code]);

  return (
    <div className={styles.builder}>
      <div className={styles.controls}>
        <div className={styles.group}>
          <span className={styles.groupLabel} id="builder-provider-label">
            1. Sandbox provider
          </span>
          <div className={styles.pills} role="group" aria-labelledby="builder-provider-label">
            {OPTION_PROVIDERS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={styles.pill}
                aria-pressed={item.id === providerId}
                onClick={() => setProviderId(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <div className={styles.group}>
          <span className={styles.groupLabel} id="builder-network-label">
            2. Outbound network policy
          </span>
          <div className={styles.pills} role="group" aria-labelledby="builder-network-label">
            {NETWORK_OPTIONS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={styles.pill}
                aria-pressed={selection.network === item.id}
                onClick={() => setSelection((prev) => ({ ...prev, network: item.id }))}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <div className={styles.group}>
          <span className={styles.groupLabel} id="builder-timeouts-label">
            3. Execution and lifetime timeouts
          </span>
          <div className={styles.checkGrid} role="group" aria-labelledby="builder-timeouts-label">
            <label
              className={`${styles.checkCard} ${selection.hardTimeout ? styles.checkCardActive : ""}`}
            >
              <input
                type="checkbox"
                checked={selection.hardTimeout}
                onChange={(event) =>
                  setSelection((prev) => ({ ...prev, hardTimeout: event.target.checked }))
                }
              />
              <span>
                <span className={styles.checkTitle}>timeoutMs: 5 * 60_000</span>
                <span className={styles.checkHint}>Hard sandbox lifetime cap</span>
              </span>
            </label>

            <label
              className={`${styles.checkCard} ${selection.idleTimeout ? styles.checkCardActive : ""}`}
            >
              <input
                type="checkbox"
                checked={selection.idleTimeout}
                onChange={(event) =>
                  setSelection((prev) => ({ ...prev, idleTimeout: event.target.checked }))
                }
              />
              <span>
                <span className={styles.checkTitle}>idleTimeoutMs: 2 * 60_000</span>
                <span className={styles.checkHint}>Stop or destroy when idle</span>
              </span>
            </label>

            <label
              className={`${styles.checkCard} ${selection.commandTimeout ? styles.checkCardActive : ""}`}
            >
              <input
                type="checkbox"
                checked={selection.commandTimeout}
                onChange={(event) =>
                  setSelection((prev) => ({ ...prev, commandTimeout: event.target.checked }))
                }
              />
              <span>
                <span className={styles.checkTitle}>run timeoutMs: 30_000</span>
                <span className={styles.checkHint}>Abort infinite loops per command</span>
              </span>
            </label>
          </div>
        </div>

        <div className={styles.group}>
          <span className={styles.groupLabel} id="builder-size-label">
            4. CPU, memory, and disk limits
          </span>
          <div className={styles.pills} role="group" aria-labelledby="builder-size-label">
            {SIZE_OPTIONS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={styles.pill}
                aria-pressed={selection.size === item.id}
                onClick={() => setSelection((prev) => ({ ...prev, size: item.id }))}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <div className={styles.group}>
          <span className={styles.groupLabel} id="builder-files-label">
            5. Workspace example and secret redaction
          </span>
          <div className={styles.pills} role="group" aria-labelledby="builder-files-label">
            {FILE_OPTIONS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={styles.pill}
                aria-pressed={selection.fileMode === item.id}
                onClick={() => setSelection((prev) => ({ ...prev, fileMode: item.id }))}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {provider.isolationWarning && (
        <div className={`${styles.banner} ${styles.bannerWarn}`} role="status">
          <span className={styles.bannerTitle}>Isolation boundary warning: {provider.label}</span>
          <p>{provider.isolationWarning}</p>
        </div>
      )}

      {activeEval.overall === "unsupported" ? (
        <div className={`${styles.banner} ${styles.bannerError}`} role="status">
          <span className={styles.bannerTitle}>
            {provider.label} throws SandboxError(&quot;unsupported&quot;) for your ticked options
          </span>
          <ul>
            {activeEval.unsupportedOptions.map((item) => (
              <li key={item.option}>
                <code>{item.option}</code>: {item.detail}
              </li>
            ))}
          </ul>
          {fullCloudMatches.length > 0 && (
            <div className={styles.switchRow}>
              <span>Cloud providers enforcing every checked createSandbox option:</span>
              {fullCloudMatches.map((item) => (
                <button
                  key={item.provider.id}
                  type="button"
                  className={styles.switchButton}
                  onClick={() => setProviderId(item.provider.id)}
                >
                  {item.provider.label}
                </button>
              ))}
            </div>
          )}
          {partialCloudMatches.length > 0 && (
            <div className={styles.switchRow}>
              <span>Cloud providers with partial support (check caveats):</span>
              {partialCloudMatches.map((item) => (
                <button
                  key={item.provider.id}
                  type="button"
                  className={styles.switchButton}
                  onClick={() => setProviderId(item.provider.id)}
                >
                  {item.provider.label} (partial)
                </button>
              ))}
            </div>
          )}
        </div>
      ) : provider.isolationKind === "in-process" ? (
        <div className={`${styles.banner} ${styles.bannerWarn}`} role="status">
          <span className={styles.bannerTitle}>
            In-process test fake only: checked createSandbox options are accepted by{" "}
            {provider.label}
          </span>
          <p>
            {activeEval.checks.length > 0
              ? activeEval.checks.map((item) => `${item.option}: ${item.detail}`).join(" ")
              : "No createSandbox limits checked. Use memory() only for offline unit tests."}
          </p>
        </div>
      ) : activeEval.overall === "partial" ? (
        <div className={`${styles.banner} ${styles.bannerWarn}`} role="status">
          <span className={styles.bannerTitle}>
            Checked createSandbox options supported on {provider.label} with caveats
          </span>
          <ul>
            {activeEval.caveats.map((item) => (
              <li key={item.option}>
                <code>{item.option}</code>: {item.detail}
              </li>
            ))}
          </ul>
        </div>
      ) : activeEval.checks.length === 0 ? (
        <div className={`${styles.banner} ${styles.bannerWarn}`} role="status">
          <span className={styles.bannerTitle}>
            No createSandbox network, size, or lifetime limits checked on {provider.label}
          </span>
          <p>
            Isolation boundary: {provider.isolationLabel}. Provider defaults apply (outbound network
            is open unless you pick network: &quot;none&quot; or an allow list).
          </p>
        </div>
      ) : (
        <div className={`${styles.banner} ${styles.bannerOk}`} role="status">
          <span className={styles.bannerTitle}>
            Every checked createSandbox option is enforced on {provider.label}
          </span>
          <p>
            Isolation boundary: {provider.isolationLabel}.{" "}
            {activeEval.checks.map((item) => `${item.option}: ${item.detail}`).join(" ")}
          </p>
        </div>
      )}

      <div className={styles.installRow}>
        <div className={styles.installHeader}>
          <span className={styles.groupLabel}>Install ({provider.peerNote})</span>
          <div className={styles.pmGroup} role="group" aria-label="Package manager">
            {PACKAGE_MANAGERS.map((pm) => (
              <button
                key={pm}
                type="button"
                className={styles.pmButton}
                aria-pressed={pm === manager}
                onClick={() => setManager(pm)}
              >
                {pm}
              </button>
            ))}
          </div>
        </div>
        <div className={styles.installCommandWrap}>
          <CopyCommand command={installCommand} />
        </div>
      </div>

      <div className={styles.codeShell}>
        <div className={styles.codeBar}>
          <span className={styles.codeTitle}>
            <span>run-untrusted.mts</span>
            <span className={styles.codeBadge}>
              {provider.label} ·{" "}
              {statusBadgeText(
                activeEval.overall,
                provider.isolationKind,
                activeEval.checks.length > 0,
              )}
            </span>
          </span>
          <button
            type="button"
            className={styles.copyButton}
            onClick={copyCode}
            aria-label={`Copy ${provider.label} createSandbox snippet`}
          >
            <span aria-live="polite">
              {copyState === "copied"
                ? "copied"
                : copyState === "failed"
                  ? "select to copy"
                  : "copy file"}
            </span>
          </button>
        </div>
        <pre className={styles.codePre}>
          <code>{code}</code>
        </pre>
        <div className={styles.codeFooter}>
          <span>
            Run: <code>npx tsx run-untrusted.mts</code> or <code>bun run run-untrusted.mts</code>{" "}
            (Node 24 runs <code>.mts</code> natively; Node 22 needs <code>tsx</code> or Bun for{" "}
            <code>await using</code>)
          </span>
          <span>Import: {provider.importPath}</span>
        </div>
      </div>

      <div className={styles.metaGrid}>
        <div className={styles.metaCard}>
          <span className={styles.groupLabel}>Environment and auth</span>
          <p>
            <strong>Credentials:</strong> {provider.envVars}
          </p>
          <p>
            Keep credentials on your server only. Read{" "}
            <Link href={provider.docsHref}>{provider.docsLabel}</Link> or{" "}
            <Link href="/docs/reference/security">the security model reference</Link>.
          </p>
        </div>

        <div className={styles.metaCard}>
          <span className={styles.groupLabel}>Filesystem boundary and secret redaction</span>
          <p>
            {selection.fileMode === "workspace-secrets"
              ? "Values passed in secrets become sandbox env vars. Code inside the sandbox can still read its own environment and send values to any host the network policy allows, and raw box.files.read is not redacted. The SDK redacts verbatim and common encoded forms from command results, logs, agent tool outputs, and errors."
              : "The provider supplies the filesystem isolation boundary; /workspace is the default working directory inside the sandbox. For unkeyed sandboxes, await using calls destroy() on block exit even when a command throws."}
          </p>
        </div>
      </div>

      <div className={styles.matrixWrap}>
        <table className={styles.matrixTable}>
          <caption>
            Live compatibility for your current ticks across 10 npm 1.5.0 providers. Click any
            provider above to inspect its exact createSandbox options.
          </caption>
          <thead>
            <tr>
              <th>Provider</th>
              <th>Checked options</th>
              <th>Isolation</th>
              <th>Network none / allow</th>
              <th>Size</th>
              <th>Timeouts</th>
            </tr>
          </thead>
          <tbody>
            {evaluations.map((item) => (
              <tr key={item.provider.id} data-selected={item.provider.id === providerId}>
                <td>
                  <Link href={item.provider.docsHref}>{item.provider.label}</Link>
                </td>
                <td>
                  <span
                    className={statusBadgeClass(
                      item.provider.isolationKind === "in-process" && item.overall !== "unsupported"
                        ? "partial"
                        : item.overall,
                    )}
                  >
                    {statusBadgeText(
                      item.overall,
                      item.provider.isolationKind,
                      item.checks.length > 0,
                    )}
                  </span>
                </td>
                <td>{item.provider.isolationLabel}</td>
                <td>
                  {item.provider.networkNone.label} / {item.provider.networkAllow.label}
                </td>
                <td>
                  {item.provider.sizePreset.label} (exact:{" "}
                  {item.provider.sizeExactWithDisk.label === "Yes"
                    ? "CPU/RAM/disk"
                    : item.provider.sizeExactNoDisk.label}
                  )
                </td>
                <td>
                  hard: {item.provider.timeoutMs.label}, idle: {item.provider.idleTimeoutMs.label}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
