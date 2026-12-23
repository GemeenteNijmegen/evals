import { createInProcessQueue } from "../src/core/work-queue.ts";
import { workQueueContract } from "./contracts/work-queue.contract.ts";

workQueueContract("in-process", ({ concurrency }) => {
  const deadLetters: { job: string; error: unknown }[] = [];
  const q = createInProcessQueue<string>({ concurrency, backoffMs: 1, onDeadLetter: (job, error) => void deadLetters.push({ job, error }) });
  return { queue: q, deadLetters, idle: () => q.idle(), close: () => q.close() };
});
