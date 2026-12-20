/**
 * Rule 4 for PM plans and their versions, without a database (desktop migration 308): the server
 * allowlist names the same author fields as the desktop registry export, and a pushed change that
 * claims someone who did not sign it as creator, proposer, approver, modifier or publisher is refused.
 *
 *   pnpm run build && node scripts/sync-registry-authors.mjs
 */
import assert from "node:assert/strict";

import { loadSyncEntityRegistry } from "../dist/sync/registry.js";
import { checkAuthors } from "../dist/sync/signing-rules.js";

const registry = loadSyncEntityRegistry();
const fieldsOf = (type) => Object.fromEntries(registry.authorFieldsOf(type).map((a) => [a.field, a.guards]));

assert.deepEqual(fieldsOf("pm_plans"), {
  created_by_sync_id: [],
  proposed_by_sync_id: ["proposed_at"],
  approved_by_sync_id: ["approved_at", "self_approved"],
  changed_by_sync_id: [
    "title",
    "description",
    "strategy_type",
    "criticality_value_sync_id",
    "assigned_team_sync_id",
    "requires_shutdown",
    "requires_permit",
    "is_active",
    "lifecycle_status",
    "current_version_sync_id",
  ],
  delete_requested_by_sync_id: [],
});
assert.deepEqual(Object.keys(fieldsOf("pm_plan_versions")), [
  "created_by_sync_id",
  "changed_by_sync_id",
  "published_by_sync_id",
  "delete_requested_by_sync_id",
]);
assert.deepEqual(fieldsOf("pm_plan_versions").published_by_sync_id, ["published_at", "self_published"]);

const signers = (...ids) => new Set(ids);
const code = (result) => result?.code ?? "ok";

// A plan proposed by the technician, then approved.
const proposed = {
  title: "Pump P-101 quarterly",
  lifecycle_status: "proposed",
  created_by_sync_id: "u-tech",
  proposed_by_sync_id: "u-tech",
  proposed_at: "2026-12-01T08:00:00Z",
  changed_by_sync_id: "u-tech",
  approved_by_sync_id: null,
  approved_at: null,
  self_approved: 0,
};
assert.equal(code(checkAuthors(registry, "pm_plans", proposed, null, signers("u-tech"))), "ok", "own proposal");

const approval = {
  ...proposed,
  lifecycle_status: "approved",
  changed_by_sync_id: "u-planner",
  approved_by_sync_id: "u-planner",
  approved_at: "2026-12-02T08:00:00Z",
};
assert.equal(code(checkAuthors(registry, "pm_plans", approval, proposed, signers("u-planner"))), "ok", "signed approval");
// The technician signs but names the planner as approver: forged approval refused.
assert.equal(
  code(checkAuthors(registry, "pm_plans", { ...approval, changed_by_sync_id: "u-tech" }, proposed, signers("u-tech"))),
  "author_not_signer",
  "approval naming someone who did not sign",
);
// Unsigned (background) write of an approval: refused.
assert.equal(code(checkAuthors(registry, "pm_plans", approval, proposed, signers())), "author_not_signer", "unsigned approval");
// Flipping self_approved changes a guard of the approver: needs the approver's signature.
assert.equal(
  code(checkAuthors(registry, "pm_plans", { ...approval, self_approved: 1 }, approval, signers("u-tech"))),
  "author_not_signer",
  "self_approved changed by someone else",
);
// Clearing the approver while approved_at still holds the claim: refused.
assert.equal(
  code(
    checkAuthors(
      registry,
      "pm_plans",
      { ...approval, approved_by_sync_id: null, changed_by_sync_id: "u-tech" },
      approval,
      signers("u-tech"),
    ),
  ),
  "author_not_signer",
  "approver cleared while approved_at remains",
);

// A version published by someone other than the signer: refused.
const version = {
  plan_sync_id: "pm-1",
  effective_from: "2026-12-01",
  created_by_sync_id: "u-tech",
  changed_by_sync_id: "u-tech",
  published_by_sync_id: null,
  published_at: null,
  self_published: 0,
};
const published = { ...version, published_by_sync_id: "u-planner", published_at: "2026-12-02T09:00:00Z" };
assert.equal(code(checkAuthors(registry, "pm_plan_versions", published, version, signers("u-planner"))), "ok", "signed publish");
assert.equal(
  code(checkAuthors(registry, "pm_plan_versions", published, version, signers("u-tech"))),
  "author_not_signer",
  "publish naming someone who did not sign",
);

console.log("sync-registry-authors: PM plan and version author fields judged (rule 4)");
