import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { isAdmin } from "@/lib/admin-check";
import { getWebDb } from "@/lib/db";
import { listAccessGroups, listSourceSummaries } from "@rag/db";
import {
  grantAccessAction,
  revokeAccessAction,
  getHistoryAction,
  grantSourceAccessAction,
  revokeSourceAccessAction,
  getSourceHistoryAction,
} from "./actions";
import {
  GrantAccessForm,
  RevokeAccessForm,
  AccessHistoryForm,
  GrantSourceAccessForm,
  RevokeSourceAccessForm,
  SourceAccessHistoryForm,
} from "./access-forms";

export default async function AdminAccessPage() {
  const session = await auth();
  if (!session?.oid || !(await isAdmin(session))) {
    redirect("/");
  }

  const [sources, groups] = await Promise.all([
    listSourceSummaries(getWebDb()),
    listAccessGroups(getWebDb()),
  ]);
  const groupOptions = groups.map((group) => ({
    id: group.id,
    name: group.name,
  }));
  const sourceOptions = sources.map((source) => ({
    id: source.id,
    name: source.name,
  }));

  return (
    <main className="mx-auto max-w-2xl p-8">
      <h1 className="text-2xl font-semibold">Access Group Membership</h1>
      <p className="mt-2 text-sm text-gray-600">
        Members of a group can read every source granted to that group. Create
        groups and grant them sources through the admin API
        (/admin/access-groups).
      </p>

      <GrantAccessForm action={grantAccessAction} groups={groupOptions} />
      <RevokeAccessForm action={revokeAccessAction} groups={groupOptions} />
      <AccessHistoryForm action={getHistoryAction} />

      <h1 className="mt-12 text-2xl font-semibold">
        Direct Source Access Management
      </h1>

      <GrantSourceAccessForm
        action={grantSourceAccessAction}
        sources={sourceOptions}
      />
      <RevokeSourceAccessForm
        action={revokeSourceAccessAction}
        sources={sourceOptions}
      />
      <SourceAccessHistoryForm action={getSourceHistoryAction} />
    </main>
  );
}
