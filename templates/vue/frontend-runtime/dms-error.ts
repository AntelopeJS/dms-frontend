import { type DmsErrorData } from "./types";

function isMessage(input: string | DmsErrorData): input is string {
  return typeof input === "string";
}

export function createDmsError(
  input: string | DmsErrorData,
): Error & DmsErrorData {
  const details = isMessage(input) ? { message: input } : input;
  const message = details.message ?? details.statusMessage;
  return Object.assign(new Error(message), details, {
    message: message ?? "",
  });
}
