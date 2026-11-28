"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { ownerBanSamacharUser, ownerSetPostHidden } from "@/server/actions/samachar";

export function AuditActions({
  postId,
  hidden,
  posterId,
}: {
  postId: string;
  hidden: boolean;
  posterId: string | null;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(task: () => Promise<{ ok: boolean; message?: string }>) {
    setBusy(true);
    setError(null);
    const result = await task();
    setBusy(false);
    if (!result.ok) {
      setError(result.message ?? "That did not go through.");
      return;
    }
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => void run(() => ownerSetPostHidden({ postId, hidden: !hidden }))}
          className="tap h-8 rounded-full border border-white/10 bg-white/5 px-3 text-[10.5px] font-bold disabled:opacity-50"
        >
          {hidden ? "Unhide" : "Hide"}
        </button>
        {posterId ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => void run(() => ownerBanSamacharUser({ userId: posterId }))}
            className="text-danger border-danger/25 tap h-8 rounded-full border px-3 text-[10.5px] font-bold disabled:opacity-50"
          >
            Ban user
          </button>
        ) : null}
      </div>
      {error ? <p className="text-danger text-[10.5px]">{error}</p> : null}
    </div>
  );
}
