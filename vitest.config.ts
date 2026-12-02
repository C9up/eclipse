import { configDefaults, defineConfig } from "vitest/config";

/**
 * The real-server suite (PostgreSQL, MySQL) declares one block per server URL
 * it is given. With none, it is left out of the run rather than skipped: a
 * skipped test fails the CI gate, and an empty file fails vitest. On CI it is
 * always part of the run, so a missing URL fails it there instead of quietly
 * dropping the servers.
 */
const hasServers =
	process.env.CI === "true" ||
	Boolean(process.env.ECLIPSE_TEST_PG_URL) ||
	Boolean(process.env.ECLIPSE_TEST_MYSQL_URL);

export default defineConfig({
	test: {
		exclude: [
			...configDefaults.exclude,
			...(hasServers ? [] : ["tests/integration/database-store-servers.test.ts"]),
		],
		coverage: {
			provider: "v8",
			include: ["src/**"],
			// `src/vendor/**` is generated from scripts/vendor/ and identical in every
			// package that carries it, so measuring it here counts the same lines N
			// times and holds this package to a floor for code it cannot change.
			exclude: ["src/**/*.d.ts", "src/vendor/**"],
			reporter: ["text-summary", "json-summary"],
			thresholds: {
				lines: 90,
				statements: 90,
				branches: 85,
				functions: 90,
			},
		},
	},
});
