"use client";

import { useState } from "react";
import type {
  ActionResult,
  HistoryActionResult,
  SourceHistoryActionResult,
} from "./actions";

export type SourceOption = { id: string; name: string };
export type GroupOption = { id: string; name: string };

/** The access-group picker shared by the membership grant and revoke forms. */
function GroupSelect({ groups }: { groups: GroupOption[] }) {
  return (
    <select
      name="groupId"
      required
      defaultValue=""
      className="w-full rounded border px-3 py-2"
    >
      <option value="" disabled>
        {groups.length === 0
          ? "No access groups yet"
          : "Select an access group"}
      </option>
      {groups.map((group) => (
        <option key={group.id} value={group.id}>
          {group.name}
        </option>
      ))}
    </select>
  );
}

type Feedback = { kind: "success" | "error"; message: string };

/**
 * Renders the ActionResult from a grant/revoke server action as visible
 * feedback. These are plain client components that call the server action
 * directly (server actions are callable as regular async functions from
 * client components in the Next.js App Router) rather than using
 * `<form action={...}>`. This was written against React 18, whose stable
 * channel lacked `useActionState`; React 19 has it, so these forms could
 * move to `useActionState`, but the direct-call approach remains valid.
 */
function FeedbackBanner({ feedback }: { feedback: Feedback | null }) {
  if (!feedback) return null;
  const className =
    feedback.kind === "success"
      ? "rounded border border-green-300 bg-green-50 px-3 py-2 text-sm text-green-800"
      : "rounded border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800";
  return (
    <p
      role={feedback.kind === "success" ? "status" : "alert"}
      className={className}
    >
      {feedback.message}
    </p>
  );
}

