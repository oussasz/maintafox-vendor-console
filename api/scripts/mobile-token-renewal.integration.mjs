/**
 * Phone token renewal (migration 023) on the real API and a real Postgres. A phone renews its device
 * token with the policy refresh; an answer lost on mobile data never locks it out:
 * - the replaced token gets the same new token again until the new one is first used, and nothing
 *   else (no sync, no tenant status); once the new one is used it is refused (token_superseded);
 * - a token given again is in the audit ledger with the request's address, the address is in the log;
 * - a delayed first request and its retry agree on one token, and a request authenticated with a token
 *   just before its renewal does not end the overlap of that renewal;
 * - another phone, a token two renewals old, a removed, lost, vendor-revoked, suspended or expired
 *   phone gains nothing from the overlap; a removed phone keeps its final upload and wipe
 *   confirmation with the replaced token;
 * - an operator's policy refresh and a lifted suspension are cleared by one refresh;
 * - a token past its 30 days is refused, replaced or not, and what enrolling that phone again takes
 *   (deploy/CONSOLE_ACTIONS.md);
 * - a desktop's replaced token still stops working at once.
 */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";

import jwt from "jsonwebtoken";
import pg from "pg";

import { startControlApi } from "./lib/control-api.mjs";

const DAY = 24 * 3600;
const api = await startControlApi({ port: 33301 });

