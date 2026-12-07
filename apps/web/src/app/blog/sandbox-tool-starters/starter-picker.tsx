"use client";

import Link from "next/link";
import { useCallback, useState } from "react";

import {
  FRAMEWORKS,
  PACKAGE_MANAGERS,
  PROVIDERS,
  type FrameworkId,
  type PackageManager,
  type ProviderId,
  type StarterEntry,
} from "@/lib/sandbox-tool-starters";

import { CopyCommand } from "../../(home)/parts";
import styles from "./starters.module.css";

type StarterPickerProps = {
  starters: Record<FrameworkId, Record<ProviderId, StarterEntry>>;
};

export function StarterPicker({ starters }: StarterPickerProps) {
  const [frameworkId, setFrameworkId] = useState<FrameworkId>("ai-sdk");
  const [providerId, setProviderId] = useState<ProviderId>("e2b");
  const [manager, setManager] = useState<PackageManager>("npm");
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");

  const framework = FRAMEWORKS.find((item) => item.id === frameworkId) ?? FRAMEWORKS[0];
  const provider = PROVIDERS.find((item) => item.id === providerId) ?? PROVIDERS[0];
  const starter = starters[frameworkId][providerId];
  const installCommand = starter.installByManager[manager];

  const copyCode = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(starter.code);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }

    window.setTimeout(() => setCopyState("idle"), 2000);
  }, [starter.code]);

  return (
    <div className={styles.picker}>
      <div className={styles.controls}>
        <div className={styles.group}>
          <span className={styles.groupLabel} id="framework-group-label">
            1. Agent framework
          </span>
          <div className={styles.pills} role="group" aria-labelledby="framework-group-label">
            {FRAMEWORKS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={styles.pill}
                aria-pressed={item.id === frameworkId}
                onClick={() => setFrameworkId(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <div className={styles.group}>
          <span className={styles.groupLabel} id="provider-group-label">
            2. Sandbox provider
          </span>
          <div className={styles.pills} role="group" aria-labelledby="provider-group-label">
            {PROVIDERS.map((item) => (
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
      </div>

      <div className={styles.installRow}>
        <div className={styles.installHeader}>
          <span className={styles.groupLabel}>Install command ({framework.peerNote})</span>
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
            <span>{starter.filename}</span>
            <span className={styles.codeBadge}>
              {framework.label} + {provider.label}
            </span>
          </span>
          <button
            type="button"
            className={styles.copyButton}
            onClick={copyCode}
            aria-label={`Copy ${starter.filename} starter code`}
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
          <code>{starter.code}</code>
        </pre>
        <div className={styles.codeFooter}>
          <span>
            Run: <code>{starter.runCommand}</code> or <code>bun run {starter.filename}</code> (the{" "}
            <code>.mts</code> extension enables ESM top-level <code>await using</code> without{" "}
            <code>&quot;type&quot;: &quot;module&quot;</code>; Node 24 runs <code>.mts</code>{" "}
            natively, Node 22 needs <code>tsx</code> or Bun)
          </span>
          <span>Import: {framework.subpath}</span>
        </div>
      </div>

      <div className={styles.metaGrid}>
        <div className={styles.metaCard}>
          <span className={styles.groupLabel}>Environment and auth</span>
          <p>
            <strong>Provider:</strong> {provider.envVars}
          </p>
          {provider.id !== "memory" && (
            <p>
              <strong>Model:</strong> {framework.envNote}
            </p>
          )}
          <p>
            Read the <Link href={framework.docsHref}>{framework.docsLabel}</Link> or{" "}
            <Link href={provider.docsHref}>{provider.docsLabel}</Link>.
          </p>
        </div>

        <div className={styles.metaCard}>
          <span className={styles.groupLabel}>Unsupported options on {provider.label}</span>
          <p>{provider.unsupportedNote}</p>
          <p>
            Check every option in the{" "}
            <Link href="/docs/reference/capabilities">full provider capability matrix</Link>.
          </p>
        </div>
      </div>
    </div>
  );
}
