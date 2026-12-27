import { AppError, type DataCopied } from "@nearzero/shared";
import type { MovePiece } from "../db/schema.ts";
import {
  HubStopping,
  LOST_TO_RUNNER_RESTART,
  RunnerCommandError,
  targetOf,
} from "../runners/hub.ts";
import { reasonOf } from "../service-runtime/server-ops.ts";
import type { ControlServices } from "../services.ts";
import { moveRelay, type TransferProgress } from "./relay.ts";

/** Copying one volume or stack folder from one server to another (spec 55.3). */

/** Long enough for any volume: a copy that stands still ends by itself on the servers. */
const COPY_TIMEOUT_MS = 24 * 60 * 60_000;

const TRIES = 3;

/** Reasons that may be gone the next time, in the runner's words (runner/src/moves/handlers.ts). */
const PASSING = [
  "The copy lost its connection",
  "What arrived doesn't match",
  "Reading the data stopped",
  "The move was stopped",
];

/** Whether a server can't be reached right now, which passes without anyone's help. */
export function isAway(error: unknown): boolean {
  return (
    error instanceof AppError &&
    !(error instanceof HubStopping) &&
    (error.code === "unavailable" || error.code === "timeout")
  );
}

function passes(error: unknown): boolean {
  const reason = reasonOf(error);
  return reason === LOST_TO_RUNNER_RESTART || PASSING.some((words) => reason.startsWith(words));
}

export interface CopyInput {
  moveId: string;
  /** Whose piece it is. */
  serviceId: string;
  from: string | null;
  to: string;
  piece: MovePiece;
  /** What a person calls one of the two servers. */
  nameOf(serverId: string | null): Promise<string>;
  onProgress(progress: TransferProgress): void;
  signal: AbortSignal;
}

export async function copyPiece(services: ControlServices, input: CopyInput): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await copyOnce(services, input);
      return;
    } catch (error) {
      if (input.signal.aborted || error instanceof HubStopping || services.runners.stopping) {
        throw error;
      }
      if (attempt >= TRIES || !passes(error)) throw error;
      services.log.warn("a copy between servers is started again", {
        moveId: input.moveId,
        attempt,
        reason: reasonOf(error),
      });
      await Bun.sleep(2_000 * attempt);
    }
  }
}

interface Failure {
  /** The server it came from. */
  serverId: string | null;
  error: unknown;
}

/** Two servers take part, so one whose Docker doesn't answer is named. */
async function named(input: CopyInput, { serverId, error }: Failure): Promise<unknown> {
  if (!(error instanceof RunnerCommandError) || error.runnerCode !== "docker_unavailable") {
    return error;
  }
  return new AppError("unavailable", `On ${await input.nameOf(serverId)}: ${error.message}`);
}

async function copyOnce(services: ControlServices, input: CopyInput): Promise<void> {
  const from = targetOf(input.from);
  const { to, piece } = input;
  const transfer = moveRelay(services).open(from, to, input.onProgress);
  const stop = new AbortController();
  const options = {
    timeoutMs: COPY_TIMEOUT_MS,
    signal: AbortSignal.any([input.signal, stop.signal]),
  };
  // What went wrong first; stopping the other side only makes it say it was stopped.
  let first: Failure | null = null;
  const side = async (serverId: string | null, work: Promise<unknown>) => {
    try {
      return (await work) as DataCopied;
    } catch (error) {
      first ??= { serverId, error };
      stop.abort();
      transfer.close();
      return null;
    }
  };
  try {
    const [sent, received] = await Promise.all([
      side(
        input.from,
        services.runners.command(
          from,
          "data.send",
          { transferId: transfer.id, place: piece.place },
          options,
        ),
      ),
      side(
        to,
        services.runners.command(
          to,
          "data.receive",
          {
            transferId: transfer.id,
            moveId: input.moveId,
            serviceId: input.serviceId,
            place: piece.place,
            labels: piece.labels,
          },
          options,
        ),
      ),
    ]);
    if (first) throw await named(input, first);
    if (!sent || !received || sent.sha256 !== received.sha256) {
      throw new Error("What arrived doesn't match what the other server sent.");
    }
  } finally {
    transfer.close();
  }
}
