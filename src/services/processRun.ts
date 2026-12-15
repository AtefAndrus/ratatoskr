import type { ProcessRunRepository, ProcessStopReason } from "../db/repositories/processRuns";
import { logger } from "../utils/logger";

export function startProcessRun(
  repository: Pick<ProcessRunRepository, "start" | "heartbeat" | "stop">,
  version: string,
): { heartbeat: () => void; stop: (reason: ProcessStopReason) => void } | null {
  let id: number;
  try {
    id = repository.start(version, new Date());
  } catch (error) {
    logger.warn("Failed to record process start", { error });
    return null;
  }
  return {
    heartbeat() {
      try {
        repository.heartbeat(id, new Date());
      } catch (error) {
        logger.warn("Failed to record process heartbeat", { error });
      }
    },
    stop(reason) {
      try {
        repository.stop(id, reason, new Date());
      } catch (error) {
        logger.warn("Failed to record process stop", { error });
      }
    },
  };
}
