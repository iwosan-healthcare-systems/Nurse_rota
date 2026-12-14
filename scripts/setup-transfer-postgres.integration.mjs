// Hospital setup export/import between environments, against a real database.
// Run: POSTGRES_TEST_FILE=setup-transfer-postgres.integration.mjs node scripts/test-scheduling-postgres.mjs
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
const require = createRequire(new URL("../nurse-api/package.json", import.meta.url));
const { Pool } = require("pg");
const tenant = require("./lib/tenant-context");
const { staffingSummary, removeWardFromRules } = require("./lib/ward-staffing");
const {
  exportSetup,
  importSetup,
  mergeSetupPreview,
  TransferError,
} = require("./lib/hospital-setup-transfer");
const { createSchedulingConfigurationService } = require("./lib/scheduling-configuration-service");
const connectionString = process.env.SCHEDULING_TEST_DATABASE_URL;
if (!connectionString || !["localhost", "127.0.0.1"].includes(new URL(connectionString).hostname))
  throw new Error("Use test-scheduling-postgres.mjs to create an isolated local database.");
const root = new Pool({ connectionString });
const SETUP_KEYS = ["gps_settings", "rota_deadlines", "capabilities", "menu_permissions"];

test("a hospital's setup exports and imports into another hospital", async (t) => {
  let app;
  try {
    assert.equal(
      (await root.query("SELECT COUNT(*)::int AS n FROM pg_tables WHERE schemaname='public'"))
        .rows[0].n,
      0,
      "Refusing to run against a nonempty database",
    );
    await root.query(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
    const dir = new URL("../nurse-api/migrations/", import.meta.url);
    for (const file of readdirSync(dir)
      .filter((f) => f.endsWith(".sql"))
      .sort())
      await root.query(readFileSync(new URL(file, dir), "utf8"));
    await root.query("CREATE ROLE rota_app LOGIN NOSUPERUSER PASSWORD 'test'");
    for (const { tablename } of (
      await root.query("SELECT tablename FROM pg_tables WHERE schemaname='public'")
    ).rows)
      await root.query(`ALTER TABLE ${tablename} OWNER TO rota_app`);
    const url = new URL(connectionString);
    url.username = "rota_app";
    url.password = "test";
    app = tenant.bindTenantPool(new Pool({ connectionString: url.toString() }));
    const service = createSchedulingConfigurationService(app);

    const platform = (fn) => tenant.runInPlatform(fn);
    const admin = (
      await platform(() =>
        app.query(
          "INSERT INTO profiles(full_name,email,is_super_admin) VALUES ('Platform','platform@test.local',true) RETURNING id",
        ),
      )
    ).rows[0].id;
    // A hospital as the setup wizard leaves it: roles enabled and settings saved.
    async function hospital(name, sites) {
      const id = (
        await platform(() =>
          app.query("INSERT INTO hospitals(name) VALUES ($1) RETURNING id", [name]),
        )
      ).rows[0].id;
      await platform(async () => {
        for (const key of ["admin", "nurse", "nursing_assistant"])
          await app.query("INSERT INTO hospital_roles(hospital_id,role_key) VALUES ($1,$2)", [
            id,
            key,
          ]);
        await app.query(
          "INSERT INTO portal_settings(hospital_id,key,value) VALUES ($1,'gps_settings',$2)",
          [
            id,
            JSON.stringify({
              radius_m: 200,
              facilities: Object.fromEntries(
                sites.map((s) => [s, [{ label: s, lat: 6.4, lng: 3.4 }]]),
              ),
            }),
          ],
        );
      });
      return id;
    }
    const source = await hospital("Test Source Hospital", ["Main", "Annex"]);
    const target = await hospital("Test Target Hospital", ["Main", "Annex"]);
    const inSource = (fn) => tenant.runInHospital(source, fn, admin);
    const inTarget = (fn) => tenant.runInHospital(target, fn, admin);

    // Source: wards, saved scheduling rules for one site, a role entitlement.
    await inSource(async () => {
      await app.query(
        `INSERT INTO wards(name,facility,min_morning_nurses,min_morning_na,min_night_nurses,min_night_na,locum_eligible)
         VALUES ('ICU','Main',3,1,2,1,true),('Theatre','Main',2,0,1,0,false),('Clinic','Annex',1,0,0,0,false)`,
      );
      await app.query("UPDATE wards SET locum_questions = $1 WHERE name = 'ICU'", [
        JSON.stringify([{ id: "beds", question: "Beds open?", type: "number", required: true }]),
      ]);
      await app.query(
        "INSERT INTO leave_entitlement_overrides(scope,role,type,days) VALUES ('role','nurse','Annual',25),('role','porter','Annual',10)",
      );
      const { facilities } = await service.listFacilities(admin, { administrator: true });
      const main = facilities.find((f) => f.name === "Main");
      const { configuration } = await service.defaults(admin, main.id);
      configuration.shifts[0].start = "07:30";
      await service.create(admin, main.id, { configuration }, { single: true, apply: true });
    });

    let file;
    await t.test(
      "export carries settings, roles, wards, rules and entitlements by name",
      async () => {
        file = JSON.parse(
          JSON.stringify(await inSource(() => exportSetup(app, source, SETUP_KEYS))),
        );
        assert.equal(file.format, "nrota-hospital-setup");
        assert.equal(file.hospital.name, "Test Source Hospital");
        assert.deepEqual(
          file.roles.map((r) => r.key),
          ["nurse", "nursing_assistant"],
        );
        assert.deepEqual(Object.keys(file.settings.gps_settings.facilities).sort(), [
          "Annex",
          "Main",
        ]);
        assert.deepEqual(
          file.wards.map((w) => `${w.facility}/${w.name}`),
          ["Annex/Clinic", "Main/ICU", "Main/Theatre"],
        );
        assert.equal(
          "min_morning_nurses" in file.wards.find((w) => w.name === "ICU"),
          false,
          "Ward staffing travels in the scheduling rules, not on the ward",
        );
        assert.equal(
          file.scheduling[0].configuration.requirements.find(
            (r) =>
              r.wardName === "ICU" && r.shift === "M" && r.category === "nurse" && r.weekday === 1,
          ).minimum,
          3,
        );
        assert.equal(file.scheduling.length, 1);
        const rules = file.scheduling[0];
        assert.equal(rules.facility, "Main");
        assert.equal(rules.configuration.shifts[0].start, "07:30");
        assert.ok(rules.configuration.requirements.length > 0);
        for (const item of [
          ...rules.configuration.wardPolicies,
          ...rules.configuration.requirements,
        ]) {
          assert.equal(item.wardId, undefined, "No database ids in the file");
          assert.ok(["ICU", "Theatre"].includes(item.wardName));
        }
        assert.deepEqual(
          file.roleEntitlements.map((e) => `${e.role}:${e.type}:${e.days}`),
          ["nurse:Annual:25", "porter:Annual:10"],
        );
        const raw = JSON.stringify(file);
        for (const id of (await inSource(() => app.query("SELECT id FROM wards"))).rows)
          assert.ok(!raw.includes(id.id), "Ward ids never leave the source");
      },
    );

    await t.test("import rebuilds wards, rules and entitlements in the target", async () => {
      const result = await inTarget(() => importSetup({ pool: app, service, userId: admin, file }));
      assert.equal(result.wardsAdded, 3);
      assert.equal(result.wardsUpdated, 0);
      assert.equal(result.entitlementsSaved, 1, "Roles the target does not use are skipped");
      assert.deepEqual(result.sites, [{ facility: "Main", saved: true }]);
      const wards = (
        await inTarget(() =>
          app.query(
            "SELECT id,name,facility,min_morning_nurses,locum_eligible,locum_questions FROM wards",
          ),
        )
      ).rows;
      assert.equal(wards.length, 3);
      assert.equal(wards.find((w) => w.name === "ICU").locum_eligible, true);
      assert.equal(
        wards.find((w) => w.name === "ICU").locum_questions[0].question,
        "Beds open?",
        "A ward's own locum questions travel with it",
      );
      assert.equal(wards.find((w) => w.name === "Theatre").locum_questions, null);
      assert.equal(
        wards.find((w) => w.name === "ICU").min_morning_nurses,
        3,
        "Ward minimum columns follow the imported requirements",
      );
      const targetIds = new Set(wards.filter((w) => w.facility === "Main").map((w) => w.id));
      const saved = (
        await inTarget(() =>
          app.query(
            `SELECT v.configuration FROM scheduling_config_versions v
             JOIN scheduling_facilities f ON f.id = v.facility_id WHERE f.legacy_facility = 'Main'`,
          ),
        )
      ).rows;
      assert.equal(saved.length, 1);
      const config = saved[0].configuration;
      assert.equal(config.shifts[0].start, "07:30");
      for (const item of [...config.wardPolicies, ...config.requirements]) {
        assert.ok(targetIds.has(item.wardId), "Rules point at the target's own wards");
        assert.equal(item.wardName, undefined);
      }
      const events = (
        await inTarget(() =>
          app.query(
            "SELECT state FROM scheduling_policy_events e JOIN scheduling_facilities f ON f.id=e.facility_id WHERE f.legacy_facility='Main'",
          ),
        )
      ).rows;
      assert.deepEqual(
        events.map((e) => e.state),
        ["active"],
        "Saved rules apply from the next rota period",
      );
      const ent = (
        await inTarget(() =>
          app.query("SELECT role,type,days::float AS days FROM leave_entitlement_overrides"),
        )
      ).rows;
      assert.deepEqual(ent, [{ role: "nurse", type: "Annual", days: 25 }]);
    });

    // ICU's (or another ward's) Monday morning nurse requirement, in the file
    // and on live.
    const fileReq = (name) =>
      file.scheduling[0].configuration.requirements.find(
        (r) => r.wardName === name && r.shift === "M" && r.category === "nurse" && r.weekday === 1,
      );
    async function editLive(change) {
      await inTarget(async () => {
        const { rows } = await app.query(
          "SELECT id, revision, facility_id, configuration FROM scheduling_config_versions",
        );
        const ids = Object.fromEntries(
          (await app.query("SELECT id, name FROM wards")).rows.map((w) => [w.name, w.id]),
        );
        const config = rows[0].configuration;
        const req = (name) =>
          config.requirements.find(
            (r) =>
              r.wardId === ids[name] &&
              r.shift === "M" &&
              r.category === "nurse" &&
              r.weekday === 1,
          );
        change(config, req);
        await service.update(
          admin,
          rows[0].facility_id,
          rows[0].id,
          { revision: rows[0].revision, configuration: config },
          { apply: true },
        );
      });
    }
    const targetState = async () =>
      (
        await inTarget(() =>
          app.query(
            `SELECT (SELECT COUNT(*)::int FROM wards) AS wards,
                    (SELECT json_object_agg(name, min_morning_nurses) FROM wards) AS minimums,
                    (SELECT COUNT(*)::int FROM scheduling_config_versions) AS versions,
                    (SELECT configuration FROM scheduling_config_versions LIMIT 1) AS config,
                    (SELECT COUNT(*)::int FROM scheduling_policy_events) AS events,
                    (SELECT days::float FROM leave_entitlement_overrides WHERE role='nurse' AND type='Annual') AS annual`,
          ),
        )
      ).rows[0];

    await t.test("importing the same file again changes nothing", async () => {
      const before = await targetState();
      const result = await inTarget(() => importSetup({ pool: app, service, userId: admin, file }));
      assert.equal(result.wardsAdded + result.wardsUpdated, 0);
      assert.equal(result.wardsUnchanged, 3);
      assert.equal(result.entitlementsSaved, 0);
      assert.equal(result.entitlementsUnchanged, 1);
      assert.deepEqual(result.sites, [{ facility: "Main", saved: true, unchanged: true }]);
      assert.deepEqual(await targetState(), before, "No writes, no new rule applications");
    });

    await t.test("edits made on live survive a repeat import of unchanged items", async () => {
      // Live edits after the first import.
      await inTarget(() =>
        app.query(
          "UPDATE leave_entitlement_overrides SET days = 30 WHERE role='nurse' AND type='Annual'",
        ),
      );
      await editLive((config, req) => {
        config.shifts[1].color = "#123456"; // live-only change to another shift
        req("Theatre").minimum = 9; // live-only change to Theatre's requirement
      });
      // Test changes ICU's requirement, one shift and one ward; the rest is as before.
      fileReq("ICU").minimum = 5;
      file.scheduling[0].configuration.shifts[0].start = "08:00";
      file.wards.find((w) => w.name === "Clinic").locum_eligible = true;
      const result = await inTarget(() => importSetup({ pool: app, service, userId: admin, file }));
      assert.equal(result.wardsUpdated, 1, "Only Clinic changed among the wards");
      assert.equal(result.wardsUnchanged, 2);
      assert.equal(result.entitlementsUnchanged, 1);
      assert.deepEqual(result.sites, [{ facility: "Main", saved: true }]);
      const after = await targetState();
      assert.equal(after.wards, 3);
      assert.equal(after.minimums.ICU, 5, "Changed in the file: updated");
      assert.equal(after.minimums.Theatre, 9, "Edited on live, unchanged in the file: kept");
      assert.equal(after.annual, 30, "Live entitlement edit kept");
      assert.equal(after.versions, 1);
      assert.equal(after.config.shifts[0].start, "08:00", "File's shift change applied");
      assert.equal(after.config.shifts[1].color, "#123456", "Live shift edit kept");
    });

    await t.test("rules removed on test are removed on live unless edited there", async () => {
      const removed = file.scheduling[0].configuration.requirements.pop();
      const result = await inTarget(() => importSetup({ pool: app, service, userId: admin, file }));
      assert.deepEqual(result.sites, [{ facility: "Main", saved: true }]);
      const { config } = await targetState();
      const wards = (await inTarget(() => app.query("SELECT id, name FROM wards"))).rows;
      const removedWard = wards.find((w) => w.name === removed.wardName).id;
      const key = (r) => [r.wardId, r.shift, r.category, r.weekday].join("|");
      assert.ok(
        !config.requirements.some((r) => key(r) === key({ ...removed, wardId: removedWard })),
        "The removed requirement is gone",
      );
      assert.equal(
        config.requirements.length,
        file.scheduling[0].configuration.requirements.length,
      );
    });

    await t.test(
      "the wizard's settings merge keeps live edits and applies file changes",
      async () => {
        await inTarget(() =>
          app.query(
            `UPDATE portal_settings SET value = jsonb_set(value, '{radius_m}', '300')
           WHERE key = 'gps_settings'`,
          ),
        );
        const next = structuredClone(file);
        next.settings.rota_deadlines = {
          leave_closure_days: 20,
          generate_days: 18,
          edit_close_days: 16,
          publish_deadline_days: 12,
          revert_grace_days: 3,
        };
        next.roles.push({ key: "theatre_lead", label: "Theatre Lead", custom: true });
        const preview = await inTarget(() => mergeSetupPreview(app, target, next, SETUP_KEYS));
        assert.equal(preview.settings.gps_settings.radius_m, 300, "Live edit kept");
        assert.equal(preview.settings.rota_deadlines.generate_days, 18, "File change applied");
        assert.deepEqual(preview.changed, ["rota_deadlines"]);
        assert.deepEqual(preview.rolesAdded, ["theatre_lead"]);
        assert.ok(preview.roles.enabled.includes("nurse"), "Roles are only added");
        assert.ok(preview.previousImport, "Compared with the previous import");
      },
    );

    const run = (extra = {}) =>
      inTarget(() => importSetup({ pool: app, service, userId: admin, file, ...extra }));
    const icu = async () =>
      (
        await inTarget(() =>
          app.query("SELECT min_morning_nurses AS n FROM wards WHERE name = 'ICU'"),
        )
      ).rows[0].n;

    await t.test("a value changed on both sides must be decided before importing", async () => {
      // Previous import: ICU 5. Live changes it to 6; test changes it to 4.
      await editLive((config, req) => {
        req("ICU").minimum = 6;
      });
      fileReq("ICU").minimum = 4;
      const { conflicts } = await run({ dryRun: true });
      assert.equal(conflicts.length, 1);
      assert.equal(
        conflicts[0].label,
        "Scheduling rules at Main › requirements ICU · M · nurse · 1 › minimum",
      );
      assert.equal(conflicts[0].live, 6);
      assert.equal(conflicts[0].test, 4);
      assert.equal(await icu(), 6, "A trial run writes nothing");
      await assert.rejects(
        run(),
        (e) => e instanceof TransferError && e.status === 409 && e.conflicts.length === 1,
      );
      assert.equal(await icu(), 6, "Unanswered conflicts block the whole import");
      await run({ resolutions: { [conflicts[0].key]: "live" } });
      assert.equal(await icu(), 6, "Keeping live keeps 6");
      assert.deepEqual(
        (await run({ dryRun: true })).conflicts,
        [],
        "The same file does not ask again",
      );
      // Test changes ICU again: asked again; choosing test applies it.
      fileReq("ICU").minimum = 7;
      const again = (await run({ dryRun: true })).conflicts;
      assert.equal(again.length, 1);
      await run({ resolutions: { [again[0].key]: "test" } });
      assert.equal(await icu(), 7);
    });

    await t.test("scheduling rule conflicts are named by site, list and item", async () => {
      await inTarget(async () => {
        const { rows } = await app.query(
          "SELECT id, revision, facility_id, configuration FROM scheduling_config_versions",
        );
        const config = rows[0].configuration;
        config.shifts[0].name = "Early (live)";
        await service.update(
          admin,
          rows[0].facility_id,
          rows[0].id,
          { revision: rows[0].revision, configuration: config },
          { apply: true },
        );
      });
      file.scheduling[0].configuration.shifts[0].name = "Early (test)";
      const { conflicts } = await run({ dryRun: true });
      assert.equal(conflicts.length, 1);
      assert.match(conflicts[0].label, /^Scheduling rules at Main › shifts \S+ › name$/);
      assert.deepEqual([conflicts[0].live, conflicts[0].test], ["Early (live)", "Early (test)"]);
      await run({ resolutions: { [conflicts[0].key]: "test" } });
      assert.equal((await targetState()).config.shifts[0].name, "Early (test)");
    });

    await t.test("settings conflicts are listed for the wizard and follow the choice", async () => {
      // Live radius is 300 (changed earlier); test changes it to 250.
      const next = structuredClone(file);
      next.settings.gps_settings.radius_m = 250;
      const preview = await inTarget(() => mergeSetupPreview(app, target, next, SETUP_KEYS));
      assert.equal(preview.conflicts.length, 1);
      assert.equal(preview.conflicts[0].label, "Sites & GPS › radius m");
      const pick = (side) =>
        inTarget(() =>
          mergeSetupPreview(app, target, next, SETUP_KEYS, { [preview.conflicts[0].key]: side }),
        );
      assert.equal((await pick("live")).settings.gps_settings.radius_m, 300);
      assert.equal((await pick("test")).settings.gps_settings.radius_m, 250);
    });

    await t.test("a role removed on live is not added back by a later import", async () => {
      await platform(() =>
        app.query(
          "DELETE FROM hospital_roles WHERE hospital_id = $1 AND role_key = 'nursing_assistant'",
          [target],
        ),
      );
      const preview = await inTarget(() => mergeSetupPreview(app, target, file, SETUP_KEYS));
      assert.ok(!preview.roles.enabled.includes("nursing_assistant"));
      assert.deepEqual(preview.rolesAdded, []);
    });

    await t.test("the Wards page view and ward deletion follow the scheduling rules", async () => {
      const { config } = await targetState();
      const ids = Object.fromEntries(
        (await inTarget(() => app.query("SELECT id, name FROM wards"))).rows.map((w) => [
          w.name,
          w.id,
        ]),
      );
      const icuLines = staffingSummary(config, ids.ICU);
      const morning = icuLines.find((l) => l.code === "M");
      assert.equal(morning.nurse.max, 7, "ICU's Monday morning nurses as set in the rules");
      assert.ok(morning.nurse.min <= morning.nurse.max);
      assert.ok(staffingSummary(config, ids.Theatre).length > 0);
      // Deleting Theatre removes its pattern and requirements from Main's rules.
      await inTarget(async () => {
        assert.equal(await removeWardFromRules(app, "Main", ids.Theatre, admin), true);
        await app.query("DELETE FROM wards WHERE id = $1", [ids.Theatre]);
      });
      const after = (await targetState()).config;
      assert.ok(
        ![...after.requirements, ...after.wardPolicies].some((r) => r.wardId === ids.Theatre),
        "No rules left for the deleted ward",
      );
      assert.ok(
        after.requirements.some((r) => r.wardId === ids.ICU),
        "Other wards keep theirs",
      );
      const facilityId = (
        await inTarget(() =>
          app.query("SELECT id FROM scheduling_facilities WHERE legacy_facility = 'Main'"),
        )
      ).rows[0].id;
      const check = await inTarget(() =>
        service.validate(admin, facilityId, { configuration: after }),
      );
      assert.equal(check.valid, true, "The rules still save after the ward is gone");
      assert.equal(
        await inTarget(() => removeWardFromRules(app, "Main", ids.Theatre, admin)),
        false,
        "Nothing left to remove",
      );
      // Re-add Theatre for the remaining tests (it has no rules until set).
      await inTarget(() =>
        app.query("INSERT INTO wards(name, facility) VALUES ('Theatre', 'Main')"),
      );
    });

    await t.test("problems are reported per site without stopping the rest", async () => {
      const broken = structuredClone(file);
      broken.scheduling.push({ ...structuredClone(file.scheduling[0]), facility: "Nowhere" });
      broken.scheduling.push({
        ...structuredClone(file.scheduling[0]),
        facility: "Annex",
      });
      const result = await inTarget(() =>
        importSetup({ pool: app, service, userId: admin, file: broken }),
      );
      assert.equal(result.sites[0].saved, true);
      assert.equal(result.sites[1].saved, false);
      assert.match(result.sites[1].error, /No site named Nowhere/);
      assert.equal(result.sites[2].saved, false, "Main's wards do not exist at Annex");
      assert.match(result.sites[2].error, /Wards not found at this site: ICU|Theatre/);
    });

    await t.test("invalid files are refused before anything is written", async () => {
      await assert.rejects(
        inTarget(() =>
          importSetup({ pool: app, service, userId: admin, file: { format: "other" } }),
        ),
        (e) => e instanceof TransferError && e.status === 400,
      );
      await assert.rejects(
        inTarget(() =>
          importSetup({
            pool: app,
            service,
            userId: admin,
            file: { ...file, wards: [{ name: "", facility: "Main" }] },
          }),
        ),
        (e) => e instanceof TransferError && e.errors.length > 0,
      );
    });

    await t.test("the source hospital is untouched and isolated", async () => {
      const rows = (
        await inSource(() =>
          app.query(
            "SELECT (SELECT COUNT(*)::int FROM wards) AS wards, (SELECT min_morning_nurses FROM wards WHERE name='ICU') AS icu",
          ),
        )
      ).rows[0];
      assert.deepEqual(rows, { wards: 3, icu: 3 });
    });
  } finally {
    await app?.end();
    await root.end();
  }
});
