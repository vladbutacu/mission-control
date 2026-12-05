import { parentPort, workerData } from "node:worker_threads";
import { replayReviewPair } from "./review-trial.ts";
import type { ReviewSnapshot } from "./review-source.ts";

const { template, snapshot } = workerData as { template: string; snapshot: ReviewSnapshot };
parentPort!.postMessage(await replayReviewPair(template, snapshot));
