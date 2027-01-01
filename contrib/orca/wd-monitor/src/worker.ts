import type { OrcaWorkerApi } from "orca/worker";
import { start, type OrcaLike } from "./monitor.ts";

let stop: (() => void) | undefined;
export default function activate(orca: OrcaWorkerApi): void { stop = start(orca as unknown as OrcaLike); }
export function deactivate(): void { stop?.(); }
