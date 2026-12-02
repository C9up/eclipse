/**
 * Bug 016: the database lock store on real PostgreSQL and MySQL servers,
 * through atlas' `db.rawQuery` — the client an application hands it.
 *
 * The unit suite runs the SQLite statements for real and only reads the
 * PostgreSQL and MySQL ones. Here the server answers: it accepts the syntax or
 * refuses it, atlas translates the `?` placeholders for the dialect and binds
 * the values, and the rows that come back are the ones the store reads. Each
 * replica is its own atlas connection (a pool of one), so a race between them
 * is a race on the server.
 *
 * Gated on the server URLs:
 *
 *   ECLIPSE_TEST_PG_URL=postgres://postgres:secret@127.0.0.1:5432/eclipse_test
 *   ECLIPSE_TEST_MYSQL_URL=mysql://root:secret@127.0.0.1:3306/eclipse_test
 *
 * Without a URL the dialect's suite is not declared at all (a skipped test
 * fails the CI gate), and with neither vitest.config.ts leaves the file out.
 * On CI a missing URL fails the file instead, and a URL that nothing answers
 * fails in `beforeAll`.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type AsyncDatabaseConnection,
	createNapiConnection,
} from "@c9up/atlas";
import db, {
	clearDb,
	createDbService,
	type DbService,
	setDb,
} from "@c9up/atlas/services/db";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { E_LOCK_NOT_OWNED } from "../../src/errors.js";
import { defineConfig, LockManager, stores } from "../../src/LockManager.js";
import { DatabaseStore } from "../../src/stores/DatabaseStore.js";

const SERVERS = [
	{ name: "PostgreSQL", variable: "ECLIPSE_TEST_PG_URL" },
	{ name: "MySQL", variable: "ECLIPSE_TEST_MYSQL_URL" },
];

const ROOT = join(import.meta.dirname, "..", "..");

/** How many replicas race for one key. */
const REPLICAS = 6;

/**
 * Per test and hook. A real server on a slow disk can hold a commit for
 * seconds (a checkpoint flushing), and a test that times out keeps running
 * underneath the next one, which then fails for a reason it does not have.
 */
const TIMEOUT_MS = 30_000;

for (const { variable } of SERVERS) {
	if (process.env.CI === "true" && !process.env[variable]) {
		throw new Error(
			`${variable} is not set on CI: refusing to leave the real-server lock store suite out.`,
		);
	}
}

/**
 * The shipped migration stub, compiled by atlas for the dialect: the table the
 * suite locks in is the one an application creates, not a hand-written copy.
 */
