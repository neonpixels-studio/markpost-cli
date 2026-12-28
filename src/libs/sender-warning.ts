import chalk from "chalk";
import { sanitizeForTerminal } from "#src/libs/terminal.js";
import type { Record } from "#src/types/records.types.js";

const SENDER_UNVERIFIED_REASON =
  "may not come from who it says it does (sender not verified)";

export const unverifiedSenderRecords = (records: Record[]): Record[] =>
  records.filter((record) => record.senderUnverified === true);

// The line under a printed record; prints nothing for any other record.
export const printSenderWarningLine = (record: Record): void => {
  if (record.senderUnverified !== true) {
    return;
  }

  console.log(
    chalk.yellow(`  warning:    this email ${SENDER_UNVERIFIED_REASON}`),
  );
};

// The sync prints no per-record detail, so its warning names each record.
export const printSenderWarningList = (records: Record[]): void => {
  if (records.length === 0) {
    return;
  }

  console.log(
    chalk.yellow(
      `Warning: ${records.length} record(s) came from an email that ${SENDER_UNVERIFIED_REASON}:`,
    ),
  );
  records.forEach((record) => {
    console.log(
      chalk.yellow(sanitizeForTerminal(`  ? ${record.title} (${record.uuid})`)),
    );
  });
};
