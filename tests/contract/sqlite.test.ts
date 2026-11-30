import { describe, expect, it } from "vitest";
import { createRawQl } from "../../src/index";
import { sqlite } from "../../src/sqlite";
import { contractSeed, runAdapterContractTests } from "./adapter-contract";

type User = {
  id: string;
  name: string;
  email: string;
  role: string;
  age: number;
  tags?: string[];
  plan?: string;
  profile?: { city?: string };
  deletedAt?: string | null;
};

runAdapterContractTests("sqlite", async () => {
  const adapter = sqlite();
  const db = createRawQl({ adapter });

  await db.execute({ op: "create", entity: "users", data: contractSeed.users });
  await db.execute({ op: "create", entity: "posts", data: contractSeed.posts });

  return { db, close: () => adapter.close() };
});

describe("sqlite adapter specifics", () => {
  function makeDb() {
    const adapter = sqlite();
    return { adapter, db: createRawQl({ adapter }) };
  }

  it("filters on nested document paths", async () => {
    const { adapter, db } = makeDb();
    await db.execute({
      op: "create",
      entity: "users",
      data: [
        { id: "a", name: "Ada", profile: { city: "London" } },
        { id: "b", name: "Grace", profile: { city: "New York" } },
      ],
    });

    const result = await db.execute<User[]>({
      op: "list",
      entity: "users",
      where: { "profile.city": "London" },
    });

    expect(result.ok && result.data.map((user) => user.id)).toEqual(["a"]);
    await adapter.close();
  });

  it("distinguishes a null value from a missing field", async () => {
    const { adapter, db } = makeDb();
    await db.execute({
      op: "create",
      entity: "users",
      data: [
        { id: "a", name: "Ada", deletedAt: null },
        { id: "b", name: "Grace" },
      ],
    });

    const nulls = await db.execute<User[]>({
      op: "list",
      entity: "users",
      where: { deletedAt: null },
    });
    const strictNull = await db.execute<User[]>({
      op: "list",
      entity: "users",
      where: { deletedAt: { eq: null } },
    });
    const missing = await db.execute<User[]>({
      op: "list",
      entity: "users",
      where: { deletedAt: { exists: false } },
    });

    expect(nulls.ok && nulls.data.map((user) => user.id).sort()).toEqual(["a", "b"]);
    expect(strictNull.ok && strictNull.data.map((user) => user.id)).toEqual(["a"]);
    expect(missing.ok && missing.data.map((user) => user.id)).toEqual(["b"]);
    await adapter.close();
  });

  it("matches array membership and exclusion", async () => {
    const { adapter, db } = makeDb();
    await db.execute({
      op: "create",
      entity: "users",
      data: [
        { id: "a", name: "Ada", tags: ["db", "ai"] },
        { id: "b", name: "Grace", tags: ["compiler"] },
        { id: "c", name: "Linus", tags: [] },
      ],
    });

    const included = await db.execute<User[]>({
      op: "list",
      entity: "users",
      where: { tags: { in: ["ai", "compiler"] } },
    });
    const excluded = await db.execute<User[]>({
      op: "list",
      entity: "users",
      where: { tags: { nin: ["ai"] } },
    });

    expect(included.ok && included.data.map((user) => user.id).sort()).toEqual(["a", "b"]);
    expect(excluded.ok && excluded.data.map((user) => user.id).sort()).toEqual(["b", "c"]);
    await adapter.close();
  });

  it("matches Unicode text case-insensitively", async () => {
    const { adapter, db } = makeDb();
    await db.execute({
      op: "create",
      entity: "users",
      data: [
        { id: "a", name: "Élodie" },
        { id: "b", name: "Ada" },
      ],
    });

    const result = await db.execute<User[]>({
      op: "list",
      entity: "users",
      where: { name: { contains: "ÉLO" } },
    });

    expect(result.ok && result.data.map((user) => user.id)).toEqual(["a"]);

    const lower = await db.execute<User[]>({
      op: "list",
      entity: "users",
      where: { name: { contains: "élodie" } },
    });
    expect(lower.ok && lower.data.map((user) => user.id)).toEqual(["a"]);

    await adapter.close();
  });

  it("matches missing fields with negation like the memory adapter", async () => {
    const { adapter, db } = makeDb();
    await db.execute({
      op: "create",
      entity: "users",
      data: [
        { id: "a", name: "Ada", role: "admin", tags: ["db"] },
        { id: "b", name: "Grace" },
      ],
    });

    const ne = await db.execute<User[]>({
      op: "list",
      entity: "users",
      where: { role: { ne: "admin" } },
    });
    const nin = await db.execute<User[]>({
      op: "list",
      entity: "users",
      where: { role: { nin: ["admin"] } },
    });
    const scalarIn = await db.execute<User[]>({
      op: "list",
      entity: "users",
      where: { role: { in: ["admin"] } },
    });

    expect(ne.ok && ne.data.map((user) => user.id)).toEqual(["b"]);
    expect(nin.ok && nin.data.map((user) => user.id)).toEqual(["b"]);
    expect(scalarIn.ok && scalarIn.data.map((user) => user.id)).toEqual(["a"]);
    await adapter.close();
  });

  it("compares object values structurally", async () => {
    const { adapter, db } = makeDb();
    await db.execute({
      op: "create",
      entity: "users",
      data: [
        { id: "a", name: "Ada", profile: { city: "London", active: true } },
        { id: "b", name: "Grace", profile: { active: true, city: "London" } },
        { id: "c", name: "Linus", profile: { city: "Helsinki" } },
      ],
    });

    const result = await db.execute<User[]>({
      op: "list",
      entity: "users",
      where: { profile: { city: "London", active: true } },
    });

    expect(result.ok && result.data.map((user) => user.id).sort()).toEqual(["a", "b"]);
    await adapter.close();
  });

  it("merges updates shallowly", async () => {
    const { adapter, db } = makeDb();
    await db.execute({
      op: "create",
      entity: "users",
      data: { id: "a", name: "Ada", profile: { city: "London", active: true } },
    });

    await db.execute({
      op: "update",
      entity: "users",
      where: { id: "a" },
      data: { profile: { city: "Paris" } },
    });

    const found = await db.execute<{ id: string; profile: { city: string; active?: boolean } }>({
      op: "get",
      entity: "users",
      where: { id: "a" },
    });

    expect(found.ok && found.data?.profile).toEqual({ city: "Paris" });
    await adapter.close();
  });

  it("protects the id field on update", async () => {
    const { adapter, db } = makeDb();
    const users = db.entity<User>("users");

    await users.create({ data: { name: "Ada", email: "a@a.com", role: "admin", age: 30 } });
    const first = await users.list();
    const id = first.ok ? first.data[0]?.id : undefined;

    await users.update({ id, data: { id: "hacked", age: 31 } } as never);
    const found = await users.get({ id });

    expect(found.ok && found.data?.id).toBe(id);
    expect(found.ok && found.data?.age).toBe(31);
    await adapter.close();
  });

  it("reports duplicate ids as CONFLICT", async () => {
    const { adapter, db } = makeDb();
    await db.execute({ op: "create", entity: "users", data: { id: "same", name: "Ada" } });

    const duplicate = await db.execute({
      op: "create",
      entity: "users",
      data: { id: "same", name: "Grace" },
    });

    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) expect(duplicate.error.code).toBe("CONFLICT");
    await adapter.close();
  });

  it("supports a custom id field", async () => {
    const adapter = sqlite();
    const db = createRawQl({
      adapter,
      entities: { things: { idField: "key" } },
    });

    const created = await db.execute<{ key: string; name: string }>({
      op: "create",
      entity: "things",
      data: { name: "x" },
    });
    expect(created.ok).toBe(true);

    const key = created.ok ? created.data.key : "";
    const found = await db.execute<{ key: string; name: string }>({
      op: "get",
      entity: "things",
      where: { key },
    });

    expect(found.ok && found.data?.name).toBe("x");
    await adapter.close();
  });

  it("creates tables lazily and can opt out", async () => {
    const adapter = sqlite({ autoCreate: false });
    const db = createRawQl({ adapter });

    const result = await db.execute({ op: "list", entity: "users" });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("ADAPTER_ERROR");
    await adapter.close();
  });
});