async function migrationStatements(service: DbService): Promise<string[]> {
	const stub = readFileSync(
		join(ROOT, "stubs/database/migrations/9200_create_locks.stub"),
		"utf8",
	);
	const body = stub.replace(/^---\n[\s\S]*?\n---\n/, "");
	// Inside the package, so the stub's `@c9up/atlas` import resolves.
	const dir = mkdtempSync(join(ROOT, ".stub-"));
	try {
		const file = join(dir, "create_locks.ts");
		writeFileSync(file, body);
		const loaded: unknown = await import(/* @vite-ignore */ file);
		const Migration: unknown = Reflect.get(Object(loaded), "default");
		if (typeof Migration !== "function") {
			throw new Error("the migration stub has no default export");
		}
		const migration: unknown = Reflect.construct(Migration, [service.dialect]);
		const getUpSQL: unknown = Reflect.get(Object(migration), "getUpSQL");
		if (typeof getUpSQL !== "function") {
			throw new Error("the migration stub is not an atlas Migration");
		}
		const statements: unknown = await Reflect.apply(getUpSQL, migration, []);
		if (
			!Array.isArray(statements) ||
			!statements.every((sql) => typeof sql === "string")
		) {
			throw new Error("the migration stub compiled to no statements");
		}
		return statements;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

for (const { name, variable } of SERVERS) {
	const url = process.env[variable] ?? "";
	// No URL off CI: the suite is not declared (see the header).
	if (url === "") continue;

	describe(`DatabaseStore on a real ${name} server, through atlas`, {
		timeout: TIMEOUT_MS,
	}, () => {
		const connections: AsyncDatabaseConnection[] = [];
		/** One atlas `db` per replica, each on its own connection. */
		const replicas: DbService[] = [];

		const quote = (identifier: string) =>
			name === "MySQL" ? `\`${identifier}\`` : `"${identifier}"`;
		const table = quote("locks");

		function primary(): DbService {
			const service = replicas[0];
			if (service === undefined) throw new Error("no connection opened");
			return service;
		}

		async function rows(): Promise<Record<string, unknown>[]> {
			return primary().rawQuery(
				`SELECT ${quote("key")} AS k, ${quote("owner")} AS o, ${quote("expiration")} AS e FROM ${table} ORDER BY ${quote("key")}`,
			);
		}

		/** The database's clock, in epoch milliseconds. */
		async function serverNow(): Promise<number> {
			const [row] = await primary().rawQuery(
				name === "MySQL"
					? "SELECT CAST(UNIX_TIMESTAMP(NOW(3)) * 1000 AS SIGNED) AS now"
					: "SELECT CAST(EXTRACT(EPOCH FROM statement_timestamp()) * 1000 AS BIGINT) AS now",
			);
			return Number(row?.now);
		}

		/** Push a lease's expiry into the past, as time passing would. */
		async function lapse(key: string): Promise<void> {
			await primary().rawQuery(
				`UPDATE ${table} SET ${quote("expiration")} = 1 WHERE ${quote("key")} = ?`,
				[key],
			);
		}

		beforeAll(async () => {
			for (let i = 0; i < REPLICAS; i++) {
				const connection = await createNapiConnection(url, 1, 1);
				connections.push(connection);
				replicas.push(createDbService(() => connection));
			}
			await primary().rawQuery(`DROP TABLE IF EXISTS ${table}`);
			for (const sql of await migrationStatements(primary())) {
				await primary().rawQuery(sql);
			}
		}, TIMEOUT_MS);

		afterEach(async () => {
			await primary().rawQuery(`DELETE FROM ${table}`);
		}, TIMEOUT_MS);

		afterAll(async () => {
			if (replicas.length > 0) {
				await primary().rawQuery(`DROP TABLE IF EXISTS ${table}`);
			}
			for (const connection of connections) await connection.close();
		}, TIMEOUT_MS);

		describe("the LockStore contract", () => {
			it("gives the lock to the first caller and refuses everyone after, the holder too", async () => {
				const store = new DatabaseStore(primary());
				expect(await store.save("k", "a", 10_000)).toBe(true);
				expect(await store.save("k", "b", 10_000)).toBe(false);
				expect(await store.save("k", "a", 10_000)).toBe(false);
				expect(await store.exists("k")).toBe(true);
				expect(await store.exists("other")).toBe(false);
				expect(await rows()).toEqual([
					expect.objectContaining({ k: "k", o: "a" }),
				]);
			});

			it("writes the expiry from the server's clock", async () => {
				const store = new DatabaseStore(primary());
				const before = await serverNow();
				await store.save("k", "a", 5_000);
				const after = await serverNow();
				const [row] = await rows();
				const expiration = Number(row?.e);
				expect(expiration).toBeGreaterThanOrEqual(before + 5_000);
				expect(expiration).toBeLessThanOrEqual(after + 5_000);
			});

			it("rounds a fractional TTL up to whole milliseconds", async () => {
				const store = new DatabaseStore(primary());
				const before = await serverNow();
				await store.save("k", "a", 1_500.2);
				const [row] = await rows();
				expect(Number(row?.e) - before).toBeGreaterThanOrEqual(1_501);
			});

			it("takes over a lapsed lease, without anyone cleaning up", async () => {
				const store = new DatabaseStore(primary());
				await store.save("k", "a", 10_000);
				await lapse("k");
				expect(await store.exists("k")).toBe(false);
				expect(await store.save("k", "b", 10_000)).toBe(true);
				expect(await rows()).toEqual([
					expect.objectContaining({ k: "k", o: "b" }),
				]);
			});

			it("lets a real lease lapse on the server's clock", async () => {
				const store = new DatabaseStore(primary());
				expect(await store.save("k", "a", 300)).toBe(true);
				expect(await store.save("k", "b", 10_000)).toBe(false);
				await new Promise((resolve) => setTimeout(resolve, 400));
				expect(await store.exists("k")).toBe(false);
				expect(await store.save("k", "b", 10_000)).toBe(true);
			});

			it("holds a null lease forever", async () => {
				const store = new DatabaseStore(primary());
				expect(await store.save("k", "a", null)).toBe(true);
				expect(await rows()).toEqual([{ k: "k", o: "a", e: null }]);
				expect(await store.save("k", "b", 10_000)).toBe(false);
				expect(await store.exists("k")).toBe(true);
			});

			it("ignores the replica's clock: one running an hour ahead does not take a live lease", async () => {
				const store = new DatabaseStore(primary());
				await store.save("k", "a", 10_000);
				const skewed = vi
					.spyOn(Date, "now")
					.mockReturnValue(Date.now() + 3_600_000);
				try {
					expect(await store.save("k", "b", 10_000)).toBe(false);
					expect(await store.exists("k")).toBe(true);
				} finally {
					skewed.mockRestore();
				}
			});

			it("releases only for the owner", async () => {
				const store = new DatabaseStore(primary());
				await store.save("k", "a", 10_000);
				await expect(store.delete("k", "b")).rejects.toBeInstanceOf(
					E_LOCK_NOT_OWNED,
				);
				expect(await store.exists("k")).toBe(true);
				await store.delete("k", "a");
				expect(await rows()).toEqual([]);
			});

			it("refuses to release a lapsed lease or a key nobody holds", async () => {
				const store = new DatabaseStore(primary());
				await store.save("k", "a", 10_000);
				await lapse("k");
				await expect(store.delete("k", "a")).rejects.toBeInstanceOf(
					E_LOCK_NOT_OWNED,
				);
				await expect(store.delete("absent", "a")).rejects.toBeInstanceOf(
					E_LOCK_NOT_OWNED,
				);
			});

			it("forceDelete takes the key back from whoever holds it", async () => {
				const store = new DatabaseStore(primary());
				await store.save("k", "a", null);
				await store.forceDelete("k");
				expect(await store.exists("k")).toBe(false);
				expect(await store.save("k", "b", 1_000)).toBe(true);
			});

			it("extends only for the owner, from the server's now", async () => {
				const store = new DatabaseStore(primary());
				await store.save("k", "a", 1_000);
				await expect(store.extend("k", "b", 60_000)).rejects.toBeInstanceOf(
					E_LOCK_NOT_OWNED,
				);
				const before = await serverNow();
				await store.extend("k", "a", 60_000);
				const [row] = await rows();
				expect(Number(row?.e)).toBeGreaterThanOrEqual(before + 60_000);
				expect(row?.o).toBe("a");
				await lapse("k");
				await expect(store.extend("k", "a", 60_000)).rejects.toBeInstanceOf(
					E_LOCK_NOT_OWNED,
				);
				await expect(
					store.extend("absent", "a", 60_000),
				).rejects.toBeInstanceOf(E_LOCK_NOT_OWNED);
			});

			it("stores an over-long key as its digest instead of failing the insert", async () => {
				const store = new DatabaseStore(primary());
				const key = "x".repeat(1_000);
				expect(await store.save(key, "a", 10_000)).toBe(true);
				expect(await store.save(key, "b", 10_000)).toBe(false);
				const [row] = await rows();
				expect(String(row?.k)).toMatch(/^sha256:[0-9a-f]{64}$/);
				await store.extend(key, "a", 10_000);
				await store.delete(key, "a");
				expect(await store.exists(key)).toBe(false);
			});

			it("sweeps lapsed rows as it saves", async () => {
				const store = new DatabaseStore(primary(), { sweepIntervalMs: 0 });
				for (let i = 0; i < 5; i++) await store.save(`job:${i}`, "a", 10_000);
				for (let i = 0; i < 5; i++) await lapse(`job:${i}`);
				await store.save("live", "a", null);
				await store.save("fresh", "a", 10_000);
				expect((await rows()).map((row) => row.k)).toEqual(["fresh", "live"]);
			});

			it("keeps characters a binding must not mangle", async () => {
				const store = new DatabaseStore(primary());
				const key = "invoices:é'\"?$1;--";
				expect(await store.save(key, "owner'?", 10_000)).toBe(true);
				expect(await store.exists(key)).toBe(true);
				expect(await rows()).toEqual([
					expect.objectContaining({ k: key, o: "owner'?" }),
				]);
				await store.delete(key, "owner'?");
				expect(await store.exists(key)).toBe(false);
			});
		});

		describe("two replicas, each on its own connection", () => {
			it("lets exactly one replica in when they all ask at once", async () => {
				for (let round = 0; round < 10; round++) {
					const key = `race:${round}`;
					const results = await Promise.all(
						replicas.map((service, i) =>
							new DatabaseStore(service).save(key, `replica-${i}`, 10_000),
						),
					);
					expect(results.filter(Boolean)).toHaveLength(1);
					const winner = results.indexOf(true);
					expect(await rows()).toContainEqual(
						expect.objectContaining({ k: key, o: `replica-${winner}` }),
					);
				}
			});

			it("lets exactly one replica take over a lapsed lease when they all ask at once", async () => {
				const holder = new DatabaseStore(primary());
				for (let round = 0; round < 10; round++) {
					const key = `takeover:${round}`;
					await holder.save(key, "gone", 10_000);
					await lapse(key);
					const results = await Promise.all(
						replicas.map((service, i) =>
							new DatabaseStore(service).save(key, `replica-${i}`, 10_000),
						),
					);
					expect(results.filter(Boolean)).toHaveLength(1);
					const winner = results.indexOf(true);
					const owners = (await rows())
						.filter((row) => row.k === key)
						.map((row) => row.o);
					expect(owners).toEqual([`replica-${winner}`]);
				}
			});

			it("keeps one winner per key while every replica sweeps lapsed rows", async () => {
				const holder = new DatabaseStore(primary());
				for (let round = 0; round < 5; round++) {
					for (let i = 0; i < 10; i++) {
						await holder.save(`stale:${round}:${i}`, "gone", 10_000);
						await lapse(`stale:${round}:${i}`);
					}
					const key = `swept:${round}`;
					const results = await Promise.all(
						replicas.map((service, i) =>
							new DatabaseStore(service, { sweepIntervalMs: 0 }).save(
								key,
								`replica-${i}`,
								10_000,
							),
						),
					);
					expect(results.filter(Boolean)).toHaveLength(1);
					const left = (await rows()).map((row) => String(row.k));
					expect(left.filter((k) => k.startsWith("stale:"))).toEqual([]);
				}
			});

			it("refuses the release of one replica's lease by another", async () => {
				const [a, b] = replicas;
				if (a === undefined || b === undefined) throw new Error("no replicas");
				const first = new DatabaseStore(a);
				const second = new DatabaseStore(b);
				expect(await first.save("nightly", "replica-a", 10_000)).toBe(true);
				expect(await second.save("nightly", "replica-b", 10_000)).toBe(false);
				await expect(
					second.delete("nightly", "replica-b"),
				).rejects.toBeInstanceOf(E_LOCK_NOT_OWNED);
				await expect(
					second.extend("nightly", "replica-b", 10_000),
				).rejects.toBeInstanceOf(E_LOCK_NOT_OWNED);
				await first.delete("nightly", "replica-a");
				expect(await second.save("nightly", "replica-b", 10_000)).toBe(true);
			});

			it("runs a critical section on one replica at a time", async () => {
				const managers = replicas.map(
					(service) =>
						new LockManager(
							defineConfig({
								default: "database",
								stores: { database: stores.database({ connection: service }) },
							}),
						),
				);
				let inside = 0;
				let most = 0;
				let ran = 0;
				await Promise.all(
					managers.map((locks) =>
						locks.createLock("report", "10s").run(async () => {
							inside += 1;
							most = Math.max(most, inside);
							await new Promise((resolve) => setTimeout(resolve, 20));
							inside -= 1;
							ran += 1;
						}),
					),
				);
				expect(most).toBe(1);
				expect(ran).toBe(REPLICAS);
				expect(await rows()).toEqual([]);
			});
		});

		describe("stores.database() on atlas' own db service", () => {
			afterEach(() => {
				const connection = connections[0];
				if (connection !== undefined) clearDb(connection);
			});

			it("locks through the default connection once atlas is bound", async () => {
				const connection = connections[0];
				if (connection === undefined) throw new Error("no connection opened");
				const store = stores.database()();
				// atlas loaded, but no connection bound yet: refused, then asked again.
				await expect(store.exists("k")).rejects.toMatchObject({
					code: "E_ECLIPSE_DATABASE_UNAVAILABLE",
				});
				setDb(connection);
				expect(db.dialect).toBe(connection.dialect);
				expect(await store.save("k", "a", 10_000)).toBe(true);
				expect(await store.exists("k")).toBe(true);
				await store.delete("k", "a");
				expect(await rows()).toEqual([]);
			});
		});
	});
}
