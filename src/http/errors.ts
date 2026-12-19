import { XMLParser } from "fast-xml-parser";

export function sapHttpErrorMessage(
  status: number,
  statusText: string,
  body: unknown,
): string {
  const summary = `SAP HTTP ${status} ${statusText}`;
  if (typeof body !== "string" || !body.trimStart().startsWith("<")) {
    return summary;
  }
  try {
    const parsed = new XMLParser({
      removeNSPrefix: true,
      parseTagValue: false,
    }).parse(body);
    const exception = parsed?.exception;
    const message = exception?.localizedMessage || exception?.message;
    return typeof message === "string" && message.trim()
      ? `${summary}: ${message.trim().slice(0, 500)}`
      : summary;
  } catch {
    return summary;
  }
}

export class SapHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code = "SAP_HTTP_ERROR",
  ) {
    super(message);
    this.name = "SapHttpError";
  }
}
