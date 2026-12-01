import { t } from "./i18n";
import { useState } from "react";
import { FileDiff } from "lucide-react";
import { rpc, useRpc, queryClient } from "./rpc";

type Hunk = { id: string; kind: "add" | "delete" | "modify" | "rename"; path: string; from?: string; oldStart: number; oldLines: string[]; newStart: number; newLines: string[] };
type Review = { id: string | null; status: string; paths: string[]; hunks: Hunk[] };

function hunkText(hunk: Hunk): string {
  if (hunk.kind === "rename") return `${hunk.from} → ${hunk.path}`;
  const removed = hunk.oldLines.map((line) => `-${line}`);
  const added = hunk.newLines.map((line) => `+${line}`);
  return [`@@ -${hunk.oldStart + 1} +${hunk.newStart + 1} @@`, ...removed, ...added].join("\n");
}

export function ChangesetPanel({ task, running }: { task: string; running: boolean }) {
  const review = useRpc<Review>("changeset.hunks", { task }, !running);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const data = review.data;
  if (running || !data?.id || !data.hunks.length) return null;
  const decide = async (decision: "accept" | "reject", hunk?: string) => {
    setBusy(hunk ?? "all");
    setError("");
    try {
      await rpc.call("changeset.decide", { task, decision, ...(hunk ? { hunk } : {}) });
      await queryClient.invalidateQueries();
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy("");
    }
  };
  return (
    <section className="plan-review changeset-review" aria-label={t("changeset_review_5b1c2e")}>
      <header>
        <strong>
          <FileDiff size={14} /> {t("review_changes_0f4a1d", [String(data.hunks.length)])}</strong>
      </header>
      <ul>
        {data.hunks.map((hunk) => (
          <li key={hunk.id}>
            <p>
              <code>{hunk.path}</code> <span className="subtle">{hunk.kind}</span>
            </p>
            <pre>{hunkText(hunk)}</pre>
            <div className="plan-actions">
              <button type="button" disabled={!!busy} onClick={() => void decide("accept", hunk.id)} aria-label={t("accept_hunk_in_0_7c3e90", [hunk.path])}>
                {t("accept_8b1f2c")}</button>
              <button type="button" disabled={!!busy} onClick={() => void decide("reject", hunk.id)} aria-label={t("reject_hunk_in_0_4d6a11", [hunk.path])}>
                {t("reject_2e9c5a")}</button>
            </div>
          </li>
        ))}
      </ul>
      <div className="plan-actions">
        <button type="button" disabled={!!busy} onClick={() => void decide("accept")}>{t("accept_all_9a7d33")}</button>
        <button type="button" disabled={!!busy} onClick={() => void decide("reject")}>{t("reject_all_c1e4b8")}</button>
      </div>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
