import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { connect } from "node:tls";
import { fileURLToPath } from "node:url";
import { observePeerCertificate } from "../tls/certificate.js";
import { evaluateCertificate } from "../tls/tls-policy.js";
import type { SapSystemConfig } from "../config/types.js";
import type { CredentialStore } from "../credentials/credential-store.js";
import { localDataRoot } from "../runtime/context.js";

export type WebGuiOperation = "sm37" | "slg1" | "spro" | "report";
type Reply = Record<string, unknown>;

async function chromePin(system: SapSystemConfig): Promise<string | undefined> {
  if (system.tls.mode !== "pinned") return undefined;
  const host = system.connection.host;
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port: system.connection.port, servername: host, rejectUnauthorized: false });
    socket.setTimeout(Math.min(system.limits.requestTimeoutMs, 15_000), () =>
      socket.destroy(new Error("SAP WebGUI certificate check timed out")),
    );
    socket.once("error", reject);
    socket.once("secureConnect", () => {
      try {
        const cert = socket.getPeerCertificate(true);
        const decision = evaluateCertificate(system.tls, observePeerCertificate(host, cert));
        if (!decision.allowed) throw new Error(decision.reason ?? "SAP WebGUI certificate rejected");
        const spki = new X509Certificate(cert.raw).publicKey.export({ type: "spki", format: "der" });
        resolve(createHash("sha256").update(spki).digest("base64"));
      } catch (error) {
        reject(error);
      } finally {
        socket.destroy();
      }
    });
  });
}

class BrowserSession {
  private readonly lines;
  private terminate?: NodeJS.Timeout;
  private ended = false;
  readonly child: ChildProcessWithoutNullStreams;

  constructor(python: string, private readonly onExit: () => void) {
    this.child = spawn(python, ["-I", fileURLToPath(new URL("../../scripts/webgui/worker.py", import.meta.url))], {
      env: {
        HOME: process.env.HOME,
        USERPROFILE: process.env.USERPROFILE,
        SYSTEMROOT: process.env.SYSTEMROOT,
        PATH: process.env.PATH,
        TMPDIR: process.env.TMPDIR,
        TEMP: process.env.TEMP,
      },
      windowsHide: true,
    });
    this.child.stderr.resume();
    this.lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.child.once("error", () => this.lines.close());
    this.child.stdin.on("error", () => this.lines.close());
    this.child.once("close", () => {
      this.ended = true;
      clearTimeout(this.terminate);
      this.lines.close();
      this.onExit();
    });
  }

  request(message: Reply, signal: AbortSignal): Promise<Reply> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const finish = () => {
        this.lines.off("line", read);
        this.lines.off("close", disconnected);
        signal.removeEventListener("abort", cancelled);
      };
      const disconnected = () => {
        finish();
        reject(new Error("SAP WebGUI helper stopped. Check its Python and Chrome installation."));
      };
      const cancelled = () => {
        finish();
        this.close();
        reject(new Error("SAP WebGUI action timed out or was cancelled"));
      };
      const read = (line: string) => {
        finish();
        try {
          const value = JSON.parse(line) as Reply;
          if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error();
          resolve(value);
        } catch {
          reject(new Error("SAP WebGUI helper returned an invalid response"));
        }
      };
      this.lines.once("line", read);
      this.lines.once("close", disconnected);
      signal.addEventListener("abort", cancelled, { once: true });
      this.child.stdin.write(`${JSON.stringify(message)}\n`, (error) => {
        if (error) disconnected();
      });
    });
  }

  close() {
    if (this.ended || this.terminate) return;
    this.child.stdin.end();
    this.terminate = setTimeout(() => this.child.kill(), 5_000);
    this.terminate.unref();
  }
}

interface Slot {
  session?: BrowserSession;
  tail: Promise<void>;
  idle?: NodeJS.Timeout;
}

export class WebGuiWorker {
  private readonly slots = new Map<string, Slot>();
  private readonly closing = new AbortController();

  constructor(private readonly credentials: Pick<CredentialStore, "get">) {}

  async call(system: SapSystemConfig, operation: WebGuiOperation, args: Reply, signal: AbortSignal): Promise<Reply> {
    signal = AbortSignal.any([signal, this.closing.signal]);
    const id = system.id;
    const slot = this.slots.get(id) ?? { tail: Promise.resolve() };
    this.slots.set(id, slot);
    clearTimeout(slot.idle);
    const run = slot.tail.then(async () => {
      clearTimeout(slot.idle);
      signal.throwIfAborted();
      const requested = AbortSignal.any([signal, AbortSignal.timeout(operation === "spro" ? 125_000 : 95_000)]);
      try {
        slot.session ??= await this.open(system, slot, requested);
        const result = await slot.session.request({ operation, args }, requested);
        if (result.sessionExpired || result.resetSession) {
          slot.session.close();
          slot.session = undefined;
        }
        delete result.resetSession;
        return result;
      } catch (error) {
        slot.session?.close();
        slot.session = undefined;
        throw error;
      } finally {
        if (slot.session) {
          slot.idle = setTimeout(() => {
            slot.session?.close();
            slot.session = undefined;
          }, 120_000);
          slot.idle.unref();
        }
      }
    });
    slot.tail = run.then(() => undefined, () => undefined);
    return run;
  }

  close() {
    this.closing.abort();
    for (const slot of this.slots.values()) {
      clearTimeout(slot.idle);
      slot.session?.close();
    }
  }

  private async open(system: SapSystemConfig, slot: Slot, signal: AbortSignal): Promise<BrowserSession> {
    const python = join(localDataRoot(), "webgui", "venv", ...(process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"]));
    await access(python).catch(() => { throw new Error("SAP WebGUI helper is missing. See the WebGUI installation section."); });
    const password = await this.credentials.get(system.auth.credentialRef);
    if (!password) throw new Error(`Credential is not configured for SAP system ${system.id}`);
    const pin = await chromePin(system);
    signal.throwIfAborted();
    const session = new BrowserSession(python, () => {
      if (slot.session === session) slot.session = undefined;
    });
    try {
      const { host, port, client } = system.connection;
      const response = await session.request({
        operation: "login",
        url: `https://${host}:${port}/sap/bc/gui/sap/its/webgui`,
        client, username: system.auth.username, password, pin,
        language: system.webgui?.language,
        dateFormat: system.webgui?.dateFormat,
      }, signal);
      if (response.success !== true) throw new Error(String(response.error ?? "SAP WebGUI login failed"));
      return session;
    } catch (error) {
      session.close();
      throw error;
    }
  }
}