try {
  const admin = await api.adminToken();
  let opCounter = 0;
  const idem = () => ({ "Idempotency-Key": `token-renewal-${(opCounter += 1)}` });
  const tenant = (await api.call("POST", "/api/v1/tenants", admin, { slug: "renewal", display_name: "Renewal" })).json;
  const licence = await api.call(
    "POST",
    "/api/v1/licenses",
    admin,
    { tenant_id: tenant.id, max_machines: 1, max_mobile_devices: 20, expires_at: "2099-01-01T00:00:00.000Z" },
    idem(),
  );
  assert.equal(licence.status, 201, licence.text);
  const deskFp = "fp-renewal-desk";
  const desk = await api.claimDevice(licence.json.license_key, deskFp);

  const actor = { actor_sync_id: "user-admin", actor_label: "Admin" };
  const issue = (n) =>
    api.call("POST", "/api/v1/mobile-enrolments", desk, {
      person_sync_id: `user-${n}`,
      person_label: `Technicien ${n}`,
      site_sync_id: "site-1",
      site_label: "Usine",
      issued_by_sync_id: "user-admin",
      issued_by_label: "Admin",
    });
  const tryRedeem = async (n, fingerprint) => {
    const enrolment = await issue(n);
    assert.equal(enrolment.status, 201, enrolment.text);
    return api.call("POST", "/api/v1/mobile-enrolments/redeem", null, {
      token: enrolment.json.token,
      machine_fingerprint: fingerprint,
      app_version: "1.2.3",
      device_class: "mobile",
      redeem_nonce: createHash("sha256").update(randomUUID()).digest("base64url"),
    });
  };
  const redeem = async (n, fingerprint) => {
    const r = await tryRedeem(n, fingerprint);
    assert.equal(r.status, 200, r.text);
    return r.json.activation_token;
  };
  const refresh = (token, deviceClass = "mobile", headers = {}) =>
    api.call("POST", "/api/v1/activation/policy-refresh", token, { device_class: deviceClass, app_version: "1.2.3" }, headers);
  const sync = (token, outbox = []) =>
    api.call("POST", "/api/v1/sync/exchange", token, {
      protocol_version: "v2",
      idempotency_key: `v2-${randomUUID()}`,
      checkpoint_token: null,
      current_user_sync_ids: [],
      device_class: "mobile",
      outbox_batch: outbox,
    });
  const tenantStatus = (token) => api.call("GET", "/api/v1/activation/tenant-status", token);
  const wipeConfirmed = (token) => api.call("POST", "/api/v1/mobile-device/wipe-confirmed", token, {});
  const row = async (fp) => (await api.su("SELECT * FROM machine_activations WHERE machine_fingerprint = $1", [fp]))[0];
  const refused = (r, status, error, label) => assert.deepEqual([r.status, r.json?.error], [status, error], `${label}: ${r.text}`);

  /** Same claims and key as the server's token, issued `ageSeconds` ago. */
  const agedToken = (fp, ageSeconds) =>
    jwt.sign(
      {
        kind: "activation",
        tenant_id: tenant.id,
        license_id: licence.json.id,
        machine_fingerprint: fp,
        iat: Math.floor(Date.now() / 1000) - ageSeconds,
      },
      api.env.JWT_SECRET,
      {
        algorithm: "HS256",
        issuer: "maintafox-control-api",
        audience: "maintafox-desktop-device",
        expiresIn: 30 * DAY,
        jwtid: randomUUID(),
      },
    );
  /** The device's stored token becomes one issued `ageSeconds` ago. */
  const age = async (fp, ageSeconds) => {
    const token = agedToken(fp, ageSeconds);
    await api.su("UPDATE machine_activations SET activation_token = $1 WHERE machine_fingerprint = $2", [token, fp]);
    return token;
  };
  let phones = 0;
  /** An enrolled phone whose token is `ageSeconds` old. */
  const agedPhone = async (ageSeconds = 8 * DAY) => {
    const n = (phones += 1);
    const fp = `fp-renewal-phone-${n}`;
    await redeem(n, fp);
    return { fp, old: await age(fp, ageSeconds) };
  };
  /** A phone whose renewal answer was lost: `old` is what it holds, `fresh` what the server stored. */
  const lostAnswer = async (ageSeconds) => {
    const { fp, old } = await agedPhone(ageSeconds);
    const lost = await refresh(old);
    assert.equal(lost.status, 200, lost.text);
    assert.notEqual(lost.json.activation_token, old, "an ageing token is replaced");
    return { fp, old, fresh: lost.json.activation_token };
  };

  // ── A young token is not replaced ─────────────────────────────────────────────────────────────
  {
    const { fp, old } = await agedPhone(6 * DAY);
    assert.equal((await refresh(old)).json.activation_token, old, "younger than 7 days: same token");
    assert.equal((await row(fp)).previous_token_sha256, null);
  }

  // ── Lost answer: the old token gets the same new token; refused once the new one is used ──────
  {
    const { fp, old, fresh } = await lostAnswer();
    const stored = await row(fp);
    assert.equal(stored.activation_token, fresh);
    assert.equal(stored.previous_token_sha256, createHash("sha256").update(old).digest("hex"), "only the hash is kept");
    refused(await sync(old), 401, "token_superseded", "the old token does not sync");
    refused(await tenantStatus(old), 401, "token_superseded", "nor read the tenant status");
    refused(await wipeConfirmed(old), 401, "token_superseded", "nor confirm a wipe while enrolled");
    for (let i = 0; i < 2; i += 1) {
      const retry = await refresh(old);
      assert.equal(retry.status, 200, retry.text);
      assert.equal(retry.json.activation_token, fresh, "the retry gets the token already issued");
      assert.ok(retry.json.entitlement_envelope, "with the full licence answer");
    }
    assert.equal((await sync(fresh)).status, 200, "the phone goes on with its new token");
    assert.equal((await row(fp)).previous_token_sha256, null, "the first use ends the overlap");
    refused(await refresh(old), 401, "token_superseded", "the old token after the new one was used");
    refused(await sync(old), 401, "token_superseded", "the old token after the new one was used");
    assert.equal((await refresh(fresh)).status, 200, "a refused reuse does not disturb the phone");
  }

  // ── A token given again is audited with the request's address; a renewal only logs it ──────────
  {
    const { fp, old } = await agedPhone();
    const audits = () =>
      api.su(
        "SELECT actor_id, action_category, scope_tenant_id, payload_canonical_sha256 FROM audit_records WHERE action_code = 'activation_token_reissued' AND actor_id = $1 ORDER BY sequence",
        [`device:${fp}`],
      );
    const logged = (event) =>
      api
        .output()
        .split("\n")
        .filter((l) => l.includes(`"event":"${event}"`) && l.includes(`"${fp}"`))
        .map((l) => JSON.parse(l).request_ip);
    assert.equal((await refresh(old, "mobile", { "X-Forwarded-For": "203.0.113.9" })).status, 200);
    assert.deepEqual(await audits(), [], "a first renewal is not a second issue");
    const again = await refresh(old, "mobile", { "X-Forwarded-For": "198.51.100.4" });
    assert.equal(again.status, 200, again.text);
    assert.deepEqual(await audits(), [
      {
        actor_id: `device:${fp}`,
        action_category: "entitlement",
        scope_tenant_id: tenant.id,
        payload_canonical_sha256: createHash("sha256")
          .update(JSON.stringify({ activation_id: (await row(fp)).id, request_ip: "198.51.100.4" }))
          .digest("hex"),
      },
    ]);
    assert.deepEqual(logged("activation_token_rotated"), ["203.0.113.9"]);
    assert.deepEqual(logged("activation_token_reissued"), ["198.51.100.4"]);
    assert.equal((await sync(again.json.activation_token)).status, 200);
    refused(await refresh(old), 401, "token_superseded", "after the new token was used");
    assert.equal((await audits()).length, 1, "a refused reuse is not audited as a reissue");
  }

  // ── The first use ends the overlap even when that request is itself refused ───────────────────
  {
    const { old, fresh } = await lostAnswer();
    await api.su("UPDATE tenants SET is_active = 0 WHERE id = $1", [tenant.id]);
    refused(await tenantStatus(fresh), 403, "tenant_inactive", "suspended");
    await api.su("UPDATE tenants SET is_active = 1 WHERE id = $1", [tenant.id]);
    refused(await refresh(old), 401, "token_superseded", "old token");
  }

  // ── Only the immediately previous token ───────────────────────────────────────────────────────
  {
    const { fp, old } = await lostAnswer();
    const second = await age(fp, 8 * DAY);
    const third = (await refresh(second)).json.activation_token;
    refused(await refresh(old), 401, "token_superseded", "two renewals old");
    assert.equal((await refresh(second)).json.activation_token, third, "the one before is accepted");
  }

  // ── Concurrent requests with the old token agree on one token ─────────────────────────────────
  {
    const { fp, old } = await agedPhone();
    const answers = await Promise.all(Array.from({ length: 6 }, () => refresh(old)));
    assert.deepEqual(answers.map((r) => r.status), Array(6).fill(200));
    const tokens = new Set(answers.map((r) => r.json.activation_token));
    assert.equal(tokens.size, 1, "one new token for all");
    assert.equal((await row(fp)).activation_token, [...tokens][0]);
  }
  /**
   * Runs `requests` while a transaction holds the phone's row: all of them wait on it, then `change`
   * (SQL in that transaction) commits and they go on. Returns their answers.
   */
  const whileRowIsHeld = async (fp, requests, change = async () => {}) => {
    const holder = new pg.Client({ connectionString: api.env.DATABASE_URL });
    await holder.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM machine_activations WHERE machine_fingerprint = $1 FOR UPDATE", [fp]);
      const pending = Promise.all(requests.map((send) => send()));
      let waiting = 0;
      for (let i = 0; i < 100 && waiting < requests.length; i += 1) {
        await new Promise((r) => setTimeout(r, 50));
        const [locks] = await api.su(
          "SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
        );
        waiting = locks.n;
      }
      assert.equal(waiting, requests.length, "every request waits on the row");
      await change(holder);
      await holder.query("COMMIT");
      return await pending;
    } finally {
      await holder.end();
    }
  };
  {
    // Both requests are past the guard and wait on the phone's row before either renews the token.
    const { fp, old } = await agedPhone();
    const answers = await whileRowIsHeld(fp, [() => refresh(old), () => refresh(old)]);
    assert.deepEqual(answers.map((r) => r.status), [200, 200]);
    assert.equal(answers[0].json.activation_token, answers[1].json.activation_token, "no dead token is handed out");
  }
  {
    // A request reads the row while its token is current and a former overlap is open, and waits to
    // end that overlap; the token is renewed in between (same UPDATE as the policy refresh) and that
    // answer is lost. The late request must end the former overlap only, not the renewal's own.
    const { fp, fresh: current } = await lostAnswer();
    const next = agedToken(fp, 0);
    const [late] = await whileRowIsHeld(fp, [() => tenantStatus(current)], (holder) =>
      holder.query(
        "UPDATE machine_activations SET activation_token = $1, previous_token_sha256 = $2, policy_refresh_requested_at = NULL WHERE machine_fingerprint = $3",
        [next, createHash("sha256").update(current).digest("hex"), fp],
      ),
    );
    assert.equal(late.status, 200, late.text);
    const retry = await refresh(current);
    assert.equal(retry.status, 200, `the renewal's own overlap is kept: ${retry.text}`);
    assert.equal(retry.json.activation_token, next);
  }

  // ── Another device ────────────────────────────────────────────────────────────────────────────
  {
    const a = await lostAnswer();
    const b = await lostAnswer();
    assert.equal((await refresh(a.old)).json.activation_token, a.fresh, "each phone gets its own token only");
    refused(await refresh(agedToken(a.fp, 8 * DAY)), 401, "token_superseded", "another token of the same phone");
    refused(await refresh(agedToken("fp-renewal-unknown", 8 * DAY)), 403, "activation_revoked", "a machine never activated");
    // Phone A's replaced token stored on phone B's row does not open phone B: the token names its machine.
    await api.su("UPDATE machine_activations SET previous_token_sha256 = (SELECT previous_token_sha256 FROM machine_activations WHERE machine_fingerprint = $1) WHERE machine_fingerprint = $2", [a.fp, b.fp]);
    assert.equal((await refresh(a.old)).json.activation_token, a.fresh);
    refused(await refresh(b.old), 401, "token_superseded", "phone B's own hash is gone");
    refused(await refresh(a.old, "desktop"), 409, "device_class_mismatch", "the class is still checked");
  }

  // ── Suspended customer, expired or revoked licence, no phone slots ────────────────────────────
  {
    const { old, fresh } = await lostAnswer();
    const licenceSet = (set) => api.su(`UPDATE license_keys SET ${set} WHERE id = $1`, [licence.json.id]);
    await api.su("UPDATE tenants SET is_active = 0 WHERE id = $1", [tenant.id]);
    refused(await refresh(old), 403, "tenant_inactive", "suspended");
    await api.su("UPDATE tenants SET is_active = 1 WHERE id = $1", [tenant.id]);
    await licenceSet("expires_at = '2000-01-01T00:00:00.000Z'");
    refused(await refresh(old), 403, "license_expired", "expired licence");
    await licenceSet("expires_at = '2099-01-01T00:00:00.000Z', revoked_at = '2026-01-01T00:00:00.000Z'");
    refused(await refresh(old), 403, "license_revoked", "revoked licence");
    await licenceSet("revoked_at = NULL, max_mobile_devices = 0");
    refused(await refresh(old), 403, "mobile_not_licensed", "no phone slots");
    await licenceSet("max_mobile_devices = 20");
    assert.equal((await refresh(old)).json.activation_token, fresh, "valid again: the phone recovers");
  }

  // ── Removed by its administrator: no token, but the final upload and the wipe confirmation ────
  const removePhone = async (fp, body = actor) => {
    const r = await api.call("POST", `/api/v1/mobile-devices/${(await row(fp)).id}/revoke`, desk, body);
    assert.equal(r.status, 200, r.text);
  };
  {
    const { fp, old } = await lostAnswer();
    await removePhone(fp);
    refused(await refresh(old), 403, "device_wipe_required", "removed");
    refused(await tenantStatus(old), 403, "device_wipe_required", "the removal probe says so too");
    refused(await api.call("POST", "/api/v1/sync/media/presign-get", old, { object_key: "x" }), 403, "device_wipe_required", "no download");
    const payload_json = JSON.stringify({ code: "EQ-1", name: "Pompe" });
    const upload = await sync(old, [
      {
        idempotency_key: randomUUID(),
        entity_type: "equipment",
        entity_sync_id: "eq-final",
        operation: "create",
        row_version: 1,
        base_row_version: null,
        payload_json,
        payload_hash: createHash("sha256").update(payload_json).digest("hex"),
      },
    ]);
    assert.equal(upload.status, 200, upload.text);
    assert.equal(upload.json.acknowledged_items.length, 1, "the field work is saved");
    assert.deepEqual(upload.json.inbound_items, [], "nothing goes back");
    assert.equal((await wipeConfirmed(old)).status, 200);
    const after = await sync(old);
    refused(after, 403, "activation_revoked", "after the wipe");
    assert.equal(after.json.wipe, "without_upload");
  }
  {
    // The new token reached the phone and was used: the old one has no final upload either.
    const { fp, old, fresh } = await lostAnswer();
    await removePhone(fp);
    refused(await tenantStatus(fresh), 403, "device_wipe_required", "removed");
    refused(await sync(old), 401, "token_superseded", "old token");
    refused(await refresh(old), 401, "token_superseded", "old token");
    assert.equal((await sync(fresh)).status, 200, "the phone's own final upload");
  }
  {
    const { fp, old } = await lostAnswer();
    await removePhone(fp, { ...actor, lost: true });
    for (const r of [await refresh(old), await sync(old), await wipeConfirmed(old)]) {
      refused(r, 403, "activation_revoked", "reported lost");
      assert.deepEqual([r.json.wipe, r.json.reason], ["without_upload", "lost"]);
    }
    // Enrolled again: the new enrolment's token replaces everything before it.
    const again = await redeem(100, fp);
    assert.equal((await row(fp)).previous_token_sha256, null, "an enrolment ends the overlap");
    refused(await refresh(old), 401, "token_superseded", "before the new enrolment");
    assert.equal((await refresh(again)).status, 200);
  }
  {
    // Revoked by the vendor: refused, with no erase marker.
    const { fp, old } = await lostAnswer();
    const revoke = await api.call(
      "POST",
      `/api/v1/tenants/${tenant.id}/machines/${fp}/revoke`,
      admin,
      { reason: "integration revoke" },
      { ...idem(), "X-Operator-Reason": "TOKEN-RENEWAL-TEST", "X-Step-Up-Token": await api.stepUpToken(admin, "machine_trust_change") },
    );
    assert.equal(revoke.status, 200, revoke.text);
    for (const r of [await refresh(old), await sync(old)]) {
      refused(r, 403, "activation_revoked", "vendor revocation");
      assert.equal(r.json.wipe, undefined);
    }
  }

  // ── Operator policy refresh / lifted suspension: one refresh clears it, also when lost ────────
  {
    const fp = "fp-renewal-operator";
    const first = await redeem(200, fp);
    const operatorRefresh = async () => {
      const r = await api.call(
        "POST",
        `/api/v1/tenants/${tenant.id}/machines/${fp}/policy-refresh`,
        admin,
        {},
        { ...idem(), "X-Operator-Reason": "TOKEN-RENEWAL-TEST" },
      );
      assert.equal(r.status, 200, r.text);
    };
    await operatorRefresh();
    refused(await sync(first), 401, "policy_refresh_required", "asked by the operator");
    assert.equal((await tenantStatus(first)).status, 200, "only sync is stopped");
    const second = (await refresh(first)).json.activation_token;
    assert.notEqual(second, first, "a new token, whatever its age");
    assert.equal((await sync(second)).status, 200, "one refresh is enough");

    await operatorRefresh();
    const third = (await refresh(second)).json.activation_token; // answer lost
    await operatorRefresh(); // asked again before the phone came back
    const retry = await refresh(second);
    assert.equal(retry.json.activation_token, third);
    assert.equal((await row(fp)).policy_refresh_requested_at, null, "answered by the retry");
    assert.equal((await sync(third)).status, 200);

    const suspension = async (action, kind) => {
      const r = await api.call(
        "POST",
        `/api/v1/tenants/${tenant.id}/${action}`,
        admin,
        { reason: "token renewal test" },
        { ...idem(), "X-Operator-Reason": "TOKEN-RENEWAL-TEST", "X-Step-Up-Token": await api.stepUpToken(admin, kind) },
      );
      assert.equal(r.status, 200, r.text);
    };
    await suspension("suspend", "entitlement_suspension");
    refused(await refresh(third), 403, "tenant_inactive", "suspended");
    await suspension("resume", "tenant_restore");
    refused(await sync(third), 401, "policy_refresh_required", "after the suspension");
    const fourth = await refresh(third);
    assert.equal(fourth.status, 200, fourth.text);
    assert.equal((await sync(fourth.json.activation_token)).status, 200, "the phone works again");
  }

  // ── 30 days: an expired token is refused before anything else, replaced or not ────────────────
  {
    const { old } = await agedPhone(30 * DAY - 60);
    assert.equal((await refresh(old)).status, 200, "renewed in its last minute");
    const { fp } = await agedPhone();
    const expired = await age(fp, 30 * DAY + 60);
    refused(await refresh(expired), 401, "invalid_token", "31st day");
    refused(await sync(expired), 401, "invalid_token", "31st day");
    // The overlap does not outlive the old token.
    await api.su("UPDATE machine_activations SET activation_token = $1, previous_token_sha256 = $2 WHERE machine_fingerprint = $3", [
      agedToken(fp, 0),
      createHash("sha256").update(expired).digest("hex"),
      fp,
    ]);
    refused(await refresh(expired), 401, "invalid_token", "replaced, then expired");
  }
  {
    // What enrolling again takes, with a token past its 30 days.
    const { fp } = await agedPhone();
    const expired = await age(fp, 30 * DAY + 60);
    refused(await tryRedeem(300, fp), 409, "already_enrolled", "still active: the administrator removes it first");
    await removePhone(fp);
    refused(await sync(expired), 401, "invalid_token", "no final upload");
    refused(await wipeConfirmed(expired), 401, "invalid_token", "no wipe confirmation");
    refused(await tryRedeem(300, fp), 409, "wipe_pending", "after a normal removal");
    const lostAfterwards = await api.call("POST", `/api/v1/mobile-devices/${(await row(fp)).id}/revoke`, desk, { ...actor, lost: true });
    assert.deepEqual([lostAfterwards.status, lostAfterwards.json.revoked_now], [200, false], "too late to report it lost");
    refused(await tryRedeem(300, fp), 409, "wipe_pending", "the removal is unchanged");
    const removedHoursAgo = (h) =>
      api.su("UPDATE machine_activations SET revoked_at = now() - make_interval(hours => $1) WHERE machine_fingerprint = $2", [h, fp]);
    await removedHoursAgo(167);
    refused(await tryRedeem(300, fp), 409, "wipe_pending", "inside the 168 hours");
    await removedHoursAgo(169);
    assert.equal((await tryRedeem(300, fp)).status, 200, "after the 168 hours");
  }
  {
    const { fp } = await agedPhone();
    await age(fp, 30 * DAY + 60);
    await removePhone(fp, { ...actor, lost: true });
    assert.equal((await tryRedeem(301, fp)).status, 200, "reported lost: enrolled again at once");
  }
  {
    // The vendor's slot release, on a phone nobody removed, also leaves nothing to wait for.
    const { fp } = await agedPhone();
    await age(fp, 30 * DAY + 60);
    const release = await api.call(
      "POST",
      `/api/v1/tenants/${tenant.id}/machines/${fp}/release`,
      admin,
      { reason: "integration release" },
      { ...idem(), "X-Operator-Reason": "TOKEN-RENEWAL-TEST", "X-Step-Up-Token": await api.stepUpToken(admin, "machine_trust_change") },
    );
    assert.equal(release.status, 200, release.text);
    assert.equal((await tryRedeem(302, fp)).status, 200, "released by the vendor: enrolled again at once");
  }

  // ── Desktops: unchanged ───────────────────────────────────────────────────────────────────────
  {
    const old = await age(deskFp, 8 * DAY);
    const rotated = await refresh(old, "desktop");
    assert.equal(rotated.status, 200, rotated.text);
    assert.notEqual(rotated.json.activation_token, old);
    assert.equal((await row(deskFp)).previous_token_sha256, null);
    refused(await refresh(old, "desktop"), 401, "token_superseded", "a desktop's old token stops at once");
    assert.equal((await refresh(rotated.json.activation_token, "desktop")).status, 200);
    await assert.rejects(
      api.su("UPDATE machine_activations SET previous_token_sha256 = $1 WHERE machine_fingerprint = $2", ["a".repeat(64), deskFp]),
      /machine_activations_previous_token_check/,
      "the schema refuses an overlap for a desktop",
    );
  }

  console.log("mobile-token-renewal: all checks passed");
} catch (err) {
  console.error(api.output().split("\n").slice(-40).join("\n"));
  throw err;
} finally {
  await api.stop();
}
