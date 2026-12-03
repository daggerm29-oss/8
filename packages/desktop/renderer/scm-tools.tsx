import { t } from "./i18n";
import { useState } from "react";
import { rpc, queryClient, useRpc } from "./rpc";

type Hunk = { index: number; header: string; added: number; removed: number; text: string };
type Branches = { current: string | null; branches: { name: string; current: boolean }[] };
type Stash = { index: number; ref: string; message: string };
type Conflict = { path: string; merged: string };
type Rebase = { state: "idle" | "conflict" | "done"; step?: string; conflicts: Conflict[] };

const refreshGit = () => {
  for (const key of ["git.status", "git.diff", "git.hunks", "git.branches", "git.stashList", "git.rebaseState"])
    void queryClient.invalidateQueries({ queryKey: [key] });
};

export function HunkList({ workspace, path }: { workspace: string; path: string }) {
  const hunks = useRpc<Hunk[]>("git.hunks", { workspacePath: workspace, path }, true);
  const [error, setError] = useState("");
  const stage = async (index: number) => {
    try {
      await rpc.call("git.stageHunk", { workspacePath: workspace, path, index });
      setError("");
      refreshGit();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  if (hunks.error) return <p role="alert">{hunks.error.message}</p>;
  return (
    <ul className="hunk-list" aria-label={t("unstaged_hunks_217f1f")}>
      {hunks.data?.map((hunk) => (
        <li key={hunk.index}>
          <pre className="diff-output">{hunk.text}</pre>
          <button onClick={() => void stage(hunk.index)}>{t("stage_hunk_9e8298")}</button>
        </li>
      ))}
      {error && <li role="alert">{error}</li>}
    </ul>
  );
}

export function ScmTools({ workspace, onMessage }: { workspace: string; onMessage: (message: string) => void }) {
  const ws = { workspacePath: workspace };
  const branches = useRpc<Branches>("git.branches", ws, !!workspace);
  const stashes = useRpc<Stash[]>("git.stashList", ws, !!workspace);
  const rebase = useRpc<Rebase>("git.rebaseState", ws, !!workspace);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [newBranch, setNewBranch] = useState("");
  const [onto, setOnto] = useState("main");
  const [prTitle, setPrTitle] = useState("");
  const [prBody, setPrBody] = useState("");
  const [prBase, setPrBase] = useState("main");
  const [resolutions, setResolutions] = useState<Record<string, string>>({});

  const run = async <T,>(method: string, params: Record<string, unknown>, done: (result: T) => string) => {
    setBusy(true);
    try {
      const result = await rpc.call<T>(method, { ...ws, ...params });
      setStatus(done(result));
      refreshGit();
      return result;
    } catch (e) {
      setStatus((e as Error).message);
      return undefined;
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="scm-tools">
      <div className="toolbar">
        <button
          disabled={busy}
          onClick={() =>
            void run<{ message: string; model: string }>("git.commitMessage", {}, (r) => {
              onMessage(r.message);
              return `Drafted by ${r.model}`;
            })
          }
        >
          {t("draft_commit_message_11b548")}</button>
        <label>
          <span className="sr-only">{t("branch_52656e")}</span>
          <select
            aria-label={t("switch_branch_505190")}
            value={branches.data?.current ?? ""}
            disabled={busy}
            onChange={(e) => void run("git.switch", { name: e.target.value }, () => `Switched to ${e.target.value}`)}
          >
            {branches.data?.branches.map((b) => (
              <option key={b.name} value={b.name}>{b.name}</option>
            ))}
          </select>
        </label>
        <form
          className="command-form"
          onSubmit={(e) => {
            e.preventDefault();
            void run("git.branchCreate", { name: newBranch, switch: true }, () => `Created and switched to ${newBranch}`).then((r) => r && setNewBranch(""));
          }}
        >
          <input aria-label={t("new_branch_name_514cee")} placeholder={t("new_branch_name_514cee")} value={newBranch} onChange={(e) => setNewBranch(e.target.value)} />
          <button disabled={busy || !newBranch.trim()}>{t("create_branch_f102a1")}</button>
        </form>
      </div>
      <div className="toolbar">
        <button disabled={busy} onClick={() => void run<Stash[]>("git.stash", {}, (r) => `Stashed (${r.length} in stash)`)}>{t("stash_changes_1a1bf8")}</button>
        <button disabled={busy || !stashes.data?.length} onClick={() => void run("git.stashPop", { index: 0 }, () => "Applied and dropped the latest stash")}>{t("pop_stash_2adc43")}</button>
        <span>{stashes.data?.length ?? 0} {t("_stashed_9ba110")}</span>
      </div>
      <form
        className="command-form"
        onSubmit={(e) => {
          e.preventDefault();
          void run<Rebase>("git.rebase", { onto }, (r) => (r.state === "done" ? `Rebased onto ${onto}` : `Conflicts in ${r.conflicts.length} file(s)`));
        }}
      >
        <input aria-label={t("rebase_onto_47aad8")} placeholder={t("rebase_onto_47aad8")} value={onto} onChange={(e) => setOnto(e.target.value)} />
        <button disabled={busy || !onto.trim() || rebase.data?.state === "conflict"}>{t("rebase_9eb5b2")}</button>
      </form>
      {rebase.data?.state === "conflict" && (
        <section aria-label={t("rebase_conflicts_1968d6")}>
          <p>{t("rebase_paused_at_59743e")}{rebase.data.step}</p>
          {rebase.data.conflicts.map((c) => (
            <div key={c.path}>
              <code>{c.path}</code>
              <textarea
                aria-label={t("resolution_for_0_28cfae", [c.path])}
                value={resolutions[c.path] ?? c.merged}
                onChange={(e) => setResolutions({ ...resolutions, [c.path]: e.target.value })}
                rows={8}
              />
              <button
                disabled={busy}
                onClick={() =>
                  void run<{ content: string; model: string }>("git.rebaseSuggest", { path: c.path }, (r) => {
                    setResolutions((prev) => ({ ...prev, [c.path]: r.content }));
                    return `Suggested by ${r.model}`;
                  })
                }
              >
                {t("suggest_resolution_1309c8")}</button>
              <button disabled={busy} onClick={() => void run("git.rebaseResolve", { path: c.path, content: resolutions[c.path] ?? c.merged }, () => `Resolved ${c.path}`)}>
                {t("mark_resolved_96c5dc")}</button>
            </div>
          ))}
          <button disabled={busy || rebase.data.conflicts.length > 0} onClick={() => void run<Rebase>("git.rebaseContinue", {}, (r) => (r.state === "done" ? "Rebase complete" : "Next step has conflicts"))}>
            {t("continue_rebase_2d2ac0")}</button>
          <button disabled={busy} onClick={() => void run("git.rebaseAbort", {}, () => "Rebase aborted")}>{t("abort_rebase_4d5af5")}</button>
        </section>
      )}
      <form
        className="command-form"
        aria-label={t("create_pull_request_71e2bc")}
        onSubmit={(e) => {
          e.preventDefault();
          void run<{ number: number; url: string }>("git.createPr", { title: prTitle, body: prBody, base: prBase }, (r) => `Opened pull request #${r.number}: ${r.url}`);
        }}
      >
        <input aria-label={t("pull_request_title_5c9e30")} placeholder={t("pull_request_title_5c9e30")} value={prTitle} onChange={(e) => setPrTitle(e.target.value)} />
        <input aria-label={t("base_branch_9acbb9")} placeholder={t("base_branch_9acbb9")} value={prBase} onChange={(e) => setPrBase(e.target.value)} />
        <textarea aria-label={t("pull_request_description_df58fe")} placeholder={t("pull_request_description_df58fe")} value={prBody} onChange={(e) => setPrBody(e.target.value)} rows={3} />
        <button disabled={busy || !prTitle.trim()}>{t("create_pull_request_71e2bc")}</button>
      </form>
      <p role="status">{status}</p>
    </div>
  );
}
