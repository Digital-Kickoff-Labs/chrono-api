import "reflect-metadata";
import assert from "node:assert/strict";
import { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import express from "express";
import { DataSource } from "typeorm";
import { apiKeyAuth } from "./middleware/apiKeyAuth";
import {
  createDatabaseCheck,
  createHealthRouter,
  DependencyCheck,
} from "./health";

const startServer = async (
  dependencies: DependencyCheck[],
  timeoutMs?: number,
) => {
  const app = express();
  app.use(createHealthRouter(dependencies, timeoutMs));
  app.use(apiKeyAuth);
  app.get("/protected", (_req, res) => res.json({ ok: true }));

  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    get: (path: string) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        headers: { Connection: "close" },
      }),
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
};

const withServer = async (
  dependencies: DependencyCheck[],
  run: (server: Awaited<ReturnType<typeof startServer>>) => Promise<void>,
  timeoutMs?: number,
) => {
  const server = await startServer(dependencies, timeoutMs);
  try {
    await run(server);
  } finally {
    await server.close();
  }
};

// SQLite in-memory keeps the suite DB-free in CI; production runs PostgreSQL
// (covered by the manual E2E on Postgres 16, see PR description).
const createInMemoryDataSource = () =>
  new DataSource({ type: "sqlite", database: ":memory:" });

describe("GET /health", () => {
  test("returns 200 without API key and without touching dependencies", async () => {
    let dependencyCalls = 0;
    await withServer(
      [{ name: "database", check: async () => dependencyCalls++ }],
      async (server) => {
        const response = await server.get("/health");

        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { status: "ok" });
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.equal(dependencyCalls, 0);
      },
    );
  });

  test("leaves other routes behind API key authentication", async () => {
    await withServer([], async (server) => {
      const response = await server.get("/protected");

      assert.equal(response.status, 401);
    });
  });
});

describe("GET /ready with a real database connection", () => {
  const dataSource = createInMemoryDataSource();
  let server: Awaited<ReturnType<typeof startServer>>;

  before(async () => {
    await dataSource.initialize();
    server = await startServer([createDatabaseCheck(dataSource)]);
  });

  after(async () => {
    await server.close();
    if (dataSource.isInitialized) await dataSource.destroy();
  });

  test("returns 200 when the database answers", async () => {
    const response = await server.get("/ready");

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "ok" });
  });

  test("returns 503 naming the database once the connection is gone", async () => {
    await dataSource.destroy();

    const response = await server.get("/ready");

    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      status: "unavailable",
      failed: ["database"],
    });
  });
});

describe("GET /ready failure modes", () => {
  const unavailableBody = { status: "unavailable", failed: ["database"] };

  test("returns 503 while the database has not been initialized", async () => {
    await withServer(
      [createDatabaseCheck(createInMemoryDataSource())],
      async (server) => {
        const response = await server.get("/ready");

        assert.equal(response.status, 503);
        assert.deepEqual(await response.json(), unavailableBody);
      },
    );
  });

  test("returns 503 within the timeout when a dependency hangs", async () => {
    const hangingDatabase = {
      name: "database",
      check: () => new Promise(() => {}),
    };
    await withServer(
      [hangingDatabase],
      async (server) => {
        const startedAt = Date.now();
        const response = await server.get("/ready");

        assert.equal(response.status, 503);
        assert.ok(Date.now() - startedAt < 1000);
      },
      100,
    );
  });

  test("logs the underlying error server-side without leaking it in the body", async (t) => {
    const consoleError = t.mock.method(console, "error", () => {});
    const failure = new Error(
      "password authentication failed for user postgres",
    );
    const failingDatabase = {
      name: "database",
      check: async () => {
        throw failure;
      },
    };
    await withServer([failingDatabase], async (server) => {
      const body = await (await server.get("/ready")).text();

      assert.equal(body, JSON.stringify(unavailableBody));
      assert.equal(consoleError.mock.callCount(), 1);
      assert.deepEqual(consoleError.mock.calls[0].arguments, [
        '[ready] dependency "database" failed:',
        failure,
      ]);
    });
  });
});
