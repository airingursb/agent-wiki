/** Entry point for `awiki server` (imported lazily by the CLI; AGENTS.md dependency rule). */

export {
  type BackupResult,
  backupSqlite,
  blobCopyCommands,
  shellQuote,
  sqlitePath,
} from "./backup.js";
export { ConfigError, loadStartConfig, type StartConfig, type StartFlags } from "./config.js";
export { bootstrapAdmin, loadPassKey, type RunningServer, startServer } from "./server.js";
export {
  type BlobProblem,
  DEFAULT_VERIFY_SAMPLE,
  type ServerVerifyReport,
  type VerifyDeps,
  type VerifyOptions,
  type VerifyReport,
  verifyServer,
  verifyStore,
} from "./verify.js";
