import assert from "node:assert/strict";
import test from "node:test";

import { SqliteDatabase } from "../src/database/sqlite-database.js";
import {
  CredentialVerifier,
  FAILED_LOGIN_WINDOW_MS,
  MAX_FAILED_LOGIN_ATTEMPTS,
} from "../src/identity/credential-verifier.js";
import { UserStore } from "../src/identity/user-store.js";
import {
  comparePassword,
  DEFAULT_PASSWORD_HASH_ROUNDS,
  hashPassword,
  setPasswordHashRounds,
} from "../src/identity/password-hasher.js";

async function createUsers() {
  const database = new SqliteDatabase(":memory:");
  const users = new UserStore(database);
  await users.ensureInitialAdmin({
    disableInitialAdminCreation: false,
    adminUser: "admin",
    adminPassword: "admin",
    adminEmail: "admin@localhost",
  });
  return { database, users };
}

test("blocks a login after repeated failures and allows it again after the window", async () => {
  const verifier = new CredentialVerifier();
  const passwordHash = await verifier.hash("correct");
  const startedAt = 1_000_000;

  for (let attempt = 0; attempt < MAX_FAILED_LOGIN_ATTEMPTS; attempt += 1) {
    assert.equal(await verifier.verify("admin", `guess-${attempt}`, passwordHash, { now: startedAt }), false);
  }
  assert.equal(await verifier.verify("ADMIN ", "correct", passwordHash, { now: startedAt }), false);
  assert.equal(await verifier.verify("someone-else", "correct", passwordHash, { now: startedAt }), true);
  assert.equal(
    await verifier.verify("admin", "correct", passwordHash, { now: startedAt, bruteForceProtection: false }),
    true,
  );

  for (let attempt = 0; attempt < MAX_FAILED_LOGIN_ATTEMPTS; attempt += 1) {
    await verifier.verify("editor", `guess-${attempt}`, passwordHash, { now: startedAt });
  }
  const afterWindow = startedAt + FAILED_LOGIN_WINDOW_MS;
  assert.equal(await verifier.verify("editor", "correct", passwordHash, { now: afterWindow - 1 }), false);
  assert.equal(await verifier.verify("editor", "correct", passwordHash, { now: afterWindow }), true);
});

test("counts guesses sent in parallel and shares one check between identical requests", async () => {
  const passwordHash = await new CredentialVerifier().hash("correct");
  const verifier = new CredentialVerifier();

  // The right password comes last, after the guesses before it have used up the limit.
  const attempts = [...Array.from({ length: 20 }, (_, index) => `guess-${index}`), "correct"];
  const results = await Promise.all(attempts.map((password) => verifier.verify("admin", password, passwordHash)));
  assert.deepEqual(new Set(results), new Set([false]));

  const other = new CredentialVerifier();
  const burst = await Promise.all(Array.from({ length: 20 }, () => other.verify("admin", "correct", passwordHash)));
  assert.deepEqual(new Set(burst), new Set([true]));
});

test("a successful login clears earlier failures", async () => {
  const verifier = new CredentialVerifier();
  const passwordHash = await verifier.hash("correct");
  for (let round = 0; round < 2; round += 1) {
    for (let attempt = 1; attempt < MAX_FAILED_LOGIN_ATTEMPTS; attempt += 1) {
      assert.equal(await verifier.verify("admin", `guess-${attempt}`, passwordHash), false);
    }
    assert.equal(await verifier.verify("admin", "correct", passwordHash), true);
  }
});

test("remembered credentials stop working as soon as the account changes", async () => {
  const { database, users } = await createUsers();
  const admin = users.getByLogin("admin");
  assert.ok(admin);
  assert.ok(await users.authenticate("admin", "admin"));

  await users.setUserPassword(admin.id, "changed");
  assert.equal(await users.authenticate("admin", "admin"), null);
  assert.ok(await users.authenticate("admin", "changed"));

  users.setUserDisabled(admin.id, true);
  assert.equal(await users.authenticate("admin", "changed"), null);
  database.close();
});

test("rejects a login when the account is disabled while its password is being checked", async () => {
  const { database, users } = await createUsers();
  const admin = users.getByLogin("admin");
  assert.ok(admin);
  // A second store has not seen this password yet, so it has to run the full check.
  const pending = new UserStore(database).authenticate("admin", "admin");
  users.setUserDisabled(admin.id, true);
  assert.equal(await pending, null);
  database.close();
});

test("accepts an email address as the login and unlocks an account when its password is reset", async () => {
  const { database, users } = await createUsers();
  assert.equal((await users.authenticate("Admin@Localhost", "admin"))?.login, "admin");
  for (let attempt = 0; attempt < MAX_FAILED_LOGIN_ATTEMPTS; attempt += 1) {
    assert.equal(await users.authenticate("admin@localhost", `guess-${attempt}`), null);
  }
  assert.equal(await users.authenticate("admin", "admin"), null, "the login and email address share one limit");
  await users.setUserPassword(1, "recovered");
  assert.ok(await users.authenticate("admin", "recovered"));
  database.close();
});

test("hashes passwords at the production cost by default", async () => {
  setPasswordHashRounds(DEFAULT_PASSWORD_HASH_ROUNDS);
  assert.equal(DEFAULT_PASSWORD_HASH_ROUNDS, 12);
  const passwordHash = await hashPassword("secret");
  assert.match(passwordHash, /^\$2[aby]\$12\$/);
  assert.equal(await comparePassword("secret", passwordHash), true);
  assert.equal(await comparePassword("other", passwordHash), false);
});
