import { index, pgTable, primaryKey, text, uuid } from "drizzle-orm/pg-core";
import { documents } from "./schema.js";

// ----------------------------------------------------------------------------
// Per-document access-list entries (D-39, migration 0029). One row per
// principal ('user:<oid>', 'group:<oid>', 'tenant:<tid>') that may read a
// document in `acl_mode = 'document'`. Replaced wholesale on every ACL read
// (document-acl.ts), never merged. Cascades with the document.
// Lives outside schema.ts to keep that file under the 800-line cap.
// ----------------------------------------------------------------------------
export const documentAclEntries = pgTable(
  "document_acl_entries",
  {
    documentId: uuid("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    principal: text("principal").notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.documentId, table.principal] }),
    principalIdx: index("document_acl_entries_principal_idx").on(
      table.principal,
    ),
  }),
);
