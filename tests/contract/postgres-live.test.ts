import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { expect, it } from "vitest";
import { createRawQl } from "../../src/index";
import { postgres } from "../../src/postgres";
import { contractSeed, runAdapterContractTests } from "./adapter-contract";

const connectionString = process.env.TEST_POSTGRES_URL;

if (connectionString) {
  runAdapterContractTests("postgres (live server)", async () => {
    const schema = `rawlib_live_${randomUUID().replace(/-/g, "")}`;
    const admin = new Pool({ connectionString, max: 1 });
    await admin.query(`CREATE SCHEMA "${schema}"`);

    const adapter = postgres({ connectionString, schema });
    const db = createRawQl({ adapter });
    await db.execute({ op: "create", entity: "users", data: contractSeed.users });
    await db.execute({ op: "create", entity: "posts", data: contractSeed.posts });

    return {
      db,
      close: async () => {
        await adapter.close();
        await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
        await admin.end();
      },
    };
  });

  it("postgres live: reports a real server version", async () => {
    const pool = new Pool({ connectionString, max: 1 });
    try {
      const result = await pool.query<{ version: string }>("select version() as version");
      expect(result.rows[0]?.version).toContain("PostgreSQL");
    } finally {
      await pool.end();
    }
  });
} else {
  it.skip("postgres live: set TEST_POSTGRES_URL to run against a real server", () => {});
}