export function GrantAccessForm({
  action,
  groups,
}: {
  action: (formData: FormData) => Promise<ActionResult>;
  groups: GroupOption[];
}) {
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  // Manually managed rather than useTransition's `isPending`: on React
  // 18.3.1 (installed here — see the note above), `isPending` only tracks
  // the synchronous portion of a transition. Once the callback hits its
  // first `await`, `isPending` flips back to `false` well before the actual
  // server round-trip completes, so a button disabled by `isPending` alone
  // re-enables early and no longer guards against double submission. This
  // pattern only becomes reliable under React 19's Actions model.
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    const form = event.currentTarget;
    setIsSubmitting(true);
    try {
      const result = await action(formData);
      if (result.ok) {
        setFeedback({ kind: "success", message: "Added to group." });
        form.reset();
      } else {
        setFeedback({ kind: "error", message: result.error });
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="mt-6 space-y-3">
      <h2 className="text-lg font-medium">Add to access group</h2>
      <input
        name="email"
        type="email"
        placeholder="staff@example.com"
        required
        className="w-full rounded border px-3 py-2"
      />
      <GroupSelect groups={groups} />
      <button
        type="submit"
        disabled={isSubmitting}
        className="rounded bg-black px-4 py-2 text-white disabled:opacity-50"
      >
        {isSubmitting ? "Granting..." : "Grant"}
      </button>
      <FeedbackBanner feedback={feedback} />
    </form>
  );
}

export function RevokeAccessForm({
  action,
  groups,
}: {
  action: (formData: FormData) => Promise<ActionResult>;
  groups: GroupOption[];
}) {
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  // See GrantAccessForm above for why this is a manual boolean rather than
  // useTransition's `isPending` on React 18.3.1.
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    const form = event.currentTarget;
    setIsSubmitting(true);
    try {
      const result = await action(formData);
      if (result.ok) {
        setFeedback({ kind: "success", message: "Access revoked." });
        form.reset();
      } else {
        setFeedback({ kind: "error", message: result.error });
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="mt-8 space-y-3">
      <h2 className="text-lg font-medium">Remove from access group</h2>
      <input
        name="email"
        type="email"
        placeholder="staff@example.com"
        required
        className="w-full rounded border px-3 py-2"
      />
      <GroupSelect groups={groups} />
      <button
        type="submit"
        disabled={isSubmitting}
        className="rounded border px-4 py-2 disabled:opacity-50"
      >
        {isSubmitting ? "Revoking..." : "Revoke"}
      </button>
      <FeedbackBanner feedback={feedback} />
    </form>
  );
}

type HistoryRows = Extract<HistoryActionResult, { ok: true }>["history"];

export function AccessHistoryForm({
  action,
}: {
  action: (email: string) => Promise<HistoryActionResult>;
}) {
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [history, setHistory] = useState<HistoryRows | null>(null);
  // See GrantAccessForm above for why this is a manual boolean rather than
  // useTransition's `isPending` on React 18.3.1.
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    const email = String(formData.get("email") ?? "");
    setIsSubmitting(true);
    setHistory(null);
    try {
      const result = await action(email);
      if (result.ok) {
        setFeedback(null);
        setHistory(result.history);
      } else {
        setFeedback({ kind: "error", message: result.error });
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="mt-8 space-y-3">
      <h2 className="text-lg font-medium">View group membership history</h2>
      <input
        name="email"
        type="email"
        placeholder="staff@example.com"
        required
        className="w-full rounded border px-3 py-2"
      />
      <button
        type="submit"
        disabled={isSubmitting}
        className="rounded border px-4 py-2 disabled:opacity-50"
      >
        {isSubmitting ? "Loading..." : "View history"}
      </button>
      <FeedbackBanner feedback={feedback} />
      {history &&
        (history.length === 0 ? (
          <p className="text-sm text-gray-500">
            No access history found for this user.
          </p>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b text-left">
                <th className="py-1 pr-2">Access group</th>
                <th className="py-1 pr-2">Granted at</th>
                <th className="py-1 pr-2">Granted by</th>
                <th className="py-1 pr-2">Revoked at</th>
              </tr>
            </thead>
            <tbody>
              {history.map((row, index) => (
                <tr key={index} className="border-b">
                  <td className="py-1 pr-2" title={row.groupId}>
                    {row.groupName}
                  </td>
                  <td className="py-1 pr-2">
                    {new Date(row.grantedAt).toLocaleString()}
                  </td>
                  <td className="py-1 pr-2">{row.grantedBy}</td>
                  <td className="py-1 pr-2">
                    {row.revokedAt
                      ? new Date(row.revokedAt).toLocaleString()
                      : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ))}
    </form>
  );
}

/**
 * Direct per-source grants — bypasses access groups entirely, for one-off
 * access that does not warrant a group. Mirrors GrantAccessForm's pattern,
 * with a source select in place of the group select.
 */
export function GrantSourceAccessForm({
  action,
  sources,
}: {
  action: (formData: FormData) => Promise<ActionResult>;
  sources: SourceOption[];
}) {
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  // See GrantAccessForm above for why this is a manual boolean rather than
  // useTransition's `isPending` on React 18.3.1.
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    const form = event.currentTarget;
    setIsSubmitting(true);
    try {
      const result = await action(formData);
      if (result.ok) {
        setFeedback({ kind: "success", message: "Access granted." });
        form.reset();
      } else {
        setFeedback({ kind: "error", message: result.error });
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="mt-8 space-y-3">
      <h2 className="text-lg font-medium">Grant direct source access</h2>
      <input
        name="email"
        type="email"
        placeholder="staff@example.com"
        required
        className="w-full rounded border px-3 py-2"
      />
      <select
        name="sourceId"
        required
        defaultValue=""
        className="w-full rounded border px-3 py-2"
      >
        <option value="" disabled>
          Select a source
        </option>
        {sources.map((source) => (
          <option key={source.id} value={source.id}>
            {source.name}
          </option>
        ))}
      </select>
      <button
        type="submit"
        disabled={isSubmitting}
        className="rounded bg-black px-4 py-2 text-white disabled:opacity-50"
      >
        {isSubmitting ? "Granting..." : "Grant"}
      </button>
      <FeedbackBanner feedback={feedback} />
    </form>
  );
}

export function RevokeSourceAccessForm({
  action,
  sources,
}: {
  action: (formData: FormData) => Promise<ActionResult>;
  sources: SourceOption[];
}) {
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  // See GrantAccessForm above for why this is a manual boolean rather than
  // useTransition's `isPending` on React 18.3.1.
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    const form = event.currentTarget;
    setIsSubmitting(true);
    try {
      const result = await action(formData);
      if (result.ok) {
        setFeedback({ kind: "success", message: "Access revoked." });
        form.reset();
      } else {
        setFeedback({ kind: "error", message: result.error });
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="mt-8 space-y-3">
      <h2 className="text-lg font-medium">Revoke direct source access</h2>
      <input
        name="email"
        type="email"
        placeholder="staff@example.com"
        required
        className="w-full rounded border px-3 py-2"
      />
      <select
        name="sourceId"
        required
        defaultValue=""
        className="w-full rounded border px-3 py-2"
      >
        <option value="" disabled>
          Select a source
        </option>
        {sources.map((source) => (
          <option key={source.id} value={source.id}>
            {source.name}
          </option>
        ))}
      </select>
      <button
        type="submit"
        disabled={isSubmitting}
        className="rounded border px-4 py-2 disabled:opacity-50"
      >
        {isSubmitting ? "Revoking..." : "Revoke"}
      </button>
      <FeedbackBanner feedback={feedback} />
    </form>
  );
}

type SourceHistoryRows = Extract<
  SourceHistoryActionResult,
  { ok: true }
>["history"];

export function SourceAccessHistoryForm({
  action,
}: {
  action: (email: string) => Promise<SourceHistoryActionResult>;
}) {
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [history, setHistory] = useState<SourceHistoryRows | null>(null);
  // See GrantAccessForm above for why this is a manual boolean rather than
  // useTransition's `isPending` on React 18.3.1.
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    const email = String(formData.get("email") ?? "");
    setIsSubmitting(true);
    setHistory(null);
    try {
      const result = await action(email);
      if (result.ok) {
        setFeedback(null);
        setHistory(result.history);
      } else {
        setFeedback({ kind: "error", message: result.error });
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="mt-8 space-y-3">
      <h2 className="text-lg font-medium">View direct source access history</h2>
      <input
        name="email"
        type="email"
        placeholder="staff@example.com"
        required
        className="w-full rounded border px-3 py-2"
      />
      <button
        type="submit"
        disabled={isSubmitting}
        className="rounded border px-4 py-2 disabled:opacity-50"
      >
        {isSubmitting ? "Loading..." : "View history"}
      </button>
      <FeedbackBanner feedback={feedback} />
      {history &&
        (history.length === 0 ? (
          <p className="text-sm text-gray-500">
            No direct source access history found for this user.
          </p>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b text-left">
                <th className="py-1 pr-2">Source ID</th>
                <th className="py-1 pr-2">Granted at</th>
                <th className="py-1 pr-2">Granted by</th>
                <th className="py-1 pr-2">Revoked at</th>
              </tr>
            </thead>
            <tbody>
              {history.map((row, index) => (
                <tr key={index} className="border-b">
                  <td className="py-1 pr-2">{row.sourceId}</td>
                  <td className="py-1 pr-2">
                    {new Date(row.grantedAt).toLocaleString()}
                  </td>
                  <td className="py-1 pr-2">{row.grantedBy}</td>
                  <td className="py-1 pr-2">
                    {row.revokedAt
                      ? new Date(row.revokedAt).toLocaleString()
                      : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ))}
    </form>
  );
}
