import { Router } from "express";
import { DataSource } from "typeorm";

export interface DependencyCheck {
  name: string;
  check: () => Promise<unknown>;
}

export const READINESS_TIMEOUT_MS = 1500;

const rejectAfter = (timeoutMs: number) => {
  let timer: NodeJS.Timeout | undefined;
  const promise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
  });
  return { promise, cancel: () => clearTimeout(timer) };
};

const isHealthy = async (
  dependency: DependencyCheck,
  timeoutMs: number,
): Promise<boolean> => {
  const timeout = rejectAfter(timeoutMs);
  try {
    await Promise.race([dependency.check(), timeout.promise]);
    return true;
  } catch (error) {
    console.error(`[ready] dependency "${dependency.name}" failed:`, error);
    return false;
  } finally {
    timeout.cancel();
  }
};

export const createDatabaseCheck = (
  dataSource: DataSource,
): DependencyCheck => ({
  name: "database",
  check: async () => {
    if (!dataSource.isInitialized) {
      throw new Error("database not initialized");
    }
    await dataSource.query("SELECT 1");
  },
});

export const createHealthRouter = (
  dependencies: DependencyCheck[],
  timeoutMs = READINESS_TIMEOUT_MS,
): Router => {
  const router = Router();

  router.get("/health", (_req, res) => {
    res.set("Cache-Control", "no-store").json({ status: "ok" });
  });

  router.get("/ready", async (_req, res) => {
    const results = await Promise.all(
      dependencies.map(async (dependency) => ({
        name: dependency.name,
        healthy: await isHealthy(dependency, timeoutMs),
      })),
    );
    const failed = results
      .filter((result) => !result.healthy)
      .map((result) => result.name);

    res.set("Cache-Control", "no-store");
    if (failed.length > 0) {
      res.status(503).json({ status: "unavailable", failed });
      return;
    }
    res.json({ status: "ok" });
  });

  return router;
};
